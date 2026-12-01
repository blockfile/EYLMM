'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { emitEvent, eventsAfter, EVENT_TYPES } = require('./events');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });

test('events get increasing seqs and are read back after a seq, oldest first', async () => {
  const { db } = mongo;
  const a = await emitEvent(db, 'tick', { mid: 1.5 });
  const b = await emitEvent(db, 'decision', { id: 7 });
  const c = await emitEvent(db, 'status', { paused: true });
  assert.deepEqual([a, b, c], [1, 2, 3]);
  const after1 = await eventsAfter(db, 1);
  assert.deepEqual(after1.map((e) => [e.seq, e.type]), [[2, 'decision'], [3, 'status']]);
  assert.deepEqual(after1[0].data, { id: 7 });
  assert.ok(after1[0].at instanceof Date);
  assert.equal(after1[0]._id, undefined);
  assert.deepEqual((await eventsAfter(db, 0, 2)).map((e) => e.seq), [1, 2]);
  assert.deepEqual(await eventsAfter(db, 3), []);
});

test('an unknown event type is refused', async () => {
  await assert.rejects(emitEvent(mongo.db, 'trades', {}), /unknown event type "trades"/);
});

test('learning is an event type: a version or a cycle that moved on', async () => {
  const { db } = mongo;
  assert.ok(EVENT_TYPES.includes('learning'));
  const seq = await emitEvent(db, 'learning', { reason: 'proposed', versionId: 'v1.2', cycleId: null, detail: null });
  const [e] = await eventsAfter(db, seq - 1);
  assert.deepEqual([e.seq, e.type, e.data], [seq, 'learning', { reason: 'proposed', versionId: 'v1.2', cycleId: null, detail: null }]);
});
