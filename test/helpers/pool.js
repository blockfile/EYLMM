'use strict';
// A Montra pool on a fake Elysium, for the market-read tests: the registry, the lens (tokenView,
// poolView), the token (poolId, symbol, decimals, balanceOf), an ERC-20 quote, the router's
// quoteExactIn, balances and blocks. eth_call only: nothing here can send. Change `world.state`
// to move the pool; `extra` adds or replaces RPC handlers (eth_getLogs, …).
const { ZeroAddress, decodeBytes32String, getAddress, toQuantity } = require('ethers');
const { ERC20, LENS, REGISTRY, ROUTER, TOKEN } = require('../../src/montra/abi');
const { RpcError } = require('../../src/rpc/client');
const { fakeRpc } = require('./fakeRpc');
const { ethCallHandler } = require('./ethCall');
const { A } = require('./montra');

const POOL_ID = '0x' + 'ab'.repeat(32);
const TOKEN_ADDR = A.moontra; // 0x7a11…: sorts after MONTRA (0x063f…) and before KNTQ (0xe45a…)
const BLOCK0 = 0x1000;
const TIME0 = 1_800_000_000;
const timeOf = (n) => TIME0 + (n - BLOCK0); // one block a second

function fill(p) {
  if (p.baseType === 'tuple') return p.components.map(fill);
  if (p.baseType === 'array') return [];
  if (p.baseType === 'bool') return false;
  if (p.baseType === 'address') return ZeroAddress;
  if (p.baseType === 'string') return '';
  if (p.type === 'bytes') return '0x';
  if (/^bytes\d+$/.test(p.type)) return '0x' + '00'.repeat(Number(p.type.slice(5)));
  return 0n;
}

// The PoolView struct (docs 1509-1535) with the fields ELYMM reads set from `s`.
function poolViewOf(s) {
  const out = LENS.getFunction('poolView').outputs[0];
  const v = fill(out);
  const at = (name) => {
    const i = out.components.findIndex((c) => c.name === name);
    if (i === -1) throw new Error(`no field ${name} in poolView`);
    return i;
  };
  v[at('key')] = [s.key.currency0, s.key.currency1, s.key.fee, s.key.tickSpacing, s.key.hooks];
  const cfgType = out.components[at('config')];
  const cfg = fill(cfgType);
  const ci = (name) => {
    const i = cfgType.components.findIndex((c) => c.name === name);
    if (i === -1) throw new Error(`no field ${name} in poolView config`);
    return i;
  };
  cfg[ci('exists')] = true;
  cfg[ci('quoteIsCurrency0')] = s.quoteIsCurrency0;
  cfg[ci('earlyBuyFeeUntil')] = BigInt(s.earlyBuyFeeUntil);
  cfg[ci('stage')] = BigInt(s.stage ?? 0);
  cfg[ci('lpLineTick')] = BigInt(s.lpLineTick ?? 0);
  cfg[ci('lpFeePips')] = BigInt(s.lpFee ?? 0);
  cfg[ci('seedLiquidity')] = s.seedLiquidity ?? 0n;
  cfg[ci('seedTickLower')] = BigInt(s.seedTickLower ?? 0);
  cfg[ci('seedTickUpper')] = BigInt(s.seedTickUpper ?? 0);
  cfg[ci('liquiditySealed')] = Boolean(s.liquiditySealed);
  cfg[ci('liquidityPolicy')] = s.liquidityPolicy ?? ZeroAddress;
  v[at('config')] = cfg;
  v[at('sqrtPriceX96')] = s.sqrtPriceX96;
  v[at('tick')] = BigInt(s.tick);
  v[at('activeLiquidity')] = s.activeLiquidity;
  v[at('totalFee')] = BigInt(s.totalFee);
  v[at('creatorFee')] = BigInt(s.creatorFee);
  v[at('buyFee')] = BigInt(s.buyFee);
  v[at('poolLpFee')] = BigInt(s.poolLpFee ?? 0);
  v[at('lpFee')] = BigInt(s.lpFee ?? 0);
  v[at('lpLineHeldSeconds')] = BigInt(s.lpLineHeldSeconds ?? 0);
  v[at('lpLineHoldSeconds')] = BigInt(s.lpLineHoldSeconds ?? 0);
  return [v];
}

// opts: { quote (address; ZeroAddress = native HYPE), tokenDecimals, quoteDecimals, tokenSymbol,
//         quoteSymbol, sqrtPriceX96, tick, activeLiquidity, totalFee, creatorFee, buyFee,
//         earlyBuyFeeUntil, latest (block number), knownHook, balances ({ [token|quote]: { [owner]: bigint } }),
//         hype ({ [owner]: bigint }), quoteOut ((zeroForOne, amountIn) => bigint, may throw), extra,
//         and stage 3's LP and seed fields: stage, lpFee, poolLpFee, lpLineTick, lpLineHeldSeconds,
//         lpLineHoldSeconds, seedLiquidity (bigint), seedTickLower, seedTickUpper, liquiditySealed,
//         liquidityPolicy (address) }
function poolWorld(opts = {}) {
  const quote = getAddress(opts.quote ?? A.montra);
  const quoteIsCurrency0 = BigInt(quote) < BigInt(TOKEN_ADDR);
  const [c0, c1] = quoteIsCurrency0 ? [quote, TOKEN_ADDR] : [TOKEN_ADDR, quote];
  const state = {
    key: { currency0: c0, currency1: c1, fee: 0x800000, tickSpacing: 200, hooks: A.hook },
    quoteIsCurrency0,
    sqrtPriceX96: opts.sqrtPriceX96 ?? 2n ** 96n,
    tick: opts.tick ?? 0,
    activeLiquidity: opts.activeLiquidity ?? 10n ** 24n,
    totalFee: opts.totalFee ?? 10_000,
    creatorFee: opts.creatorFee ?? 7_000,
    buyFee: opts.buyFee ?? opts.totalFee ?? 10_000,
    earlyBuyFeeUntil: opts.earlyBuyFeeUntil ?? 0,
    latest: opts.latest ?? BLOCK0,
    stage: opts.stage ?? 0,
    lpFee: opts.lpFee ?? 0,
    poolLpFee: opts.poolLpFee ?? 0,
    lpLineTick: opts.lpLineTick ?? 0,
    lpLineHeldSeconds: opts.lpLineHeldSeconds ?? 0,
    lpLineHoldSeconds: opts.lpLineHoldSeconds ?? 0,
    seedLiquidity: opts.seedLiquidity ?? 0n,
    seedTickLower: opts.seedTickLower ?? 0,
    seedTickUpper: opts.seedTickUpper ?? 0,
    liquiditySealed: Boolean(opts.liquiditySealed),
    liquidityPolicy: opts.liquidityPolicy ?? ZeroAddress,
    quoteOut: opts.quoteOut || ((zeroForOne, amountIn) => amountIn * 99n / 100n),
  };
  const book = {
    factory: A.factory, lens: A.lens, router: A.router, poolManager: A.poolManager, quoteRegistry: A.quoteRegistry,
    universalRouter: A.universalRouter, permit2: A.permit2, quoter: A.quoter,
  };
  const knownHook = getAddress(opts.knownHook ?? A.hook);
  const balances = opts.balances || {};
  const balanceOf = (token) => ([owner]) => [BigInt(((balances[token] || {})[getAddress(owner)]) ?? 0n)];
  const contracts = {
    [A.registry]: { iface: REGISTRY, fns: {
      get: ([name]) => [book[decodeBytes32String(name)] || ZeroAddress],
      hooks: () => [[knownHook]],
      isKnownHook: ([h]) => [getAddress(h) === knownHook],
    } },
    [A.lens]: { iface: LENS, fns: {
      tokenView: ([t]) => {
        if (getAddress(t) !== TOKEN_ADDR) throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' });
        return poolViewOf(state);
      },
      poolView: ([hook, id]) => {
        if (getAddress(hook) !== A.hook || id !== POOL_ID) throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' });
        return poolViewOf(state);
      },
    } },
    [TOKEN_ADDR]: { iface: TOKEN, fns: {
      poolId: () => [POOL_ID],
      symbol: () => [opts.tokenSymbol ?? 'MOONTRA'],
      decimals: () => [BigInt(opts.tokenDecimals ?? 18)],
      balanceOf: balanceOf(TOKEN_ADDR),
    } },
    [A.router]: { iface: ROUTER, fns: { quoteExactIn: ([, zeroForOne, amountIn]) => [state.quoteOut(Boolean(zeroForOne), BigInt(amountIn))] } },
  };
  if (quote !== ZeroAddress) {
    contracts[quote] = { iface: ERC20, fns: {
      symbol: () => [opts.quoteSymbol ?? 'MONTRA'],
      decimals: () => [BigInt(opts.quoteDecimals ?? 18)],
      balanceOf: balanceOf(quote),
    } };
  }
  const hype = opts.hype || {};
  const blockAt = (tag) => {
    const n = tag === 'latest' ? state.latest : Number(BigInt(tag));
    if (n > state.latest) return null;
    return { number: toQuantity(n), timestamp: toQuantity(timeOf(n)), baseFeePerGas: toQuantity(500_000_000n) };
  };
  const rpc = fakeRpc({
    eth_call: ethCallHandler(contracts),
    eth_getBlockByNumber: ([tag]) => blockAt(tag),
    eth_getBalance: ([owner]) => toQuantity(BigInt(hype[getAddress(owner)] ?? 0n)),
    ...(opts.extra || {}),
  });
  return { rpc, state, poolId: POOL_ID, token: TOKEN_ADDR, quote, timeOf };
}

module.exports = { poolWorld, poolViewOf, POOL_ID, TOKEN_ADDR, BLOCK0, TIME0, timeOf };
