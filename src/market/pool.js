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
    baseFeePerGas: block.baseFeePerGas == null ? null : BigInt(block.baseFeePerGas),
    sqrtPriceX96,
    tick: Number(v.tick),
    activeLiquidity: BigInt(v.activeLiquidity),
    totalFee: Number(v.totalFee),
    creatorFee: Number(v.creatorFee),
    buyFee: Number(v.buyFee),
    earlyBuyFeeUntil: Number(v.config.earlyBuyFeeUntil),
    // The active pool fee comes from slot0, not the LP fee set for this launch row.
    lpFeePips: Number(v.poolLpFee),
    lpStage: Number(v.config.stage),
    lpLineTick: Number(v.config.lpLineTick),
    liquiditySealed: v.config.liquiditySealed,
    liquidityPolicy: v.config.liquidityPolicy,
    coreProtocolFeeZeroForOne: Number(v.coreProtocolFeeZeroForOne),
    coreProtocolFeeOneForZero: Number(v.coreProtocolFeeOneForZero),
    // The seed position's liquidity and range, as poolView returns them at this block: Module A's
    // H2 (V2.0 9.3) reads the share of active liquidity outside providers can pull from them.
    seedLiquidity: BigInt(v.config.seedLiquidity),
    seedTickLower: Number(v.config.seedTickLower),
    seedTickUpper: Number(v.config.seedTickUpper),
    mid: midFromSqrt(sqrtPriceX96, poolInfo),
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
