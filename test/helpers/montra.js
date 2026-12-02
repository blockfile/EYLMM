'use strict';
// A fake Montra on a fake Elysium, for tests that run the real sender. Built on fakeChain
// (copied from montra-launcher): every contract the bot reads is faked through eth_call, and
// each send that lands gets the logs the real contract would emit, so the legs read their
// amounts from receipts exactly as they do on chain. Nothing reaches the network.
const { AbiCoder, Interface, Wallet, ZeroAddress, decodeBytes32String, getAddress, toQuantity } = require('ethers');
const { ALL_ERRORS, HOOK, LENS, QUOTE_REGISTRY, REGISTRY, ROUTER, TOKEN } = require('../../src/montra/abi');
const { PERMIT2, QUOTER, UNIVERSAL_ROUTER } = require('../../src/montra/universal');
const { RpcError } = require('../../src/rpc/client');
const { createSendContext } = require('../../src/send/context');
const { loadConfig } = require('../../src/config');
const { fakeChain } = require('./fakeChain');
const { fakeClock } = require('./clock');

const coder = AbiCoder.defaultAbiCoder();
const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

const A = {
  registry: getAddress('0xf1e2fa75422f889e565f3142bdbf60b28dce2aa7'),
  factory: getAddress('0x38d3ef3a06d18fa3286fb5deafe611be725fcd15'),
  lens: getAddress('0xb4c202910c40c3a83f6c55683460790aaec487d4'),
  router: getAddress('0xc6e9a8e1a99023b67067b8a3605403b8d7b3a157'),
  poolManager: getAddress('0xe2e105d3f7209a9da11f83ccf3e7398a753823f1'),
  quoteRegistry: getAddress('0x91756e3174d58482fbe59e1162573a69519c60eb'),
  universalRouter: getAddress('0xa13f7611115752deb2b13813bdde16a5073e4b45'),
  permit2: getAddress('0x000000000022d473030f116ddee9f6b43ac78ba3'),
  quoter: getAddress('0x379f556c5a748bd7cc9baf0f7a344094ac1814f5'),
  hook: getAddress('0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec'),
  montra: getAddress('0x063f7cc5339f92a5fd7baf3d22233044fda1f327'),
  kntq: getAddress('0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0'),
  moontra: getAddress('0x7a11000000000000000000000000000000007a11'),
  dead: getAddress('0x000000000000000000000000000000000000dead'),
};
const POOL = { moontra: '0x' + 'aa'.repeat(32), montra: '0x3e373dfe40db272433dca58527abac38dbd7acb0b6c92090c202a1eac7272a1d' };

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

function tokenViewFor({ key, quoteIsCurrency0 }) {
  const out = LENS.getFunction('tokenView').outputs[0];
  const view = fill(out);
  const ci = (n) => out.components.findIndex((c) => c.name === n);
  view[ci('key')] = [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks];
  const cfg = out.components[ci('config')];
  const cfgVals = fill(cfg);
  cfgVals[cfg.components.findIndex((c) => c.name === 'quoteIsCurrency0')] = quoteIsCurrency0;
  view[ci('config')] = cfgVals;
  return [view];
}

// A Montra launch pool: the dynamic-fee flag, tick spacing 200, Montra's hook.
function poolOf(token, quote) {
  const [c0, c1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
  return {
    key: { currency0: getAddress(c0), currency1: getAddress(c1), fee: 0x800000, tickSpacing: 200, hooks: A.hook },
    quoteIsCurrency0: getAddress(c0) === getAddress(quote),
  };
}

const k = (...xs) => xs.map((x) => getAddress(x)).join(':');
const log = (address, iface, name, args) => {
  const ev = iface.encodeEventLog(name, args);
  return { address, topics: ev.topics, data: ev.data };
};
const revert = (name, args = []) => new RpcError({ code: 3, message: 'execution reverted', data: ALL_ERRORS.encodeErrorResult(name, args) });

// opts: { now, wallet (address), recipient, claimable, moontraQuote, hype, buyOut, routeOut,
//         contracts (extra fakes by address), effects(rec, state) (extra logs), onSend(rec, state),
//         code ({ [address]: bytecode } for eth_getCode), extra (more RPC handlers) }
function montraWorld(opts = {}) {
  const { now = () => 1_000_000, wallet } = opts;
  const s = {
    recipient: opts.recipient || wallet,
    claimable: opts.claimable ?? 0n,
    hype: opts.hype ?? 10n ** 18n,
    knownHooks: new Set([A.hook]),
    enabledQuotes: new Set([A.montra, A.kntq]),
    balances: new Map(), // k(token, owner) -> bigint
    allowances: new Map(), // k(token, owner, spender) -> bigint
    permit2: new Map(), // k(owner, token, spender) -> { amount, expiration }
    buyOut: opts.buyOut || ((amountIn) => amountIn * 3n),
    routeOut: opts.routeOut || ((amountIn) => amountIn / 4000n),
    toToken: 0n, // MONTRA sent to the Moontra token since its last distribute()
    distributeParks: false, // true: distribute() keeps the money for later and emits nothing
  };
  const moontraPool = poolOf(A.moontra, opts.moontraQuote || A.montra);
  const montraPool = poolOf(A.montra, A.kntq);
  const names = {
    factory: A.factory, lens: A.lens, router: A.router, poolManager: A.poolManager, quoteRegistry: A.quoteRegistry,
    universalRouter: A.universalRouter, permit2: A.permit2, quoter: A.quoter,
  };
  const bal = (token, owner) => s.balances.get(k(token, owner)) || 0n;
  const move = (token, from, to, amount) => {
    const a = BigInt(amount);
    if (bal(token, from) < a) throw revert('ERC20InsufficientBalance', [from, bal(token, from), a]);
    s.balances.set(k(token, from), bal(token, from) - a);
    s.balances.set(k(token, to), bal(token, to) + a);
  };

  const contracts = {
    [A.registry]: { iface: REGISTRY, fns: {
      get: ([name]) => [names[decodeBytes32String(name)] || ZeroAddress],
      hooks: () => [[...s.knownHooks]],
      isKnownHook: ([h]) => [s.knownHooks.has(getAddress(h))],
    } },
    [A.lens]: { iface: LENS, fns: {
      tokenView: ([t]) => {
        if (getAddress(t) === A.moontra) return tokenViewFor(moontraPool);
        if (getAddress(t) === A.montra) return tokenViewFor(montraPool);
        throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' });
      },
      creatorClaimable: () => [s.claimable],
    } },
    [A.moontra]: { iface: TOKEN, fns: { poolId: () => [POOL.moontra], balanceOf: ([o]) => [bal(A.moontra, o)] } },
    [A.montra]: { iface: TOKEN, fns: {
      poolId: () => [POOL.montra],
      balanceOf: ([o]) => [bal(A.montra, o)],
      allowance: ([o, sp]) => [s.allowances.get(k(A.montra, o, sp)) || 0n],
    } },
    [A.hook]: { iface: HOOK, fns: {
      recipientOf: () => [s.recipient],
      claim: (args, tx) => {
        if (!tx.from || getAddress(tx.from) !== getAddress(s.recipient)) throw revert('NotRecipient');
        return [s.claimable];
      },
    } },
    [A.quoteRegistry]: { iface: QUOTE_REGISTRY, fns: { get: ([a]) => [[s.enabledQuotes.has(getAddress(a)), true, 18, 200, 'Q']] } },
    [A.router]: { iface: ROUTER, fns: { quoteExactIn: ([, , amountIn]) => [s.buyOut(BigInt(amountIn))] } },
    [A.quoter]: { iface: QUOTER, fns: { quoteExactInput: ([params]) => [s.routeOut(BigInt(params.exactAmount)), 100000n] } },
    [A.permit2]: { iface: PERMIT2, fns: {
      allowance: ([u, t, sp]) => { const v = s.permit2.get(k(u, t, sp)) || { amount: 0n, expiration: 0n }; return [v.amount, v.expiration, 0n]; },
    } },
    ...(opts.contracts || {}),
  };

  // What each landed send does, and the logs it emits. Montra runs a send once before posting
  // it (docs 2162), so a send that would revert is refused here, before it is taken.
  function effects(rec) {
    const to = getAddress(rec.tx.to);
    const data = rec.tx.data;
    const from = rec.from;
    if (to === A.hook) {
      const { args } = HOOK.parseTransaction({ data });
      if (getAddress(from) !== getAddress(s.recipient)) throw revert('NotRecipient');
      const amount = s.claimable;
      s.claimable = 0n;
      s.balances.set(k(A.montra, args[1]), bal(A.montra, args[1]) + amount);
      return [log(A.hook, HOOK, 'CreatorFeesClaimed', [args[0], args[1], amount]), log(A.montra, TRANSFER, 'Transfer', [A.hook, args[1], amount])];
    }
    if (to === A.montra) {
      const p = TOKEN.parseTransaction({ data });
      if (p.name === 'transfer') {
        move(A.montra, from, p.args[0], p.args[1]);
        if (getAddress(p.args[0]) === A.moontra) s.toToken += BigInt(p.args[1]);
        return [log(A.montra, TRANSFER, 'Transfer', [from, p.args[0], p.args[1]])];
      }
      if (p.name === 'approve') { s.allowances.set(k(A.montra, from, p.args[0]), BigInt(p.args[1])); return []; }
    }
    if (to === A.moontra) {
      const p = TOKEN.parseTransaction({ data });
      if (p.name === 'distribute') {
        const received = s.toToken;
        if (s.distributeParks || received === 0n) return [];
        s.toToken = 0n;
        return [log(A.moontra, TOKEN, 'RewardsDistributed', [received, received, BigInt(Math.floor(now() / 1000) + 3600)])];
      }
    }
    if (to === A.router) {
      const sw = ROUTER.parseTransaction({ data }).args[0];
      if ((s.allowances.get(k(A.montra, from, A.router)) || 0n) < BigInt(sw.amountIn)) throw revert('ERC20InsufficientAllowance', [A.router, 0n, BigInt(sw.amountIn)]);
      const out = s.buyOut(BigInt(sw.amountIn));
      if (out < BigInt(sw.minAmountOut)) throw revert('TooLittleReceived', [out, BigInt(sw.minAmountOut)]);
      move(A.montra, from, A.poolManager, sw.amountIn);
      return [log(A.moontra, TRANSFER, 'Transfer', [A.poolManager, sw.recipient, out])];
    }
    if (to === A.permit2) {
      const p = PERMIT2.parseTransaction({ data });
      s.permit2.set(k(from, p.args[0], p.args[1]), { amount: BigInt(p.args[2]), expiration: BigInt(p.args[3]) });
      return [];
    }
    if (to === A.universalRouter) {
      const p = UNIVERSAL_ROUTER.parseTransaction({ data });
      const [, params] = coder.decode(['bytes', 'bytes[]'], p.args[1][0]);
      const [currencyIn, amountIn] = coder.decode(['address', 'uint256'], params[1]);
      move(currencyIn, from, A.poolManager, amountIn); // SETTLE_ALL pulls the input; the HYPE out is native and logs nothing
      s.hype += s.routeOut(BigInt(amountIn));
      return [];
    }
    return [];
  }

  const logs = new Map();
  const chain = fakeChain({
    now,
    contracts,
    onSend: (rec) => {
      const out = opts.onSend ? opts.onSend(rec, s) : null;
      logs.set(rec.hash, [...effects(rec), ...(opts.effects ? opts.effects(rec, s) : [])]);
      return out;
    },
    extra: {
      eth_getBalance: ([a]) => toQuantity(wallet && getAddress(a) === getAddress(wallet) ? s.hype : 0n),
      eth_getTransactionReceipt: ([h]) => {
        const r = chain.receipts.get(h);
        return r ? { ...r, logs: logs.get(h) || [] } : null;
      },
      // opts.code: { [address]: bytecode }; anything else is a plain wallet.
      eth_getCode: ([a]) => (opts.code && opts.code[getAddress(a)]) || '0x',
      ...(opts.extra || {}),
    },
  });
  return { ...chain, state: s, setBalance: (token, owner, v) => s.balances.set(k(token, owner), v), moontraPool, montraPool };
}

// A full ELYMM config from the real loadConfig (src/config.js), with send lanes that never wait.
// `env` overrides any variable, e.g. testConfig({ SEND_GAP_MS: '5000' }). The result is frozen.
const TEST_ENV = {
  MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: A.moontra, PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1',
  MONTRA_RPC_URL: 'http://montra.invalid', REGISTRY: A.registry,
  SEND_PER_MIN: '1000', SEND_GAP_MS: '0', APPROVALS_PER_MIN: '1000', TRANSFERS_PER_MIN: '1000', RECEIPT_POLL_MS: '1', RECEIPT_TIMEOUT_MS: '5000',
};
function testConfig(env = {}) {
  return loadConfig({ ...TEST_ENV, ...env });
}

// The subset of the repository the chain modules use, in memory.
function memorySends() {
  const rows = new Map();
  const key = ({ cycleId, leg, step }) => `${cycleId}|${leg}|${step}`;
  return {
    rows,
    async findSend(q) { return rows.get(key(q)) || null; },
    async recordSend(r) {
      const prev = rows.get(key(r)) || {};
      rows.set(key(r), { ...prev, cycle_id: r.cycleId, leg: r.leg, step: r.step, status: r.status, hash: r.hash, nonce: r.nonce,
        dry_run: r.dryRun ? 1 : 0, raw: r.raw ?? prev.raw, error: r.error ?? prev.error, note: r.note ?? prev.note });
    },
    async markDropSuspect(q, suspect) {
      const prev = rows.get(key(q));
      if (!prev) return;
      const next = { ...prev };
      if (suspect) next.drop_suspect = suspect; else delete next.drop_suspect;
      rows.set(key(q), next);
    },
    async markIncluded(q, included) {
      const prev = rows.get(key(q));
      if (!prev) return;
      const next = { ...prev };
      if (included) next.included = included; else delete next.included;
      rows.set(key(q), next);
    },
    async getSends({ cycleId, leg }) { return [...rows.values()].filter((r) => r.cycle_id === cycleId && r.leg === leg); },
  };
}

// An allowlist that allows every transaction: only for the transport tests here (sender, steps,
// ledger), which send arbitrary transactions. A live context needs an allowlist (createSendContext);
// the real one has its own tests in src/send/allowlist.test.js.
const ALLOW_ALL = Object.freeze({ check() {} });

// A send context on the fake world: live by default, `dryRun: true` for a dry one.
function testContext({ world, config = testConfig(), wallet = new Wallet(TEST_KEY), repo = memorySends(), clock = fakeClock(), dryRun = false, allowlist = ALLOW_ALL } = {}) {
  return createSendContext({ config, wallet, repo, dryRun, allowlist, read: world.rpc, sendRpc: world.rpc, sleep: clock.sleep, now: clock.now });
}

module.exports = { A, POOL, TEST_KEY, TEST_ENV, TRANSFER, montraWorld, testConfig, testContext, memorySends, poolOf, log, ALLOW_ALL };
