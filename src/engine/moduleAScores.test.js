'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SCORE_VERSION, WHY, HEALTH, healthScore, exitHours, healthInputs, costFloor, plannedSizes } = require('./moduleAScores');
const { windowInputs } = require('./moduleBMetrics');
const { loadConfig } = require('../config');

// The Health Score, the cost floor and the planned sizes (Module A plan, Task 3; V2.0 9.3, 9.5, 9.8).
const T = 100 * 86400;
const FLOW = (v, b, s, u) => ({ v, b, s, n: u, u, sellers: new Map() });
const FULL = Object.freeze({
  T, coveredFrom: 0, W: 5, F: 2, exitSliceFlowPct: 50, removable: 0, flow6h: FLOW(30, 20, 10, 15), flow1h: FLOW(4, 3, 1, 5),
  baseline: { ready: true, base: 2 }, floorQuote: 1, i30: 0.2, sigma: 0.01, spread: { share: 0.3, silentMin: 0, sells: 10 }, spreadFrom: T - 3600,
});
const reasons = (r) => Object.fromEntries(Object.entries(r.metrics).map(([k, m]) => [k, m.reason]));

test('V2.0 16.4 at 17:10: Health 85 from its example values (H9 to H11 fed in: this build cannot read them)', () => {
  const r = healthScore({
    h1: { value: exitHours({ W: 1.36, F: 0.8, exitSliceFlowPct: 50 }) }, h2: { value: 0 }, h3: { value: 21 / (12 * 2) }, h4: { value: 19 },
    h5: { value: 0.15 }, h6: { value: 1.5 / Math.max(1.8, 2) }, h7: { value: 0.022 }, h8: { value: 0.18, silentMin: 0 },
    h9: { value: 0 }, h10: { value: 0 }, h11: { value: -0.04 },
  });
  assert.equal(r.metrics.h1.value.toFixed(1), '3.4');
  assert.deepEqual(Object.values(r.metrics).map((x) => x.points), [20, 10, 5, 10, 10, 5, 10, 6, 3, 3, 3]);
  assert.equal(r.total, 85);
});

test('the bands: each edge belongs to the better band (V2.0 9.3)', () => {
  const pts = (key, value, extra = {}) => healthScore({ [key]: { value, ...extra } }).metrics[key].points;
  const rows = [
    ['h1', [[6, 20], [6.01, 12], [24, 12], [72, 5], [72.1, 0]]],
    ['h2', [[0.25, 10], [0.5, 5], [0.51, 0]]],
    ['h3', [[1, 10], [0.5, 5], [0.49, 0]]],
    ['h4', [[15, 10], [14, 5], [8, 5], [7, 0]]],
    ['h5', [[0, 10], [-0.3, 5], [-0.31, 0]]],
    ['h6', [[0.5, 10], [1, 5], [1.01, 0]]],
    ['h7', [[0.015, 15], [0.03, 10], [0.05, 5], [0.051, 0]]],
    ['h9', [[0.1, 3], [0.11, 0]]],
    ['h10', [[0, 3], [1, 0]]],
    ['h11', [[-0.1, 3], [-0.25, 1], [-0.26, 0]]],
  ];
  for (const [key, cases] of rows) for (const [value, want] of cases) assert.equal(pts(key, value), want, `${key} ${value}`);
  assert.equal(pts('h8', 0.3), 6);
  assert.equal(pts('h8', 0.31, { silentMin: 60 }), 4, 'one large seller, silent an hour');
  assert.equal(pts('h8', 0.31, { silentMin: 59 }), 0);
  assert.equal(healthScore({ h1: { value: 72.1 } }).metrics.h1.reason, 'band');
  assert.equal(healthScore({ h1: { value: 6 } }).metrics.h1.reason, null);
});

test('missing data scores 0 with its reason, and the score fails closed (V2.0 9.3 "Missing data")', () => {
  const none = healthScore({});
  assert.equal(none.total, 0);
  for (const m of Object.values(none.metrics)) assert.deepEqual([m.points, m.reason], [0, 'missing']);
  assert.deepEqual(healthScore({ h1: { value: 3, why: 'short' } }).metrics.h1, { value: 3, points: 0, reason: 'short' });
  assert.deepEqual(healthScore({ h3: { value: NaN } }).metrics.h3, { value: null, points: 0, reason: 'missing' });
  assert.deepEqual(healthScore({ h5: { value: 0.5, why: 'bogus' } }).metrics.h5, { value: 0.5, points: 0, reason: 'missing' });
  assert.deepEqual(healthScore({ h8: { value: 0.2, silentMin: 3 } }).metrics.h8, { value: 0.2, points: 6, reason: null, silentMin: 3 });
  assert.deepEqual(Object.keys(HEALTH), ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9', 'h10', 'h11']);
  assert.deepEqual([SCORE_VERSION, [...WHY]], ['a1.0', ['band', 'missing', 'sample', 'short']]);
});

test('the Health inputs of a calm, covered pool: 91, the most this build can give (H9 to H11 cannot be read yet)', () => {
  const r = healthScore(healthInputs(FULL));
  assert.deepEqual(Object.values(r.metrics).map((m) => m.points), [20, 10, 10, 10, 10, 10, 15, 6, 0, 0, 0]);
  assert.equal(r.total, 91);
  assert.deepEqual([r.metrics.h1.value, r.metrics.h3.value, r.metrics.h6.value], [5, 1.25, 0.5]);
  assert.deepEqual([reasons(r).h9, reasons(r).h10, reasons(r).h11], ['missing', 'missing', 'missing']);
});

test('short windows and a quiet pool: each metric says why it scored 0 (V2.0 9.3, 9.7)', () => {
  const young = healthScore(healthInputs({ ...FULL, coveredFrom: T - 7200 }));
  assert.deepEqual(reasons(young), { h1: 'short', h2: null, h3: 'short', h4: 'short', h5: null, h6: 'short', h7: null, h8: null, h9: 'missing', h10: 'missing', h11: 'missing' });
  assert.equal(young.total, 41);
  assert.equal(young.metrics.h1.value, 5, 'a short window still shows its value');
  const quiet = healthScore(healthInputs({
    ...FULL, F: 0, removable: null, flow6h: FLOW(0, 0, 0, 0), flow1h: FLOW(0, 0, 0, 0), baseline: { ready: false, base: 1 }, i30: null, sigma: 0,
    spread: { share: null, silentMin: null, sells: 0 },
  }));
  assert.deepEqual(reasons(quiet), { h1: 'band', h2: 'missing', h3: 'sample', h4: 'band', h5: 'sample', h6: null, h7: null, h8: 'sample', h9: 'missing', h10: 'missing', h11: 'missing' });
  assert.equal(quiet.total, 25, 'no selling and no moves: H6 and H7 only');
});

test('one buy of 5 in 30 minutes is under METRIC_MIN_SWAPS: I30 is unknown and H5 scores 0 for its sample (V2.0 9.3 H5, 7.3)', () => {
  const swap = { txHash: '0x1', blockNumber: 1, logIndex: 0, blockTime: T - 60, trader: '0x00000000000000000000000000000000000000a1', side: 'buy', quote: 5, ours: false, priceAfter: 1 };
  const got = windowInputs({ swaps: [swap], points: [], nowSec: T, ourAddress: '0x00000000000000000000000000000000000000d4', excluded: [], minSwapQuote: 0.015, metricMinSwaps: 3 });
  assert.equal(got.i30, null);
  assert.deepEqual(healthScore(healthInputs({ ...FULL, i30: got.i30 })).metrics.h5, { value: null, points: 0, reason: 'sample' });
});

test('the cost floor (V2.0 9.5) and the planned sizes (V2.0 9.8, first terms)', () => {
  const PROBE = { probeQuote: 1, stale: false, depth: [{ mult: 0.25, buyImpactBps: 40, sellImpactBps: 40 }, { mult: 1, buyImpactBps: 100, sellImpactBps: 90 }, { mult: 4, buyImpactBps: 450, sellImpactBps: 400 }] };
  const at = (probe, qPlan, k = 1, maxImpactBps = 100, totalFee = 30000) => costFloor({ totalFee, blockNumber: 77, probe, qPlan, k, maxImpactBps });
  const c = at(PROBE, 1);
  assert.deepEqual([c.f, c.block, c.qPlan, c.iBuy, c.iBuySource, c.rtc.toFixed(4), c.k, c.floor.toFixed(4)], [0.03, 77, 1, 0.01, 'probe', '0.0700', 1, '0.0700']);
  assert.deepEqual([at(PROBE, 2.5).iBuy, at(PROBE, 2.5).iBuySource], [0.01, 'cap'], 'the 4x probe costs 4.5%, but V2.0 9.8 sizes the buy down to q_impact: MAX_IMPACT_BPS');
  assert.deepEqual([at(PROBE, 2.5, 1, 500).iBuy, at(PROBE, 2.5, 1, 500).iBuySource], [0.045, 'probe'], 'the smallest probe at least Q_plan, under the cap');
  for (const [probe, qPlan, why] of [[PROBE, 4.1, 'past the largest probe'], [{ ...PROBE, stale: true }, 1, 'a stale probe'], [null, 1, 'no probe']]) {
    const u = at(probe, qPlan);
    assert.deepEqual([u.iBuy, u.iBuySource, u.rtc.toFixed(4)], [0.01, 'cap', '0.0700'], `${why}: i_buy is the most a buy may cost (V2.0 9.5 at q_impact)`);
  }
  assert.equal(at(null, 1, 2).floor.toFixed(4), '0.1400');
  assert.deepEqual([at(null, 1, 2, null).iBuy, at(null, 1, 2, null).floor], [null, null], 'no probe and no cap: unknown');
  assert.equal(at(PROBE, 1, 1, 100, null).rtc, null, 'no fee: unknown');
  assert.equal(at(PROBE, 1, 2, 100, 10000).floor.toFixed(4), '0.0600');
  const S = { ceilingPct: 25, ceilingMaxQuote: 10, positionCeilingPct: 100, tranche1Pct: 25, tranche2Pct: 25 };
  assert.deepEqual(plannedSizes({ capitalQuote: 40, settings: S, minTradeQuote: 1, severe: false }), { capitalQuote: 40, ceiling: 10, position: 10, n1: 2.5, n2: 2.5, W: 5, qPlan: 2.5 });
  assert.equal(plannedSizes({ capitalQuote: 40, settings: S, minTradeQuote: 1, severe: true }).W, 2.5, 'a severe episode never buys tranche 2');
  assert.equal(plannedSizes({ capitalQuote: 1000, settings: S, minTradeQuote: 1, severe: false }).ceiling, 10, 'A_CEILING_MAX_QUOTE caps it');
  assert.equal(plannedSizes({ capitalQuote: 4, settings: S, minTradeQuote: 1, severe: false }).qPlan, 1, 'never under MIN_TRADE_QUOTE');
  assert.deepEqual(plannedSizes({ capitalQuote: null, settings: S, minTradeQuote: 1, severe: false }), { capitalQuote: null, ceiling: null, position: null, n1: null, n2: null, W: null, qPlan: null });
});

// Final review F5: W = 0 is nothing to exit, not an instant exit. Settings that pass validation give
// it on every minute.
test('a W of 0 scores H1 0 with no value, as F = 0 does: no capital, A_CEILING_PCT=0 or A_POSITION_CEILING_PCT=0 (fails closed; V2.0 9.3)', () => {
  const ENV = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7e57000000000000000000000000000000007e57', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1', A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
  for (const [why, env, capitalQuote] of [['no capital', {}, 0], ['A_CEILING_PCT=0', { A_CEILING_PCT: '0' }, 40], ['A_POSITION_CEILING_PCT=0', { A_POSITION_CEILING_PCT: '0' }, 40]]) {
    const sizing = plannedSizes({ capitalQuote, settings: loadConfig({ ...ENV, ...env }).moduleA, minTradeQuote: 1, severe: false });
    assert.equal(sizing.W, 0, why);
    assert.deepEqual(healthScore(healthInputs({ ...FULL, W: sizing.W })).metrics.h1, { value: null, points: 0, reason: 'band' }, why);
  }
  assert.deepEqual(healthScore(healthInputs({ ...FULL, W: 0, coveredFrom: T - 7200 })).metrics.h1, { value: null, points: 0, reason: 'short' }, 'a short window still says so');
});
