'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  insertLaunches, launchScanCursor, setLaunchScanCursor, allLaunches, getLaunch, activeCorpus, writeCorpus, setCorpusCursor,
  ownBackfill, setOwnBackfill, deleteCorpusSwapsBefore,
} = require('./corpus');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => {
  for (const name of ['corpus_launches', 'corpus_tokens', 'corpus_swaps']) await mongo.db.collection(name).deleteMany({});
});

const launch = (i, block) => ({ _id: `0xc${i}`, token: `0xc${i}`, poolId: `0xp${i}`, quote: '0xq', quoteIsCurrency0: true, block });
const token = (i, rank) => ({ _id: `0xc${i}`, token: `0xc${i}`, poolId: `0xp${i}`, reason: 'chosen', rank });

test('launches are stored once each, and the scan and own-backfill job documents are not launches', async () => {
  const { db } = mongo;
  assert.equal(await launchScanCursor(db), null);
  assert.equal(await insertLaunches(db, [launch(2, 20), launch(1, 10)]), 2);
  assert.equal(await insertLaunches(db, [launch(1, 99), launch(3, 30)]), 1, 'a launch already stored is left as it is');
  await setLaunchScanCursor(db, 500);
  await setOwnBackfill(db, { token: '0xc1', from: 10, until: 40, cursor: 9 });
  assert.equal(await launchScanCursor(db), 500);
  assert.deepEqual((await allLaunches(db)).map((l) => [l._id, l.block]), [['0xc1', 10], ['0xc2', 20], ['0xc3', 30]]);
  assert.equal((await getLaunch(db, '0xC1')).block, 10, 'looked up lowercase');
  assert.equal(await getLaunch(db, 'scan'), null);
  await setOwnBackfill(db, { cursor: 25 });
  const job = await ownBackfill(db);
  assert.deepEqual({ token: job.token, from: job.from, until: job.until, cursor: job.cursor }, { token: '0xc1', from: 10, until: 40, cursor: 25 });
});

test('writeCorpus makes the chosen active in rank order, keeps a re-chosen token\'s cursor, and retires the rest', async () => {
  const { db } = mongo;
  const first = await writeCorpus(db, [token(1, 0), token(2, 1)], new Date('2026-12-01T00:00:00Z'));
  assert.deepEqual(first.map((t) => [t._id, t.active, t.cursor]), [['0xc1', true, null], ['0xc2', true, null]]);
  await setCorpusCursor(db, '0xc2', 777);
  await setCorpusCursor(db, '0xc1', 555);
  const second = await writeCorpus(db, [token(3, 0), token(2, 1)], new Date('2026-12-08T00:00:00Z'));
  assert.deepEqual(second.map((t) => [t._id, t.cursor, t.chosenAt.toISOString()]), [
    ['0xc3', null, '2026-12-08T00:00:00.000Z'],
    ['0xc2', 777, '2026-12-08T00:00:00.000Z'],
  ]);
  const dropped = await db.collection('corpus_tokens').findOne({ _id: '0xc1' });
  assert.equal(dropped.active, false);
  assert.equal(dropped.cursor, 555, 'its cursor is kept');
  assert.deepEqual(await writeCorpus(db, [], new Date()), []);
});

test('ensureIndexes creates the corpus_swaps indexes, and the unique one refuses a second copy of a log', async () => {
  const { db } = mongo;
  const idx = await db.collection('corpus_swaps').indexes();
  const find = (key) => idx.find((i) => JSON.stringify(i.key) === JSON.stringify(key));
  assert.equal(find({ poolId: 1, txHash: 1, logIndex: 1 }).unique, true);
  assert.ok(find({ poolId: 1, blockTime: 1 }));
  assert.equal(find({ txHash: 1, logIndex: 1 }), undefined, 'every corpus read names its pool');
  assert.ok(find({ blockTime: 1 }));
  await db.collection('corpus_swaps').insertOne({ poolId: '0xp1', txHash: '0x01', logIndex: 0 });
  await assert.rejects(db.collection('corpus_swaps').insertOne({ poolId: '0xp1', txHash: '0x01', logIndex: 0 }), (e) => e.code === 11000);
});

test('deleteCorpusSwapsBefore deletes by block time', async () => {
  const { db } = mongo;
  await db.collection('corpus_swaps').insertMany([99, 100, 101].map((t, i) => ({ poolId: '0xp', txHash: `0x0${i}`, logIndex: 0, blockTime: t })));
  assert.equal(await deleteCorpusSwapsBefore(db, 100), 1);
  assert.deepEqual((await db.collection('corpus_swaps').find({}).sort({ blockTime: 1 }).toArray()).map((s) => s.blockTime), [100, 101]);
});
