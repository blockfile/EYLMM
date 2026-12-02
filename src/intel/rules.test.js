'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyByRules, depthMaxAgeSec, MIN_POINTS, MIN_RETURNS } = require('./rules');

const IC = { volHigh: 0.03, thinImpactBps: 100, trendPct: 10 };
// A window whose history has no gap (M5: thin history is unknown).
const win = (o = {}) => ({ priceChangePct: 0, volatility: 0.01, trades: 10, buyVolQuote: 5, sellVolQuote: 5, imbalance: 0, uniqueTraders: 4, topTraderShare: 0.3, ourShare: 0, poolVolQuote: 10, ourVolQuote: 0, points: 60, gapSec: 5, returns: 14, ...o });
const metrics = ({ vol = 0.01, change = 0 } = {}) => ({ w5m: win(), w15m: win({ volatility: vol }), w1h: win({ priceChangePct: change }), w24h: win() });
const depth = (buy1x, sell1x) => [{ mult: 0.25, buyImpactBps: 1, sellImpactBps: 1 }, { mult: 1, buyImpactBps: buy1x, sellImpactBps: sell1x }, { mult: 4, buyImpactBps: 900, sellImpactBps: 900 }];
const classify = (o = {}) => classifyByRules({ metrics: metrics(), anomalies: [], depth: depth(10, 10), intelConfig: IC, ...o });

test('quiet data is calm', () => {
  assert.equal(classify().state, 'calm');
});

test('a critical anomaly is manipulated, even when other rules fire too', () => {
  const r = classify({ metrics: metrics({ vol: 0.5, change: 30 }), anomalies: [{ type: 'sandwich', severity: 'critical' }] });
  assert.equal(r.state, 'manipulated');
  assert.ok(r.reasons.some((x) => x.includes('sandwich')));
  assert.ok(r.reasons.length >= 3, 'every rule that fired is listed');
});

test('warn anomalies alone do not change the state', () => {
  assert.equal(classify({ anomalies: [{ type: 'price_jump', severity: 'warn' }] }).state, 'calm');
});

test('15 min volatility at VOL_HIGH is volatile; just under is not', () => {
  assert.equal(classify({ metrics: metrics({ vol: 0.03 }) }).state, 'volatile');
  assert.equal(classify({ metrics: metrics({ vol: 0.0299 }) }).state, 'calm');
});

test('the worse side of the 1x probe at THIN_IMPACT_BPS is thin; the 4x probe is ignored', () => {
  assert.equal(classify({ depth: depth(20, 100) }).state, 'thin');
  assert.equal(classify({ depth: depth(99.9, 20) }).state, 'calm');
  // M5 (final review): no 1x probe is not calm. Before, "no depth yet skips the rule".
  const none = classify({ depth: null });
  assert.equal(none.state, 'unknown', 'no depth yet is unknown');
  assert.ok(none.reasons.some((x) => /no 1x depth probe/.test(x)));
});

test('a 1 h change beyond TREND_PCT is a trend; exactly TREND_PCT is not', () => {
  assert.equal(classify({ metrics: metrics({ change: 10.01 }) }).state, 'trending_up');
  assert.equal(classify({ metrics: metrics({ change: -10.01 }) }).state, 'trending_down');
  assert.equal(classify({ metrics: metrics({ change: 10 }) }).state, 'calm');
});

test('when several rules fire, the most careful wins', () => {
  assert.equal(classify({ metrics: metrics({ vol: 0.05, change: -20 }), depth: depth(500, 500) }).state, 'volatile');
  assert.equal(classify({ metrics: metrics({ change: 20 }), depth: depth(500, 500) }).state, 'thin');
});

test('no metrics yet is unknown', () => {
  assert.equal(classify({ metrics: null }).state, 'unknown');
});

test('a NaN 15 min volatility is unknown, not calm', () => {
  const r = classify({ metrics: metrics({ vol: NaN }) });
  assert.equal(r.state, 'unknown');
  assert.ok(r.reasons.some((x) => x.includes('not finite')));
});

test('an undefined 1 h priceChangePct is unknown, not calm', () => {
  const m = metrics();
  delete m.w1h.priceChangePct;
  assert.equal(classifyByRules({ metrics: m, anomalies: [], depth: depth(10, 10), intelConfig: IC }).state, 'unknown');
});

test('an Infinity volatility or price change is unknown', () => {
  assert.equal(classify({ metrics: metrics({ vol: Infinity }) }).state, 'unknown');
  assert.equal(classify({ metrics: metrics({ change: -Infinity }) }).state, 'unknown');
});

test('a non-finite 1x depth impact is unknown when a probe exists', () => {
  assert.equal(classify({ depth: depth(NaN, 10) }).state, 'unknown');
});

test('a null entry in anomalies is skipped, and a critical anomaly beside it still gives manipulated', () => {
  assert.equal(classify({ anomalies: [null, { type: 'sandwich', severity: 'critical' }] }).state, 'manipulated');
  assert.equal(classify({ anomalies: [null] }).state, 'calm');
});

test('a critical anomaly still outranks unknown from non-finite metrics', () => {
  assert.equal(classify({ metrics: metrics({ vol: NaN }), anomalies: [{ type: 'sandwich', severity: 'critical' }] }).state, 'manipulated');
});

test('a 1x probe with both impacts null is unknown, not calm', () => {
  const d = [{ mult: 1, buyImpactBps: null, sellImpactBps: null }];
  assert.equal(classifyByRules({ metrics: metrics(), anomalies: [], depth: d, intelConfig: IC }).state, 'unknown');
});

test('a 1x probe with one side null is unknown even when the other side is small', () => {
  const d = [{ mult: 1, buyImpactBps: null, sellImpactBps: 5 }];
  assert.equal(classifyByRules({ metrics: metrics(), anomalies: [], depth: d, intelConfig: { ...IC, thinImpactBps: 20 } }).state, 'unknown');
});

test('a missing or NaN classifier threshold is unknown, not calm', () => {
  const r = classifyByRules({ metrics: metrics(), anomalies: [], depth: depth(10, 10), intelConfig: {} });
  assert.equal(r.state, 'unknown');
  assert.ok(r.reasons.some((x) => x.includes('volHigh, thinImpactBps, trendPct')));
  assert.equal(classify({ intelConfig: { ...IC, trendPct: NaN } }).state, 'unknown');
  assert.equal(classify({ intelConfig: { ...IC, volHigh: '0.03' } }).state, 'unknown');
  assert.equal(classifyByRules({ metrics: metrics(), anomalies: [], depth: null, intelConfig: undefined }).state, 'unknown');
});

test('anomalies null does not throw: calm metrics are calm, a non-finite volatility is unknown', () => {
  assert.equal(classify({ anomalies: null }).state, 'calm');
  assert.equal(classify({ anomalies: null, metrics: metrics({ vol: NaN }) }).state, 'unknown');
});

test('no metrics plus a critical anomaly is manipulated, with the no-metrics reason', () => {
  const r = classify({ metrics: null, anomalies: [{ severity: 'critical', type: 'sandwich' }] });
  assert.equal(r.state, 'manipulated');
  assert.ok(r.reasons.some((x) => x.includes('sandwich')));
  assert.ok(r.reasons.includes('no metrics yet'));
  assert.deepEqual(classify({ metrics: null, anomalies: null }), { state: 'unknown', reasons: ['no metrics yet'] });
});

// M5 (final review): missing or thin market history is unknown, never calm.
test('M5: a 1x depth probe too old to read is unknown, and so is one without a 1x row', () => {
  const stale = classify({ depthStale: true });
  assert.equal(stale.state, 'unknown');
  assert.ok(stale.reasons.some((x) => /1x depth probe too old/.test(x)));
  assert.equal(classify({ depthStale: true, depth: depth(500, 500) }).state, 'unknown', 'an old thin probe is unknown too');
  assert.equal(classify({ depth: [{ mult: 4, buyImpactBps: 1, sellImpactBps: 1 }] }).state, 'unknown');
  assert.equal(classify({ depthStale: false }).state, 'calm');
});

test('M5: the depth age limit is three probe intervals, and never under 5 minutes', () => {
  assert.equal(depthMaxAgeSec(6, 5), 300, 'the default 6 ticks of 5 s: 5 min');
  assert.equal(depthMaxAgeSec(6, 15), 300, '15 s replay steps: 270 s, so 5 min');
  assert.equal(depthMaxAgeSec(40, 5), 600);
});

test('M5: a window with fewer than 3 prices, or a stretch over half of it without one, is unknown', () => {
  assert.equal(MIN_POINTS, 3);
  const m = (w15, w1h) => ({ ...metrics(), w15m: win(w15), w1h: win(w1h) });
  assert.equal(classify({ metrics: m({ points: 3, gapSec: 450 }, { points: 3, gapSec: 1800 }) }).state, 'calm');
  const few = classify({ metrics: m({ points: 2 }, {}) });
  assert.equal(few.state, 'unknown');
  assert.ok(few.reasons.some((x) => /the 15 min window holds 2 prices, under 3/.test(x)));
  assert.equal(classify({ metrics: m({ gapSec: 451 }, {}) }).state, 'unknown');
  const hole = classify({ metrics: m({}, { gapSec: 1801 }) });
  assert.equal(hole.state, 'unknown');
  assert.ok(hole.reasons.some((x) => /the 1 h window has 1801 s without a price, over half of it/.test(x)));
  assert.equal(classify({ metrics: m({ points: undefined }, {}) }).state, 'unknown', 'no count is unknown');
  assert.equal(classify({ metrics: m({}, { gapSec: NaN }) }).state, 'unknown');
  // A restart 10 min after a 2 h gap: the hour holds the 10 min since (50 min without a price).
  assert.equal(classify({ metrics: m({ points: 120, gapSec: 300 }, { points: 120, gapSec: 3000 }) }).state, 'unknown');
});

// N3 (final re-review): 3 prices do not make volatility measurable. Volatility is the spread of
// one-minute returns between adjacent minutes, and under 2 of them it reads 0: calm, on nothing.
test('N3: a 15 min window with fewer than 2 adjacent one-minute returns is unknown', () => {
  assert.equal(MIN_RETURNS, 2);
  const m = (returns) => ({ ...metrics(), w15m: win({ returns }) });
  assert.equal(classify({ metrics: m(2) }).state, 'calm');
  const one = classify({ metrics: m(1) });
  assert.equal(one.state, 'unknown');
  assert.ok(one.reasons.some((x) => /the 15 min window has 1 one-minute returns, under 2: its volatility is not measurable/.test(x)), one.reasons.join('; '));
  assert.equal(classify({ metrics: m(0) }).state, 'unknown');
  assert.equal(classify({ metrics: m(undefined) }).state, 'unknown', 'no count is unknown');
});
