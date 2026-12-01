'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { insertCommand, pendingCommands, finishCommand, noteCommand, listCommands } = require('./commands');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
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
  for (let i = 0; i < 3; i++) await insertCommand(db, { type: 'resume', by: 'x' });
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
