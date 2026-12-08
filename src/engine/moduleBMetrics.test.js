'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { windowInputs, v30History } = require('./moduleBMetrics');

// Module B's 30-minute inputs (Module B plan, Task 2; V2.0 7.3, 8.2).
const T = 1_800_000_000; // a minute start, and a :00 bucket start
const NOW = T + 30; // 30 s into minute T/60: the window is [T - 1800, T)
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const C = '0x00000000000000000000000000000000000000c3';
const E = '0x00000000000000000000000000000000000000f6';
const US = '0x00000000000000000000000000000000000000d4';
const OWNER = '0x00000000000000000000000000000000000000e5';
let n = 0;
// A swap 10 s into the minute `minAgo` minutes before minute T/60, in its own transaction.
const sw = (minAgo, side, quote, trader = A, extra = {}) => {
  n += 1;
  return { blockTime: T - minAgo * 60 + 10, blockNumber: n, logIndex: 0, txHash: `0x${n.toString(16).padStart(64, '0')}`, side, quote, trader, ours: false, ...extra };
};
const pt = (minAgo, mid) => ({ blockTime: T - minAgo * 60 + 30, mid });
const SET = { ourAddress: US, excluded: [OWNER], minSwapQuote: 0.015, metricMinSwaps: 3 };
const inputs = (swaps, points = []) => windowInputs({ swaps, points, nowSec: NOW, ...SET });

test('windowInputs: organic sums over the 30 closed minutes; ours, the owner\'s and unknown traders never count', () => {
  const swaps = [
    sw(31, 'buy', 64), // before the window
    sw(30, 'buy', 0.5, A), sw(20, 'sell', 2.5, B), sw(10, 'buy', 1.5, C), sw(5, 'sell', 2, A), sw(1, 'buy', 0.25, B),
    sw(1, 'sell', 0.0078125, E), // dust: volume, but not a qualifying swap, so E is no net seller
    sw(10, 'buy', 8, US), sw(9, 'sell', 8, B, { ours: true }), sw(8, 'sell', 16, OWNER), sw(7, 'buy', 4, null),
    sw(0, 'sell', 32, A), // in the minute still open
  ];
  const r = inputs(swaps);
  assert.deepEqual(
    [r.minute, r.v30, r.b30, r.s30, r.ns30, r.n30, r.sellers30],
    [T / 60 - 1, 6.7578125, 2.25, 4.5078125, 2.2578125, 5, 2],
  );
  assert.equal(r.i30, (2.25 - 4.5078125) / 6.7578125);
});

test('windowInputs: n30 counts transactions; under METRIC_MIN_SWAPS the imbalance is unknown, and no volume is 0', () => {
  const one = sw(4, 'sell', 1, A);
  const split = inputs([one, { ...one, logIndex: 1 }, sw(3, 'buy', 1, B)]);
  assert.deepEqual([split.n30, split.v30, split.i30], [2, 3, null], 'one trade split in two swaps is one');
  const empty = inputs([]);
  assert.deepEqual([empty.v30, empty.ns30, empty.n30, empty.sellers30, empty.runs30, empty.i30, empty.hi30, empty.p], [0, 0, 0, 0, 0, null, null, null]);
  assert.equal(empty.closes.length, 30);
  assert.ok(empty.closes.every((c) => c.close === null));
  const balanced = inputs([sw(9, 'buy', 1, A), sw(8, 'sell', 1, B), sw(7, 'buy', 1, C), sw(6, 'sell', 1, A)]);
  assert.deepEqual([balanced.n30, balanced.i30], [4, 0]);
  assert.equal(inputs([sw(9, 'buy', 1, A), sw(8, 'sell', 1, B), sw(7, 'buy', 1, C)]).i30, 1 / 3, 'three swaps are enough');
});

test('windowInputs: red runs with organic net selling, the 30-minute high and the last close', () => {
  const mids = { 31: 100, 20: 98, 19: 97, 18: 99, 10: 95, 9: 94, 8: 96, 5: 92, 4: 90 };
  const points = [];
  let mid = 100;
  for (let k = 31; k >= 1; k -= 1) {
    if (mids[k] !== undefined) mid = mids[k];
    points.push(pt(k, mid));
  }
  // Runs: minutes 20-19 (net selling 3: counts), 10-9 (net buying 1: does not), 5-4 (net selling 1: counts).
  const swaps = [sw(20, 'sell', 3, A), sw(10, 'sell', 1, B), sw(9, 'buy', 2, C), sw(4, 'sell', 1, A)];
  const r = inputs(swaps, points);
  assert.deepEqual([r.runs30, r.hi30, r.p], [2, 100, 90]);
  assert.equal(r.closes.length, 30);
  assert.deepEqual(r.closes[0], { minute: T / 60 - 30, close: 100 });
  assert.deepEqual(r.closes[29], { minute: T / 60 - 1, close: 90 });
  assert.deepEqual(r.closes.slice(10, 13).map((c) => c.close), [98, 97, 99]);
});

test('windowInputs: a red run cut by the window\'s start still counts; a minute with no price closes at the close before it (V2.0 7.2)', () => {
  const points = [pt(32, 100), pt(31, 99), pt(30, 98), pt(29, 97), pt(28, 97), pt(3, 95)];
  // Minutes 30-29 fall on a sell (a run the window's start cuts). Minute 3 falls from the 97 carried
  // through the 24 minutes with no price, on another sell: a red candle, not a gap.
  const r = inputs([sw(30, 'sell', 1, A), sw(3, 'sell', 1, B)], points);
  assert.deepEqual([r.runs30, r.p, r.hi30], [2, 95, 98]);
  assert.deepEqual(r.closes.slice(26, 30).map((c) => c.close), [97, 95, 95, 95]);
  // No price in the window's first five minutes: they close at the last price before it, 99, and
  // the 30-minute high reads it.
  const late = inputs([sw(25, 'sell', 1, A)], [pt(32, 100), pt(31, 99), pt(25, 90)]);
  assert.deepEqual([late.hi30, late.p, late.runs30], [99, 90, 1]);
  assert.deepEqual(late.closes.slice(0, 6).map((c) => c.close), [99, 99, 99, 99, 99, 90]);
});

test('windowInputs: with no read of the agent\'s own, the swaps\' prices make the candles, so a sell-off in a downtime shows (V2.0 7.2)', () => {
  // After a restart the ingest has refilled the swaps of the minutes the agent was down, with no
  // read of its own. Five wallets each sell 0.5 three times, a sale every other minute, each 1% lower.
  const F = '0x00000000000000000000000000000000000000f7';
  const wallets = [A, B, C, E, F];
  const sells = Array.from({ length: 15 }, (_, k) => sw(29 - 2 * k, 'sell', 0.5, wallets[k % 5], { priceAfter: 100 * 0.99 ** (k + 1) }));
  const r = inputs(sells);
  assert.deepEqual([r.ns30, r.n30, r.sellers30, r.i30], [7.5, 15, 5, -1]);
  assert.equal(r.runs30, 14, 'each sale after the first is a red candle after a flat one');
  assert.deepEqual([r.hi30, r.p], [sells[0].priceAfter, sells[14].priceAfter]);
  assert.equal(r.closes[0].close, null, 'no price before the first sale');
  const before = sw(31, 'buy', 0.5, A, { priceAfter: 100 });
  assert.equal(inputs([before, ...sells]).runs30, 15, 'with a price before the window, the first sale is red too');
});

test('windowInputs and v30History: unknown when the swaps or the owner\'s wallets are not a list', () => {
  assert.equal(windowInputs({ swaps: [], points: [], nowSec: NOW, ...SET, excluded: 'x' }), null);
  assert.equal(windowInputs({ swaps: null, points: [], nowSec: NOW, ...SET }), null);
  assert.equal(v30History({ swaps: [], nowSec: NOW, minutes: 3, ourAddress: US, excluded: [7] }), null);
  assert.equal(v30History({ swaps: 'x', nowSec: NOW, minutes: 3, ourAddress: US, excluded: [] }), null);
  assert.equal(v30History({ swaps: [], nowSec: NOW, minutes: 0, ourAddress: US, excluded: [] }), null);
});

test('v30History: V30 at each of the last minutes, oldest first; the last is windowInputs\' v30', () => {
  const swaps = [sw(32, 'buy', 2, A), sw(31, 'sell', 1, B), sw(15, 'buy', 3, C), sw(1, 'sell', 0.5, A), sw(3, 'buy', 9, US)];
  const h = v30History({ swaps, nowSec: NOW, minutes: 3, ourAddress: US, excluded: [OWNER] });
  assert.deepEqual(h, [6, 4, 3.5]);
  assert.equal(h[2], inputs(swaps).v30);
});

// ---- The volume baseline (Module B plan, Task 3; V2.0 7.4) ----
const { baselineOf } = require('./moduleBMetrics');

const H = 3600;
const T0 = T; // a :00 bucket start
const BL = { baselineLookbackH: 72, baselineSkipH: 6, baselineMinSamples: 24, baselineFloorQuote: 1 };
// One organic buy in the middle of each of `count` buckets from T0 + fromH hours; bucket k's is v(k).
const bucketSwaps = (fromH, count, v, trader = A) => Array.from({ length: count }, (_, k) => sw(0, 'buy', v(k), trader, { blockTime: T0 + fromH * H + k * 1800 + 900 }));
// The token launched (and the agent first read the pool with B_MODES=true) at T0; it is now T0 + 18 h.
const baseline = (over = {}) => baselineOf({
  swaps: [], nowSec: T0 + 18 * H, coveredFrom: T0, coveredTo: T0 + 18 * H, launchSec: T0, ourAddress: US, excluded: [OWNER], settings: BL, ...over,
});

test('baselineOf: the median and MAD of the closed buckets after the skip, never under the floor; the owner never counts', () => {
  const swaps = bucketSwaps(6, 24, (k) => k + 1);
  assert.deepEqual(baseline({ swaps }), { ready: true, samples: 24, median: 12.5, mad: 6, base: 12.5, bucketEnd: T0 + 18 * H });
  const early = baseline({ swaps: [...swaps, ...bucketSwaps(0, 12, () => 100)] });
  assert.deepEqual([early.samples, early.median], [24, 12.5], 'the first BASELINE_SKIP_H hours never count');
  const quiet = baseline({ swaps: bucketSwaps(6, 24, () => 0.25) });
  assert.deepEqual([quiet.ready, quiet.median, quiet.base], [true, 0.25, 1], 'never under BASELINE_FLOOR_QUOTE');
  assert.equal(baseline({ swaps: [...swaps, ...bucketSwaps(6, 24, () => 1000, OWNER)] }).median, 12.5);
  assert.equal(baseline({ swaps: [...swaps, ...bucketSwaps(6, 24, () => 1000, US)] }).median, 12.5);
});

test('baselineOf: not ready under BASELINE_MIN_SAMPLES, with the floor as the base; unknown inputs give no sample', () => {
  assert.deepEqual(
    baseline({ nowSec: T0 + 17.5 * H, coveredTo: T0 + 17.5 * H }),
    { ready: false, samples: 23, median: 0, mad: 0, base: 1, bucketEnd: T0 + 17.5 * H },
  );
  assert.deepEqual(baseline(), { ready: true, samples: 24, median: 0, mad: 0, base: 1, bucketEnd: T0 + 18 * H }, 'a covered bucket with no organic swap is a 0');
  for (const over of [{ swaps: 'x' }, { excluded: 'x' }, { coveredFrom: null }, { coveredTo: NaN }, { launchSec: undefined }]) {
    assert.deepEqual(baseline(over), { ready: false, samples: 0, median: null, mad: null, base: 1, bucketEnd: T0 + 18 * H }, Object.keys(over)[0]);
  }
});

test('baselineOf: only fully covered buckets inside the lookback; a bucket not fully covered is skipped, never a 0', () => {
  const swaps = [];
  for (let k = 0; k < 200; k += 1) {
    swaps.push(sw(0, 'buy', 1, A, { blockTime: T0 + k * 1800 + 60 }), sw(0, 'sell', 1, B, { blockTime: T0 + k * 1800 + 120 }));
  }
  const at = (over) => baseline({ swaps, nowSec: T0 + 100 * H, coveredTo: T0 + 100 * H, ...over });
  const all = at();
  assert.deepEqual([all.samples, all.median, all.base], [144, 2, 2], 'the buckets ending in the last 72 h');
  assert.equal(at({ coveredFrom: T0 + 99 * H }).samples, 2);
  assert.equal(at({ coveredFrom: T0 + 99 * H + 1 }).samples, 1, 'covered from its second second on: not covered');
  assert.equal(at({ coveredTo: T0 + 99 * H + 50 * 60 }).samples, 143, 'covered to 10 minutes before its end: not covered');
});
