'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeMetrics, volatilityOf, WINDOWS, withOutsideFlow } = require('./metrics');

const NOW = 1_800_000_000;
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const US = '0x00000000000000000000000000000000000000c3';
const swap = (ago, side, quote, trader = A, extra = {}) => ({ blockTime: NOW - ago, side, quote, token: quote * 1000, trader, ours: false, ...extra });
const close = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);

test('the windows are 5 min, 15 min, 1 h and 24 h of block time', () => {
  assert.deepEqual(WINDOWS, { w5m: 300, w15m: 900, w1h: 3600, w24h: 86400 });
});

test('each window counts only the swaps inside it', () => {
  const swaps = [swap(90000, 'sell', 99), swap(50000, 'sell', 40), swap(2000, 'buy', 20), swap(600, 'sell', 5), swap(100, 'buy', 10)];
  const m = computeMetrics({ swaps, snapshots: [], nowSec: NOW });
  assert.equal(m.w5m.trades, 1);
  assert.equal(m.w5m.buyVolQuote, 10);
  assert.equal(m.w15m.trades, 2);
  assert.equal(m.w15m.sellVolQuote, 5);
  close(m.w15m.imbalance, (10 - 5) / 15);
  assert.equal(m.w1h.trades, 3);
  assert.equal(m.w1h.poolVolQuote, 35);
  assert.equal(m.w24h.trades, 4);
  assert.equal(m.w24h.poolVolQuote, 75);
});

test('unique traders, the top trader share and our share', () => {
  const swaps = [swap(10, 'buy', 30, A), swap(20, 'sell', 10, B), swap(30, 'buy', 20, A), swap(40, 'sell', 40, US, { ours: true })];
  const m = computeMetrics({ swaps, snapshots: [], nowSec: NOW });
  assert.equal(m.w5m.uniqueTraders, 3);
  close(m.w5m.topTraderShare, 0.5);
  close(m.w5m.ourShare, 0.4);
  assert.equal(m.w5m.ourVolQuote, 40);
});

test('withOutsideFlow adds each window\'s outside flow: no swap of ours, of an excluded wallet or of an unknown trader', () => {
  const OWNER = '0x00000000000000000000000000000000000000d4';
  const swaps = [
    swap(10, 'buy', 30, A), swap(20, 'sell', 10, B), swap(30, 'buy', 20, US, { ours: true }), swap(40, 'sell', 7, US),
    swap(50, 'buy', 50, OWNER.replace('d4', 'D4')), swap(60, 'sell', 3, null), swap(600, 'sell', 5, B), swap(90000, 'buy', 99, A),
  ];
  const metrics = computeMetrics({ swaps, snapshots: [], nowSec: NOW, ourAddress: US });
  const m = withOutsideFlow(metrics, { swaps, nowSec: NOW, ourAddress: US, excluded: [OWNER] });
  assert.deepEqual(m.w5m, { ...metrics.w5m, outsideTrades: 2, outsideBuyVolQuote: 30, outsideSellVolQuote: 10, outsideVolQuote: 40 });
  assert.deepEqual(m.w15m, { ...metrics.w15m, outsideTrades: 3, outsideBuyVolQuote: 30, outsideSellVolQuote: 15, outsideVolQuote: 45 });
  assert.equal(m.w5m.poolVolQuote, 120, 'the window\'s own figures are as before');
  assert.equal(m.w24h.outsideTrades, 3);
  assert.equal(metrics.w5m.outsideTrades, undefined, 'the metrics the rules and Claude read are not changed');
  const unknown = withOutsideFlow(metrics, { swaps, nowSec: NOW, ourAddress: US, excluded: 'not a list' });
  assert.deepEqual([unknown.w5m.outsideTrades, unknown.w5m.outsideVolQuote], [null, null], 'a malformed list is unknown, never the owner counted as outside');
});

test('our share also matches the trading address, whatever its case', () => {
  const swaps = [swap(10, 'buy', 30, US), swap(20, 'sell', 70, A)];
  const m = computeMetrics({ swaps, snapshots: [], nowSec: NOW, ourAddress: US.replace('c3', 'C3') });
  close(m.w5m.ourShare, 0.3);
});

test('price change runs from the first to the last mid inside the window', () => {
  const snapshots = [{ blockTime: NOW, mid: 1.2 }, { blockTime: NOW - 4000, mid: 0.5 }, { blockTime: NOW - 3500, mid: 1.0 }, { blockTime: NOW - 200, mid: 1.1 }];
  const m = computeMetrics({ swaps: [], snapshots, nowSec: NOW });
  close(m.w1h.priceChangePct, 20, 1e-9);
  close(m.w5m.priceChangePct, (1.2 / 1.1 - 1) * 100, 1e-9);
  assert.equal(computeMetrics({ swaps: [], snapshots: [{ blockTime: NOW, mid: 1 }], nowSec: NOW }).w5m.priceChangePct, 0);
});

test('volatility is the sample stdev of 1-minute log returns, using the last mid of each minute', () => {
  const base = 60 * 1_000_000;
  const points = [
    { blockTime: base + 5, mid: 9 }, // replaced by the later mid in the same minute
    { blockTime: base + 50, mid: 1 },
    { blockTime: base + 65, mid: 2 },
    { blockTime: base + 130, mid: 1 },
  ];
  close(volatilityOf(points), Math.LN2 * Math.SQRT2);
  close(computeMetrics({ swaps: [], snapshots: points, nowSec: base + 130 }).w5m.volatility, Math.LN2 * Math.SQRT2);
});

test('a gap in the minutes is skipped, not counted as one big return', () => {
  const base = 60 * 1_000_000;
  const points = [{ blockTime: base, mid: 1 }, { blockTime: base + 60, mid: 2 }, { blockTime: base + 300, mid: 100 }, { blockTime: base + 360, mid: 200 }];
  close(volatilityOf(points), 0);
  assert.equal(volatilityOf(points.slice(0, 2)), 0, 'one return has no stdev');
});

test('no data gives zeros, never NaN', () => {
  const m = computeMetrics({ swaps: [], snapshots: [], nowSec: NOW });
  for (const w of Object.values(m)) for (const [k, v] of Object.entries(w)) assert.equal(v, 0, k);
});

test('a swap exactly 300 s ago is inside the 5 min window (the bounds are inclusive)', () => {
  const m = computeMetrics({ swaps: [swap(300, 'buy', 7), swap(301, 'buy', 9)], snapshots: [], nowSec: NOW });
  assert.equal(m.w5m.trades, 1);
  assert.equal(m.w5m.buyVolQuote, 7);
});

test('a swap with a side that is neither buy nor sell is a trade, in neither volume', () => {
  const m = computeMetrics({ swaps: [swap(10, 'x', 5), swap(20, 'buy', 3), swap(30, 'sell', 2)], snapshots: [], nowSec: NOW });
  assert.equal(m.w5m.trades, 3);
  assert.equal(m.w5m.buyVolQuote, 3);
  assert.equal(m.w5m.sellVolQuote, 2);
});

// M5 (final review): how much history each window holds, for the rules.
test('M5: points and gapSec: a gap counts from the last price before the window; a fresh start counts none before its first price', () => {
  const { keepSince } = require('./metrics');
  const now = 1_000_000;
  const at = (ago) => ({ blockTime: now - ago, mid: 1 });
  // A restart 10 min after a 2 h gap: prices every 5 s since, and one 2 h 10 min ago.
  const since = Array.from({ length: 120 }, (_, i) => at(i * 5));
  const restart = computeMetrics({ snapshots: [at(7800), ...since], nowSec: now });
  assert.deepEqual([restart.w1h.points, restart.w1h.gapSec], [120, 3600 - 595]);
  assert.deepEqual([restart.w15m.points, restart.w15m.gapSec], [120, 900 - 595]);
  // A fresh start: the same prices, nothing before them.
  const fresh = computeMetrics({ snapshots: since, nowSec: now });
  assert.deepEqual([fresh.w1h.points, fresh.w1h.gapSec], [120, 5]);
  // No price in the window, one before it: the whole window is a gap.
  assert.deepEqual([computeMetrics({ snapshots: [at(7200)], nowSec: now }).w1h.gapSec], [3600]);
  assert.deepEqual(keepSince([at(10), at(7200), at(9000), at(5)], now - 3600).map((p) => now - p.blockTime), [7200, 10, 5]);
  assert.deepEqual(keepSince([at(9000), at(7200)], now - 3600).map((p) => now - p.blockTime), [7200]);
});

// N3 (final re-review): each window counts its adjacent one-minute returns, what volatility is
// measured on.
test('N3: returns counts the adjacent one-minute returns in a window; a gap between minutes is none', () => {
  const now = 1_000_050; // 50 s into a minute
  const at = (ago) => ({ blockTime: now - ago, mid: 1 });
  // 3 prices 10 s apart, all in one minute: no return.
  assert.equal(computeMetrics({ snapshots: [at(20), at(10), at(0)], nowSec: now }).w15m.returns, 0);
  // Minutes -2, -1 and 0: 2 returns. Minutes -4 and -2 (no -3) add none between them.
  assert.equal(computeMetrics({ snapshots: [at(140), at(80), at(20)], nowSec: now }).w15m.returns, 2);
  assert.equal(computeMetrics({ snapshots: [at(260), at(140), at(80), at(20)], nowSec: now }).w15m.returns, 2);
});

test('organicFilter: a known trader who is neither us nor an excluded wallet; a bad list is unknown (Module B plan, Task 2)', () => {
  const { organicFilter } = require('./metrics');
  const OWNER = '0x00000000000000000000000000000000000000Dd';
  const organic = organicFilter({ ourAddress: US, excluded: [OWNER] });
  assert.equal(organic(swap(10, 'buy', 1, A)), true);
  assert.equal(organic(swap(10, 'sell', 1, `0x${B.slice(2).toUpperCase()}`)), true, 'in any case');
  assert.equal(organic(swap(10, 'buy', 1, US)), false, 'our address');
  assert.equal(organic(swap(10, 'buy', 1, B, { ours: true })), false, 'a swap marked ours');
  assert.equal(organic(swap(10, 'buy', 1, OWNER.toLowerCase())), false, 'an excluded wallet');
  assert.equal(organic(swap(10, 'buy', 1, null)), false, 'no trader');
  assert.equal(organic(swap(10, 'buy', 1, 7)), false, 'a trader that is not an address');
  assert.equal(organicFilter({ ourAddress: US, excluded: 'not a list' }), null);
  assert.equal(organicFilter({ excluded: [''] }), null);
  assert.equal(organicFilter()(swap(10, 'buy', 1, US)), true, 'no address of ours given: only `ours` marks a swap');
});
