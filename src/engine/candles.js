'use strict';
const crypto = require('crypto');
const { addressSet } = require('../market/outside');

// The candle strategy's reading of the tape (docs/superpowers/specs/2026-12-06-elymm-candle-strategy-design.md).
// Pure: closed 1-minute candles from the price points and the pool's swaps, which traders trade
// against us, and the per-minute jitter. Nothing here reads a clock, a database or the chain.

const MINUTE = 60;
const lower = (a) => String(a || '').toLowerCase();
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
// The owner's wallets (EXCLUDED_WALLETS, config.excludedWallets) as a Set. A list that is not one
// throws, and the tick then makes no trade on it.
function excludedSet(excluded, fn) {
  const set = addressSet(excluded);
  if (!set) throw new Error(`${fn}: excluded must be a list of addresses`);
  return set;
}

// Our own trades as the candle strategy reads them: [{ side, time (s), quote, price }], oldest
// first. From the agent's `trades` rows of the mode it trades in (a paper trade is not on the
// chain, so the swaps cannot tell): filled ones only, with a time. A row whose quote or price is
// not a number above 0 is kept with null there, so it still counts as a trade of ours in time.
function ownTradesOf(rows, { quoteOf, sinceSec = -Infinity } = {}) {
  const out = [];
  for (const t of rows || []) {
    if (!t || t.status !== 'filled' || (t.side !== 'buy' && t.side !== 'sell')) continue;
    const time = finite(t.blockTime) && t.blockTime > 0 ? t.blockTime : t.at instanceof Date ? t.at.getTime() / 1000 : NaN;
    if (!finite(time) || time < sinceSec) continue;
    const quote = quoteOf ? quoteOf(t) : NaN;
    out.push({ side: t.side, time, quote: finite(quote) && quote > 0 ? quote : null, price: finite(t.price) && t.price > 0 ? t.price : null });
  }
  return out.sort((a, b) => a.time - b.time);
}

// The owner's own trades (the `excluded` wallets': EXCLUDED_WALLETS, OWNER_ADDRESS, the fee wallet)
// as decideCandle reads them: [{ side, time (s) }], in the swaps' order. Every swap of theirs, however
// small, and as stored: a side or time that cannot be read is left for decideCandle to count against.
function excludedTradesOf({ swaps, excluded }) {
  const ex = excludedSet(excluded, 'excludedTradesOf');
  const out = [];
  for (const s of swaps || []) if (s && ex.has(lower(s.trader))) out.push({ side: s.side, time: s.blockTime });
  return out;
}

// Traders who trade against us: at least `minHits` times in the last `lookbackSec`, they took the
// other side (we bought, they sold; we sold, they bought) within `reactSec` after a trade of ours.
// One hit per trade of ours per trader. → a Set of lowercased addresses. Our own address is never
// in it, nor an `excluded` one: the owner's wallets are left out of the counts, not marked.
function counterTraders({ swaps, ownTrades, nowSec, reactSec, minHits, lookbackSec, ourAddress = null, excluded = [] }) {
  const us = lower(ourAddress);
  const ex = excludedSet(excluded, 'counterTraders');
  const since = nowSec - lookbackSec;
  const hits = new Map();
  const recent = (swaps || []).filter((s) => s.blockTime >= since && s.ours !== true && s.trader && lower(s.trader) !== us && !ex.has(lower(s.trader)));
  for (const mine of ownTrades || []) {
    if (mine.time < since) continue;
    const against = mine.side === 'buy' ? 'sell' : 'buy';
    const seen = new Set();
    for (const s of recent) {
      if (s.side !== against || s.blockTime <= mine.time || s.blockTime > mine.time + reactSec) continue;
      const who = lower(s.trader);
      if (seen.has(who)) continue;
      seen.add(who);
      hits.set(who, (hits.get(who) || 0) + 1);
    }
  }
  const out = new Set();
  for (const [who, n] of hits) if (n >= minHits) out.add(who);
  return out;
}

// The last `count` closed 1-minute candles before the minute `nowSec` is in, oldest first:
//   { minute, open, close, high, low, outBuy, outSell, counterBuy, counterSell, ourBuy, ourSell }
// Prices come from `points` ({ blockTime, mid }) and each swap's priceAfter. A candle opens at the
// last price before its minute (the previous close), or at its own first price when there is none.
// A minute with no price at all is a gap: null in the list, and the strategy waits on it.
// Volumes are in quote units: `out*` is everyone but us, the counter-traders and the `excluded`
// wallets (the owner's), `counter*` is the counter-traders', `our*` is our own trades (ownTrades,
// so a paper trade counts too). An excluded wallet's swap moves the price and is no flow at all.
function buildCandles({ points, swaps, ownTrades = [], nowSec, count, ourAddress = null, counters = new Set(), excluded = [] }) {
  const currentMinute = Math.floor(nowSec / MINUTE);
  const first = currentMinute - count;
  const us = lower(ourAddress);
  const ex = excludedSet(excluded, 'buildCandles');
  const prices = [];
  for (const p of points || []) if (finite(p.mid) && p.mid > 0 && finite(p.blockTime)) prices.push({ t: p.blockTime, v: p.mid });
  for (const s of swaps || []) if (finite(s.priceAfter) && s.priceAfter > 0 && finite(s.blockTime)) prices.push({ t: s.blockTime, v: s.priceAfter });
  prices.sort((a, b) => a.t - b.t);

  const byMinute = new Map();
  let before = null; // the last price before the first candle
  for (const p of prices) {
    const m = Math.floor(p.t / MINUTE);
    if (m < first) { before = p.v; continue; }
    if (m >= currentMinute) break;
    if (!byMinute.has(m)) byMinute.set(m, []);
    byMinute.get(m).push(p.v);
  }

  const vol = new Map();
  const volOf = (m) => {
    if (!vol.has(m)) vol.set(m, { outBuy: 0, outSell: 0, counterBuy: 0, counterSell: 0, ourBuy: 0, ourSell: 0 });
    return vol.get(m);
  };
  for (const s of swaps || []) {
    const m = Math.floor(s.blockTime / MINUTE);
    if (m < first || m >= currentMinute || !(s.quote > 0)) continue;
    if (s.ours === true || (us && lower(s.trader) === us)) continue; // ours come from ownTrades
    if (ex.has(lower(s.trader))) continue; // the owner's: its price counts above, its volume never (owner_move reads its trades)
    const v = volOf(m);
    const key = counters.has(lower(s.trader)) ? 'counter' : 'out';
    v[`${key}${s.side === 'buy' ? 'Buy' : 'Sell'}`] += s.quote;
  }
  for (const t of ownTrades) {
    const m = Math.floor(t.time / MINUTE);
    if (m < first || m >= currentMinute) continue;
    volOf(m)[t.side === 'buy' ? 'ourBuy' : 'ourSell'] += t.quote || 0;
  }

  const out = [];
  let prevClose = before;
  for (let m = first; m < currentMinute; m += 1) {
    const ps = byMinute.get(m);
    if (!ps) { out.push(null); continue; } // a gap: the next candle opens at its own first price
    const open = prevClose !== null ? prevClose : ps[0];
    const close = ps[ps.length - 1];
    out.push({ minute: m, open, close, high: Math.max(open, ...ps), low: Math.min(open, ...ps), ...volOf(m) });
    prevClose = close;
    // After a gap the previous close is stale: only an unbroken run carries it over.
    if (!byMinute.has(m + 1)) prevClose = null;
  }
  return out;
}

// The quote-weighted average price of our trades of one side since `sinceSec`, or null when there
// is none with a price: what "our last sells" and "our last buys" cost.
function ownVwap(ownTrades, side, sinceSec) {
  let quote = 0;
  let tokens = 0;
  for (const t of ownTrades || []) {
    if (t.side !== side || t.time < sinceSec || t.quote === null || t.price === null) continue;
    quote += t.quote;
    tokens += t.quote / t.price;
  }
  return tokens > 0 ? quote / tokens : null;
}

// This minute's jitter, from a secret the process draws at start: the same for every tick of the
// minute, different from minute to minute, and not computable from the chain.
//   → { delaySec: a whole number in [0, delayMaxSec], size: a factor in [1 - sizePct/100, 1] }
// The size only ever shrinks a trade, so no cap is passed by it.
function jitterFor(minute, salt, { delayMaxSec, sizePct }) {
  const h = crypto.createHmac('sha256', salt).update(String(minute)).digest();
  const a = h.readUInt32BE(0) / 2 ** 32;
  const b = h.readUInt32BE(4) / 2 ** 32;
  const spread = Math.max(0, Math.min(90, Number(sizePct) || 0)) / 100;
  return { delaySec: Math.floor(a * (Math.max(0, Number(delayMaxSec) || 0) + 1)), size: 1 - spread * b };
}

module.exports = { ownTradesOf, excludedTradesOf, counterTraders, buildCandles, ownVwap, jitterFor, MINUTE };
