'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { acquireLock, renewLock, releaseLock } = require('./lock');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => { await mongo.db.collection('locks').deleteMany({}); });

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const lock = () => mongo.db.collection('locks').findOne({ _id: 'agent' });

test('acquire when absent, re-acquire while ours, refuse while another owner holds it', async () => {
  const { db } = mongo;
  assert.equal(await acquireLock(db, 'aaa', 60_000, { nowMs: T0 }), true);
  assert.deepEqual(await lock(), { _id: 'agent', owner: 'aaa', expiresAt: new Date(T0 + 60_000) });
  assert.equal(await acquireLock(db, 'aaa', 60_000, { nowMs: T0 + 1000 }), true);
  assert.equal((await lock()).expiresAt.getTime(), T0 + 61_000);
  assert.equal(await acquireLock(db, 'bbb', 60_000, { nowMs: T0 + 1000 }), false);
  assert.equal((await lock()).owner, 'aaa');
});

test('an expired lease is taken by another owner, and the old owner can neither renew nor release it', async () => {
  const { db } = mongo;
  assert.equal(await acquireLock(db, 'old', 60_000, { nowMs: T0 }), true);
  assert.equal(await acquireLock(db, 'new', 60_000, { nowMs: T0 + 60_001 }), true);
  assert.equal((await lock()).owner, 'new');
  assert.equal(await renewLock(db, 'old', 60_000, { nowMs: T0 + 60_002 }), false);
  await releaseLock(db, 'old');
  assert.equal((await lock()).owner, 'new');
});

test('renew extends our lease; release removes only our own lock', async () => {
  const { db } = mongo;
  await acquireLock(db, 'aaa', 60_000, { nowMs: T0 });
  assert.equal(await renewLock(db, 'aaa', 60_000, { nowMs: T0 + 30_000 }), true);
  assert.equal((await lock()).expiresAt.getTime(), T0 + 90_000);
  await releaseLock(db, 'bbb');
  assert.equal((await lock()).owner, 'aaa');
  await releaseLock(db, 'aaa');
  assert.equal(await lock(), null);
  assert.equal(await renewLock(db, 'aaa', 60_000, { nowMs: T0 + 31_000 }), false, 'nothing to renew once released');
});

test('the default lease is 60 s from the real clock', async () => {
  const before = Date.now();
  assert.equal(await acquireLock(mongo.db, 'ccc'), true);
  const exp = (await lock()).expiresAt.getTime();
  assert.ok(exp >= before + 60_000 && exp <= Date.now() + 60_000);
});

test('a lock id keeps leases apart: the learner\'s lease neither blocks, renews nor releases the agent\'s', async () => {
  const { db } = mongo;
  assert.equal(await acquireLock(db, 'agent-1', 60_000, { nowMs: T0 }), true);
  assert.equal(await acquireLock(db, 'learner-1', 60_000, { nowMs: T0, id: 'learner' }), true);
  assert.equal(await acquireLock(db, 'learner-2', 60_000, { nowMs: T0 + 1000, id: 'learner' }), false, 'one learner at a time');
  assert.deepEqual(await db.collection('locks').findOne({ _id: 'learner' }), { _id: 'learner', owner: 'learner-1', expiresAt: new Date(T0 + 60_000) });
  assert.equal(await renewLock(db, 'learner-1', 60_000, { nowMs: T0 + 2000 }), false, 'without an id it is the agent\'s lock');
  assert.equal(await renewLock(db, 'learner-1', 60_000, { nowMs: T0 + 2000, id: 'learner' }), true);
  assert.equal((await db.collection('locks').findOne({ _id: 'learner' })).expiresAt.getTime(), T0 + 62_000);
  await releaseLock(db, 'learner-1');
  assert.ok(await db.collection('locks').findOne({ _id: 'learner' }), 'a release without the id leaves the learner lock alone');
  await releaseLock(db, 'learner-1', { id: 'learner' });
  assert.equal(await db.collection('locks').findOne({ _id: 'learner' }), null);
  assert.deepEqual(await lock(), { _id: 'agent', owner: 'agent-1', expiresAt: new Date(T0 + 60_000) });
});

test('an expired lease is still renewed by its owner until another process takes it', async () => {
  const { db } = mongo;
  assert.equal(await acquireLock(db, 'aaa', 60_000, { nowMs: T0 }), true);
  assert.equal(await renewLock(db, 'aaa', 60_000, { nowMs: T0 + 120_000 }), true);
  assert.equal((await lock()).expiresAt.getTime(), T0 + 180_000);
});
