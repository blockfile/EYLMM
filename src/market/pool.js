'use strict';
const { ZeroAddress, getAddress, toQuantity } = require('ethers');
const { ERC20, LENS, TOKEN } = require('../montra/abi');
const { callView, callMany } = require('../montra/call');
const { loadAddresses, isKnownHook } = require('../montra/registry');
const { tokenView, quoteExactIn, buyDirection, sellDirection } = require('../montra/trade');
const { midFromSqrt } = require('./price');

// A block tag for eth_call: 'latest', a 0x-quantity, or a block number.
const tagOf = (blockTag = 'latest') => (typeof blockTag === 'number' || typeof blockTag === 'bigint' ? toQuantity(blockTag) : blockTag);

// The token's pool, once at start (spec 3): Montra's addresses from the registry, the pool key and
// quote side from LaunchLens.tokenView, the pool id from the token, symbols and decimals.
// Refuses a pool whose hook the registry does not name.
async function resolvePool(rpc, { registry, token }) {
  const addresses = await loadAddresses(rpc, registry);
  const tokenAddr = getAddress(token);
  const view = await tokenView(rpc, addresses.lens, tokenAddr); // reverts for anything not launched on Montra
  const hook = view.key.hooks;
  if (!(await isKnownHook(rpc, registry, hook))) throw new Error(`the pool's hook ${hook} is not a hook Montra's registry names`);
  const [poolId] = await callView(rpc, { to: tokenAddr, iface: TOKEN, fn: 'poolId' });
  const quote = getAddress(view.quote);
  const quoteIsNative = quote === ZeroAddress;
  const calls = [{ to: tokenAddr, iface: ERC20, fn: 'symbol' }, { to: tokenAddr, iface: ERC20, fn: 'decimals' }];
  if (!quoteIsNative) calls.push({ to: quote, iface: ERC20, fn: 'symbol' }, { to: quote, iface: ERC20, fn: 'decimals' });
  const out = await callMany(rpc, calls);
  const { lens, router, poolManager, quoter, universalRouter, permit2, factory } = addresses;
  return {
    token: tokenAddr,
    hook,
    poolId: String(poolId).toLowerCase(),
    key: view.key,
    quote,
    quoteIsNative,
    quoteIsCurrency0: view.quoteIsCurrency0,
    tokenDecimals: Number(out[1][0]),
    quoteDecimals: quoteIsNative ? 18 : Number(out[3][0]),
    quoteSymbol: quoteIsNative ? 'HYPE' : String(out[2][0]),
    tokenSymbol: String(out[0][0]),
    addresses: { lens, router, poolManager, quoter, universalRouter, permit2, factory },
  };
}

// One consistent read: the block first, then poolView pinned to that block's number, so the
// numbers and the block they came from always agree (Montra's RPC serves reads from several
// nodes, docs 2026-12-03 2505). `blockTag` defaults to the latest block.
async function readPool(rpc, poolInfo, { blockTag = 'latest' } = {}) {
  const block = await rpc.call('eth_getBlockByNumber', [tagOf(blockTag), false]);
  if (!block) throw new Error(`readPool: no block ${blockTag}`);
  const blockNumber = Number(BigInt(block.number));
  const [v] = await callView(rpc, { to: poolInfo.addresses.lens, iface: LENS, fn: 'poolView', args: [poolInfo.hook, poolInfo.poolId], blockTag: toQuantity(blockNumber) });
  const sqrtPriceX96 = BigInt(v.sqrtPriceX96);
  return {
    blockNumber,
    blockTime: Number(BigInt(block.timestamp)),
    sqrtPriceX96,
    tick: Number(v.tick),
    activeLiquidity: BigInt(v.activeLiquidity),
    totalFee: Number(v.totalFee),
    creatorFee: Number(v.creatorFee),
    buyFee: Number(v.buyFee),
    earlyBuyFeeUntil: Number(v.config.earlyBuyFeeUntil),
    mid: midFromSqrt(sqrtPriceX96, poolInfo),
    // Stage 3 (spec §A6 step 3; docs 1509-1564): the LP fee and stage, the LP line, the seed, what
    // makes a pool unusable for bands, and the block's base fee (a paper band post's gas). ethers
    // decodes int24 and uint24 as bigint: ticks, fees and the stage are whole Numbers here, as the
    // ladder and the self-cross guard (which reads any other lpFee as no price) need them.
    tickSpacing: Number(v.key.tickSpacing),
    poolLpFee: Number(v.poolLpFee),
    lpFee: Number(v.lpFee),
    stage: Number(v.config.stage),
    lpLineTick: Number(v.config.lpLineTick),
    lpLineHeldSeconds: Number(v.lpLineHeldSeconds),
    lpLineHoldSeconds: Number(v.lpLineHoldSeconds),
    seedLiquidity: BigInt(v.config.seedLiquidity),
    seedTickLower: Number(v.config.seedTickLower),
    seedTickUpper: Number(v.config.seedTickUpper),
    liquiditySealed: Boolean(v.config.liquiditySealed),
    liquidityPolicy: String(v.config.liquidityPolicy).toLowerCase(),
    baseFeePerGas: block.baseFeePerGas === undefined || block.baseFeePerGas === null ? null : BigInt(block.baseFeePerGas),
  };
}

// The wallet's quote, token and HYPE (raw). For a native quote, quoteRaw is the HYPE balance.
async function readBalances(rpc, poolInfo, address, { blockTag = 'latest' } = {}) {
  const tag = tagOf(blockTag);
  const calls = [{ to: poolInfo.token, iface: ERC20, fn: 'balanceOf', args: [address] }];
  if (!poolInfo.quoteIsNative) calls.push({ to: poolInfo.quote, iface: ERC20, fn: 'balanceOf', args: [address] });
  const [hype, out] = await Promise.all([rpc.call('eth_getBalance', [address, tag]), callMany(rpc, calls, { blockTag: tag })]);
  const hypeRaw = BigInt(hype);
  return { quoteRaw: poolInfo.quoteIsNative ? hypeRaw : BigInt(out[1][0]), tokenRaw: BigInt(out[0][0]), hypeRaw };
}

// LaunchRouter.quoteExactIn (docs 566-606) at a block: what a swap of `amountInRaw` delivers after
// every fee. 'buy' spends quote for token; 'sell' spends token for quote. Zero in is zero out.
async function quoteExactInAt(rpc, poolInfo, { side, amountInRaw, blockTag = 'latest' }) {
  if (side !== 'buy' && side !== 'sell') throw new Error(`quoteExactInAt: side must be buy or sell, got "${side}"`);
  const amountIn = BigInt(amountInRaw);
  if (amountIn === 0n) return 0n;
  const zeroForOne = side === 'buy' ? buyDirection(poolInfo.quoteIsCurrency0) : sellDirection(poolInfo.quoteIsCurrency0);
  return quoteExactIn(rpc, poolInfo.addresses.router, { key: poolInfo.key, zeroForOne, amountIn, blockTag: tagOf(blockTag) });
}

module.exports = { resolvePool, readPool, readBalances, quoteExactInAt, tagOf };
