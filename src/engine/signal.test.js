'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideSignal } = require('./signal');
const { NEUTRAL_SUGGEST } = require('../intel/merge');

const ENGINE = { refHalflifeMin: 30, edgeBps: 50, targetTokenPct: 50, minTradeQuote: '1', slippageBps: 50, deadlineSec: 60 };
const LIMITS = { maxTradePct: 5, maxTradeQuote: null, maxImpactBps: 100, maxWindowMoveBps: 300, maxVolumeSharePct: 20, maxNetBuyPct24h: 20, oppositeSideGapSec: 600, minTradeGapSec: 60, maxTradesPerHour: 20, maxDailyLossPct: 5, maxDrawdownPct: 15 };
const eff = (state = 'calm', suggest = {}) => ({ state, source: 'rules', reasons: [], suggest: { ...NEUTRAL_SUGGEST, ...suggest }, intelId: null });
// totalFee 10000 pips (1%): c = 0.02; EDGE_BPS 50: t = 0.025 in calm. Capital 1000 at 5% = 50 max.
const sig = (o = {}) => decideSignal({ mid: 0.95, ref: 1, totalFee: 10000, capitalQuote: 1000, tokenValueShare: 0.5, effective: eff(), engine: ENGINE, limits: LIMITS, ...o });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test('d, the cost floor and the threshold follow spec 5.1; a dip beyond t buys', () => {
  const s = sig();
  close(s.d, -0.05);
  close(s.t, 0.025);
  assert.equal(s.action, 'buy');
  assert.equal(s.sizeQuote, 50);
  assert.equal(s.state, 'calm');
});

test('inside the band it waits', () => {
  assert.equal(sig({ mid: 0.98 }).reason, 'inside_band');
  assert.equal(sig({ mid: 1.02 }).action, 'wait');
});

test('a rise beyond t sells', () => {
  const s = sig({ mid: 1.05 });
  assert.equal(s.action, 'sell');
  assert.equal(s.sizeQuote, 50);
});

test('size scales with |d| / 2t below a full step', () => {
  close(sig({ mid: 0.9625 }).sizeQuote, 37.5);
});

test('holding more than the target makes buying harder', () => {
  assert.equal(sig({ mid: 0.97, tokenValueShare: 0.75 }).action, 'wait');
  assert.equal(sig({ mid: 0.96, tokenValueShare: 0.75 }).action, 'buy');
  assert.equal(sig({ mid: 0.97 }).action, 'buy', 'at target the same dip buys');
});

test('holding less than the target makes selling harder', () => {
  assert.equal(sig({ mid: 1.03, tokenValueShare: 0.25 }).action, 'wait');
  assert.equal(sig({ mid: 1.03 }).action, 'sell');
});

test('the state multiplies the threshold and the size', () => {
  assert.equal(sig({ mid: 0.96, effective: eff('volatile') }).action, 'wait');
  const s = sig({ mid: 0.9, effective: eff('volatile') });
  assert.equal(s.action, 'buy');
  close(s.t, 0.05);
  close(s.sizeQuote, 25);
});

test('trending_down never buys, and Claude can switch sells off', () => {
  assert.equal(sig({ mid: 0.9, effective: eff('trending_down') }).reason, 'buys_off');
  assert.equal(sig({ mid: 1.1, effective: eff('calm', { allow_sells: false }) }).reason, 'sells_off');
});

test('manipulated and unknown wait whatever the deviation', () => {
  assert.equal(sig({ mid: 0.5, effective: eff('manipulated') }).reason, 'state_manipulated');
  assert.equal(sig({ mid: 0.5, effective: eff('unknown') }).reason, 'state_unknown');
});

test("Claude's suggest raises the threshold and shrinks the size", () => {
  assert.equal(sig({ mid: 0.96, effective: eff('calm', { threshold_mult: 2 }) }).action, 'wait');
  close(sig({ mid: 0.9, effective: eff('calm', { size_mult: 0.5 }) }).sizeQuote, 25);
});

test('MAX_TRADE_QUOTE caps the size, and a size below MIN_TRADE_QUOTE waits', () => {
  assert.equal(sig({ limits: { ...LIMITS, maxTradeQuote: 20 } }).sizeQuote, 20);
  assert.equal(sig({ mid: 0.9625, engine: { ...ENGINE, minTradeQuote: '40' } }).reason, 'below_min_trade');
});

test('no price or no capital waits', () => {
  assert.equal(sig({ mid: 0 }).reason, 'no_price');
  assert.equal(sig({ ref: null }).reason, 'no_price');
  assert.equal(sig({ capitalQuote: 0 }).reason, 'no_capital');
});

test('ref may be the state.ref object', () => {
  assert.equal(sig({ ref: { value: 1, blockTime: 0 } }).action, 'buy');
});
