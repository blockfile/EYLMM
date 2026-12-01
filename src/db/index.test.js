'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { connect, ensureIndexes } = require('./index');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo({ indexes: false }); });
test.after(async () => { if (mongo) await mongo.stop(); });

const indexes = async (db, name) => (await db.collection(name).indexes()).filter((i) => i.name !== '_id_');
const find = (list, key) => list.find((i) => JSON.stringify(i.key) === JSON.stringify(key));

test('connect returns a client and the named database', async () => {
  const { client, db } = await connect(mongo.uri, 'elymm_connect');
  try {
    assert.equal(db.databaseName, 'elymm_connect');
    assert.deepEqual(await db.command({ ping: 1 }), { ok: 1 });
  } finally {
    await client.close();
  }
  await assert.rejects(connect('', 'x'), /needs a MongoDB uri/);
  await assert.rejects(connect(mongo.uri, ''), /needs a database name/);
});

test('ensureIndexes creates every shared-shape index, and running it twice is harmless', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  await ensureIndexes(db);
  assert.equal(find(await indexes(db, 'swaps'), { txHash: 1, logIndex: 1 }).unique, true);
  assert.equal(find(await indexes(db, 'snapshots'), { at: 1 }).expireAfterSeconds, 7 * 86400);
  assert.equal(find(await indexes(db, 'anomalies'), { key: 1 }).unique, true);
  assert.equal(find(await indexes(db, 'pnl_daily'), { mode: 1, day: 1 }).unique, true);
  assert.equal(find(await indexes(db, 'sends'), { cycle_id: 1, leg: 1, step: 1 }).unique, true);
  assert.equal(find(await indexes(db, 'events'), { seq: 1 }).unique, true);
  assert.equal(find(await indexes(db, 'events'), { at: 1 }).expireAfterSeconds, 86400);
  for (const name of ['intel', 'decisions', 'trades', 'funding', 'commands']) {
    assert.equal(find(await indexes(db, name), { id: 1 }).unique, true, name);
  }
});

test('the unique swap index refuses a second copy of a log', async () => {
  const swaps = mongo.db.collection('swaps');
  await swaps.insertOne({ txHash: '0x01', logIndex: 0 });
  await assert.rejects(swaps.insertOne({ txHash: '0x01', logIndex: 0 }), (e) => e.code === 11000);
});
