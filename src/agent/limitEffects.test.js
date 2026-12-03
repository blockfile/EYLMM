'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLimitEffects } = require('./limitEffects');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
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
  assert.deepEqual(out.rollbackEffects, []);
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue, undefined);
  assert.equal(s.pauses.daily_loss, null);
});

test('R1: a real trading-part loss during probation makes the rollback due, with no pause when the total holds', async () => {
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 97, tradingMeasureQuote: 56.9 }, hasBook: true }));
  assert.equal(out.rollbackEffects.length, 1);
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
  assert.deepEqual(out.rollbackEffects.map((e) => Boolean(e.kill)).sort(), [false, true], 'the trading part trips both limits');
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue.reason, 'loss_limit: daily_loss and drawdown on the paper row\'s trading part');
  assert.equal(s.kill, null, 'the total did not trip: no kill');
  assert.equal(s.pauses.daily_loss, null);
});

test('outside probation a trading-part trip writes no pause, kill or rollback: the measure only makes a probation\'s rollback due, and the trip is kept on the row', async () => {
  await patchState(db, { 'strategy.probation': null });
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 97, tradingMeasureQuote: 50 }, hasBook: true }));
  assert.equal(out.rollbackEffects.length, 2);
  assert.deepEqual(out.portfolio.trading.tripped, { daily_loss: true, drawdown: true });
  assert.deepEqual((await getPortfolio(db, 'paper')).trading.tripped, { daily_loss: true, drawdown: true });
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue, undefined);
  assert.equal(s.pauses.daily_loss, null);
  assert.equal(s.kill, null);
});

test('a trading measure that is not a number trips nothing and makes no rollback due (it is never valued at rho)', async () => {
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 100, tradingMeasureQuote: NaN }, hasBook: true }));
  assert.deepEqual(out.rollbackEffects, []);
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

// ---- Task 12 review, Important 2: the trading part's trips are edges, and a probation is judged on its own losses ----

// One step 9 as marketStep runs it: the re-baseline, the row saved, then the loss limits. → the row as saved.
async function valueAt(fx, { portfolio, val, hasBook = true }) {
  const state = await stateNow();
  const rb = await fx.rebaseline({ state, mode: 'paper', portfolio, val, nowMs: NOW, hasBook });
  await savePortfolio(db, 'paper', rb.portfolio);
  await rb.commit();
  const out = await fx.lossLimits({ state, mode: 'paper', portfolio: rb.portfolio, val, nowMs: NOW, hasBook });
  return { ...out, saved: await getPortfolio(db, 'paper') };
}
const strip = (p) => { const { _id, updatedAt, ...rest } = p; return rest; };
const PROBATION = { activeId: 'v1.3', shadowId: 'v1.2', shadowStartedAt: new Date(NOW), probation: { previousId: 'v1.2', until: new Date(NOW + 86_400_000) } };
// A row whose trading part is 25% under its peak (80 → 60), the total flat (the bands made up for it).
const down = () => ({ day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 100, trading: { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 80 } });

test('a trading-part drawdown made before a probation does not roll the probation back: its first valuation re-baselines the trading part to its measure (Task 12 review, Important 2)', async () => {
  await patchState(db, { strategy: { ...PROBATION, probation: null } });
  const fx = effects();
  const val = { capitalQuote: 100, tradingMeasureQuote: 60 };
  // Down 6.25% on the day too (64 → 60): both limits trip before the probation.
  const before = await valueAt(fx, { portfolio: { ...down(), trading: { ...down().trading, dayStartCapitalQuote: 64 } }, val });
  assert.equal(before.rollbackEffects.length, 2, 'the daily loss and the drawdown trip before the probation');
  assert.deepEqual(before.saved.trading.tripped, { daily_loss: true, drawdown: true }, 'and are kept in force on the row');
  await patchState(db, { strategy: PROBATION }); // a new version is activated; the market has not moved
  const first = await valueAt(fx, { portfolio: strip(before.saved), val });
  assert.deepEqual(first.rollbackEffects, []);
  assert.equal((await stateNow()).strategy.rollbackDue, undefined, 'the previous version\'s loss is not the new one\'s');
  assert.deepEqual([first.saved.trading.dayStartCapitalQuote, first.saved.trading.peakCapitalQuote], [60, 60], 'the probation starts from the measure');
  assert.deepEqual(first.saved.trading.tripped, {});
  assert.equal(first.saved.trading.probation, `v1.3@${new Date(NOW + 86_400_000).toISOString()}`);
  assert.equal(first.saved.dayStartCapitalQuote, 100, 'the total\'s baselines are not touched');
  // Once per probation: a later valuation keeps the probation's own baselines.
  const later = await valueAt(fx, { portfolio: strip(first.saved), val: { capitalQuote: 100, tradingMeasureQuote: 62 } });
  assert.deepEqual([later.saved.trading.dayStartCapitalQuote, later.saved.trading.peakCapitalQuote], [60, 60], 'not re-baselined again: it would read 62');
});

test('a new drawdown during the probation makes the rollback due once; the same breach is not set again after a refused rollback, every tick (Task 12 review, Important 2)', async () => {
  const fx = effects();
  const start = await valueAt(fx, { portfolio: down(), val: { capitalQuote: 100, tradingMeasureQuote: 60 } });
  assert.equal((await stateNow()).strategy.rollbackDue, undefined);
  const loss = { capitalQuote: 99, tradingMeasureQuote: 50 }; // the probation's own: 60 → 50, -16.7%
  const tripped = await valueAt(fx, { portfolio: strip(start.saved), val: loss });
  assert.equal(tripped.rollbackEffects.length, 2);
  assert.equal((await stateNow()).strategy.rollbackDue.reason, 'loss_limit: daily_loss and drawdown on the paper row\'s trading part');
  assert.deepEqual(tripped.saved.trading.tripped, { daily_loss: true, drawdown: true });
  await patchState(db, { 'strategy.rollbackDue': null }); // refused, then dropped
  for (let i = 0; i < 3; i += 1) {
    const again = await valueAt(fx, { portfolio: strip(tripped.saved), val: loss });
    assert.deepEqual(again.rollbackEffects, []);
  }
  assert.equal((await stateNow()).strategy.rollbackDue, null, 'no retry on every tick');
});

test('a trip kept in force on the row is not a new trip: with no re-baseline, the same standing breach never makes a probation\'s rollback due (Task 12 review, Important 2)', async () => {
  const key = `v1.3@${new Date(NOW + 86_400_000).toISOString()}`;
  const row2 = { ...down(), trading: { ...down().trading, tripped: { drawdown: true }, probation: key } };
  await savePortfolio(db, 'paper', row2);
  const out = await effects().lossLimits(limits({ portfolio: row2, val: { capitalQuote: 100, tradingMeasureQuote: 60 }, hasBook: true }));
  assert.deepEqual(out.rollbackEffects, []);
  assert.equal((await stateNow()).strategy.rollbackDue, undefined);
  // A daily loss on top is a new kind of trip: it makes it due.
  const daily = await effects().lossLimits(limits({ portfolio: row2, val: { capitalQuote: 100, tradingMeasureQuote: 56 }, hasBook: true }));
  assert.deepEqual(daily.rollbackEffects.map((e) => e.pause), ['daily_loss']);
  assert.equal((await stateNow()).strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row\'s trading part');
});

test('the trips in force are the stored row\'s: a caller passing an older copy of the row does not trip again (the reviewer\'s scenario)', async () => {
  await patchState(db, { strategy: { ...PROBATION, probation: null } });
  const fx = effects();
  const args = limits({ portfolio: down(), val: { capitalQuote: 100, tradingMeasureQuote: 60 }, hasBook: true });
  await fx.lossLimits(args);
  await patchState(db, { strategy: PROBATION });
  await fx.lossLimits(args);
  assert.equal((await stateNow()).strategy.rollbackDue, undefined, 'the drawdown was in force before the probation');
  await patchState(db, { 'strategy.rollbackDue': null });
  await fx.lossLimits(args);
  assert.equal((await stateNow()).strategy.rollbackDue, null);
});

test('a resume re-baseline clears the trading trip of the kind it re-baselines (spec §A8.5)', async () => {
  await patchState(db, { 'rebaseline.drawdown': { commandId: 9, at: new Date(NOW), modes: ['paper'] } });
  const p = { ...down(), trading: { ...down().trading, tripped: { daily_loss: true, drawdown: true } } };
  const { portfolio: out } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: p, val: { capitalQuote: 100, tradingMeasureQuote: 60 }, nowMs: NOW });
  assert.equal(out.trading.peakCapitalQuote, 60);
  assert.deepEqual(out.trading.tripped, { daily_loss: true });
});

test('without a book the probation re-baselines nothing: the total\'s rule (stage 2) applies, and the trading part mirrors the row', async () => {
  const { portfolio: out } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: down(), val: { capitalQuote: 100, tradingMeasureQuote: 60 }, nowMs: NOW, hasBook: false });
  assert.deepEqual(out, down());
});

test('a state write that fails after a new trip leaves the trip new on the next valuation: the rollback is never lost (spec §A8.5, crash order)', async () => {
  const { dbFailing } = require('../../test/helpers/dbProxy');
  const failing = createLimitEffects({ db: dbFailing(db, 'state', 'findOneAndUpdate', 1, 'state down'), config, log: quietLog(), now: () => NOW });
  const args = limits({ portfolio: row(), val: { capitalQuote: 97, tradingMeasureQuote: 56.9 }, hasBook: true });
  await assert.rejects(failing.lossLimits(args), /state down/);
  assert.equal((await getPortfolio(db, 'paper')), null, 'the trip is not kept: the state never had it');
  const out = await effects().lossLimits(args);
  assert.equal(out.rollbackEffects.length, 1);
  assert.equal((await stateNow()).strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row\'s trading part');
});

// ---- Task 12 re-review (fix round 2) ----

test('a probation loss across a book that closes and reopens is still the probation\'s: no second re-baseline, and the rollback becomes due (re-review 1)', async () => {
  const { rollTrading, shiftTrading } = require('../exec/portfolio');
  const fx = effects();
  // Step 9 in order: rollTrading, the re-baseline, the save, the loss limits.
  const step = async (p, { capital, measure, hasBook }) => {
    const state = await stateNow();
    const val = { capitalQuote: capital, tradingMeasureQuote: measure };
    const rb = await fx.rebaseline({ state, mode: 'paper', portfolio: rollTrading(p, { day: '2026-12-03', measureQuote: measure, hasBook }), val, nowMs: NOW, hasBook });
    await savePortfolio(db, 'paper', rb.portfolio);
    await rb.commit();
    await fx.lossLimits({ state, mode: 'paper', portfolio: rb.portfolio, val, nowMs: NOW, hasBook });
    return strip(await getPortfolio(db, 'paper'));
  };
  let p = { quoteRaw: '0', tokenRaw: '0', day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 100, trading: { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 60 } };
  p = await step(p, { capital: 100, measure: 60, hasBook: true }); // the probation starts
  p = await step(p, { capital: 97.6, measure: 57.6, hasBook: true }); // -4%
  p = shiftTrading(p, { before: 57.6, after: 97.6 }); // bands_off: the book's 40 comes back (a flow, scaled)
  p = await step(p, { capital: 97.6, measure: 97.6, hasBook: false });
  assert.equal(p.trading.probation, `v1.3@${new Date(NOW + 86_400_000).toISOString()}`, 'kept through the closed book');
  assert.ok(Math.abs(p.trading.dayStartCapitalQuote - 60 * (97.6 / 57.6)) < 1e-9, 'its own scaled baselines, not the row\'s 100');
  p = shiftTrading(p, { before: 97.6, after: 57.6 }); // bands_on: 40 goes back out
  p = await step(p, { capital: 97.6, measure: 57.6, hasBook: true });
  assert.ok(Math.abs(p.trading.dayStartCapitalQuote - 60) < 1e-9, 'not re-baselined at the reopen');
  assert.equal((await stateNow()).strategy.rollbackDue, undefined);
  await step(p, { capital: 95.3, measure: 55.3, hasBook: true }); // -7.8% since the probation started
  assert.equal((await stateNow()).strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row\'s trading part');
});

test('once the probation is over, the re-baseline drops its key, and a row with no book mirrors the total again (re-review 1)', async () => {
  const { rollTrading } = require('../exec/portfolio');
  const key = `v1.3@${new Date(NOW + 86_400_000).toISOString()}`;
  await patchState(db, { 'strategy.probation': null });
  const p = { ...down(), trading: { ...down().trading, probation: key, tripped: { drawdown: true } } };
  const { portfolio: out } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: p, val: { capitalQuote: 100, tradingMeasureQuote: 100 }, nowMs: NOW, hasBook: false });
  assert.equal(out.trading.probation, undefined);
  assert.deepEqual(out.trading.tripped, { drawdown: true }, 'only the key goes');
  assert.deepEqual(rollTrading(out, { day: '2026-12-03', measureQuote: 100, hasBook: false }).trading, { day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 100 });
});

test('a stored row that cannot be read counts no trip in force: the total\'s pause still goes in, the error is logged, and the tick goes on (re-review 2)', async () => {
  const { dbFailing } = require('../../test/helpers/dbProxy');
  const log = quietLog();
  const fx = createLimitEffects({ db: dbFailing(db, 'portfolio', 'findOne', 1, 'portfolio read down'), config, log, now: () => NOW });
  const out = await fx.lossLimits(limits({ portfolio: row(), val: { capitalQuote: 94, tradingMeasureQuote: 56 }, hasBook: true }));
  const s = await stateNow();
  assert.ok(s.pauses.daily_loss, 'the total\'s pause is not blocked');
  assert.equal(s.strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row\'s trading part', 'no trip read as in force: this one is new');
  assert.equal(out.rollbackEffects.length, 1);
  assert.equal(log.lines.filter((l) => l.level === 'error' && /portfolio read down/.test(l.message)).length, 1);
});

test('a trip that cannot be kept on the row is logged, and the total\'s effects already went in: the next valuation finds it new again (re-review 2)', async () => {
  const { dbFailing } = require('../../test/helpers/dbProxy');
  await savePortfolio(db, 'paper', row());
  const log = quietLog();
  const fx = createLimitEffects({ db: dbFailing(db, 'portfolio', 'updateOne', 1, 'portfolio write down'), config, log, now: () => NOW });
  const out = await fx.lossLimits(limits({ portfolio: row(), val: { capitalQuote: 94, tradingMeasureQuote: 56 }, hasBook: true }));
  assert.ok((await stateNow()).pauses.daily_loss);
  assert.equal(out.rollbackEffects.length, 1);
  assert.equal(log.lines.filter((l) => l.level === 'error' && /portfolio write down/.test(l.message)).length, 1);
  assert.equal((await getPortfolio(db, 'paper')).trading.tripped, undefined, 'not kept');
  assert.equal(out.portfolio.trading.tripped, undefined, 'the answer is the row as stored');
});

test('keeping a trip writes only trading.tripped: an older copy of the row passed in never overwrites the stored balances (re-review 3)', async () => {
  const stored = { ...row(), quoteRaw: '500', tokenRaw: '7', bands: { quoteRaw: '40' } };
  await savePortfolio(db, 'paper', stored);
  const older = { ...row(), quoteRaw: '900', tokenRaw: '0', bands: { quoteRaw: '0' } };
  await effects().lossLimits(limits({ portfolio: older, val: { capitalQuote: 97, tradingMeasureQuote: 56.9 }, hasBook: true }));
  const now = strip(await getPortfolio(db, 'paper'));
  assert.deepEqual(now, { ...stored, trading: { ...stored.trading, tripped: { daily_loss: true } } });
});

// ---- Task 12 re-review 2 (fix round 3) ----

// Step 9 in order (rollTrading, the re-baseline, the save, the loss limits), for the closed-book cases.
async function stepRow(fx, p, { capital, measure, hasBook }) {
  const { rollTrading } = require('../exec/portfolio');
  const state = await stateNow();
  const val = { capitalQuote: capital, tradingMeasureQuote: measure };
  const rb = await fx.rebaseline({ state, mode: 'paper', portfolio: rollTrading(p, { day: '2026-12-03', measureQuote: measure, hasBook }), val, nowMs: NOW, hasBook });
  await savePortfolio(db, 'paper', rb.portfolio);
  await rb.commit();
  const out = await fx.lossLimits({ state, mode: 'paper', portfolio: rb.portfolio, val, nowMs: NOW, hasBook });
  const s = await stateNow();
  return { p: strip(await getPortfolio(db, 'paper')), out, due: s.strategy.rollbackDue ? s.strategy.rollbackDue.reason : null, pause: Boolean(s.pauses.daily_loss) };
}
const opening = () => ({ quoteRaw: '0', tokenRaw: '0', day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 100, trading: { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 60 } });

test('a trip kept on the row is written kind by kind: a stored trip of the other kind survives a failed read (re-review 2, item 1)', async () => {
  const { dbFailing } = require('../../test/helpers/dbProxy');
  const stored = { ...row(), trading: { ...row().trading, tripped: { drawdown: true } } };
  await savePortfolio(db, 'paper', stored);
  const fx = createLimitEffects({ db: dbFailing(db, 'portfolio', 'findOne', 1, 'portfolio read down'), config, log: quietLog(), now: () => NOW });
  // Only the daily loss trips now (60 → 56.9, -5.2%); the drawdown, kept from earlier, is not over its limit.
  const out = await fx.lossLimits(limits({ portfolio: stored, val: { capitalQuote: 99, tradingMeasureQuote: 56.9 }, hasBook: true }));
  assert.deepEqual(out.rollbackEffects.map((e) => Boolean(e.pause)), [true]);
  assert.deepEqual((await getPortfolio(db, 'paper')).trading.tripped, { drawdown: true, daily_loss: true }, 'the drawdown trip is not overwritten');
  assert.deepEqual(out.portfolio.trading.tripped, { drawdown: true, daily_loss: true }, 'nor in the row answered');
});

test('while the book is closed during a probation, its rollback is judged on the trading part\'s kept baselines: band P&L from before the close never makes it due (re-review 2, item 2)', async () => {
  const { shiftTrading } = require('../exec/portfolio');
  const fx = effects();
  let r = await stepRow(fx, opening(), { capital: 100, measure: 60, hasBook: true }); // the probation starts
  r = await stepRow(fx, r.p, { capital: 96, measure: 60, hasBook: true }); // a band-only loss of 4
  r = await stepRow(fx, shiftTrading(r.p, { before: 60, after: 96 }), { capital: 96, measure: 96, hasBook: false }); // bands_off
  r = await stepRow(fx, r.p, { capital: 94.5, measure: 94.5, hasBook: false }); // the trading part -1.56%
  assert.equal(r.pause, true, 'the total (-5.5% on the day) still pauses');
  assert.equal(r.due, null, 'but no rollback: the trading part is 1.56% down since the probation started');
  assert.deepEqual(r.out.rollbackEffects, []);
});

test('a real trading loss while the book is closed during a probation makes the rollback due, on the trading part (re-review 2, item 2)', async () => {
  const { shiftTrading } = require('../exec/portfolio');
  const fx = effects();
  let r = await stepRow(fx, opening(), { capital: 100, measure: 60, hasBook: true });
  r = await stepRow(fx, shiftTrading(r.p, { before: 60, after: 100 }), { capital: 100, measure: 100, hasBook: false }); // bands_off, flat
  r = await stepRow(fx, r.p, { capital: 94, measure: 94, hasBook: false }); // -6% on the probation's own baselines
  assert.equal(r.due, 'loss_limit: daily_loss on the paper row\'s trading part');
  assert.deepEqual(r.p.trading.tripped, { daily_loss: true });
});

test('a key of another probation is dropped while the book is closed: the probation in force is judged on the total until the book reopens and re-baselines it (re-review 2)', async () => {
  const stale = { ...opening(), trading: { ...opening().trading, probation: 'v1.2@2026-12-01T00:00:00.000Z' } };
  const { portfolio: out } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: stale, val: { capitalQuote: 100, tradingMeasureQuote: 100 }, nowMs: NOW, hasBook: false });
  assert.equal(out.trading.probation, undefined);
  const { portfolio: reopened } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: stale, val: { capitalQuote: 100, tradingMeasureQuote: 58 }, nowMs: NOW, hasBook: true });
  assert.deepEqual([reopened.trading.dayStartCapitalQuote, reopened.trading.probation], [58, `v1.3@${new Date(NOW + 86_400_000).toISOString()}`], 'with a book the new probation re-baselines it');
});

test('a row that never had a band book (no `bands`) is judged by the total, as in stage 2, with no probation key, even with a stale `trading` (re-review 2; final review I1)', async () => {
  const mirror = { ...opening(), trading: { day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 100 } };
  const fx = effects();
  const { portfolio: first } = await fx.rebaseline({ state: await stateNow(), mode: 'paper', portfolio: mirror, val: { capitalQuote: 100, tradingMeasureQuote: 100 }, nowMs: NOW, hasBook: false });
  assert.deepEqual(first, mirror, 'the probation\'s first valuation neither keys nor re-baselines it');
  const out = await fx.lossLimits(limits({ portfolio: mirror, val: { capitalQuote: 94, tradingMeasureQuote: 94 }, hasBook: false }));
  assert.equal(out.rollbackEffects, null);
  assert.equal((await stateNow()).strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row');
});

// ---- Final review I1: a probation that starts while a row's band book is closed ----

const KEY = `v1.3@${new Date(NOW + 86_400_000).toISOString()}`;
// A closed book: the row keeps its `bands` (idle 0, no marks) once it has had one.
const closedBook = () => ({ quoteRaw: '0', tokenRaw: '0', marks: {} });

test('a band-only loss, then bands_off, then a probation starts: the probation\'s own 1.1% loss makes no rollback due, though the total pauses (final review I1)', async () => {
  const { shiftTrading } = require('../exec/portfolio');
  const fx = effects();
  await patchState(db, { strategy: { ...PROBATION, probation: null } });
  let r = await stepRow(fx, { ...opening(), bands: closedBook() }, { capital: 100, measure: 60, hasBook: true }); // no probation, book open
  r = await stepRow(fx, r.p, { capital: 96, measure: 60, hasBook: true }); // a band-only loss of 4 (the trading part flat)
  r = await stepRow(fx, shiftTrading(r.p, { before: 60, after: 96 }), { capital: 96, measure: 96, hasBook: false }); // bands_off: the book closes
  assert.equal(r.p.trading.dayStartCapitalQuote, 100, 'with no key and no book the part mirrors the row');
  await patchState(db, { strategy: PROBATION }); // a new version: its probation starts with the book closed
  r = await stepRow(fx, r.p, { capital: 96, measure: 96, hasBook: false }); // its first valuation
  assert.deepEqual([r.p.trading.dayStartCapitalQuote, r.p.trading.peakCapitalQuote, r.p.trading.probation], [96, 96, KEY], 're-baselined to its measure, and keyed');
  r = await stepRow(fx, r.p, { capital: 94.9, measure: 94.9, hasBook: false }); // the new version loses 1.1 (1.15%)
  assert.equal(r.pause, true, 'the total (-5.1% on the day) still pauses');
  assert.equal(r.due, null, 'but the band loss from before the probation rolls nothing back');
  assert.deepEqual(r.out.rollbackEffects, []);
});

test('a total peak raised by band gains before a book closes does not make a later probation\'s drawdown rollback easier (final review I1, drawdown twin)', async () => {
  const fx = effects();
  // Only the drawdown is in play: the daily loss limit is 10%.
  await patchState(db, { 'limits.maxDailyLossPct': 10, strategy: PROBATION });
  // The bands made the row's peak 110 earlier; the book closed at 100. The part mirrors the row, unkeyed.
  const closed = { quoteRaw: '0', tokenRaw: '0', day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 110, bands: closedBook(), trading: { day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 110 } };
  let r = await stepRow(fx, closed, { capital: 100, measure: 100, hasBook: false }); // the probation's first valuation
  assert.deepEqual([r.p.trading.peakCapitalQuote, r.p.trading.probation], [100, KEY]);
  r = await stepRow(fx, r.p, { capital: 93, measure: 93, hasBook: false }); // the probation loses 7%: the total is 15.5% under its peak
  assert.ok((await stateNow()).kill, 'the total still kills');
  assert.equal(r.due, null, 'but the band-raised peak rolls nothing back: the probation is 7% under its own peak');
  assert.deepEqual(r.out.rollbackEffects, []);
});

test('a row that has had a band book re-keys a stale probation key at the probation\'s first valuation, with the book closed (final review I1)', async () => {
  const stale = { ...opening(), bands: closedBook(), trading: { ...opening().trading, probation: 'v1.2@2026-12-01T00:00:00.000Z', tripped: { drawdown: true } } };
  const { portfolio: out } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: stale, val: { capitalQuote: 97, tradingMeasureQuote: 97 }, nowMs: NOW, hasBook: false });
  assert.deepEqual(out.trading, { day: '2026-12-03', dayStartCapitalQuote: 97, peakCapitalQuote: 97, tripped: {}, probation: KEY });
});

test('a row that has had a band book: once its probation is over, the key still goes with the book closed (final review I1)', async () => {
  await patchState(db, { 'strategy.probation': null });
  const p = { ...opening(), bands: closedBook(), trading: { ...opening().trading, probation: KEY } };
  const { portfolio: out } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: p, val: { capitalQuote: 100, tradingMeasureQuote: 100 }, nowMs: NOW, hasBook: false });
  assert.equal(out.trading.probation, undefined);
});

// ---- Final review round 2, I1: the live close drops `trading` and keeps `bands` ----

// A paper row whose book closed when swaps went live (closePaperBook: `bands` kept, no `trading`), back
// on paper with the book still closed. The bands raised the total's peak to 110; it stands at 100.
const afterLive = () => ({ quoteRaw: '0', tokenRaw: '0', day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 110, bands: { ...closedBook(), feeCursor: null } });

test('a row whose book the live close left with `bands` and no `trading`: a probation is keyed and re-baselined from the row, and a 7% loss does not roll it back against the band-raised peak (final review round 2, I1)', async () => {
  const fx = effects();
  await patchState(db, { 'limits.maxDailyLossPct': 10, strategy: PROBATION });
  let r = await stepRow(fx, afterLive(), { capital: 100, measure: 100, hasBook: false }); // the probation's first valuation
  assert.deepEqual(r.p.trading, { day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 100, tripped: {}, probation: KEY }, 'the part mirrors the row, then the probation re-baselines and keys it');
  r = await stepRow(fx, r.p, { capital: 93, measure: 93, hasBook: false }); // the new version loses 7%: 15.5% under the total's peak
  assert.ok((await stateNow()).kill, 'the total still kills');
  assert.equal(r.due, null, 'but the band-raised peak rolls nothing back');
  assert.deepEqual(r.out.rollbackEffects, []);
});

test('the same row: a real probation loss still rolls it back, judged on the trading part (final review round 2, I1)', async () => {
  const fx = effects();
  await patchState(db, { 'limits.maxDailyLossPct': 10, strategy: PROBATION });
  let r = await stepRow(fx, afterLive(), { capital: 100, measure: 100, hasBook: false });
  r = await stepRow(fx, r.p, { capital: 89, measure: 89, hasBook: false }); // -11% since the probation started
  assert.equal(r.due, 'loss_limit: daily_loss on the paper row\'s trading part');
  assert.deepEqual(r.p.trading.tripped, { daily_loss: true });
});

test('a row with `bands` and no `trading` outside a probation is left as it is: no trading part is made until one is keyed (final review round 2, I1)', async () => {
  await patchState(db, { 'strategy.probation': null });
  const { portfolio: out } = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: afterLive(), val: { capitalQuote: 100, tradingMeasureQuote: 100 }, nowMs: NOW, hasBook: false });
  assert.deepEqual(out, afterLive());
});
