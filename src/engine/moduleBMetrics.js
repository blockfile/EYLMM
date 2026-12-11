'use strict';
const { MINUTE } = require('./candles');
const { organicFilter } = require('../market/metrics');

// Module B's market measurements (Module B plan; V2.0 7.2, 7.3, 7.4, 8.2). Pure: the tape in,
// numbers out. Nothing here reads a clock, a database or the chain. Organic flow is organicFilter's:
// never ours, never the owner's wallets or the fee wallet (`excluded`), never a swap with no trader.
// Counter-traders are organic here: they are real outside traders (the candles leave them out of
// the flow a trade answers, which is another question).

const WINDOW_SEC = 1800; // the 30-minute window the modes read (V2.0 8.2)
const BUCKET_SEC = 1800; // a baseline bucket, from :00 or :30 UTC (BASELINE_WINDOW_MIN, fixed)
const known = (x) => typeof x === 'number' && Number.isFinite(x);
const quoteOf = (s) => Math.abs(Number(s.quote) || 0);
const isSide = (s) => s.side === 'buy' || s.side === 'sell';
const inWindow = (s, from, to) => typeof s.blockTime === 'number' && s.blockTime >= from && s.blockTime < to;

// `count` 1-minute candles from `firstMinute` on, oldest first, as V2.0 7.2 defines them (Module B
// plan, "Spec points" 23): a minute closes at its last price, a read's mid or a swap's priceAfter,
// whoever traded; a minute with neither closes at the close before it, since only a swap moves a v4
// pool's price and a covered minute has every swap. Each opens at the close before it: the last
// price before the window for the first. buildCandles' gaps are the candle strategy's, not these.
// → [{ minute, open, close }]: open and close are null until a price is known.
function minuteCandles({ points, swaps, firstMinute, count }) {
  const prices = [];
  for (const p of Array.isArray(points) ? points : []) if (p && known(p.mid) && p.mid > 0 && known(p.blockTime)) prices.push({ t: p.blockTime, v: p.mid });
  for (const s of swaps) if (s && known(s.priceAfter) && s.priceAfter > 0 && known(s.blockTime)) prices.push({ t: s.blockTime, v: s.priceAfter });
  prices.sort((a, b) => a.t - b.t); // stable: at the same second a swap's price comes after a read's
  const from = firstMinute * MINUTE;
  const to = (firstMinute + count) * MINUTE;
  let prev = null; // the close before the minute being built
  const lastOf = new Map(); // minute -> its last price
  for (const p of prices) {
    if (p.t < from) prev = p.v;
    else if (p.t < to) lastOf.set(Math.floor(p.t / MINUTE), p.v);
  }
  const out = [];
  for (let minute = firstMinute; minute < firstMinute + count; minute += 1) {
    const close = lastOf.has(minute) ? lastOf.get(minute) : prev;
    out.push({ minute, open: prev, close });
    prev = close;
  }
  return out;
}

// The inputs for the 30 closed minutes before the minute `nowSec` is in: [m*60 - 1800, m*60).
//   minute      the last closed minute (m - 1); p is its close
//   v30, b30, s30, ns30   organic volume, buys, sells and net selling (s30 - b30): every organic swap
//   n30         qualifying swaps (organic, each at least minSwapQuote): one per transaction, and a
//               swap with no transaction hash never counts
//   sellers30   organic traders who sold more than they bought, with a qualifying sell
//   i30         (b30 - s30) / v30 with n30 >= metricMinSwaps and v30 > 0, else null (unknown)
//   runs30      maximal runs of red 1-minute candles (close under the close before) whose organic net
//               selling is above 0; a run cut by the window's start counts
//   hi30, p     the highest and the last 1-minute close (null with no price known at all)
//   closes      [{ minute, close }] for the 30 minutes, oldest first; a minute with no price closes
//               at the close before it, the last price before the window included (V2.0 7.2), and
//               is null only until a price is known
// → those, or null when the swaps are not a list or `excluded` is not a list of addresses.
function windowInputs({ swaps, points, nowSec, ourAddress = null, excluded = [], minSwapQuote, metricMinSwaps }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps)) return null;
  const m = Math.floor(nowSec / MINUTE);
  const to = m * MINUTE;
  const from = to - WINDOW_SEC;
  let b30 = 0;
  let s30 = 0;
  const txs = new Set();
  const traders = new Map(); // trader -> { b, s, sold }: `sold`, a qualifying sell
  const netSell = new Map(); // minute -> organic sells less buys
  for (const s of swaps) {
    if (!s || !inWindow(s, from, to) || !isSide(s) || !organic(s)) continue;
    const q = quoteOf(s);
    const who = s.trader.toLowerCase();
    const t = traders.get(who) || { b: 0, s: 0, sold: false };
    const qualifies = q > 0 && q >= minSwapQuote;
    const minute = Math.floor(s.blockTime / MINUTE);
    if (s.side === 'buy') {
      b30 += q;
      t.b += q;
      netSell.set(minute, (netSell.get(minute) || 0) - q);
    } else {
      s30 += q;
      t.s += q;
      if (qualifies) t.sold = true;
      netSell.set(minute, (netSell.get(minute) || 0) + q);
    }
    if (qualifies && typeof s.txHash === 'string' && s.txHash) txs.add(s.txHash.toLowerCase());
    traders.set(who, t);
  }
  const v30 = b30 + s30;
  const n30 = txs.size;
  let sellers30 = 0;
  for (const t of traders.values()) if (t.s > t.b && t.sold) sellers30 += 1;
  const i30 = n30 >= metricMinSwaps && v30 > 0 ? (b30 - s30) / v30 : null;

  // The pool's price, whoever traded (V2.0 7.2): the 30 minutes' candles from the reads and the
  // swaps' prices, the last price before the window included.
  const width = WINDOW_SEC / MINUTE;
  const candles = minuteCandles({ points, swaps, firstMinute: m - width, count: width });
  let runs30 = 0;
  let run = null; // the organic net selling of the red run in progress
  for (const c of [...candles, null]) {
    if (c && c.open !== null && c.close < c.open) {
      run = (run === null ? 0 : run) + (netSell.get(c.minute) || 0);
    } else {
      if (run !== null && run > 0) runs30 += 1;
      run = null;
    }
  }
  let hi30 = null;
  for (const c of candles) if (c.close !== null) hi30 = hi30 === null ? c.close : Math.max(hi30, c.close);
  const p = candles[candles.length - 1].close;
  const closes = candles.map((c) => ({ minute: c.minute, close: c.close }));
  return { minute: m - 1, v30, b30, s30, ns30: s30 - b30, n30, sellers30, i30, runs30, hi30, p, closes };
}

// V30 at each of the last `minutes` minutes, oldest first: entry j is the organic volume of the 30
// minutes before minute m - minutes + 1 + j, so the last is windowInputs' v30. LOW's L1 reads it
// (V2.0 8.2: V30 under B_LOW_VOLUME_X x base at every minute of B_LOW_HOLD_MIN). Null as windowInputs
// is, and for a count that is not a whole number of at least 1.
function v30History({ swaps, nowSec, minutes, ourAddress = null, excluded = [] }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps) || !(Number.isInteger(minutes) && minutes >= 1)) return null;
  const width = WINDOW_SEC / MINUTE;
  const m = Math.floor(nowSec / MINUTE);
  const first = m - minutes + 1 - width; // the first minute of the oldest window
  const perMinute = new Array(minutes - 1 + width).fill(0);
  for (const s of swaps) {
    if (!s || typeof s.blockTime !== 'number' || !isSide(s) || !organic(s)) continue;
    const k = Math.floor(s.blockTime / MINUTE) - first;
    if (k >= 0 && k < perMinute.length) perMinute[k] += quoteOf(s);
  }
  const out = [];
  for (let j = 0; j < minutes; j += 1) {
    let v = 0;
    for (let k = j; k < j + width; k += 1) v += perMinute[k];
    out.push(v);
  }
  return out;
}

// The volume baseline (V2.0 7.4). A sample is the organic volume of one closed 30-minute bucket
// (from :00 or :30 UTC) that is fully covered (coveredFrom <= start and end <= coveredTo), starts
// at least BASELINE_SKIP_H after `launchSec` and ends inside the last BASELINE_LOOKBACK_H. A
// covered bucket with no organic swap is a 0; a bucket not fully covered is skipped, never a 0.
// → { ready, samples, median, mad, base, bucketEnd }: ready with BASELINE_MIN_SAMPLES samples;
// base = max(median, BASELINE_FLOOR_QUOTE) when ready, else the floor; bucketEnd is the end of the
// last closed bucket (the baseline only changes when it does). Unknown inputs give no sample.
function baselineOf({ swaps, nowSec, coveredFrom, coveredTo, launchSec, ourAddress = null, excluded = [], settings }) {
  const floor = settings.baselineFloorQuote;
  const bucketEnd = Math.floor(nowSec / BUCKET_SEC) * BUCKET_SEC;
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps) || !known(coveredFrom) || !known(coveredTo) || !known(launchSec)) {
    return { ready: false, samples: 0, median: null, mad: null, base: floor, bucketEnd };
  }
  const volumes = new Map(); // bucket start -> organic volume
  for (const s of swaps) {
    if (!s || typeof s.blockTime !== 'number' || !isSide(s) || !organic(s)) continue;
    const start = Math.floor(s.blockTime / BUCKET_SEC) * BUCKET_SEC;
    volumes.set(start, (volumes.get(start) || 0) + quoteOf(s));
  }
  const oldestEnd = nowSec - settings.baselineLookbackH * 3600;
  const firstStart = launchSec + settings.baselineSkipH * 3600;
  const samples = [];
  for (let start = bucketEnd - BUCKET_SEC; start + BUCKET_SEC > oldestEnd && start >= firstStart && start >= coveredFrom; start -= BUCKET_SEC) {
    if (start + BUCKET_SEC <= coveredTo) samples.push(volumes.get(start) || 0);
  }
  const median = medianOf(samples);
  const mad = median === null ? null : medianOf(samples.map((v) => Math.abs(v - median)));
  const ready = samples.length >= settings.baselineMinSamples;
  return { ready, samples: samples.length, median, mad, base: ready ? Math.max(median, floor) : floor, bucketEnd };
}

// The median of a list of numbers; null for an empty list.
function medianOf(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

module.exports = { windowInputs, v30History, baselineOf, medianOf, minuteCandles, quoteOf, isSide, inWindow, known, WINDOW_SEC, BUCKET_SEC };
