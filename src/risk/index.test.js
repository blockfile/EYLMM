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
  const r = runChecks(riskCtx({ balances: { quoteRaw: 'not a number' } }));
  const bal = r.results.find((x) => x.code === 'balance');
  assert.equal(bal.ok, false);
  assert.match(bal.detail, /^check failed/);
  assert.equal(r.ok, false);
});
