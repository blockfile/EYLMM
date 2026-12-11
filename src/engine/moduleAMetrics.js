'use strict';
const { MINUTE } = require('./candles');
const { minuteCandles, quoteOf, isSide, inWindow, known, WINDOW_SEC } = require('./moduleBMetrics');
const { organicFilter, isOurs } = require('../market/metrics');

// Module A's measurements (Module A plan, Task 2; V2.0 9.2, 9.3, 9.4). Pure: swaps and closes in,
// numbers out. Organic flow is organicFilter's, as Module B's: never the trading wallet, never the
// owner's wallets or the fee wallet (`excluded`), never a swap with no trader. A series is an array
// whose index j is minute firstMinute + j; a close is a number or null (unknown).

const A_WINDOWS = Object.freeze({ w5m: 300, w15m: 900, w30m: WINDOW_SEC, w1h: 3600, w6h: 21600, w24h: 86400, w7d: 604800 });

// The swaps from `fromSec` on. Swaps are in chain order, so their block times never fall: a binary
// search finds the first one, and a pass over the last day reads only the last day's swaps.
function sliceFrom(swaps, fromSec) {
  if (!Array.isArray(swaps)) return swaps;
  let lo = 0;
  let hi = swaps.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (swaps[mid] && swaps[mid].blockTime >= fromSec) hi = mid;
    else lo = mid + 1;
  }
  return swaps.slice(lo);
}

// `count` 1-min closes from `firstMinute` on (V2.0 9.2): the price after the minute's last swap, the
// close before carried forward. `prevPrice` is the price before the first minute, or null.
function closesOf({ swaps, prevPrice, firstMinute, count }) {
  const points = known(prevPrice) && prevPrice > 0 ? [{ blockTime: firstMinute * MINUTE - 1, mid: prevPrice }] : [];
  return minuteCandles({ points, swaps, firstMinute, count }).map((c) => c.close);
}

// The closes with every minute before `coverMinute` made unknown: the stored swaps do not cover it.
function maskBefore(closes, firstMinute, coverMinute) {
  return closes.map((c, j) => (firstMinute + j < coverMinute ? null : c));
}

function extremeOf(closes, firstMinute, from, to, better) {
  let out = null;
  const last = Math.min(to, firstMinute + closes.length - 1);
  for (let minute = Math.max(from, firstMinute); minute <= last; minute += 1) {
    const c = closes[minute - firstMinute];
    if (known(c) && (out === null || better(c, out.value))) out = { value: c, minute };
  }
  return out;
}
// The highest and the lowest known close over minutes [from, to]; of equal ones, the latest.
const highOf = (closes, firstMinute, from, to) => extremeOf(closes, firstMinute, from, to, (c, v) => c >= v);
const lowOf = (closes, firstMinute, from, to) => extremeOf(closes, firstMinute, from, to, (c, v) => c <= v);

// Our own buys' lifts (V2.0 9.4): ln(price after ÷ price before), the price before being the price
// after the swap before ours. `swaps` in chain order. An unknown price before gives a null lift.
function ownLifts({ swaps, prevPrice, ourAddress }) {
  const out = [];
  let before = known(prevPrice) && prevPrice > 0 ? prevPrice : null;
  for (const s of Array.isArray(swaps) ? swaps : []) {
    if (!s || !known(s.blockTime)) continue;
    const after = known(s.priceAfter) && s.priceAfter > 0 ? s.priceAfter : null;
    if (s.side === 'buy' && isOurs(s, ourAddress)) {
      out.push({ minute: Math.floor(s.blockTime / MINUTE), lift: before !== null && after !== null ? Math.log(after / before) : null });
    }
    before = after;
  }
  return out;
}

// p_out (V2.0 9.4): each close after the high's minute with our buys' lifts since then taken out;
// up to the high, the close. Once a lift is unknown, every later p_out is.
function pOutOf({ closes, firstMinute, hMinute, lifts }) {
  if (hMinute === null || hMinute === undefined) return [...closes];
  const perMinute = new Map();
  for (const l of lifts) {
    if (!(l.minute > hMinute)) continue;
    const was = perMinute.has(l.minute) ? perMinute.get(l.minute) : 0;
    perMinute.set(l.minute, was === null || l.lift === null ? null : was + l.lift);
  }
  let cum = 0;
  return closes.map((c, j) => {
    const minute = firstMinute + j;
    if (minute <= hMinute) return c;
    if (cum !== null && perMinute.has(minute)) cum = perMinute.get(minute) === null ? null : cum + perMinute.get(minute);
    return cum === null || !known(c) ? null : c * Math.exp(-cum);
  });
}

// Organic flow over [from, to) (V2.0 9.3):
//   v, b, s   organic volume, buys and sells (every organic swap)
//   n         qualifying transactions (organic, each at least minSwapQuote)
//   u         distinct wallets with a qualifying swap (H4)
//   sellers   trader -> { s, lastSec }: every organic seller (H8)
// → that, or null when the swaps are not a list or `excluded` is not a list of addresses.
function flowOf({ swaps, from, to, ourAddress = null, excluded = [], minSwapQuote }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps)) return null;
  let b = 0;
  let s = 0;
  const txs = new Set();
  const wallets = new Set();
  const sellers = new Map();
  for (const x of swaps) {
    if (!x || !inWindow(x, from, to) || !isSide(x) || !organic(x)) continue;
    const q = quoteOf(x);
    const who = x.trader.toLowerCase();
    if (x.side === 'buy') b += q;
    else {
      s += q;
      const t = sellers.get(who) || { s: 0, lastSec: x.blockTime };
      t.s += q;
      t.lastSec = Math.max(t.lastSec, x.blockTime);
      sellers.set(who, t);
    }
    if (q > 0 && q >= minSwapQuote) {
      wallets.add(who);
      if (typeof x.txHash === 'string' && x.txHash) txs.add(x.txHash.toLowerCase());
    }
  }
  return { v: b + s, b, s, n: txs.size, u: wallets.size, sellers };
}

// H8's input (V2.0 9.3): the largest seller's share of the sells in `flow`, and how many minutes
// before `T` it last sold. Of equal sellers, the one that sold last. As every share in V2.0 7.3, it
// needs at least `minSwaps` qualifying transactions (Module B's METRIC_MIN_SWAPS) and sells above 0;
// short of that, share and silentMin are null and only the sells are shown.
function sellerSpread(flow, T, minSwaps) {
  if (!flow) return null;
  let total = 0;
  let top = null;
  for (const x of flow.sellers.values()) {
    total += x.s;
    if (top === null || x.s > top.s || (x.s === top.s && x.lastSec > top.lastSec)) top = x;
  }
  if (!(flow.n >= minSwaps) || !(total > 0)) return { share: null, silentMin: null, sells: total };
  return { share: top.s / total, silentMin: (T - top.lastSec) / 60, sells: total };
}

// F (V2.0 9.3 H1): organic net buying summed over the green 1-min candles of minutes M - 1439 to M,
// ÷ 24. A green candle (close above the close before) whose organic net buying is not above 0 adds 0.
function greenFlowPerHour({ swaps, closes, firstMinute, M, ourAddress = null, excluded = [] }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps)) return null;
  const net = new Map();
  for (const x of swaps) {
    if (!x || !inWindow(x, (M - 1439) * MINUTE, (M + 1) * MINUTE) || !isSide(x) || !organic(x)) continue;
    const minute = Math.floor(x.blockTime / MINUTE);
    net.set(minute, (net.get(minute) || 0) + (x.side === 'buy' ? quoteOf(x) : -quoteOf(x)));
  }
  let sum = 0;
  for (let minute = M - 1439; minute <= M; minute += 1) {
    const open = closes[minute - 1 - firstMinute];
    const close = closes[minute - firstMinute];
    const n = net.get(minute) || 0;
    if (known(open) && known(close) && close > open && n > 0) sum += n;
  }
  return sum / 24;
}

// σ (V2.0 9.3 H7): sqrt((1/60) × Σ ln(c_j ÷ c_(j-1))²) over 61 closes; null unless all are known.
function rmsOf(closes) {
  if (!Array.isArray(closes) || closes.length !== 61 || !closes.every((c) => known(c) && c > 0)) return null;
  let sum = 0;
  for (let j = 1; j <= 60; j += 1) sum += Math.log(closes[j] / closes[j - 1]) ** 2;
  return Math.sqrt(sum / 60);
}

// Our own sells and every sell over [from, to) (V2.0 9.2 rule 5), in quote units. "Our own" is
// V2.0 7.1's registry: the hot wallet, the cold reserve and the owner. ELYMM's stand-in is what
// organicFilter refuses for its wallet: the trading wallet and `excluded` (EXCLUDED_WALLETS, which
// always holds OWNER_ADDRESS, and the fee wallet). A sell with no trader counts in `all` only.
// → { own, all }, or null when `excluded` is not a list of addresses.
function sellsOf({ swaps, from, to, ourAddress = null, excluded = [] }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic) return null;
  let own = 0;
  let all = 0;
  for (const x of Array.isArray(swaps) ? swaps : []) {
    if (!x || x.side !== 'sell' || !inWindow(x, from, to)) continue;
    all += quoteOf(x);
    const named = typeof x.trader === 'string' && x.trader !== '';
    if (isOurs(x, ourAddress) || (named && !organic(x))) own += quoteOf(x);
  }
  return { own, all };
}

// o (V2.0 9.3 H2): the share of active liquidity outside providers can pull, 1 - seed in range ÷
// active. The seed is in range when lower <= tick < upper. No active liquidity: 0. Unknown: null.
function removableShare({ seedLiquidity, seedTickLower, seedTickUpper, activeLiquidity, tick } = {}) {
  if (typeof seedLiquidity !== 'bigint' || typeof activeLiquidity !== 'bigint') return null;
  if (![seedTickLower, seedTickUpper, tick].every(Number.isInteger)) return null;
  if (activeLiquidity <= 0n) return 0;
  const seedIn = seedTickLower <= tick && tick < seedTickUpper ? seedLiquidity : 0n;
  return Math.max(0, 1 - Number((seedIn * 1_000_000n) / activeLiquidity) / 1e6);
}

module.exports = {
  A_WINDOWS, sliceFrom, closesOf, maskBefore, highOf, lowOf, ownLifts, pOutOf, flowOf, sellerSpread, greenFlowPerHour, rmsOf, sellsOf, removableShare,
};
