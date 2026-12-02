'use strict';
// One Montra pool on a fake Elysium that takes sends, for the live-swap, funding, agent and check
// tests. Built on fakeChain (Task 2):
// - eth_call is answered by fakes of the registry, LaunchLens (tokenView, poolView,
//   creatorClaimable), LaunchRouter (quoteExactIn), the token, an ERC-20 quote, the hook, a
//   FeeSplitter, Permit2 and the V4 quoter;
// - a send that lands moves balances and gets the logs the real contract emits (Swap, FeeAccrued,
//   Swapped, CreatorFeesClaimed, Distributed, Collected, RewardsDistributed, Transfer), so code
//   reads amounts from receipts exactly as it does on chain;
// - a send that would revert is refused before it is taken, as Montra's RPC runs every send once
//   first (docs 2162);
// - eth_getLogs serves every log written, ours and other traders' (externalSwap);
// - blocks follow the clock, one a second.
// Nothing reaches the network.
const { AbiCoder, Interface, MaxUint256, ZeroAddress, decodeBytes32String, getAddress, keccak256, toQuantity, toUtf8Bytes } = require('ethers');
const { ALL_ERRORS, HOOK, HOLDERS, LENS, POOL_MANAGER, REGISTRY, ROUTER, SPLITTER, TOKEN } = require('../../src/montra/abi');
const { PERMIT2, QUOTER, UNIVERSAL_ROUTER } = require('../../src/montra/universal');
const { RpcError } = require('../../src/rpc/client');
const { loadConfig } = require('../../src/config');
const { tickAtSqrt } = require('../../src/market/v4math');
const { fakeChain } = require('./fakeChain');
const { liquidityForDepth } = require('./v4');

const coder = AbiCoder.defaultAbiCoder();
const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
// Hardhat's well-known test accounts 1 and 2: never funded anywhere real.
const TRADING_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const FEE_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';

const at = (a) => getAddress(a);
const W = {
  registry: at('0xf1e2fa75422f889e565f3142bdbf60b28dce2aa7'),
  factory: at('0x1000000000000000000000000000000000000f01'),
  lens: at('0x1000000000000000000000000000000000000f02'),
  router: at('0x1000000000000000000000000000000000000f03'),
  poolManager: at('0x1000000000000000000000000000000000000f04'),
  quoteRegistry: at('0x1000000000000000000000000000000000000f05'),
  universalRouter: at('0x1000000000000000000000000000000000000f06'),
  permit2: at('0x000000000022d473030f116ddee9f6b43ac78ba3'),
  quoter: at('0x1000000000000000000000000000000000000f07'),
  hook: at('0x1000000000000000000000000000000000000f08'),
  token: at('0x7e57000000000000000000000000000000007e57'), // sorts before the ERC-20 quote: token is currency0
  quote: at('0x9a07000000000000000000000000000000009a07'), // an ERC-20 quote that is itself a Montra token
  kntq: at('0xc0de00000000000000000000000000000000c0de'), // the ERC-20 quote's own quote
  splitter: at('0x5911000000000000000000000000000000005911'),
  owner: at('0x0e0e000000000000000000000000000000000e0e'),
  stranger: at('0x5e5e000000000000000000000000000000005e5e'),
};

// A Montra launch pool: dynamic-fee flag, tick spacing 200, Montra's hook. The pool id is v4's,
// keccak256(abi.encode(key)), the same id the token's poolId() returns.
function poolOf(token, quote) {
  const [c0, c1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
  const key = { currency0: at(c0), currency1: at(c1), fee: 0x800000, tickSpacing: 200, hooks: W.hook };
  const poolId = keccak256(coder.encode(['address', 'address', 'uint24', 'int24', 'address'], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
  return { key, poolId, quoteIsCurrency0: key.currency0 === at(quote) };
}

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

const revert = (name, args = []) => new RpcError({ code: 3, message: 'execution reverted', data: ALL_ERRORS.encodeErrorResult(name, args) });
const scope = () => new RpcError({ code: -32003, message: 'not a Montra transaction', data: { montra: 'scope' } });
const k = (...xs) => xs.map((x) => at(x)).join(':');
const num = (raw, dec) => Number(raw) / 10 ** dec;
const rawOf = (x, dec) => BigInt(Math.floor(Math.max(0, x) * 1e9)) * 10n ** BigInt(dec - 9);
const logOf = (address, iface, name, args) => ({ address, ...iface.encodeEventLog(name, args) });

// opts: { now, quote: 'native' | 'erc20', mid (quote per token), totalFeePips, buyFeePips,
//         depthQuote (a trade of this much quote would move the price 100%), tokenDecimals,
//         quoteDecimals, recipient (the hook's fee recipient), claimable, baseFee,
//         split: { recipients: [address], shares: [bps] }, routeOut(amountIn) (HYPE out of the gas route),
//         onSend(rec, state) (may throw a refusal or return { receipt: false }),
//         estimateGas(params) (eth_estimateGas: a hex string, or throw; left out, fakeChain answers 60000),
//         and the pool's LP and seed (stage 3, Plan ruling 27): tick (null: the tick of the world's own
//         price), stage, lpFee, poolLpFee (lpFee's by default), lpLineTick, liquiditySealed,
//         liquidityPolicy, seedLiquidity (default: the single range whose virtual quote reserve is
//         seedDepthQuote, else depthQuote, at the starting price), seedTicks ([lower, upper]) }
function liveWorld(opts = {}) {
  const now = opts.now || (() => 1_800_000_000_000);
  const native = (opts.quote || 'native') === 'native';
  const quoteAddr = native ? ZeroAddress : W.quote;
  const pool = poolOf(W.token, quoteAddr);
  const quotePool = poolOf(W.quote, W.kntq);
  const dt = opts.tokenDecimals ?? 18;
  const dq = opts.quoteDecimals ?? 18;
  const baseFee = opts.baseFee ?? 500_000_000n;
  const s = {
    mid: opts.mid ?? 0.001,
    totalFee: opts.totalFeePips ?? 2000,
    buyFee: opts.buyFeePips ?? opts.totalFeePips ?? 2000,
    creatorFee: 1000,
    earlyBuyFeeUntil: 0,
    depthQuote: opts.depthQuote ?? 1e6,
    tick: opts.tick ?? null, // null: the tick of the world's own price (it used to be a fixed -69,000 that did not match it)
    stage: opts.stage ?? 0,
    lpFee: opts.lpFee ?? 0,
    poolLpFee: opts.poolLpFee ?? opts.lpFee ?? 0,
    lpLineTick: opts.lpLineTick ?? 0,
    liquiditySealed: Boolean(opts.liquiditySealed),
    liquidityPolicy: opts.liquidityPolicy ?? ZeroAddress,
    seedLiquidity: null, // set once the pool's price is known, below
    seedTicks: null,
    activeLiquidity: 10n ** 24n,
    recipient: opts.recipient ? at(opts.recipient) : null,
    claimable: opts.claimable ?? 0n,
    split: { recipients: (opts.split && opts.split.recipients || []).map(at), shares: (opts.split && opts.split.shares) || [] },
    owed: new Map(), // address -> bigint, the splitter's owed
    balances: new Map(), // k(token, owner) -> bigint
    allowances: new Map(), // k(token, owner, spender) -> bigint
    permit2: new Map(), // k(owner, token, spender) -> { amount, expiration }
    hype: new Map(), // address -> bigint
    routeOut: opts.routeOut || ((amountIn) => amountIn / 100n),
    logs: [], // every log written, with its block, tx hash and log index
    external: new Map(), // tx hash -> the transaction of another trader's swap
    sends: new Map(), // our tx hash -> { blockNumber, logs, reverted, pending }
    next: null, // one-shot: { revert: true } | { hold: true } | { refuse: RpcError }
    extCount: 0,
    logIndex: new Map(), // block -> next log index
  };

  // Blocks follow the clock: one a second from the world's start.
  const t0 = Math.floor(now() / 1000);
  const BASE = 0x1000;
  const head = () => BASE + Math.max(0, Math.floor(now() / 1000) - t0);
  const blockHash = (n) => keccak256(toUtf8Bytes(`block:${n}`));
  const blockOf = (n) => ({ number: toQuantity(n), timestamp: toQuantity(t0 + (n - BASE)), baseFeePerGas: toQuantity(baseFee), hash: blockHash(n), transactions: [] });

  const bal = (token, owner) => s.balances.get(k(token, owner)) || 0n;
  const hypeOf = (owner) => s.hype.get(at(owner)) || 0n;
  const quoteBal = (owner) => (native ? hypeOf(owner) : bal(W.quote, owner));
  const credit = (token, owner, amount) => {
    if (token === ZeroAddress) s.hype.set(at(owner), hypeOf(owner) + amount);
    else s.balances.set(k(token, owner), bal(token, owner) + amount);
  };
  const debit = (token, owner, amount) => {
    const have = token === ZeroAddress ? hypeOf(owner) : bal(token, owner);
    if (have < amount) {
      if (token === ZeroAddress) throw new RpcError({ code: -32000, message: 'too little HYPE', data: { montra: 'funds', balance: have.toString() } });
      throw revert('ERC20InsufficientBalance', [owner, have, amount]);
    }
    if (token === ZeroAddress) s.hype.set(at(owner), have - amount);
    else s.balances.set(k(token, owner), have - amount);
  };

  // Price model: a constant mid, the pool's fee, and a linear price impact against depthQuote.
  function sqrtOf(p) {
    const ratio = p.quoteIsCurrency0 ? (1 / s.mid) * 10 ** (dt - dq) : s.mid * 10 ** (dq - dt); // currency1 per currency0
    return BigInt(Math.round(Math.sqrt(ratio) * 2 ** 48)) * (1n << 48n);
  }
  const tickOf = (p) => (s.tick === null ? tickAtSqrt(sqrtOf(p)) : s.tick);
  const tickNow = () => tickOf(pool);
  // The seed (facts §1.7): by default the single range whose virtual quote reserve is the world's
  // depth (seedDepthQuote, else depthQuote) at its starting price; HYPE-row ticks by orientation.
  s.seedLiquidity = opts.seedLiquidity ?? liquidityForDepth({ sqrtPriceX96: sqrtOf(pool), depthQuote: opts.seedDepthQuote ?? s.depthQuote, quoteDecimals: dq, quoteIsCurrency0: pool.quoteIsCurrency0 });
  s.seedTicks = opts.seedTicks ?? (pool.quoteIsCurrency0 ? [-887200, 169800] : [-169800, 887200]);
  function outFor(side, amountIn) {
    const f = 1 - s.totalFee / 1e6;
    if (side === 'buy') {
      const q = num(amountIn, dq);
      return rawOf((q / s.mid) * f * Math.max(0, 1 - q / s.depthQuote), dt);
    }
    const qv = num(amountIn, dt) * s.mid;
    return rawOf(qv * f * Math.max(0, 1 - qv / s.depthQuote), dq);
  }
  function feeFor(side, amountIn) {
    if (side === 'buy') return (amountIn * BigInt(s.totalFee)) / 1_000_000n;
    const qv = num(amountIn, dt) * s.mid;
    return rawOf(qv * Math.max(0, 1 - qv / s.depthQuote) * (s.totalFee / 1e6), dq);
  }
  const sideOf = (zeroForOne) => (Boolean(zeroForOne) === pool.quoteIsCurrency0 ? 'buy' : 'sell');

  function viewOf(p) {
    const out = LENS.getFunction('poolView').outputs[0];
    const v = fill(out);
    const set = (type, vals, name, val) => {
      const i = type.components.findIndex((c) => c.name === name);
      if (i < 0) throw new Error(`poolView has no field ${name}`);
      vals[i] = val;
    };
    const cfgType = out.components.find((c) => c.name === 'config');
    const cfg = fill(cfgType);
    set(cfgType, cfg, 'exists', true);
    set(cfgType, cfg, 'seeded', true);
    set(cfgType, cfg, 'quoteIsCurrency0', p.quoteIsCurrency0);
    set(cfgType, cfg, 'totalFeePips', BigInt(s.totalFee));
    set(cfgType, cfg, 'earlyBuyFeeUntil', BigInt(s.earlyBuyFeeUntil));
    set(cfgType, cfg, 'recipient', s.recipient || ZeroAddress);
    set(cfgType, cfg, 'stage', BigInt(s.stage));
    set(cfgType, cfg, 'lpLineTick', BigInt(s.lpLineTick));
    set(cfgType, cfg, 'lpFeePips', BigInt(s.lpFee));
    set(cfgType, cfg, 'seedLiquidity', s.seedLiquidity);
    set(cfgType, cfg, 'seedTickLower', BigInt(s.seedTicks[0]));
    set(cfgType, cfg, 'seedTickUpper', BigInt(s.seedTicks[1]));
    set(cfgType, cfg, 'liquiditySealed', s.liquiditySealed);
    set(cfgType, cfg, 'liquidityPolicy', s.liquidityPolicy);
    set(out, v, 'key', [p.key.currency0, p.key.currency1, p.key.fee, p.key.tickSpacing, p.key.hooks]);
    set(out, v, 'config', cfg);
    set(out, v, 'sqrtPriceX96', sqrtOf(p));
    set(out, v, 'tick', BigInt(tickOf(p)));
    set(out, v, 'activeLiquidity', s.activeLiquidity);
    set(out, v, 'totalFee', BigInt(s.totalFee));
    set(out, v, 'creatorFee', BigInt(s.creatorFee));
    set(out, v, 'buyFee', BigInt(s.buyFee));
    set(out, v, 'effectiveTotalFee', BigInt(s.totalFee));
    set(out, v, 'buyEffectiveTotalFee', BigInt(s.buyFee));
    set(out, v, 'poolLpFee', BigInt(s.poolLpFee));
    set(out, v, 'lpFee', BigInt(s.lpFee));
    set(out, v, 'lpLineHoldSeconds', 600n);
    return [v];
  }

  // The logs one swap writes, in Montra's order (docs 1445): a buy names the quote, so the hook takes
  // its fee in beforeSwap and FeeAccrued comes first; a sell's fee comes out of the quote after.
  // Swap's amounts are the pool manager's: what the pool itself swapped.
  function swapLogs({ side, amountIn, amountOut, fee, zeroForOne, sender, recipient }) {
    const quoteDelta = side === 'buy' ? -(amountIn - fee) : amountOut + fee;
    const tokenDelta = side === 'buy' ? amountOut : -amountIn;
    const [a0, a1] = pool.quoteIsCurrency0 ? [quoteDelta, tokenDelta] : [tokenDelta, quoteDelta];
    const feeLog = logOf(W.hook, HOOK, 'FeeAccrued', [pool.poolId, zeroForOne, -amountIn, fee, fee / 4n]);
    const swapLog = logOf(W.poolManager, POOL_MANAGER, 'Swap', [pool.poolId, W.router, a0, a1, sqrtOf(pool), s.activeLiquidity, tickNow(), s.lpFee]);
    const swapped = logOf(W.router, ROUTER, 'Swapped', [pool.poolId, sender, recipient, zeroForOne, amountIn, amountOut]);
    return side === 'buy' ? [feeLog, swapLog, swapped] : [swapLog, feeLog, swapped];
  }

  function record(hash, logs, n) {
    const out = logs.map((l) => {
      const i = s.logIndex.get(n) || 0;
      s.logIndex.set(n, i + 1);
      return { ...l, blockNumber: toQuantity(n), blockHash: blockHash(n), transactionHash: hash, transactionIndex: '0x0', logIndex: toQuantity(i), removed: false };
    });
    s.logs.push(...out);
    return out;
  }

  // What each send does, and the logs it emits. A send that would revert throws before anything moves.
  function routerSwap(from, data, value) {
    const sw = ROUTER.decodeFunctionData('swapExactIn', data)[0];
    const side = sideOf(sw.zeroForOne);
    const amountIn = BigInt(sw.amountIn);
    const nativeIn = side === 'buy' && native;
    const tokenIn = side === 'buy' ? quoteAddr : W.token;
    if (nativeIn && value !== amountIn) throw revert('IncorrectValue');
    if (!nativeIn) {
      const allowance = s.allowances.get(k(tokenIn, from, W.router)) || 0n;
      if (allowance < amountIn) throw revert('ERC20InsufficientAllowance', [W.router, allowance, amountIn]);
    }
    const amountOut = outFor(side, amountIn);
    if (amountOut < BigInt(sw.minAmountOut)) throw revert('TooLittleReceived', [amountOut, BigInt(sw.minAmountOut)]);
    debit(tokenIn, from, amountIn);
    if (!nativeIn) {
      const allowance = s.allowances.get(k(tokenIn, from, W.router));
      if (allowance !== MaxUint256) s.allowances.set(k(tokenIn, from, W.router), allowance - amountIn);
    }
    credit(side === 'buy' ? W.token : quoteAddr, sw.recipient, amountOut);
    return swapLogs({ side, amountIn, amountOut, fee: feeFor(side, amountIn), zeroForOne: Boolean(sw.zeroForOne), sender: from, recipient: sw.recipient });
  }

  function hookCall(from, data) {
    const p = HOOK.parseTransaction({ data });
    if (p.name !== 'claim') throw revert('NotRecipient');
    if (!s.recipient || at(from) !== s.recipient) throw revert('NotRecipient');
    const amount = s.claimable;
    s.claimable = 0n;
    credit(quoteAddr, p.args[1], amount);
    const logs = [logOf(W.hook, HOOK, 'CreatorFeesClaimed', [p.args[0], p.args[1], amount])];
    if (!native) logs.push(logOf(W.quote, TRANSFER, 'Transfer', [W.hook, p.args[1], amount]));
    return logs;
  }

  function splitterCall(from, data) {
    const p = SPLITTER.parseTransaction({ data });
    if (p.name === 'distribute') {
      if (s.recipient !== W.splitter) return [logOf(W.splitter, SPLITTER, 'Distributed', [0n])];
      const amount = s.claimable;
      s.claimable = 0n;
      s.split.recipients.forEach((r, i) => s.owed.set(r, (s.owed.get(r) || 0n) + (amount * BigInt(s.split.shares[i])) / 10000n));
      return [logOf(W.hook, HOOK, 'CreatorFeesClaimed', [pool.poolId, W.splitter, amount]), logOf(W.splitter, SPLITTER, 'Distributed', [amount])];
    }
    if (p.name === 'collect') {
      const owed = s.owed.get(at(from)) || 0n;
      if (owed === 0n) throw revert('NothingOwed');
      const asked = BigInt(p.args[1]);
      const amount = asked === 0n ? owed : asked;
      if (amount > owed) throw revert('AmountNotOwed', [asked, owed]);
      s.owed.set(at(from), owed - amount);
      credit(quoteAddr, p.args[0], amount);
      return [logOf(W.splitter, SPLITTER, 'Collected', [from, p.args[0], amount])];
    }
    throw revert('NotRecipient');
  }

  function tokenCall(token, from, data) {
    const p = TOKEN.parseTransaction({ data });
    if (p.name === 'approve') {
      s.allowances.set(k(token, from, p.args[0]), BigInt(p.args[1]));
      return [];
    }
    if (p.name === 'transfer') {
      debit(token, from, BigInt(p.args[1]));
      credit(token, p.args[0], BigInt(p.args[1]));
      return [logOf(token, TRANSFER, 'Transfer', [from, p.args[0], p.args[1]])];
    }
    if (p.name === 'distribute' && token === W.token) {
      const slot = [HOLDERS, W.token].map(at).find((a) => s.owed.has(a));
      const received = slot ? s.owed.get(slot) : 0n;
      if (slot) s.owed.set(slot, 0n);
      return [logOf(W.token, TOKEN, 'RewardsDistributed', [received, received, BigInt(Math.floor(now() / 1000) + 3600)])];
    }
    throw scope();
  }

  function effects(rec) {
    const to = at(rec.tx.to);
    const data = rec.tx.data || '0x';
    const from = rec.from;
    const value = BigInt(rec.tx.value || 0n);
    if (data === '0x') {
      debit(ZeroAddress, from, value);
      credit(ZeroAddress, to, value);
      return [];
    }
    if (to === W.router) return routerSwap(from, data, value);
    if (to === W.hook) return hookCall(from, data);
    if (to === W.splitter) return splitterCall(from, data);
    if (to === W.token || (!native && to === W.quote)) return tokenCall(to, from, data);
    if (to === W.permit2) {
      const p = PERMIT2.parseTransaction({ data });
      s.permit2.set(k(from, p.args[0], p.args[1]), { amount: BigInt(p.args[2]), expiration: BigInt(p.args[3]) });
      return [];
    }
    if (to === W.universalRouter) {
      const p = UNIVERSAL_ROUTER.parseTransaction({ data });
      const [, params] = coder.decode(['bytes', 'bytes[]'], p.args[1][0]);
      const [currencyIn, amountIn] = coder.decode(['address', 'uint256'], params[1]);
      debit(at(currencyIn), from, amountIn); // SETTLE_ALL pulls the input; the HYPE out logs nothing
      credit(ZeroAddress, from, s.routeOut(BigInt(amountIn)));
      return [];
    }
    throw scope();
  }

  const names = {
    factory: W.factory, lens: W.lens, router: W.router, poolManager: W.poolManager, quoteRegistry: W.quoteRegistry,
    universalRouter: W.universalRouter, permit2: W.permit2, quoter: W.quoter,
  };
  const erc20Fakes = (token, symbol, decimals, poolId) => ({
    poolId: () => [poolId],
    hook: () => [W.hook],
    symbol: () => [symbol],
    name: () => [symbol],
    decimals: () => [BigInt(decimals)],
    balanceOf: ([o]) => [bal(token, o)],
    allowance: ([o, sp]) => [s.allowances.get(k(token, o, sp)) || 0n],
  });
  const contracts = {
    [W.registry]: { iface: REGISTRY, fns: {
      get: ([name]) => [names[decodeBytes32String(name)] || ZeroAddress],
      hooks: () => [[W.hook]],
      isKnownHook: ([h]) => [at(h) === W.hook],
    } },
    [W.lens]: { iface: LENS, fns: {
      tokenView: ([t]) => {
        if (at(t) === W.token) return viewOf(pool);
        if (!native && at(t) === W.quote) return viewOf(quotePool);
        throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' });
      },
      poolView: ([h, id]) => {
        if (at(h) !== W.hook || String(id).toLowerCase() !== pool.poolId) throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' });
        return viewOf(pool);
      },
      creatorClaimable: () => [s.claimable],
    } },
    [W.router]: { iface: ROUTER, fns: { quoteExactIn: ([, zeroForOne, amountIn]) => [outFor(sideOf(zeroForOne), BigInt(amountIn))] } },
    [W.token]: { iface: TOKEN, fns: {
      ...erc20Fakes(W.token, 'TKN', dt, pool.poolId),
      distribute: () => [[HOLDERS, W.token].map(at).reduce((t, a) => t + (s.owed.get(a) || 0n), 0n)],
    } },
    [W.hook]: { iface: HOOK, fns: {
      recipientOf: () => [s.recipient || ZeroAddress],
      claim: (args, tx) => {
        if (!tx.from || !s.recipient || at(tx.from) !== s.recipient) throw revert('NotRecipient');
        return [s.claimable];
      },
    } },
    [W.splitter]: { iface: SPLITTER, fns: {
      recipients: () => [s.split.recipients],
      shares: () => [s.split.shares.map(BigInt)],
      owed: ([a]) => [s.owed.get(at(a)) || 0n],
      HOLDERS: () => [HOLDERS],
      poolId: () => [pool.poolId],
      distribute: () => [s.recipient === W.splitter ? s.claimable : 0n],
    } },
    [W.permit2]: { iface: PERMIT2, fns: {
      allowance: ([u, t, sp]) => { const v = s.permit2.get(k(u, t, sp)) || { amount: 0n, expiration: 0n }; return [v.amount, v.expiration, 0n]; },
    } },
    [W.quoter]: { iface: QUOTER, fns: { quoteExactInput: ([params]) => [s.routeOut(BigInt(params.exactAmount)), 100000n] } },
  };
  if (!native) contracts[W.quote] = { iface: TOKEN, fns: erc20Fakes(W.quote, 'MONTRA', dq, quotePool.poolId) };

  const chain = fakeChain({
    now,
    baseFee,
    contracts,
    onSend: (rec) => {
      const next = s.next;
      s.next = null;
      if (next && next.refuse) throw next.refuse;
      const user = opts.onSend ? opts.onSend(rec, s) : null;
      if (next && next.revert) {
        s.sends.set(rec.hash, { blockNumber: head(), logs: [], reverted: true });
        return user;
      }
      const logs = effects(rec);
      if ((next && next.hold) || (user && user.receipt === false)) {
        s.sends.set(rec.hash, { blockNumber: null, logs, reverted: false, pending: true });
        return { receipt: false };
      }
      s.sends.set(rec.hash, { blockNumber: head(), logs: record(rec.hash, logs, head()), reverted: false });
      return user;
    },
    extra: {
      eth_blockNumber: () => toQuantity(head()),
      eth_getBlockByNumber: ([tag]) => {
        const n = tag === undefined || tag === 'latest' || tag === 'pending' ? head() : Number(BigInt(tag));
        return n > head() ? null : blockOf(n);
      },
      eth_getBalance: ([a]) => toQuantity(hypeOf(a)),
      eth_getTransactionReceipt: ([h]) => {
        const r = chain.receipts.get(h);
        if (!r) return null;
        const m = s.sends.get(h) || { blockNumber: head(), logs: [], reverted: false };
        return { ...r, status: m.reverted ? '0x0' : '0x1', blockNumber: toQuantity(m.blockNumber ?? head()), logs: m.reverted ? [] : m.logs, gasUsed: toQuantity(60_000n), effectiveGasPrice: toQuantity(baseFee) };
      },
      eth_getLogs: ([f = {}]) => {
        const tagNum = (t) => (t === undefined || t === 'latest' ? head() : t === 'earliest' ? 0 : Number(BigInt(t)));
        const from = tagNum(f.fromBlock);
        const to = tagNum(f.toBlock);
        const addrs = f.address === undefined || f.address === null ? null : [].concat(f.address).map(at);
        const topics = f.topics || [];
        return s.logs.filter((l) => {
          const n = Number(BigInt(l.blockNumber));
          if (n < from || n > to) return false;
          if (addrs && !addrs.includes(at(l.address))) return false;
          return topics.every((t, i) => t === null || t === undefined || [].concat(t).map((x) => x.toLowerCase()).includes(String(l.topics[i] || '').toLowerCase()));
        });
      },
      ...(opts.estimateGas ? { eth_estimateGas: opts.estimateGas } : {}),
    },
  });
  // Another trader's swap is a transaction fakeChain never saw: answer it here first. Our own send,
  // once mined, is in the block its receipt and logs name (as a node answers).
  const byHash = chain.handlers.eth_getTransactionByHash;
  chain.handlers.eth_getTransactionByHash = ([h]) => {
    if (s.external.has(h)) return s.external.get(h);
    const tx = byHash([h]);
    const m = s.sends.get(h);
    return tx && tx.blockNumber && m && !m.pending && m.blockNumber !== null ? { ...tx, blockNumber: toQuantity(m.blockNumber) } : tx;
  };

  return {
    ...chain,
    state: s,
    pool,
    quotePool,
    native,
    quoteAddr,
    head,
    timeOf: (n) => t0 + (n - BASE),
    // The pool's tick as poolView and the Swap logs give it: the `tick` option, else its price's.
    tick: () => tickNow(),
    setMid: (m) => { s.mid = m; },
    setLp: ({ stage, lpFee, poolLpFee }) => {
      if (stage !== undefined) s.stage = stage;
      if (lpFee !== undefined) { s.lpFee = lpFee; s.poolLpFee = poolLpFee ?? lpFee; }
    },
    setHype: (owner, v) => s.hype.set(at(owner), v),
    setBalance: (token, owner, v) => s.balances.set(k(token, owner), v),
    setQuote: (owner, v) => (native ? s.hype.set(at(owner), v) : s.balances.set(k(W.quote, owner), v)),
    balanceOf: (token, owner) => (token === ZeroAddress ? hypeOf(owner) : bal(token, owner)),
    quoteOf: quoteBal,
    allowanceOf: (token, owner, spender) => s.allowances.get(k(token, owner, spender)) || 0n,
    outFor,
    feeFor,
    // The poolInfo resolvePool (Task 4) returns for this world, for tests that need no RPC to build it.
    poolInfo: () => ({
      token: W.token, hook: W.hook, poolId: pool.poolId, key: pool.key, quote: quoteAddr, quoteIsNative: native,
      quoteIsCurrency0: pool.quoteIsCurrency0, tokenDecimals: dt, quoteDecimals: dq, quoteSymbol: native ? 'HYPE' : 'MONTRA', tokenSymbol: 'TKN',
      addresses: { lens: W.lens, router: W.router, poolManager: W.poolManager, quoter: W.quoter, universalRouter: W.universalRouter, permit2: W.permit2, factory: W.factory },
    }),
    // A held send lands now, with the logs it would have had.
    land(hash) {
      chain.land(hash);
      const m = s.sends.get(hash);
      if (m && m.pending) s.sends.set(hash, { blockNumber: head(), logs: record(hash, m.logs, head()), reverted: false });
    },
    // Another trader's swap of `quote` quote units (a sell spends its worth of token at mid).
    externalSwap({ trader, side, quote }) {
      const n = head();
      const hash = keccak256(toUtf8Bytes(`external:${(s.extCount += 1)}`));
      const amountIn = side === 'buy' ? rawOf(quote, dq) : rawOf(quote / s.mid, dt);
      const amountOut = outFor(side, amountIn);
      const zeroForOne = side === 'buy' ? pool.quoteIsCurrency0 : !pool.quoteIsCurrency0;
      record(hash, swapLogs({ side, amountIn, amountOut, fee: feeFor(side, amountIn), zeroForOne, sender: trader, recipient: trader }), n);
      s.external.set(hash, { hash, from: at(trader), to: W.router, nonce: '0x0', blockNumber: toQuantity(n) });
      return hash;
    },
  };
}

// A full ELYMM config from the real loadConfig (Task 1) for this world's token, with send lanes
// that never wait. `env` overrides any variable. The result is frozen, as in production.
function liveConfig(env = {}) {
  return loadConfig({
    MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: W.token, PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1',
    MONTRA_RPC_URL: 'http://montra.invalid', REGISTRY: W.registry,
    // Plan ruling 3: stage 1/2 agent tests run with an empty band book; band tests pass '40'.
    BANDS_MAX_PCT: '0',
    SEND_PER_MIN: '1000', SEND_GAP_MS: '0', APPROVALS_PER_MIN: '1000', TRANSFERS_PER_MIN: '1000', RECEIPT_POLL_MS: '1', RECEIPT_TIMEOUT_MS: '5000',
    ...env,
  });
}

// A log that writes nothing, with every line kept for assertions.
function quietLog() {
  const lines = [];
  const at2 = (level) => (message, data) => lines.push({ level, message, data });
  return { lines, debug: at2('debug'), info: at2('info'), warn: at2('warn'), error: at2('error') };
}

module.exports = { W, TRADING_KEY, FEE_KEY, TRANSFER, liveWorld, liveConfig, quietLog, poolOf };
