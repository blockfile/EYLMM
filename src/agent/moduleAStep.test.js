'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createModuleAStep, flagsOf } = require('./moduleAStep');
const { getState, patchState } = require('../db/state');
const { insertSwaps } = require('../db/swaps');
const { setOwnBackfill } = require('../db/corpus');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { spyDb, dbWithMethods, dbOverriding } = require('../../test/helpers/dbProxy');

// Module A's step (Module A plan, Task 8; hard lines: never delays the tick, fails to 'unknown'),
// on a real database. A tick at chain time `sec` carries a read of that second, taken then; the
// agent's clock reads `sec` at the kick. The read's seed range is in range: H2's o is 0.25.
const ENV = { A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
const T0 = 1_800_000_000; // a :00 minute start
const M0 = T0 / 60 - 1; // the minute that closed at T0
const US = '0x00000000000000000000000000000000000000d4';
const A = '0x00000000000000000000000000000000000000a1';
const CALM = Object.freeze({
  state: 'calm', source: 'rules', reasons: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: null,
});
const mAt = (sec, { complete = true, swaps = [], readAt = sec * 1000, head = sec } = {}) => ({
  read: {
    blockNumber: head, blockTime: head, mid: 0.001, totalFee: 30000, buyFee: 30000, earlyBuyFeeUntil: 0, tick: 5, activeLiquidity: 100n,
    seedLiquidity: 75n, seedTickLower: -100, seedTickUpper: 100,
  },
  readAt, tape: { points: [], swaps, complete }, val: { capitalQuote: 40 }, effective: CALM, probe: { depth: null, probeQuote: null, stale: true },
});
const swapAt = (sec, priceAfter) => ({ txHash: `0x${sec.toString(16)}`, blockNumber: sec, logIndex: 0, blockTime: sec, trader: A, side: 'buy', quote: 1, ours: false, priceAfter });

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// Timers the test fires by hand: fire(ms) runs every pending timer set for `ms`.
function manualTimers() {
  const pending = new Map();
  let id = 0;
  return {
    setTimeout: (fn, ms) => { id += 1; pending.set(id, { fn, ms }); return id; },
    clearTimeout: (t) => { pending.delete(t); },
    has: (ms) => [...pending.values()].some((t) => t.ms === ms),
    fire: (ms) => { for (const [k, t] of [...pending]) if (t.ms === ms) { pending.delete(k); t.fn(); } },
  };
}
async function until(check) {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('until: the condition never held');
}
async function stepper({ env = ENV, dbh = db, poolInfo = null, ...opts } = {}) {
  const config = liveConfig(env);
  const log = quietLog();
  const clock = { ms: T0 * 1000 };
  const step = createModuleAStep({ db: dbh, config, log, now: () => clock.ms, tradingAddress: US, excluded: [], ...opts });
  const kick = async (sec, { noRead = false, ...mOpts } = {}) => {
    clock.ms = sec * 1000;
    return step.maybeRun({ nowMs: sec * 1000, m: noRead ? null : mAt(sec, mOpts), state: await getState(db, config), mode: 'paper', poolInfo });
  };
  const at = async (sec, mOpts = {}) => { const out = await kick(sec, mOpts); await step.settled(); return out; };
  return { config, log, step, kick, at };
}
const rows = () => db.collection('module_scores').find().sort({ id: 1 }).toArray();
const stored = async () => ((await db.collection('state').findOne({ _id: 'agent' })) || {}).moduleA;
const messages = (log) => log.lines.map((l) => [l.level, l.message]);

test('A_SCORES off: no job; nothing read, stored, sent or logged', async () => {
  const { at, log } = await stepper({ env: {} });
  assert.deepEqual(await at(T0), { job: null });
  assert.deepEqual([(await rows()).length, await stored(), await db.collection('events').countDocuments(), log.lines], [0, undefined, 0, []]);
});

test('one evaluation a closed chain minute: a second tick in the minute starts none; each row is stored, sent and summed up in state.moduleA; H2 from the read', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const { at, log } = await stepper();
  assert.ok((await at(T0)).job);
  assert.equal((await at(T0 + 5)).job, null);
  await at(T0 + 60);
  const got = await rows();
  assert.deepEqual(got.map((r) => [r.id, r.minute, r.outcome, r.verdict]), [[1, M0, 'scored', 'none'], [2, M0 + 1, 'scored', 'none']]);
  assert.equal(got[0].health.metrics.h2.value, 0.25, 'the seed is in range: a quarter of the active liquidity can leave');
  const events = await db.collection('events').find({ type: 'module_a' }).sort({ seq: 1 }).toArray();
  const { _id, ...second } = got[1];
  assert.deepEqual([events.length, events[1].data], [2, second]);
  const doc = await stored();
  assert.deepEqual(doc.last, { id: 2, t: T0 + 60, outcome: 'scored', reason: null, verdict: 'none', health: got[1].health.total, timeframe: got[1].timeframe.total, mark: 85, young: true });
  assert.deepEqual([doc.lastMinute, doc.coveredFrom, doc.episode, doc.episodeCount], [M0 + 1, T0 - 3590, null, 0]);
  assert.deepEqual(log.lines, []);
});

test('a first tick with no read starts nothing; a stale read or swaps behind give no_score, and no stored swap is read', async () => {
  const spy = spyDb(db);
  const { step, at, config } = await stepper({ dbh: spy.db });
  assert.deepEqual(step.maybeRun({ nowMs: T0 * 1000, m: null, state: await getState(db, config), mode: 'paper', poolInfo: null }), { job: null });
  await at(T0, { readAt: T0 * 1000 - 31_000 });
  await at(T0 + 60, { complete: false });
  assert.deepEqual((await rows()).map((r) => [r.outcome, r.reason, r.health]), [['no_score', 'stale_read', null], ['no_score', 'swaps_behind', null]]);
  assert.equal(spy.readsOf('swaps').length, 0);
});

test('bounded reads: the first minute reads the stored swaps once; later minutes read only the tape', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const spy = spyDb(db);
  const { at } = await stepper({ dbh: spy.db });
  await at(T0);
  const seeded = spy.readsOf('swaps').length;
  assert.ok(seeded > 0);
  await at(T0 + 60, { swaps: [swapAt(T0 + 30, 0.002)] });
  await at(T0 + 120, { swaps: [swapAt(T0 + 30, 0.002), swapAt(T0 + 90, 0.0015)] });
  assert.equal(spy.readsOf('swaps').length, seeded, 'no stored swap read after the first minute');
  const got = await rows();
  assert.deepEqual(got.map((r) => r.trigger.close), [0.001, 0.002, 0.0015], 'each minute closes at the tape\'s last price');
  assert.deepEqual(got.map((r) => r.trigger.high), [0.001, 0.002, 0.002]);
});

test('the job yields once the swaps are merged and after each of the five passes; turns that outrun the budget record the minute as unknown (timeout) (hard line)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const mono = { ms: 0 };
  let turns = 0;
  const counting = await stepper({ monotonic: () => mono.ms, yieldNow: async () => { turns += 1; await new Promise((r) => setImmediate(r)); } });
  await counting.at(T0);
  assert.deepEqual([turns, (await rows()).map((r) => r.outcome)], [6, ['scored']], 'one turn before the first pass (final review F2), one after each');
  await clearDatabase(db);
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  turns = 0;
  const jumping = await stepper({ monotonic: () => mono.ms, yieldNow: async () => { turns += 1; mono.ms += 30_000; } });
  await jumping.at(T0);
  assert.deepEqual([turns, (await rows()).map((r) => [r.outcome, r.reason, r.health])], [1, [['unknown', 'timeout', null]]], '30 s at the first turn, before any pass: over the 20 s budget');
  assert.deepEqual(messages(jumping.log), [['warn', `module A: minute ${M0} unknown (timeout)`]]);
});

// Final review F2: swaps whose price counts its reads. The closes pass (pass 1) reads every price;
// the swaps read, the merge with the tape and the flags read none. `onRead` runs as the stored swaps
// are read.
const watched = (x, priced) => {
  const { priceAfter, ...rest } = x;
  return Object.defineProperty(rest, 'priceAfter', { enumerable: true, get() { priced.n += 1; return priceAfter; } });
};
const watchedSwaps = (priced, onRead = () => {}) => dbOverriding(db, 'swaps', 'find', (call, args) => {
  const cursor = call(...args);
  const toArray = cursor.toArray.bind(cursor);
  cursor.toArray = async () => { const got = await toArray(); onRead(); return got.map((x) => watched(x, priced)); };
  return cursor;
});

test('the tick gets a turn between the swaps and the first pass: whether they were read or merged from the tape, no price has been read when the job first yields (hard line)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const priced = { n: 0 };
  let seen = [];
  const { at } = await stepper({ dbh: watchedSwaps(priced), yieldNow: async () => { seen.push(priced.n); await new Promise((r) => setImmediate(r)); } });
  await at(T0);
  assert.deepEqual([seen.length, seen[0], seen[1] > 0], [6, 0, true], 'read from the database: a turn, then the closes pass');
  [priced.n, seen] = [0, []];
  await at(T0 + 60, { swaps: [watched(swapAt(T0 + 30, 0.002), priced)] });
  assert.deepEqual([seen.length, seen[0], seen[1] > 0], [6, 0, true], 'merged from the tape: a turn, then the closes pass');
  assert.deepEqual((await rows()).map((r) => r.outcome), ['scored', 'scored']);
});

test('a computation over its budget once the swaps are read runs no pass: unknown (timeout) (hard line)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const mono = { ms: 0 };
  const priced = { n: 0 };
  let turns = 0;
  const { at, log } = await stepper({ dbh: watchedSwaps(priced, () => { mono.ms += 21_000; }), monotonic: () => mono.ms, yieldNow: async () => { turns += 1; } });
  await at(T0);
  assert.deepEqual((await rows()).map((r) => [r.outcome, r.reason, r.health]), [['unknown', 'timeout', null]], 'the read is 21 s old: fresh, but the 20 s budget is spent');
  assert.deepEqual([turns, priced.n], [1, 0], 'one turn, and the closes pass never ran');
  assert.deepEqual(messages(log), [['warn', `module A: minute ${M0} unknown (timeout)`]]);
});

test('the evaluation time is taken after the reads: swaps that take 31 s to read leave the read stale, no_score (V2.0 7.5)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const mono = { ms: 0 };
  const dbh = dbWithMethods(db, 'swaps', (prop) => { if (prop === 'find') mono.ms += 31_000; return null; });
  const { at } = await stepper({ dbh, monotonic: () => mono.ms });
  await at(T0);
  const [r] = await rows();
  assert.deepEqual([r.outcome, r.reason, r.health], ['no_score', 'stale_read', null]);
  assert.ok(r.at.getTime() >= T0 * 1000 + 31_000, 'the row is stamped when it was evaluated');
});

test('an error records the minute as unknown (error) and logs it without the error\'s text', async () => {
  const dbh = dbOverriding(db, 'swaps', 'find', () => { throw new Error('read failed at https://rpc.example/KEY123'); });
  const { at, log } = await stepper({ dbh });
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  await at(T0);
  const [r] = await rows();
  assert.deepEqual([r.outcome, r.reason, r.verdict, r.health, r.timeframe], ['unknown', 'error', 'none', null, null]);
  assert.deepEqual(messages(log), [['warn', `module A: minute ${M0} unknown (error)`]]);
  assert.ok(!JSON.stringify(log.lines).includes('KEY123'));
  assert.equal((await stored()).last.outcome, 'unknown');
});

test('a read over budget records the minute as unknown (timeout); the slot stays busy until the read settles, so the next minute is skipped and logged', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  let release;
  const held = new Promise((r) => { release = r; });
  const dbh = dbOverriding(db, 'corpus_launches', 'findOne', async (call, args) => { await held; return call(...args); });
  const timers = manualTimers();
  const { kick, step, log } = await stepper({ dbh, budgetMs: 50, timers });
  const first = await kick(T0);
  assert.ok(first.job);
  await until(() => timers.has(50));
  timers.fire(50);
  await until(async () => (await rows()).length === 1);
  assert.deepEqual(await kick(T0 + 60), { job: null }, 'busy: the late read has not settled');
  release();
  await first.job;
  await kick(T0 + 120);
  await step.settled();
  assert.deepEqual((await rows()).map((r) => [r.minute, r.outcome, r.reason]), [[M0, 'unknown', 'timeout'], [M0 + 2, 'scored', null]]);
  assert.deepEqual(messages(log), [['warn', `module A: minute ${M0} unknown (timeout)`], ['warn', `module A: minute ${M0 + 1} skipped (busy)`]]);
});

test('a record that fails is logged, nothing else is written, and the next minute runs', async () => {
  let inserts = 0;
  const dbh = dbOverriding(db, 'module_scores', 'insertOne', async () => { inserts += 1; throw new Error('E11000 mongodb://user:SECRET@host'); });
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const { at, log } = await stepper({ dbh });
  await at(T0);
  assert.deepEqual(messages(log), [['error', `module A: minute ${M0} could not be recorded`]]);
  assert.deepEqual([await stored(), await db.collection('events').countDocuments({ type: 'module_a' })], [undefined, 0]);
  assert.ok((await at(T0 + 60)).job, 'the step is not stuck');
  assert.equal(inserts, 2);
  assert.ok(!JSON.stringify(log.lines).includes('SECRET'));
});

test('a record over its budget is logged as late; the slot stays busy until it lands, so no record overlaps it', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  let release;
  const held = new Promise((r) => { release = r; });
  const dbh = dbOverriding(db, 'module_scores', 'insertOne', async (call, args) => { await held; return call(...args); });
  const timers = manualTimers();
  const { kick, step, log } = await stepper({ dbh, recordBudgetMs: 70, timers });
  const first = await kick(T0);
  await until(() => timers.has(70));
  timers.fire(70);
  await until(() => log.lines.length === 1);
  assert.deepEqual(await kick(T0 + 60), { job: null }, 'busy: the record has not landed');
  release();
  await first.job;
  assert.equal((await stored()).lastMinute, M0, 'the late record lands');
  await kick(T0 + 120);
  await step.settled();
  assert.equal((await stored()).lastMinute, M0 + 2);
  assert.deepEqual((await rows()).map((r) => r.minute), [M0, M0 + 2]);
  assert.deepEqual(messages(log), [['error', `module A: minute ${M0} recording late (timeout)`], ['warn', `module A: minute ${M0 + 1} skipped (busy)`]]);
});

test('no read for over 30 s: each wall-clock minute is recorded as no_score, so a waiting episode still expires (V2.0 9.2, 9.6)', async () => {
  const triggerSec = T0 + 60 - 6 * 3600; // the minute M0 + 1 ends 6 h after it
  const episode = {
    id: 2, state: 'wait', triggerSec, triggerMinute: triggerSec / 60 - 1, high: 0.0015, highMinute: triggerSec / 60 - 30, low: 0.001, d: 0.33, dmax: 0.33,
    severe: false, severeSec: null, approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  const { config, kick, at } = await stepper({ env: { ...ENV, A_FLOOR_MISS_WAIT: 'true' } });
  await getState(db, config);
  await patchState(db, { moduleA: { lastMinute: M0 - 1, coveredFrom: T0 - 7 * 3600, episodeCount: 2, episode, lastEnded: null } });
  assert.deepEqual(await kick(T0, { noRead: true }), { job: null }, 'one tick with no read waits');
  assert.deepEqual(await kick(T0 + 30, { noRead: true }), { job: null }, 'the last read is 30 s old: still waiting');
  await at(T0 + 61, { noRead: true });
  const [r] = await rows();
  assert.deepEqual([r.minute, r.outcome, r.reason, r.verdict, r.change], [M0 + 1, 'no_score', 'stale_read', 'expired', { from: 'wait', to: 'expired', reason: 'window_over' }]);
  assert.deepEqual([(await stored()).episode, (await stored()).lastEnded.lowFinal], [null, false]);
});

// Final review F1: a node that answers with an old head. Each tick reads fresh, but its block stays
// at T0 - 5. Once the block is over 30 s behind, the read is not fresh: the wall-clock minute is
// recorded, its gate says stale_read, and the clocks run (V2.0 9.2 "Clocks"). The grace runs from
// the head's own time (final review G1): the wall clock takes over 30 s after the block, at T0 + 25
// still fresh, at T0 + 30 the minute M0, which the head had not closed.
test('a head stuck 30 s and more behind the clock: each wall-clock minute is recorded as no_score (stale_read), so a waiting episode expires on time (V2.0 9.2, 9.6)', async () => {
  const triggerSec = T0 + 60 - 6 * 3600; // the minute M0 + 1 ends 6 h after it
  const episode = {
    id: 2, state: 'wait', triggerSec, triggerMinute: triggerSec / 60 - 1, high: 0.0015, highMinute: triggerSec / 60 - 30, low: 0.001, d: 0.33, dmax: 0.33,
    severe: false, severeSec: null, approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  const { config, kick, at } = await stepper({ env: { ...ENV, A_FLOOR_MISS_WAIT: 'true' } });
  await getState(db, config);
  await patchState(db, { moduleA: { lastMinute: M0 - 1, coveredFrom: T0 - 7 * 3600, episodeCount: 2, episode, lastEnded: null } });
  for (let s = T0; s <= T0 + 25; s += 5) assert.deepEqual(await kick(s, { head: T0 - 5 }), { job: null }, `${s - T0} s: the block's minute is recorded, and the head is 30 s behind or less`);
  assert.ok((await at(T0 + 30, { head: T0 - 5 })).job, '30 s: the head is 35 s behind, so the clock\'s minute M0 starts');
  for (let s = T0 + 35; s <= T0 + 55; s += 5) assert.deepEqual(await kick(s, { head: T0 - 5 }), { job: null }, `${s - T0} s: the clock's minute is recorded`);
  for (let s = T0 + 60; s <= T0 + 600; s += 5) await at(s, { head: T0 - 5 });
  const got = await rows();
  assert.deepEqual(got.map((r) => [r.minute, r.outcome, r.reason]), Array.from({ length: 11 }, (_, i) => [M0 + i, 'no_score', 'stale_read']));
  assert.deepEqual([got[0].verdict, got[0].change], ['wait', null], 'the minute M0 is recorded, not skipped');
  assert.deepEqual([got[1].verdict, got[1].change], ['expired', { from: 'wait', to: 'expired', reason: 'window_over' }], 'on time: the minute that ends 6 h after the trigger');
  assert.deepEqual([(await stored()).episode, (await stored()).lastEnded.endedSec, (await stored()).lastMinute], [null, T0 + 60, M0 + 10]);
});

// Final review G1 (F1's ruling: the stuck-head path is no worse than the no-read path). A node
// whose head freezes at T0 - 5, 5 s before the minute M0 closes, gets the same 30 s of grace,
// counted from the head's own block time, as a node that stops answering after its read at T0 - 5.
// Both record M0 at T0 + 30, so an episode due to expire at T0 expires at T0, not a minute late.
test('a head stuck at T0 - 5 gets the grace no read after T0 - 5 gets: the minute M0 is recorded and an episode due at T0 expires on time (final review G1; V2.0 9.2, 9.6)', async () => {
  const triggerSec = T0 - 6 * 3600; // the minute M0 ends 6 h after it
  const episode = {
    id: 2, state: 'wait', triggerSec, triggerMinute: triggerSec / 60 - 1, high: 0.0015, highMinute: triggerSec / 60 - 30, low: 0.001, d: 0.33, dmax: 0.33,
    severe: false, severeSec: null, approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  const run = async (stuck) => {
    await clearDatabase(db);
    const { config, at } = await stepper({ env: { ...ENV, A_FLOOR_MISS_WAIT: 'true' } });
    await getState(db, config);
    await patchState(db, { moduleA: { lastMinute: M0 - 1, coveredFrom: T0 - 7 * 3600, episodeCount: 2, episode, lastEnded: null } });
    const started = [];
    for (let s = T0 - 10; s <= T0 + 180; s += 5) {
      const after = stuck ? { head: T0 - 5 } : { noRead: true };
      if ((await at(s, s <= T0 - 5 ? {} : after)).job) started.push(s - T0);
    }
    const got = await rows();
    return {
      started, rows: got.map((r) => [r.minute - M0, r.outcome, r.reason, r.verdict]), change: got[0].change, endedSec: (await stored()).lastEnded.endedSec,
    };
  };
  const none = await run(false);
  const stuck = await run(true);
  assert.deepEqual(stuck.started, [30, 60, 120, 180], 'the clock takes over 30 s after the head\'s block, at T0 + 30');
  assert.deepEqual(stuck.rows.map((r) => r[0]), [0, 1, 2, 3], 'M0 is recorded, not skipped');
  assert.deepEqual([stuck.rows[0], stuck.change], [[0, 'no_score', 'stale_read', 'expired'], { from: 'wait', to: 'expired', reason: 'window_over' }]);
  assert.equal(stuck.endedSec, T0, 'on time: the minute that ends 6 h after the trigger');
  assert.deepEqual(stuck, none, 'the stuck head is no worse than no read');
});

// Final review G1: with the grace counted from the head's time, a fresh tick and a stale one can
// name different minutes. A head whose lag alternates around 30 s hands the minute to the block's
// path on one tick and to the clock's on the next: each minute is still recorded once, in order.
test('a head whose lag alternates around 30 s: each minute is recorded once, in order, none skipped (final review G1)', async () => {
  for (const [fresh, stale] of [[29, 31], [20, 40], [1, 59]]) {
    await clearDatabase(db);
    await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
    const { at } = await stepper({ monotonic: () => 0 });
    for (let s = T0; s <= T0 + 600; s += 5) await at(s, { head: s - ((s - T0) % 10 === 0 ? fresh : stale) });
    const minutes = (await rows()).map((r) => r.minute);
    const first = minutes[0];
    assert.deepEqual(minutes, Array.from({ length: minutes.length }, (_, i) => first + i), `lag ${fresh} s / ${stale} s: once each, in order, none skipped`);
    assert.ok(first <= M0 && minutes.at(-1) >= M0 + 8, `lag ${fresh} s / ${stale} s: the 10 minutes are covered`);
  }
});

// Final review H1: load-balanced RPC backends can answer with heads out of order. A fresh head
// older than one already seen does not move the grace back: it runs from the newest fresh head.
// Each tick's head is 2 s behind, but at :00 a backend answers 29 s behind (still fresh) and the
// read at :05 fails. The newest head is then 12 s old, so the tick waits, and the next fresh read
// scores the minute: none is recorded stale_read.
test('a fresh head older than the newest seen does not move the grace back: a missed read after it records no minute as stale_read (final review H1)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const { at } = await stepper({ monotonic: () => 0 });
  for (let s = T0 - 10; s <= T0 + 600; s += 5) {
    const sec = (s - T0) % 60;
    await at(s, sec === 5 ? { noRead: true } : { head: s - (sec === 0 ? 29 : 2) });
  }
  assert.deepEqual((await rows()).map((r) => [r.minute, r.outcome, r.reason]), Array.from({ length: 11 }, (_, i) => [M0 - 1 + i, 'scored', null]));
});

test('a head up to 30 s behind the clock is fresh: the minute is still the block\'s, and it is scored as before (Module A plan, spec point 3)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const { at } = await stepper({ monotonic: () => 0 });
  await at(T0 + 25, { head: T0 - 5 }); // the wall clock's minute would be M0
  await at(T0 + 85, { head: T0 + 55 }); // and here M0 + 1
  assert.deepEqual((await rows()).map((r) => [r.minute, r.outcome, r.reason]), [[M0 - 1, 'scored', null], [M0, 'scored', null]]);
});

// Final review F3: the coverage start while the own token's backfill runs (src/learn/corpus.js
// backfillOwn) is a stand-in, marked provisional. No minute is scored on it (V2.0 9.3 fails closed:
// the token's age and its older history are not known), and it is read again from the stored swaps
// once the backfill is done. The backfill's swap is older than any the agent stored.
const TOKEN = '0x7e57000000000000000000000000000000007e57';
const POOL = Object.freeze({ token: TOKEN });
const RUNNING = Object.freeze({ token: TOKEN, from: 1, until: 100, cursor: 50 });
const OLDEST = T0 - 3 * 86400;

test('a coverage start set while the own backfill runs is a provisional stand-in: no minute is scored on it and no stored swap is read; once the backfill is done the start is read again (final review F3; V2.0 9.3)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  await setOwnBackfill(db, RUNNING);
  const spy = spyDb(db);
  const { at } = await stepper({ dbh: spy.db, poolInfo: POOL });
  await at(T0);
  await at(T0 + 60);
  assert.deepEqual((await rows()).map((r) => [r.minute, r.outcome, r.reason, r.health, r.timeframe]), [
    [M0, 'no_score', 'backfill_running', null, null], [M0 + 1, 'no_score', 'backfill_running', null, null],
  ]);
  assert.deepEqual([(await stored()).coveredFrom, (await stored()).coverageProvisional, spy.readsOf('swaps').length], [T0 + 1, true, 0]);
  await insertSwaps(db, [swapAt(OLDEST, 0.001)]);
  await setOwnBackfill(db, { cursor: 100 });
  await at(T0 + 120);
  const last = (await rows()).at(-1);
  assert.deepEqual([last.minute, last.outcome, last.ageSec], [M0 + 2, 'scored', T0 + 120 - OLDEST], 'the age runs from the backfill\'s oldest swap');
  assert.equal(last.trigger.high, 0.001);
  assert.deepEqual([(await stored()).coveredFrom, (await stored()).coverageProvisional], [OLDEST, false]);
});

test('a provisional start restored after a restart stays unscored while the backfill runs, and is read again once it is done (final review F3)', async () => {
  await insertSwaps(db, [swapAt(OLDEST, 0.001), swapAt(T0 - 3590, 0.001)]);
  await setOwnBackfill(db, RUNNING);
  const { config, at } = await stepper({ poolInfo: POOL });
  await getState(db, config);
  await patchState(db, { moduleA: { lastMinute: M0 - 1, coveredFrom: T0 - 600, coverageProvisional: true, episodeCount: 0, episode: null, lastEnded: null } });
  await at(T0);
  assert.deepEqual([(await rows()).map((r) => r.reason), (await stored()).coveredFrom, (await stored()).coverageProvisional], [['backfill_running'], T0 - 600, true]);
  await setOwnBackfill(db, { cursor: 100 });
  await at(T0 + 60);
  assert.deepEqual((await rows()).map((r) => [r.minute, r.outcome]), [[M0, 'no_score'], [M0 + 1, 'scored']]);
  assert.deepEqual([(await stored()).coveredFrom, (await stored()).coverageProvisional], [OLDEST, false]);
});

test('a state.moduleA from before the provisional mark restores safely: its start counts as provisional until the backfill is known done (final review F3)', async () => {
  const OLD = Object.freeze({ lastMinute: M0 - 1, coveredFrom: T0 - 600, episodeCount: 0, episode: null, lastEnded: null });
  const restored = async (backfill) => {
    await clearDatabase(db);
    await insertSwaps(db, [swapAt(OLDEST, 0.001), swapAt(T0 - 3590, 0.001)]);
    if (backfill) await setOwnBackfill(db, backfill);
    const { config, at } = await stepper({ poolInfo: POOL });
    await getState(db, config);
    await patchState(db, { moduleA: OLD });
    await at(T0);
    const [r] = await rows();
    return [r.outcome, r.reason, (await stored()).coveredFrom, (await stored()).coverageProvisional];
  };
  assert.deepEqual(await restored(RUNNING), ['no_score', 'backfill_running', T0 - 600, true], 'the backfill runs: kept, and not scored');
  assert.deepEqual(await restored({ ...RUNNING, cursor: 100 }), ['scored', null, OLDEST, false], 'the backfill is done: read again');
  assert.deepEqual(await restored(null), ['scored', null, OLDEST, false], 'no backfill');
  assert.deepEqual(await restored({ ...RUNNING, token: '0x00000000000000000000000000000000000000f1' }), ['scored', null, OLDEST, false], 'another token\'s backfill');
});

// Final review F3, round 2: the learner (a separate process) makes the own backfill's job only once
// its launch scan finds the launch, which can be after Module A's first minutes. So the job is read
// every minute. The backfill adds a swap 20 days old (so the token is not young) and one 2 h old at
// a higher price (inside the 24 h high, so only a swaps read made after it sees it).
const AGED = T0 - 20 * 86400;
const BACKFILLED = T0 - 7200;

test('a backfill that starts after the start was settled: its minutes are unscored, and once it is done the start and the swaps are read again, once (final review F3, round 2; V2.0 9.3)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const spy = spyDb(db);
  const { at } = await stepper({ dbh: spy.db, poolInfo: POOL });
  await at(T0);
  assert.deepEqual([(await rows()).map((r) => r.outcome), (await stored()).coveredFrom, (await stored()).coverageProvisional], [['scored'], T0 - 3590, false], 'no backfill yet: the oldest stored swap');
  await setOwnBackfill(db, RUNNING);
  await at(T0 + 60);
  assert.deepEqual((await rows()).map((r) => [r.minute, r.outcome, r.reason]).at(-1), [M0 + 1, 'no_score', 'backfill_running'], 'the backfill runs: not scored');
  assert.deepEqual([(await stored()).coveredFrom, (await stored()).coverageProvisional], [T0 - 3590, true]);
  await insertSwaps(db, [swapAt(AGED, 0.001), swapAt(BACKFILLED, 0.0012)]);
  await setOwnBackfill(db, { cursor: 100 });
  const before = spy.readsOf('swaps').length;
  await at(T0 + 120);
  const last = (await rows()).at(-1);
  assert.deepEqual([last.minute, last.outcome, last.ageSec, last.young, last.mark], [M0 + 2, 'scored', T0 + 120 - AGED, false, 80], 'the age runs from the backfill\'s oldest swap');
  assert.equal(last.trigger.high, 0.0012, 'the swaps are read again: the backfilled swap inside the 24 h is the high');
  assert.ok(spy.readsOf('swaps').length > before, 'read from the database');
  assert.deepEqual([(await stored()).coveredFrom, (await stored()).coverageProvisional], [AGED, false]);
  const read = spy.readsOf('swaps').length;
  await at(T0 + 180);
  assert.deepEqual([(await rows()).at(-1).outcome, spy.readsOf('swaps').length], ['scored', read], 'read once: the next minute reads only the tape');
});

test('a backfill that starts and finishes between two minutes is seen once it is done: the start and the swaps are read again (final review F3, round 2)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const { at } = await stepper({ poolInfo: POOL });
  await at(T0);
  await insertSwaps(db, [swapAt(AGED, 0.001), swapAt(BACKFILLED, 0.0012)]);
  await setOwnBackfill(db, { ...RUNNING, cursor: 100 });
  await at(T0 + 60);
  assert.deepEqual((await rows()).map((r) => [r.minute, r.outcome, r.ageSec, r.young, r.trigger.high]), [
    [M0, 'scored', 3590, true, 0.001], [M0 + 1, 'scored', T0 + 60 - AGED, false, 0.0012],
  ]);
  assert.deepEqual([(await stored()).coveredFrom, (await stored()).coverageProvisional], [AGED, false]);
});

test('a final start restored after a restart is read again when the backfill ran while the agent was stopped, and turns provisional while it runs (final review F3, round 2)', async () => {
  const FINAL = Object.freeze({ lastMinute: M0 - 1, coveredFrom: T0 - 3590, coverageProvisional: false, episodeCount: 0, episode: null, lastEnded: null });
  const restored = async (backfill) => {
    await clearDatabase(db);
    await insertSwaps(db, [swapAt(AGED, 0.001), swapAt(T0 - 3590, 0.001)]);
    await setOwnBackfill(db, backfill);
    const { config, at } = await stepper({ poolInfo: POOL });
    await getState(db, config);
    await patchState(db, { moduleA: FINAL });
    await at(T0);
    const [r] = await rows();
    return [r.outcome, r.reason, (await stored()).coveredFrom, (await stored()).coverageProvisional];
  };
  assert.deepEqual(await restored({ ...RUNNING, cursor: 100 }), ['scored', null, AGED, false], 'the backfill ran while the agent was stopped: read again');
  assert.deepEqual(await restored(RUNNING), ['no_score', 'backfill_running', T0 - 3590, true], 'the backfill runs: provisional, and not scored');
});

test('with the lease lost it writes nothing; once closed it starts nothing', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  let lease = false;
  const { at, step, log } = await stepper({ canWrite: () => lease });
  assert.ok((await at(T0)).job);
  assert.deepEqual([(await rows()).length, await stored(), await db.collection('events').countDocuments({ type: 'module_a' })], [0, undefined, 0]);
  lease = true;
  step.close();
  assert.deepEqual(await at(T0 + 60), { job: null });
  assert.deepEqual([(await rows()).length, log.lines], [0, []]);
});

test('the flags: every pause but Claude\'s holds the episode, the kill too; only the rules\' manipulated vetoes (V2.0 9.6: AI never changes a state); the anti-snipe window blocks', () => {
  const NOW = T0 * 1000;
  const m = mAt(T0);
  const base = { pauses: {}, kill: null };
  assert.deepEqual(flagsOf(base, NOW, m), { paused: false, antiSnipe: false, manipulated: false });
  assert.equal(flagsOf({ ...base, pauses: { operator: { reason: 'op', until: null } } }, NOW, m).paused, true);
  assert.equal(flagsOf({ ...base, kill: { reason: 'kill' } }, NOW, m).paused, true);
  assert.equal(flagsOf({ ...base, pauses: { claude: { reason: 'ai', until: new Date(NOW + 60_000) } } }, NOW, m).paused, false, 'Claude\'s pause');
  assert.equal(flagsOf(base, NOW, { ...m, effective: { ...CALM, state: 'manipulated', source: 'rules' } }).manipulated, true);
  assert.equal(flagsOf(base, NOW, { ...m, effective: { ...CALM, state: 'manipulated', source: 'claude' } }).manipulated, false, 'Claude\'s view alone');
  assert.equal(flagsOf(base, NOW, { ...m, read: { ...m.read, earlyBuyFeeUntil: T0 + 60 } }).antiSnipe, true);
});

test('a restart: the stored minute is not evaluated twice; coverage and an open episode carry on', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const one = await stepper();
  await one.at(T0);
  const episode = {
    id: 4, state: 'wait', triggerSec: T0 - 600, triggerMinute: M0 - 10, high: 0.0015, highMinute: M0 - 30, low: 0.001, d: 0.33, dmax: 0.33, severe: false,
    severeSec: null, approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  await patchState(db, { moduleA: { ...(await stored()), episode, episodeCount: 4 } });
  const two = await stepper();
  assert.equal((await two.at(T0 + 5)).job, null, 'minute M0 is already recorded');
  await two.at(T0 + 60);
  const last = (await rows()).at(-1);
  assert.deepEqual([last.minute, last.episode.id, (await stored()).coveredFrom], [M0 + 1, 4, T0 - 3590]);
});
