'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLimitEffects } = require('./limitEffects');
const { getState, patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const config = liveConfig({ BANDS_MAX_PCT: '40' });
const NOW = Date.UTC(2026, 11, 3, 12);
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => {
  await clearDatabase(db);
  await getState(db, config);
  await patchState(db, { strategy: { activeId: 'v1.3', shadowId: 'v1.2', shadowStartedAt: new Date(NOW), probation: { previousId: 'v1.2', until: new Date(NOW + 86_400_000) } } });
});
test.after(async () => { await mongo.stop(); });

const effects = () => createLimitEffects({ db, config, log: quietLog(), now: () => NOW });
// A paper row of capital 100 (day start and peak), 40 of it in bands: the trading measure's baselines are 60.
const row = (trading = { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 60 }) => ({ day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 100, trading });
const limits = (o = {}) => ({ state: { ...(o.state || {}), limits: config.limits }, mode: 'paper', nowMs: NOW, ...o });
const stateNow = () => getState(db, config);

test('R1: a probation starting while 40% is in bands does not trip: the measure is the trading part\'s, against its own baselines', async () => {
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 100, tradingMeasureQuote: 60 }, hasBook: true }));
  assert.deepEqual(out, []);
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue, undefined);
  assert.equal(s.pauses.daily_loss, null);
});

test('R1: a real trading-part loss during probation makes the rollback due, with no pause when the total holds', async () => {
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 97, tradingMeasureQuote: 56.9 }, hasBook: true }));
  assert.equal(out.length, 1);
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row\'s trading part');
  assert.equal(s.pauses.daily_loss, null, 'the total did not trip');
});

test('a band-only loss pauses on the total but never makes the rollback due (spec §A8.5)', async () => {
  await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 94, tradingMeasureQuote: 60 }, hasBook: true }));
  const s = await stateNow();
  assert.ok(s.pauses.daily_loss);
  assert.equal(s.strategy.rollbackDue, undefined);
});

test('with no band book, a trip during probation makes the rollback due as in stage 2', async () => {
  await effects().lossLimits(limits({ portfolio: row(null), val: { capitalQuote: 94, tradingMeasureQuote: 94 }, hasBook: false }));
  const s = await stateNow();
  assert.ok(s.pauses.daily_loss);
  assert.equal(s.strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row');
});

test('a resume re-baselines the trading baselines with the row\'s, at the same valuation (spec §A8.5)', async () => {
  await patchState(db, { 'rebaseline.daily': { commandId: 7, at: new Date(NOW), modes: ['paper'] } });
  const out = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: row(), val: { capitalQuote: 90, tradingMeasureQuote: 55 }, nowMs: NOW });
  const p = out.portfolio || out; // the cleanup plan's rebaseline answers { portfolio, commit }
  assert.equal(p.dayStartCapitalQuote, 90);
  assert.equal(p.trading.dayStartCapitalQuote, 55);
  assert.equal(p.trading.peakCapitalQuote, 60, 'only the kind the resume asked for');
});

test('a trading-part drawdown during probation makes the rollback due with drawdown named, and the total\'s kill is not stored for it', async () => {
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 99, tradingMeasureQuote: 50 }, hasBook: true }));
  assert.deepEqual(out.map((e) => Boolean(e.kill)).sort(), [false, true], 'the trading part trips both limits');
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue.reason, 'loss_limit: daily_loss and drawdown on the paper row\'s trading part');
  assert.equal(s.kill, null, 'the total did not trip: no kill');
  assert.equal(s.pauses.daily_loss, null);
});

test('outside probation a trading-part trip writes nothing: the measure only makes a probation\'s rollback due', async () => {
  await patchState(db, { 'strategy.probation': null });
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 97, tradingMeasureQuote: 50 }, hasBook: true }));
  assert.equal(out.length, 2);
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue, undefined);
  assert.equal(s.pauses.daily_loss, null);
  assert.equal(s.kill, null);
});

test('a trading measure that is not a number trips nothing and makes no rollback due (it is never valued at rho)', async () => {
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 100, tradingMeasureQuote: NaN }, hasBook: true }));
  assert.deepEqual(out, []);
  assert.equal((await stateNow()).strategy.rollbackDue, undefined);
});

test('applyEffects with a book (rollbackEffects []) pauses on a new total trip but never makes the rollback due: step 12\'s checks run on the total', async () => {
  const daily = { pause: 'daily_loss', until: new Date(Date.UTC(2026, 11, 4)) };
  await effects().applyEffects([daily], { mode: 'paper', nowMs: NOW, rollbackEffects: [] });
  let s = await stateNow();
  assert.ok(s.pauses.daily_loss);
  assert.equal(s.strategy.rollbackDue, undefined);
  await patchState(db, { 'pauses.daily_loss': null });
  await effects().applyEffects([daily], { mode: 'paper', nowMs: NOW });
  s = await stateNow();
  assert.equal(s.strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row', 'without a book (the default) a new trip makes it due, as in stage 2');
});

test('a resume re-baselines the trading part to its measure only when that measure is a number', async () => {
  await patchState(db, { 'rebaseline.drawdown': { commandId: 8, at: new Date(NOW), modes: ['paper'] } });
  const { portfolio: p } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: row(), val: { capitalQuote: 90, tradingMeasureQuote: NaN }, nowMs: NOW });
  assert.equal(p.peakCapitalQuote, 90);
  assert.deepEqual(p.trading, row().trading, 'an unknown measure leaves the trading baselines as they were');
});
