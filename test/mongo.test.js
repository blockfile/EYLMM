'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, MONGOD_VERSION } = require('./helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });

// M14 (final review): the mongod version is pinned (test/helpers/mongo.js), so a new
// mongodb-memory-server default never downloads another binary during a test run.
test('the test mongod is the pinned version', async () => {
  const { version } = await mongo.db.admin().serverInfo();
  assert.equal(version, MONGOD_VERSION);
  assert.equal(MONGOD_VERSION, '7.0.24');
});

// The fixtures are dated by a fake clock, mongod's TTL monitor deletes by real time: with it on, a
// fixture older than a TTL index's window (events 1 day, snapshots 7 days) can vanish mid-test.
test('the test mongod runs with its TTL monitor off, and the TTL indexes still exist', async () => {
  const { ttlMonitorEnabled } = await mongo.db.admin().command({ getParameter: 1, ttlMonitorEnabled: 1 });
  assert.equal(ttlMonitorEnabled, false);
  const ttl = (await mongo.db.collection('events').indexes()).find((i) => i.expireAfterSeconds !== undefined);
  assert.ok(ttl, 'events keeps its TTL index');
});
