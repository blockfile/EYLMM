'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { insertCommand, pendingCommands, setCommandPlan, finishCommand, noteCommand, listCommands } = require('./commands');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.beforeEach(async () => { if (mongo) await clearDatabase(mongo.db); });
test.after(async () => { if (mongo) await mongo.stop(); });

test('a command is inserted pending with the next id, and pending ones come back oldest first', async () => {
  const { db } = mongo;
  const a = await insertCommand(db, { type: 'pause', body: { reason: 'manual' }, by: 'ab12cd34' });
  const b = await insertCommand(db, { type: 'limits', body: { maxTradePct: 3 }, by: 'ab12cd34' });
  const c = await insertCommand(db, { type: 'intel_run', by: 'ab12cd34' });
  assert.deepEqual([a.id, b.id, c.id], [1, 2, 3]);
  assert.equal(a.status, 'pending');
  assert.equal(a.result, null);
  assert.equal(a.appliedAt, null);
  assert.ok(a.at instanceof Date);
  assert.deepEqual(c.body, {});
  assert.deepEqual((await pendingCommands(db)).map((x) => x.id), [1, 2, 3]);
  assert.equal((await pendingCommands(db))[0]._id, undefined);
});

test('finishCommand applies or rejects a pending command once', async () => {
  const { db } = mongo;
  for (const type of ['pause', 'limits', 'intel_run']) await insertCommand(db, { type, by: 'ab12cd34' });
  const done = await finishCommand(db, 1, { status: 'applied', result: { paused: true } });
  assert.equal(done.status, 'applied');
  assert.deepEqual(done.result, { paused: true });
  assert.ok(done.appliedAt instanceof Date);
  const rejected = await finishCommand(db, 2, { status: 'rejected', result: { code: 'above_ceiling' } });
  assert.equal(rejected.status, 'rejected');
  assert.equal(await finishCommand(db, 1, { status: 'rejected' }), null, 'not pending any more');
  assert.deepEqual((await pendingCommands(db)).map((x) => x.id), [3]);
  await assert.rejects(finishCommand(db, 3, { status: 'done' }), /must be applied or rejected/);
});

test('listCommands pages newest first by id', async () => {
  const { db } = mongo;
  for (let i = 0; i < 6; i++) await insertCommand(db, { type: 'resume', by: 'x' });
  assert.deepEqual((await listCommands(db)).map((x) => x.id), [6, 5, 4, 3, 2, 1]);
  assert.deepEqual((await listCommands(db, { limit: 2 })).map((x) => x.id), [6, 5]);
  assert.deepEqual((await listCommands(db, { limit: 2, before: 5 })).map((x) => x.id), [4, 3]);
  assert.equal((await listCommands(db, { limit: 1000 })).length, 6, 'limit is capped at 200, not refused');
});

test('an unknown command type is refused', async () => {
  await assert.rejects(insertCommand(mongo.db, { type: 'sell_everything', by: 'x' }), /unknown command type "sell_everything"/);
});

test('noteCommand adds fields to a finished command\'s result and keeps the rest', async () => {
  const { db } = mongo;
  const c = await insertCommand(db, { type: 'resume', body: {}, by: 'x' });
  await finishCommand(db, c.id, { status: 'applied', result: { cleared: ['kill'], rebaseline: ['drawdown'] } });
  const at = new Date('2026-12-01T12:00:00Z');
  const noted = await noteCommand(db, c.id, { rebaselined: { drawdown: { field: 'peakCapitalQuote', from: 1250, to: 1000, at } } });
  assert.deepEqual(noted.result, { cleared: ['kill'], rebaseline: ['drawdown'], rebaselined: { drawdown: { field: 'peakCapitalQuote', from: 1250, to: 1000, at } } });
  assert.equal(noted.status, 'applied');
  assert.equal(noted._id, undefined);
  assert.equal(await noteCommand(db, 9999, { x: 1 }), null);
});

test('the strategy and learning commands are accepted; pendingCommands keeps only some types, or leaves some out', async () => {
  const { db } = mongo;
  const learn = await insertCommand(db, { type: 'learning_run', by: 'ab12cd34' });
  const shadow = await insertCommand(db, { type: 'strategy_shadow', body: { versionId: 'v1.1' }, by: 'learner' });
  for (const type of ['strategy_propose', 'strategy_activate', 'strategy_reject', 'strategy_probation_pass', 'strategy_rollback']) {
    assert.equal((await insertCommand(db, { type, by: 'learner' })).status, 'pending', type);
  }
  assert.deepEqual((await pendingCommands(db, { types: ['learning_run'] })).map((c) => c.id), [learn.id]);
  const agentSide = (await pendingCommands(db, { excludeTypes: ['learning_run'] })).map((c) => c.id);
  assert.ok(agentSide.includes(shadow.id), 'the strategy command is the agent\'s');
  assert.ok(!agentSide.includes(learn.id), 'learning_run is left out');
  assert.deepEqual((await pendingCommands(db, { types: ['learning_run', 'strategy_shadow'], excludeTypes: ['strategy_shadow'] })).map((c) => c.id), [learn.id]);
  const all = (await pendingCommands(db)).map((c) => c.id);
  assert.ok(all.includes(learn.id) && all.includes(shadow.id), 'no option: every pending command');
  assert.deepEqual(all, [...all].sort((a, b) => a - b), 'oldest first');
});

test('setCommandPlan saves a plan on a pending command only, and the command carries it', async () => {
  const { db } = mongo;
  const c = await insertCommand(db, { type: 'strategy_propose', body: { versionId: 'v1.4' }, by: 'learner' });
  const plan = {
    patch: { strategy: { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null } },
    writes: [{ id: 'v1.4', from: 'shadow', to: 'proposed', extra: {} }],
  };
  assert.equal(await setCommandPlan(db, c.id, plan), true);
  assert.deepEqual((await pendingCommands(db)).find((x) => x.id === c.id).plan, plan);
  await finishCommand(db, c.id, { status: 'applied', result: {} });
  assert.equal(await setCommandPlan(db, c.id, { patch: {}, writes: [] }), false, 'finished: left as it was');
  assert.deepEqual((await listCommands(db, { limit: 1 }))[0].plan, plan);
  assert.equal(await setCommandPlan(db, 9999, plan), false, 'no such command');
});

// s1a-17: an id can be visible before a lower one (the ids come from a counter, the insert follows).
const rawCommand = (id, at, over = {}) => ({ id, type: 'pause', body: { reason: 'x' }, by: 'ab12cd34', at, status: 'pending', result: null, appliedAt: null, ...over });

test('a pending command behind an id that is not there yet is held for holdGapMs, then passed over', async () => {
  const { db } = mongo;
  const at = new Date('2026-12-01T12:00:00Z');
  await db.collection('commands').insertMany([rawCommand(1, at), rawCommand(3, at)]);
  const ids = async (nowMs, holdGapMs = 2000) => (await pendingCommands(db, { holdGapMs, nowMs })).map((c) => c.id);
  assert.deepEqual(await ids(at.getTime()), [1], 'id 2 may still be on its way');
  assert.deepEqual(await ids(at.getTime() + 1999), [1]);
  assert.deepEqual(await ids(at.getTime() + 2001), [1, 3], 'a gap older than 2 s is an insert that never happened');
  assert.deepEqual((await pendingCommands(db)).map((c) => c.id), [1, 3], 'with no hold, every pending command');
  assert.deepEqual((await pendingCommands(db, { holdGapMs: 0, nowMs: at.getTime() })).map((c) => c.id), [1, 3]);
});

test('a lone id 2 with no id 1 is held the same way; a finished lower id is not a gap', async () => {
  const { db } = mongo;
  const at = new Date('2026-12-01T12:00:00Z');
  await db.collection('commands').insertOne(rawCommand(2, at));
  assert.deepEqual(await pendingCommands(db, { holdGapMs: 2000, nowMs: at.getTime() }), []);
  assert.deepEqual((await pendingCommands(db, { holdGapMs: 2000, nowMs: at.getTime() + 2001 })).map((c) => c.id), [2]);
  await db.collection('commands').insertOne(rawCommand(1, at, { status: 'applied' }));
  assert.deepEqual((await pendingCommands(db, { holdGapMs: 2000, nowMs: at.getTime() })).map((c) => c.id), [2], 'id 1 exists, finished');
});

test('id 1 is never a gap: the first command is not held', async () => {
  const { db } = mongo;
  const at = new Date('2026-12-01T12:00:00Z');
  await db.collection('commands').insertOne(rawCommand(1, at));
  assert.deepEqual((await pendingCommands(db, { holdGapMs: 2000, nowMs: at.getTime() })).map((c) => c.id), [1]);
});
