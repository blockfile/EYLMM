'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { insertFunding, updateFunding, fundingPage, runningFunding } = require('./funding');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); }); // each test from empty collections (M14)
test.after(async () => { await mongo.stop(); });

test('insertFunding starts a running cycle; updateFunding returns the updated document', async () => {
  const at = new Date('2026-12-01T10:00:00Z');
  const doc = await insertFunding(db, { id: 1, mode: 'splitter', at });
  assert.deepEqual(doc, { id: 1, mode: 'splitter', at, status: 'running', claimedRaw: null, toTradingRaw: null, toOwnerRaw: null, steps: [], error: null });
  const done = await updateFunding(db, 1, { status: 'done', claimedRaw: '5', steps: [{ name: 'collect', hash: '0xab', status: 'mined' }] });
  assert.equal(done.status, 'done');
  assert.equal(done.claimedRaw, '5');
  assert.equal(done._id, undefined);
  assert.deepEqual(done.steps, [{ name: 'collect', hash: '0xab', status: 'mined' }]);
});

test('fundingPage pages newest first by id; runningFunding lists running cycles oldest first', async () => {
  await insertFunding(db, { id: 1, mode: 'splitter' });
  await updateFunding(db, 1, { status: 'done' });
  for (const id of [2, 3, 4]) await insertFunding(db, { id, mode: 'recipient' });
  await updateFunding(db, 3, { status: 'failed', error: 'refused' });
  assert.deepEqual((await fundingPage(db, { limit: 2 })).map((f) => f.id), [4, 3]);
  assert.deepEqual((await fundingPage(db, { limit: 2, before: 3 })).map((f) => f.id), [2, 1]);
  assert.deepEqual((await runningFunding(db)).map((f) => f.id), [2, 4]);
});
