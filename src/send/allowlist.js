'use strict';
const { AbiCoder, Transaction, ZeroAddress, getAddress } = require('ethers');
const { ERC20, HOOK, ROUTER, SPLITTER, TOKEN } = require('../montra/abi');
const { PERMIT2, UNIVERSAL_ROUTER, V4_SWAP, SWAP_EXACT_IN_SETTLE_TAKE, EXACT_IN } = require('../montra/universal');
const { SendError } = require('./sender');
const { sameAddress: same } = require('../montra/address');

// The send allowlist (spec 6.3). Every transaction is checked against it before it is signed:
// (from wallet, to, selector, decoded arguments). Anything not listed throws NotAllowedError and
// is never signed. It is built once at startup from the registry's addresses (poolInfo) and config.
//
// trading wallet: LaunchRouter.swapExactIn on this pool, to itself; quote/token approve(LaunchRouter);
//   with a gas route, quote approve(Permit2), Permit2.approve(quote, Universal Router) and
//   Universal Router execute of exactly that route; FeeSplitter distribute() and
//   collect(tradingWallet, …); token distribute(), and burn(amount > 0) with live burns on
//   (`burn`: BURN_PCT above 0 and LIVE_BURNS_ALLOWED); quote transfer and plain HYPE to OWNER_ADDRESS.
// fee wallet: LaunchHook.claim(poolId, feeWallet); quote transfer and plain HYPE to the trading
//   wallet or OWNER_ADDRESS.
// Never: updateRecipient, lowerTotalFee, lockFee, lowerProtocolFee, rotate, any other selector,
// any other contract, any other wallet.

// A SendError that is not maybeSent: runStep records the step 'refused' and nothing was signed.
class NotAllowedError extends SendError {
  constructor(message) {
    super(`not on the send allowlist: ${message}`, { action: 'not-allowed', code: 'not-allowed' });
    this.name = 'NotAllowedError';
  }
}

const coder = AbiCoder.defaultAbiCoder();

const sel = (iface, name) => iface.getFunction(name).selector;
const SEL = {
  swapExactIn: sel(ROUTER, 'swapExactIn'),
  approve: sel(ERC20, 'approve'),
  transfer: sel(ERC20, 'transfer'),
  distribute: sel(TOKEN, 'distribute'), // the same selector on the token and the splitter
  burn: sel(TOKEN, 'burn'),
  collect: sel(SPLITTER, 'collect'),
  claim: sel(HOOK, 'claim'),
  permit2Approve: sel(PERMIT2, 'approve'),
  execute: sel(UNIVERSAL_ROUTER, 'execute'),
};

// Selector → a readable name, so a refusal says what was attempted (updateRecipient, rotate, …).
const NAMES = new Map();
for (const [label, iface] of [['LaunchHook', HOOK], ['FeeSplitter', SPLITTER], ['LaunchRouter', ROUTER], ['token', TOKEN]]) {
  iface.forEachFunction((f) => { if (!NAMES.has(f.selector)) NAMES.set(f.selector, `${label}.${f.name}`); });
}
const PLAIN_TX = 'a transaction must be a plain { to, data, value } object';
const isPlainTx = (tx) => tx !== null && typeof tx === 'object' && !Array.isArray(tx);
const undec = (call) => `${call}: undecodable or not canonical`;
const nameOf = (s) => NAMES.get(s) || `selector ${s}`;

const addr = (a) => (a ? getAddress(a) : null);
const selectorOf = (data) => (typeof data === 'string' && data.length >= 10 ? data.slice(0, 10).toLowerCase() : null);
const isPlain = (data) => data === undefined || data === null || data === '0x' || data === '';

// Decoded only when the calldata is exactly what the function's own ABI would encode for those
// arguments: trailing bytes, dirty padding or a shifted offset decode fine but do not re-encode
// to the same bytes, so they come back null (refused as undecodable).
function decode(iface, name, data) {
  try {
    const args = iface.decodeFunctionData(name, data);
    return iface.encodeFunctionData(name, args).toLowerCase() === String(data).toLowerCase() ? args : null;
  } catch { return null; }
}

// The same rule for an ABI-encoded value nested in the calldata (the router's commands and inputs).
function decodeExact(types, data) {
  const values = coder.decode(types, data);
  if (coder.encode(types, values).toLowerCase() !== String(data).toLowerCase()) throw new Error('not canonical');
  return values;
}

function sameKey(k, key) {
  return same(k.currency0, key.currency0) && same(k.currency1, key.currency1) && Number(k.fee) === Number(key.fee)
    && Number(k.tickSpacing) === Number(key.tickSpacing) && same(k.hooks, key.hooks);
}

function samePath(path, route) {
  if (!Array.isArray(route) || path.length !== route.length) return false;
  return path.every((h, i) => same(h[0], route[i].intermediateCurrency) && Number(h[1]) === Number(route[i].fee)
    && Number(h[2]) === Number(route[i].tickSpacing) && same(h[3], route[i].hooks) && String(h[4]).toLowerCase() === '0x');
}

function buildAllowlist({ poolInfo, tradingAddress = null, feeAddress = null, ownerAddress = null, splitter = null, gasRoute = null, burn = false }) {
  const trading = addr(tradingAddress);
  const fee = addr(feeAddress);
  const owner = addr(ownerAddress);
  const split = addr(splitter);
  const router = addr(poolInfo.addresses.router);
  const permit2 = addr(poolInfo.addresses.permit2);
  const universalRouter = addr(poolInfo.addresses.universalRouter);
  const hook = addr(poolInfo.hook);
  const token = addr(poolInfo.token);
  const quote = poolInfo.quoteIsNative ? null : addr(poolInfo.quote);
  const route = quote && Array.isArray(gasRoute) && gasRoute.length ? gasRoute : null;

  function gasRouteRefusal(data) {
    const a = decode(UNIVERSAL_ROUTER, 'execute', data);
    if (!a) return undec('UniversalRouter.execute');
    if (String(a[0]).toLowerCase() !== V4_SWAP || a[1].length !== 1) return 'UniversalRouter.execute: only one V4_SWAP command';
    try {
      const [actions, params] = decodeExact(['bytes', 'bytes[]'], a[1][0]);
      if (String(actions).toLowerCase() !== SWAP_EXACT_IN_SETTLE_TAKE || params.length !== 3) return 'UniversalRouter.execute: only SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL';
      const [[currencyIn, path]] = decodeExact([EXACT_IN], params[0]);
      const [settle] = decodeExact(['address', 'uint256'], params[1]);
      const [take] = decodeExact(['address', 'uint256'], params[2]);
      if (!same(currencyIn, quote) || !same(settle, quote)) return 'UniversalRouter.execute: the gas route must spend the quote';
      if (getAddress(take) !== ZeroAddress) return 'UniversalRouter.execute: the gas route must take HYPE';
      if (!samePath(path, route)) return 'UniversalRouter.execute: the gas route is not the configured route';
      return null;
    } catch {
      return 'UniversalRouter.execute: the swap input is undecodable or not canonical';
    }
  }

  // null when allowed, else why not.
  function tradingRefusal({ to, data, value }) {
    if (isPlain(data)) {
      return owner && to === owner && value > 0n ? null : `plain HYPE from the trading wallet goes only to OWNER_ADDRESS, not ${to}`;
    }
    const s = selectorOf(data);
    if (to === router) {
      if (s !== SEL.swapExactIn) return `LaunchRouter: only swapExactIn (got ${nameOf(s)})`;
      const a = decode(ROUTER, 'swapExactIn', data);
      if (!a) return undec('LaunchRouter.swapExactIn');
      const p = a[0];
      if (!sameKey(p.key, poolInfo.key)) return 'LaunchRouter.swapExactIn: not this token\'s pool';
      if (!same(p.recipient, trading)) return 'LaunchRouter.swapExactIn: the recipient must be the trading wallet';
      const hypeIn = poolInfo.quoteIsNative && Boolean(p.zeroForOne) === Boolean(poolInfo.quoteIsCurrency0);
      if (value !== (hypeIn ? BigInt(p.amountIn) : 0n)) return 'LaunchRouter.swapExactIn: value must equal amountIn on a HYPE buy and be 0 otherwise';
      return null;
    }
    if (value !== 0n) return `HYPE sent with a call to ${to}`;
    if (to === token) {
      if (s === SEL.distribute) return decode(TOKEN, 'distribute', data) ? null : undec('token.distribute');
      if (s === SEL.approve) {
        const a = decode(ERC20, 'approve', data);
        if (!a) return undec('token.approve');
        return a && same(a[0], router) ? null : 'token.approve: only to LaunchRouter';
      }
      // The burn (src/burn) burns the trading wallet's own tokens, so only this wallet may send it,
      // and only while live burns are on: with them off the rule is not there at all.
      if (burn && s === SEL.burn) {
        const a = decode(TOKEN, 'burn', data);
        if (!a) return undec('token.burn');
        return BigInt(a[0]) > 0n ? null : 'token.burn: only an amount above 0';
      }
      return burn
        ? `token: only approve(LaunchRouter), distribute() and burn(amount) (got ${nameOf(s)})`
        : `token: only approve(LaunchRouter) and distribute() (got ${nameOf(s)})`;
    }
    if (quote && to === quote) {
      if (s === SEL.approve) {
        const a = decode(ERC20, 'approve', data);
        if (!a) return undec('quote.approve');
        if (a && same(a[0], router)) return null;
        if (a && route && same(a[0], permit2)) return null;
        return route ? 'quote.approve: only to LaunchRouter or Permit2' : 'quote.approve: only to LaunchRouter';
      }
      if (s === SEL.transfer) {
        const a = decode(ERC20, 'transfer', data);
        if (!a) return undec('quote.transfer');
        return a && owner && same(a[0], owner) ? null : 'quote.transfer: from the trading wallet, only to OWNER_ADDRESS';
      }
      return `quote: only approve and transfer (got ${nameOf(s)})`;
    }
    if (split && to === split) {
      if (s === SEL.distribute) return decode(SPLITTER, 'distribute', data) ? null : undec('FeeSplitter.distribute');
      if (s === SEL.collect) {
        const a = decode(SPLITTER, 'collect', data);
        if (!a) return undec('FeeSplitter.collect');
        return a && same(a[0], trading) ? null : 'FeeSplitter.collect: only to the trading wallet';
      }
      return `FeeSplitter: only distribute() and collect(tradingWallet, …) (got ${nameOf(s)})`;
    }
    if (route && to === permit2) {
      if (s !== SEL.permit2Approve) return `Permit2: only approve (got ${nameOf(s)})`;
      const a = decode(PERMIT2, 'approve', data);
      if (!a) return undec('Permit2.approve');
      return a && same(a[0], quote) && same(a[1], universalRouter) ? null : 'Permit2.approve: only the quote, for the Universal Router';
    }
    if (route && to === universalRouter) {
      if (s !== SEL.execute) return `Universal Router: only execute (got ${nameOf(s)})`;
      return gasRouteRefusal(data);
    }
    return `the trading wallet may not call ${to} (${nameOf(s)})`;
  }

  function feeRefusal({ to, data, value }) {
    const payee = same(to, trading) || (owner && same(to, owner));
    if (isPlain(data)) {
      return payee && value > 0n ? null : `plain HYPE from the fee wallet goes only to the trading wallet or OWNER_ADDRESS, not ${to}`;
    }
    if (value !== 0n) return `HYPE sent with a call to ${to}`;
    const s = selectorOf(data);
    if (to === hook) {
      if (s !== SEL.claim) return `LaunchHook: the fee wallet may only claim (got ${nameOf(s)})`;
      const a = decode(HOOK, 'claim', data);
      if (!a) return undec('LaunchHook.claim');
      return a && String(a[0]).toLowerCase() === String(poolInfo.poolId).toLowerCase() && same(a[1], fee)
        ? null : 'LaunchHook.claim: only this pool, paid to the fee wallet';
    }
    if (quote && to === quote && s === SEL.transfer) {
      const a = decode(ERC20, 'transfer', data);
      if (!a) return undec('quote.transfer');
      return a && (same(a[0], trading) || (owner && same(a[0], owner))) ? null : 'quote.transfer: from the fee wallet, only to the trading wallet or OWNER_ADDRESS';
    }
    return `the fee wallet may not call ${to} (${nameOf(s)})`;
  }

  // Throws NotAllowedError unless `from` may send `tx` ({ to, data, value }).
  function checkBody(from, tx) {
    if (!isPlainTx(tx)) throw new NotAllowedError(PLAIN_TX);
    if (!tx.to) throw new NotAllowedError('no contract creation');
    const f = addr(from);
    const body = { to: addr(tx.to), data: tx.data, value: BigInt(tx.value ?? 0) };
    let why;
    if (trading && f === trading) why = tradingRefusal(body);
    else if (fee && f === fee) why = feeRefusal(body);
    else why = `${f} is neither the trading wallet nor the fee wallet`;
    if (why) throw new NotAllowedError(why);
  }

  function check(from, tx) {
    try {
      checkBody(from, tx);
    } catch (err) {
      // Total: anything malformed is a refusal, never a plain error that runStep would treat as maybe-sent.
      throw err instanceof NotAllowedError ? err : new NotAllowedError(`malformed transaction: ${err && err.message}`);
    }
  }

  return {
    check,
    allows(from, tx) {
      try { check(from, tx); return true; } catch { return false; }
    },
  };
}

// The sender, with the allowlist checked before anything is signed: send() checks the body it is
// given, resend() decodes the stored signed bytes and checks those. A refusal is a rejected promise,
// so runStep records it like any other refusal.
function guardAllowlist(sender, allowlist) {
  return {
    send(args) {
      let tx;
      try {
        if (typeof args.tx === 'function') throw new NotAllowedError('a transaction built from fees cannot be checked before signing');
        // Check a frozen snapshot and hand the sender that same snapshot: nothing can change the
        // transaction between the check and the signature.
        if (!isPlainTx(args.tx)) throw new NotAllowedError(PLAIN_TX);
        tx = Object.freeze({ ...args.tx });
        allowlist.check(args.wallet.address, tx);
      } catch (err) {
        return Promise.reject(err instanceof NotAllowedError ? err : new NotAllowedError(`malformed transaction: ${err && err.message}`));
      }
      return sender.send({ ...args, tx });
    },
    resend(args) {
      try {
        const tx = Transaction.from(args.raw);
        if (!same(tx.from, args.address)) throw new NotAllowedError('the stored bytes were not signed by this wallet');
        allowlist.check(tx.from, { to: tx.to, data: tx.data, value: tx.value });
      } catch (err) {
        return Promise.reject(err instanceof NotAllowedError ? err : new NotAllowedError(`unreadable stored bytes: ${err.message}`));
      }
      return sender.resend(args);
    },
  };
}

// The allowlist a live send context is built with before the pool is known (final review item 16):
// agent.js builds both contexts at start, and only the agent's init() resolves the pool the real
// list is made from. Until set() it refuses every transaction; set() takes the real list once (the
// same list again is harmless, as both contexts share one), and a different list is refused, so
// the list in force is never swapped.
function deferredAllowlist() {
  let current = null;
  const self = {
    isSet: () => current !== null,
    set(list) {
      if (!list || typeof list.check !== 'function') throw new Error('deferredAllowlist.set needs an allowlist (buildAllowlist)');
      if (current && current !== list) throw new Error('the send allowlist is already set: it is never swapped');
      current = list;
    },
    check(from, tx) {
      if (!current) throw new NotAllowedError('the send allowlist is not built yet (the agent has not resolved the pool): nothing is signed before it is');
      current.check(from, tx);
    },
    allows(from, tx) {
      try { self.check(from, tx); return true; } catch { return false; }
    },
  };
  return self;
}

module.exports = { buildAllowlist, guardAllowlist, deferredAllowlist, NotAllowedError };
