'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { traderA, traderB, agentFor, lock, setupDb, startOnce } = require('../../test/helpers/agentHarness');
const { clearDatabase } = require('../../test/helpers/mongo');
const { dbOverriding } = require('../../test/helpers/dbProxy');
const { acquireLock } = require('../db/lock');

// Module A in the tick, end to end on the fake chain, on paper (Module A plan, Task 9; hard lines).
// The scenario is Module B's (src/agent/tick.moduleB.test.js): the candle strategy with the modes on,
// LOW buying at half size, a minute a tick from 12:00, a dip at 12:37:10 bought once its candle
// closes, then `after` ticks a minute apart. Every run with A_SCORES on is compared with the same
// ticks with it off.
let db;
setupDb((d) => { db = d; });

const CANDLE = { STRATEGY_MODE: 'candle', CANDLE_DELAY_MAX_SEC: '0', CANDLE_SIZE_JITTER_PCT: '0', DEPTH_EVERY_TICKS: '1' };
const MODES_LOW50 = { ...CANDLE, B_MODES: 'true', CANDLE_MIN_FLOW_QUOTE: '0.5', B_LOW_SHARE_SCALE_PCT: '50' };
const A_ON = { A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
// The 1% dip opens an episode: no minimum age, a 0.5% trigger, and its floor miss waits.
const A_EPISODE = { ...A_ON, A_MIN_AGE_H: '0', A_TRIGGER_MIN_PCT: '0.5', A_FLOOR_MISS_WAIT: 'true' };

// Ticks `stride` seconds apart until `sec` have passed. With `settle`, each tick waits for Module A's
// minute before the clock moves; without it, the minute runs beside the next ticks, as it does live.
async function run(a, sec, stride, settle) {
  for (let t = 0; t < sec; t += stride) {
    await a.agent.tick();
    if (settle) await a.agent.moduleASettled();
    a.clock.advance(stride * 1000);
  }
}
async function dipAt1237(env, { agentDb = null, settle = true, after = 0 } = {}) {
  const a = await agentFor({ env, ...(agentDb ? { agentDb } : {}) });
  await lock(a);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 20 });
  await run(a, 37 * 60, 60, settle);
  await run(a, 10, 5, settle);
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 55, 5, settle);
  await run(a, after * 60, 60, settle);
  return a;
}
// What the agent did, Module A's own records left out: every decision, trade and portfolio row, the
// whole state document but state.moduleA, each event's type, the RPC methods it called, its sends.
async function outcome(a) {
  const strip = (rows, ...drop) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== '_id' && !drop.includes(k))));
  const { _id, moduleA, ...state } = (await db.collection('state').findOne({ _id: 'agent' })) || {};
  return {
    decisions: strip(await db.collection('decisions').find().sort({ id: 1 }).toArray()),
    trades: strip(await db.collection('trades').find().sort({ id: 1 }).toArray()),
    portfolio: strip(await db.collection('portfolio').find().sort({ _id: 1 }).toArray(), 'updatedAt'),
    state,
    events: (await db.collection('events').find().sort({ seq: 1 }).toArray()).map((e) => e.type).filter((t) => t !== 'module_a'),
    rpc: a.world.rpc.calls.map((c) => c.method),
    sends: a.sends.length,
  };
}
// The off run of a scenario, once per file; the database is cleared after it.
const offRuns = new Map();
async function offOutcome(env, after = 0) {
  const key = JSON.stringify({ env, after });
  if (!offRuns.has(key)) {
    const off = await dipAt1237(env, { after });
    assert.equal(((await db.collection('state').findOne({ _id: 'agent' })) || {}).moduleA, undefined);
    assert.equal(await db.collection('module_scores').countDocuments(), 0);
    offRuns.set(key, await outcome(off));
  }
  await clearDatabase(db);
  return offRuns.get(key);
}
const moduleALines = (a) => a.log.lines.filter((l) => l.message.startsWith('module A'));
const scoreRows = () => db.collection('module_scores').find().sort({ id: 1 }).toArray();

test('A_SCORES off and on, each minute run beside the next ticks: the same decisions, trades, portfolio, state, events, RPC calls and sends (hard line)', async () => {
  for (const env of [CANDLE, MODES_LOW50]) {
    const before = await offOutcome(env);
    const on = await dipAt1237({ ...env, ...A_ON }, { settle: false });
    await on.agent.moduleASettled();
    assert.deepEqual(await outcome(on), before, JSON.stringify(env));
    const rows = await scoreRows();
    assert.ok(rows.length >= 20, `${rows.length} rows of 39 minutes: a minute still busy is skipped`);
    for (let k = 1; k < rows.length; k += 1) assert.ok(rows[k].minute > rows[k - 1].minute);
    for (const r of rows) {
      assert.deepEqual([r.outcome, r.verdict, r.young], ['scored', 'none', true]);
      assert.ok(r.trigger.reasons.includes('too_young'));
      assert.equal(r.health.metrics.h2.value, 1, 'the fake pool\'s seed is out of range: all its liquidity is removable');
    }
    assert.equal((await db.collection('state').findOne({ _id: 'agent' })).moduleA.lastMinute, rows.at(-1).minute);
    assert.equal(await db.collection('events').countDocuments({ type: 'module_a' }), rows.length);
    for (const l of moduleALines(on)) assert.match(l.message, /^module A: minute \d+ skipped \(busy\)$/);
    await clearDatabase(db);
  }
  assert.equal((await offOutcome(MODES_LOW50)).trades.length, 1, 'Module B\'s scenario: one trade');
});

test('an episode opened and waiting changes nothing the agent does, whether each minute settles before the next tick or runs beside it (V2.0 9.2, 9.6; hard line)', async () => {
  const before = await offOutcome(MODES_LOW50, 3);
  for (const settle of [true, false]) {
    const on = await dipAt1237({ ...MODES_LOW50, ...A_EPISODE }, { settle, after: 3 });
    await on.agent.moduleASettled();
    assert.deepEqual(await outcome(on), before, `settle ${settle}`);
    if (settle) {
      const open = (await scoreRows()).filter((r) => r.episode !== null);
      assert.ok(open.length >= 2, `${open.length} rows with the episode`);
      assert.deepEqual(open.map((r) => r.verdict), open.map(() => 'wait'));
      assert.deepEqual(open[0].change, { from: 'candidate', to: 'wait', reason: null });
      assert.equal((await db.collection('state').findOne({ _id: 'agent' })).moduleA.episode.state, 'wait');
    }
    await clearDatabase(db);
  }
});

test('a Module A record that fails changes nothing the agent does: a log line each minute, no error text', async () => {
  const before = await offOutcome(MODES_LOW50);
  let inserts = 0;
  const a = await dipAt1237({ ...MODES_LOW50, ...A_ON }, { agentDb: dbOverriding(db, 'module_scores', 'insertOne', async () => { inserts += 1; throw new Error('E11000 at mongodb://user:SECRET@host'); }) });
  assert.deepEqual(await outcome(a), before);
  assert.ok(inserts >= 30, `${inserts} inserts`);
  const lines = moduleALines(a);
  assert.equal(lines.length, inserts);
  for (const l of lines) assert.match(l.message, /^module A: minute \d+ could not be recorded$/);
  assert.ok(!JSON.stringify(a.log.lines).includes('SECRET'));
  assert.equal(((await db.collection('state').findOne({ _id: 'agent' })) || {}).moduleA, undefined);
});

test('a Module A record that never lands delays no tick: the agent does the same, and every later minute is skipped and logged while the first holds the slot', async () => {
  const before = await offOutcome(MODES_LOW50);
  let inserts = 0;
  const a = await dipAt1237({ ...MODES_LOW50, ...A_ON }, { agentDb: dbOverriding(db, 'module_scores', 'insertOne', () => { inserts += 1; return new Promise(() => {}); }), settle: false });
  assert.deepEqual(await outcome(a), before);
  assert.equal(inserts, 1, 'the first minute hangs; no later one starts');
  assert.equal(await db.collection('module_scores').countDocuments(), 0);
  const lines = moduleALines(a);
  assert.ok(lines.length >= 30, `${lines.length} lines`);
  for (const l of lines) assert.match(l.message, /^module A: minute \d+ skipped \(busy\)$/);
});

test('start() and stop(): the run waits for the minute in flight, records it, then releases the lock', async () => {
  const a = await startOnce({ env: { ...CANDLE, ...A_ON } });
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 20 });
  await a.agent.start();
  assert.equal(await db.collection('module_scores').countDocuments(), 1);
  assert.equal(await acquireLock(db, 'someone-else', 60_000, { nowMs: a.clock.now() }), true, 'the lock is free');
});
