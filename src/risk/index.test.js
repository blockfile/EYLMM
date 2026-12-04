'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runChecks } = require('./index');
const { ORDER } = require('./checks');
const { riskCtx, ago, E18 } = require('../../test/helpers/riskCtx');

test('a clean buy passes all 16 checks, reported in the spec order', () => {
  const r = runChecks(riskCtx());
  assert.equal(r.ok, true);
  assert.deepEqual(r.results.map((x) => x.code), [...ORDER]);
  assert.equal(r.results.length, 16);
  assert.deepEqual(r.effects, []);
});

test('every check still runs after one fails, and any failure blocks', () => {
  const r = runChecks(riskCtx({ lastSellAt: ago(10), poolRead: { buyFee: 20000 } }));
  assert.equal(r.ok, false);
  assert.equal(r.results.length, 16);
  assert.deepEqual(r.results.filter((x) => !x.ok).map((x) => x.code), ['anti_snipe', 'opposite_side_gap']);
});

test('the daily_loss pause and the drawdown kill are collected as effects', () => {
  const r = runChecks(riskCtx({ capitalQuote: 80, dayStartCapitalQuote: 100, peakCapitalQuote: 100 }));
  assert.deepEqual(r.effects, [{ pause: 'daily_loss', until: new Date(Date.UTC(2026, 11, 2)) }, { kill: true }]);
});

test('a wash-style flip into a quiet hour is blocked on every integrity rule it touches', () => {
  const r = runChecks(riskCtx({
    proposal: { action: 'sell', amountInRaw: E18, amountInQuote: 30, impactBps: 150 },
    lastBuyAt: ago(30), lastTradeAt: ago(30), poolVol60mQuote: 10, ourImpact60mBps: 200, capitalQuote: 100,
  }));
  const failed = r.results.filter((x) => !x.ok).map((x) => x.code);
  for (const code of ['opposite_side_gap', 'min_trade_gap', 'trade_size', 'price_impact', 'window_move', 'volume_share']) assert.ok(failed.includes(code), code);
});

test('a wait proposal is never checked', () => {
  assert.throws(() => runChecks(riskCtx({ proposal: { action: 'wait' } })), /buy and sell/);
});

test('a check that throws fails closed', () => {
  // limits: null makes opposite_side_gap throw. (balance no longer throws on bad input; it returns a block.)
  const r = runChecks(Object.assign(riskCtx(), { limits: null }));
  const gap = r.results.find((x) => x.code === 'opposite_side_gap');
  assert.equal(gap.ok, false);
  assert.match(gap.detail, /^check failed/);
  assert.equal(r.ok, false);
});

// Fix round 1: one runChecks case per malformed input that the old code let through
const failedCodes = (r) => r.results.filter((x) => !x.ok).map((x) => x.code);

test('a missing day-start capital stops the run (daily_loss)', () => {
  const r = runChecks(riskCtx({ dayStartCapitalQuote: undefined }));
  assert.equal(r.ok, false);
  assert.ok(failedCodes(r).includes('daily_loss'));
});

test('a missing quote-currency flag stops a whole-balance native buy from spending the gas reserve (balance)', () => {
  const r = runChecks(riskCtx({
    quoteIsNative: undefined, balances: { quoteRaw: 10n * E18, hypeRaw: 10n * E18 }, proposal: { amountInRaw: 10n * E18 },
  }));
  assert.equal(r.ok, false);
  assert.ok(failedCodes(r).includes('balance'));
});

test('a missing last-sell time stops a buy inside the 10-minute gap (opposite_side_gap)', () => {
  const r = runChecks(riskCtx({ lastSellAt: undefined }));
  assert.equal(r.ok, false);
  assert.ok(failedCodes(r).includes('opposite_side_gap'));
});

test('a blank net-buy history stops a buy (net_buy)', () => {
  const r = runChecks(riskCtx({ netBuy24hQuote: ' ' }));
  assert.equal(r.ok, false);
  assert.ok(failedCodes(r).includes('net_buy'));
});

test('a missing state stops the run (paused)', () => {
  const r = runChecks(Object.assign(riskCtx(), { state: undefined }));
  assert.equal(r.ok, false);
  assert.ok(failedCodes(r).includes('paused'));
});

test('with support mode\'s overlay, frontrun_guard runs too: 17 checks, right after window_move', () => {
  const { SUPPORT_ORDER } = require('./checks');
  const support = { bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 };
  const r = runChecks(riskCtx({ support, sideImpact60mBps: 0 }));
  assert.equal(r.ok, true);
  assert.equal(r.results.length, 17);
  assert.deepEqual(r.results.map((x) => x.code), [...SUPPORT_ORDER]);
  assert.deepEqual(SUPPORT_ORDER.slice(7, 10), ['price_impact', 'window_move', 'frontrun_guard']);
  assert.deepEqual(SUPPORT_ORDER.filter((c) => c !== 'frontrun_guard'), [...ORDER], 'every other check, in the same order');
  const over = runChecks(riskCtx({ support, sideImpact60mBps: 150 }));
  assert.deepEqual(over.results.filter((x) => !x.ok).map((x) => x.code), ['frontrun_guard']);
  assert.equal(runChecks(riskCtx({ sideImpact60mBps: 150 })).results.length, 16, 'without the overlay it does not run');
});
