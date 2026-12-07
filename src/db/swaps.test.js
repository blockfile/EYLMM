'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { insertSwaps, swapsSince, swapsBetween, swapsPage, lastSwapTimeOf, poolVolumeSince, fillSwapLiquidity } = require('./swaps');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => {
  await mongo.db.collection('swaps').deleteMany({});
  await mongo.db.collection('corpus_swaps').deleteMany({});
});

const SQRT = '158456325028528675187087900672';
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

test('insertSwaps writes to the named collection and leaves swaps alone', async () => {
  const { db } = mongo;
  assert.equal(await insertSwaps(db, [swap(1, 0), swap(2, 0)], { collection: 'corpus_swaps' }), 2);
  assert.equal(await insertSwaps(db, [swap(2, 0), swap(3, 0)], { collection: 'corpus_swaps' }), 1, 'idempotent there too');
  assert.equal(await db.collection('corpus_swaps').countDocuments(), 3);
  assert.equal(await db.collection('swaps').countDocuments(), 0);
});

test('a swap with a poolId is unique per pool, transaction and log index', async () => {
  const { db } = mongo;
  const opts = { collection: 'corpus_swaps' };
  assert.equal(await insertSwaps(db, [swap(1, 0, { poolId: '0xaa' }), swap(1, 0, { poolId: '0xbb' })], opts), 2, 'same transaction and index in two pools');
  assert.equal(await insertSwaps(db, [swap(1, 0, { poolId: '0xaa', trader: '0x00000000000000000000000000000000000000cc' })], opts), 0);
  const rows = await db.collection('corpus_swaps').find({ blockNumber: 1 }).sort({ poolId: 1 }).toArray();
  assert.deepEqual(rows.map((r) => [r.poolId, r.trader]), [
    ['0xaa', '0x00000000000000000000000000000000000000aa'],
    ['0xbb', '0x00000000000000000000000000000000000000aa'],
  ]);
});

test('liquidity, tick and sqrtPriceX96 are stored as given', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0, { liquidity: '340282366920938463463374607431768211455', tick: -8388608, sqrtPriceX96: SQRT })]);
  const [row] = await swapsSince(db, 0);
  assert.equal(row.liquidity, '340282366920938463463374607431768211455');
  assert.equal(row.tick, -8388608);
  assert.equal(row.sqrtPriceX96, SQRT);
});

test('fillSwapLiquidity fills rows that lack liquidity, once, and never overwrites', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0), swap(2, 0), swap(3, 0, { liquidity: '777', tick: 5, sqrtPriceX96: '42', lpFeePips: 0 })]);
  const a = swap(1, 0);
  const b = swap(2, 0);
  const c = swap(3, 0);
  const missing = swap(9, 0);
  const rows = [
    { txHash: a.txHash, logIndex: 0, liquidity: '1000', tick: -600, sqrtPriceX96: SQRT },
    { txHash: b.txHash, logIndex: 0, liquidity: '2000', tick: 12, sqrtPriceX96: '7' },
    { txHash: c.txHash, logIndex: 0, liquidity: '5', tick: 1, sqrtPriceX96: '9' }, // already has one
    { txHash: missing.txHash, logIndex: 0, liquidity: '5', tick: 1, sqrtPriceX96: '9' }, // no such swap
  ];
  assert.equal(await fillSwapLiquidity(db, rows), 2);
  assert.equal(await fillSwapLiquidity(db, rows), 0, 'a second run changes nothing');
  const got = await swapsSince(db, 0);
  assert.deepEqual(got.map((s) => [s.blockNumber, s.liquidity, s.tick, s.sqrtPriceX96]), [[1, '1000', -600, SQRT], [2, '2000', 12, '7'], [3, '777', 5, '42']]);
  assert.equal(await db.collection('swaps').countDocuments(), 3, 'no row is created');
  assert.equal(await fillSwapLiquidity(db, []), 0);
});

test('fillSwapLiquidity refuses a malformed row and writes nothing', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0)]);
  const { txHash } = swap(1, 0);
  await assert.rejects(fillSwapLiquidity(db, [{ txHash, logIndex: 0, liquidity: 1000, tick: 1, sqrtPriceX96: '5' }]), /liquidity must be a decimal string/);
  await assert.rejects(fillSwapLiquidity(db, [{ txHash, logIndex: 0, liquidity: '10', tick: 1.5, sqrtPriceX96: '5' }]), /tick must be an integer/);
  await assert.rejects(fillSwapLiquidity(db, [{ txHash, logIndex: 0, liquidity: '10', tick: 1, sqrtPriceX96: 5 }]), /sqrtPriceX96 must be a decimal string/);
  for (const lpFeePips of [-1, 1_000_000, 1_000_001, 2.5, '3000', null]) {
    await assert.rejects(fillSwapLiquidity(db, [{ txHash, logIndex: 0, liquidity: '10', tick: 1, sqrtPriceX96: '5', lpFeePips }]), /lpFeePips must be a whole number from 0 to 999999/, String(lpFeePips));
  }
  assert.equal((await swapsSince(db, 0))[0].liquidity, undefined);
});

test('fillSwapLiquidity sets the LP fee with the rest when a row carries one', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0), swap(2, 0), swap(3, 0)]);
  const at = (n) => swap(n, 0).txHash;
  assert.equal(await fillSwapLiquidity(db, [
    { txHash: at(1), logIndex: 0, liquidity: '10', tick: 1, sqrtPriceX96: '5', lpFeePips: 3000 },
    { txHash: at(2), logIndex: 0, liquidity: '10', tick: 1, sqrtPriceX96: '5', lpFeePips: 0 },
    { txHash: at(3), logIndex: 0, liquidity: '10', tick: 1, sqrtPriceX96: '5' }, // a row without one sets none
  ]), 3);
  const got = await swapsSince(db, 0);
  assert.deepEqual(got.map((s) => [s.blockNumber, s.lpFeePips]), [[1, 3000], [2, 0], [3, undefined]]);
  assert.ok(!('lpFeePips' in got[2]));
});

test('fillSwapLiquidity works on another collection', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0, { poolId: '0xaa' })], { collection: 'corpus_swaps' });
  const { txHash } = swap(1, 0);
  assert.equal(await fillSwapLiquidity(db, [{ txHash, logIndex: 0, liquidity: '9', tick: 3, sqrtPriceX96: '11' }], { collection: 'corpus_swaps' }), 1);
  const row = await db.collection('corpus_swaps').findOne({});
  assert.equal(row.liquidity, '9');
  assert.equal(row.sqrtPriceX96, '11');
});

test('fillSwapLiquidity also fills a row that has a liquidity but no LP fee, and leaves a row with both alone', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0, { liquidity: '10', tick: 1, sqrtPriceX96: '5' }), swap(2, 0, { liquidity: '10', tick: 1, sqrtPriceX96: '5', lpFeePips: 500 })]);
  const rows = [1, 2].map((n) => ({ txHash: swap(n, 0).txHash, logIndex: 0, liquidity: '10', tick: 1, sqrtPriceX96: '5', lpFeePips: 3000 }));
  assert.equal(await fillSwapLiquidity(db, rows), 1);
  assert.equal(await fillSwapLiquidity(db, rows), 0, 'a second run changes nothing');
  assert.deepEqual((await swapsSince(db, 0)).map((s) => [s.blockNumber, s.liquidity, s.lpFeePips]), [[1, '10', 3000], [2, '10', 500]]);
});

test('fillSwapLiquidity names the pool: the same transaction and log index in two pools fills only the one given', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0, { poolId: '0xaa' }), swap(1, 0, { poolId: '0xbb' })], { collection: 'corpus_swaps' });
  const { txHash } = swap(1, 0);
  assert.equal(await fillSwapLiquidity(db, [{ txHash, logIndex: 0, poolId: '0xbb', liquidity: '9', tick: 3, sqrtPriceX96: '11' }], { collection: 'corpus_swaps' }), 1);
  const rows = await db.collection('corpus_swaps').find({}).sort({ poolId: 1 }).toArray();
  assert.deepEqual(rows.map((r) => [r.poolId, r.liquidity]), [['0xaa', undefined], ['0xbb', '9']]);
});

test('fillSwapLiquidity is all or nothing: a malformed row in the batch fails it before any row is written', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(1, 0), swap(2, 0)]);
  const good = { txHash: swap(1, 0).txHash, logIndex: 0, liquidity: '10', tick: 1, sqrtPriceX96: '5' };
  const bad = { txHash: swap(2, 0).txHash, logIndex: 0, liquidity: 'x', tick: 1, sqrtPriceX96: '5' };
  await assert.rejects(fillSwapLiquidity(db, [good, bad]), /liquidity must be a decimal string/);
  assert.equal(await db.collection('swaps').countDocuments({ liquidity: { $exists: true } }), 0);
});

// EXCLUDED_WALLETS (2026-12-08): the owner's trading cannot raise the agent's volume_share allowance.
const OWNER = '0x0000000000000000000000000000000000000c0c';
test('poolVolumeSince leaves the excluded wallets (the owner\'s) out of the pool\'s volume', async () => {
  const { db } = mongo;
  await insertSwaps(db, [
    swap(1, 0, { quote: 5 }), swap(2, 0, { quote: 40, trader: OWNER }), swap(3, 0, { quote: 2, ours: true }), swap(4, 0, { quote: 60, trader: OWNER, side: 'sell' }),
  ]);
  assert.deepEqual(await poolVolumeSince(db, 0, { excluded: [OWNER] }), { poolVolQuote: 7, ourVolQuote: 2 });
  assert.deepEqual(await poolVolumeSince(db, 0, { excluded: ['0x0000000000000000000000000000000000000C0C'] }), { poolVolQuote: 7, ourVolQuote: 2 }, 'whatever its case');
  assert.deepEqual(await poolVolumeSince(db, 0), { poolVolQuote: 107, ourVolQuote: 2 }, 'none excluded: every swap, as before');
  const bad = await poolVolumeSince(db, 0, { excluded: OWNER });
  assert.ok(Number.isNaN(bad.poolVolQuote) && Number.isNaN(bad.ourVolQuote), 'a list that is not one is an unknown volume, which blocks');
});

test('swapsBetween: the swaps after one block time and up to another, oldest first, with what the outside count reads', async () => {
  const { db } = mongo;
  await insertSwaps(db, [swap(3, 1), swap(1, 0), swap(3, 0), swap(2, 0), swap(4, 0)]);
  const got = await swapsBetween(db, 1_001, 1_003);
  assert.deepEqual(got.map((s) => [s.blockNumber, s.logIndex]), [[2, 0], [3, 0], [3, 1]], 'a swap at the first time is not after it');
  assert.deepEqual(Object.keys(got[0]).sort(), ['blockNumber', 'blockTime', 'logIndex', 'ours', 'quote', 'side', 'trader', 'txHash']);
  assert.deepEqual(await swapsBetween(db, 1_004, 1_010), []);
});

// Review 2026-12-08 (integrity-2): live, the trading wallet's own last swap of a side anchors
// opposite_side_gap, whether or not its trade was written.
test('lastSwapTimeOf: the block time of the newest swap of one side by one trader, or null', async () => {
  const { db } = mongo;
  const US = '0x00000000000000000000000000000000000000aa';
  const BOB = '0x0000000000000000000000000000000000000b0b';
  await insertSwaps(db, [swap(1, 0), swap(3, 0), swap(5, 0, { trader: BOB }), swap(6, 0, { side: 'sell' }), swap(2, 0)]);
  assert.equal(await lastSwapTimeOf(db, { trader: US, side: 'buy' }), 1_003, 'not Bob\'s later buy, nor our own later sell');
  assert.equal(await lastSwapTimeOf(db, { trader: US.toUpperCase().replace('0X', '0x'), side: 'buy' }), 1_003, 'the address in any case');
  assert.equal(await lastSwapTimeOf(db, { trader: US, side: 'sell' }), 1_006);
  assert.equal(await lastSwapTimeOf(db, { trader: BOB, side: 'sell' }), null);
});
