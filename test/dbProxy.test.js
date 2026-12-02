'use strict';
// The collection-proxy helpers (test/helpers/dbProxy.js), one shared copy (final review M14).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, clearDatabase } = require('./helpers/mongo');
const { dbFailing, dbWithMethods } = require('./helpers/dbProxy');

let mongo;
test.before(async () => { mongo = await startMongo({ indexes: false }); });
test.beforeEach(async () => { await clearDatabase(mongo.db); });
test.after(async () => { await mongo.stop(); });

test('dbFailing on a cursor method hands back a cursor, as the driver does, whose read fails', async () => {
  const { db } = mongo;
  await db.collection('t').insertOne({ a: 1 });
  const failing = dbFailing(db, 't', 'find', 1, 'read failed');
  const cursor = failing.collection('t').find({}).sort({ a: 1 }); // no throw, no promise: a cursor
  await assert.rejects(cursor.toArray(), /read failed/);
  assert.deepEqual((await failing.collection('t').find({}, { projection: { _id: 0 } }).toArray()), [{ a: 1 }], 'only the first call fails');
  await assert.rejects(dbFailing(db, 't', 'findOne', 1, 'one failed').collection('t').findOne({}), /one failed/);
});

test('dbWithMethods wraps the methods of one or several collections; others pass through', async () => {
  const { db } = mongo;
  let reads = 0;
  const counted = dbWithMethods(db, ['a', 'b'], (prop, call) => (prop === 'findOne' ? (...args) => { reads += 1; return call(...args); } : null));
  await counted.collection('a').findOne({});
  await counted.collection('b').findOne({});
  await counted.collection('c').findOne({});
  await counted.collection('a').insertOne({ x: 1 });
  assert.equal(reads, 2);
  assert.equal(await db.collection('a').countDocuments(), 1);
});
