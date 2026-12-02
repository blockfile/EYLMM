'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyByRules } = require('./rules');

const IC = { volHigh: 0.03, thinImpactBps: 100, trendPct: 10 };
const win = (o = {}) => ({ priceChangePct: 0, volatility: 0.01, trades: 10, buyVolQuote: 5, sellVolQuote: 5, imbalance: 0, uniqueTraders: 4, topTraderShare: 0.3, ourShare: 0, poolVolQuote: 10, ourVolQuote: 0, ...o });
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
  assert.equal(classify({ depth: null }).state, 'calm', 'no depth yet skips the rule');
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
