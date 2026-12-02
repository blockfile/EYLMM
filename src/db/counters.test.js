'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { nextSeq } = require('./counters');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.beforeEach(async () => { await clearDatabase(mongo.db); }); // each test from empty collections (M14)
test.after(async () => { if (mongo) await mongo.stop(); });

test('each name counts 1, 2, 3 on its own', async () => {
  assert.equal(await nextSeq(mongo.db, 'decisions'), 1);
  assert.equal(await nextSeq(mongo.db, 'decisions'), 2);
  assert.equal(await nextSeq(mongo.db, 'trades'), 1);
  assert.equal(await nextSeq(mongo.db, 'decisions'), 3);
});

test('concurrent calls never hand out the same number', async () => {
  const got = await Promise.all(Array.from({ length: 25 }, () => nextSeq(mongo.db, 'events')));
  assert.deepEqual([...got].sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => i + 1));
});

test('a missing sequence document is an error, not undefined', async () => {
  const stub = { collection: () => ({ findOneAndUpdate: async () => null }) };
  await assert.rejects(nextSeq(stub, 'decisions'), /nextSeq: no sequence for "decisions"/);
});
