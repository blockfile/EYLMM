'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { insertSwaps, swapsSince, swapsPage, poolVolumeSince } = require('./swaps');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => { await mongo.db.collection('swaps').deleteMany({}); });

const swap = (blockNumber, logIndex, over = {}) => ({
  txHash: `0x${String(blockNumber).padStart(4, '0')}${'0'.repeat(60)}`, logIndex, blockNumber, blockTime: 1_000 + blockNumber,
  trader: '0x00000000000000000000000000000000000000aa', side: 'buy', quoteRaw: '1000000000000000000', tokenRaw: '2000000000000000000',
  quote: 1, token: 2, priceAfter: 0.5, feeRaw: '10000000000000000', protocolPartRaw: '3000000000000000', ours: false, ...over,
});

test('insertSwaps writes new swaps once and ignores ones already stored', async () => {
  const { db } = mongo;
  assert.equal(await insertSwaps(db, [swap(1, 0), swap(1, 1), swap(2, 0)]), 3);
  assert.equal(await insertSwaps(db, [swap(1, 1), swap(2, 0), swap(3, 0)]), 1);
  assert.equal(await db.collection('swaps').countDocuments(), 4);
  assert.equal(await insertSwaps(db, []), 0);
  const docs = [swap(4, 0)];
  await insertSwaps(db, docs);
  assert.equal(docs[0]._id, undefined, 'the caller\'s documents are not changed');
});

test('a stored swap is never overwritten by a second copy', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(5, 0, { trader: '0x00000000000000000000000000000000000000aa' })]);
  await insertSwaps(db, [swap(5, 0, { trader: '0x00000000000000000000000000000000000000bb' })]);
  assert.equal((await swapsSince(db, 0))[0].trader, '0x00000000000000000000000000000000000000aa');
});

test('swapsSince returns swaps from a block time, oldest first', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(3, 1), swap(1, 0), swap(3, 0), swap(2, 0)]);
  const got = await swapsSince(db, 1_002);
  assert.deepEqual(got.map((s) => [s.blockNumber, s.logIndex]), [[2, 0], [3, 0], [3, 1]]);
  assert.equal(got[0]._id, undefined);
});

test('swapsPage pages newest first by block and log index', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0), swap(2, 0), swap(2, 1), swap(3, 0)]);
  const key = (s) => `${s.blockNumber}:${s.logIndex}`;
  assert.deepEqual((await swapsPage(db)).map(key), ['3:0', '2:1', '2:0', '1:0']);
  assert.deepEqual((await swapsPage(db, { limit: 2 })).map(key), ['3:0', '2:1']);
  assert.deepEqual((await swapsPage(db, { limit: 2, before: '2:1' })).map(key), ['2:0', '1:0']);
  assert.deepEqual((await swapsPage(db, { before: '2:0' })).map(key), ['1:0']);
  await assert.rejects(swapsPage(db, { before: 'abc' }), /before must be <blockNumber>:<logIndex>/);
});

test('poolVolumeSince sums the pool\'s quote volume and ours', async () => {
  const { db } = mongo;
  assert.deepEqual(await poolVolumeSince(db, 0), { poolVolQuote: 0, ourVolQuote: 0 });
  await insertSwaps(db, [swap(1, 0, { quote: 5 }), swap(2, 0, { quote: 3, ours: true }), swap(3, 0, { quote: 2, side: 'sell' }), swap(4, 0, { quote: 7, ours: true })]);
  assert.deepEqual(await poolVolumeSince(db, 1_002), { poolVolQuote: 12, ourVolQuote: 10 });
});
