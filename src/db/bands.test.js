'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const repo = require('./bands');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const band = (id, o = {}) => ({ id, mode: 'paper', status: 'live', tickLower: 100, tickUpper: 300, liquidity: '1', liveAt: null, removedAt: null, ...o });

test('counted bands are pending_mint, live, pending_burn and unknown, of the modes asked for', async () => {
  await repo.insertBands(db, [band(1, { status: 'pending_mint' }), band(2), band(3, { status: 'pending_burn' }), band(4, { status: 'unknown' }),
    band(5, { status: 'removed' }), band(6, { status: 'failed' }), band(7, { mode: 'live' })]);
  assert.deepEqual((await repo.countedBands(db, { modes: ['paper'] })).map((b) => b.id), [1, 2, 3, 4]);
  assert.deepEqual((await repo.countedBands(db, { modes: ['paper', 'live'] })).map((b) => b.id), [1, 2, 3, 4, 7]);
  assert.deepEqual((await repo.bandsOfMode(db, 'paper', ['live', 'pending_burn'])).map((b) => b.id), [2, 3]);
  assert.equal((await repo.getBand(db, 2))._id, undefined);
  assert.deepEqual((await repo.bandsByIds(db, [3, 1])).map((b) => b.id), [1, 3]);
});

test('setBandStatus moves a band only from the statuses named and only along an allowed move', async () => {
  await repo.insertBands(db, [band(1, { status: 'pending_mint' })]);
  assert.equal(await repo.setBandStatus(db, 1, { from: ['pending_mint'], to: 'live', set: { liveAt: new Date(5000) } }), true);
  assert.equal(await repo.setBandStatus(db, 1, { from: ['pending_mint'], to: 'live' }), false, 'no longer pending');
  await assert.rejects(repo.setBandStatus(db, 1, { from: ['removed'], to: 'live' }), /cannot move from removed to live/);
  assert.equal((await repo.getBand(db, 1)).liveAt.getTime(), 5000);
});

test('bandsLiveAt: liveAt ≤ t < removedAt, by time (paper detection, spec §A5.8)', async () => {
  await repo.insertBands(db, [band(1, { liveAt: new Date(100_000) }), band(2, { liveAt: new Date(100_000), removedAt: new Date(200_000), status: 'removed' }), band(3, { status: 'pending_mint' })]);
  assert.deepEqual((await repo.bandsLiveAt(db, { mode: 'paper', atSec: 99 })).map((b) => b.id), []);
  assert.deepEqual((await repo.bandsLiveAt(db, { mode: 'paper', atSec: 100 })).map((b) => b.id), [1, 2]);
  assert.deepEqual((await repo.bandsLiveAt(db, { mode: 'paper', atSec: 200 })).map((b) => b.id), [1]);
});

test('posts: the one pending, a guarded status change, and pages newest first', async () => {
  for (const id of [1, 2, 3]) await repo.insertPost(db, { id, mode: 'paper', purpose: 'place', status: id === 3 ? 'pending' : 'landed' });
  assert.equal((await repo.pendingPost(db, 'paper')).id, 3);
  assert.equal(await repo.setPostStatus(db, 3, { set: { status: 'landed' } }), true);
  assert.equal(await repo.setPostStatus(db, 3, { set: { status: 'reverted' } }), false);
  assert.equal(await repo.pendingPost(db, 'paper'), null);
  assert.deepEqual((await repo.postsPage(db, { mode: 'paper', limit: 2 })).map((p) => p.id), [3, 2]);
  assert.deepEqual((await repo.postsPage(db, { modes: 'all', before: 2 })).map((p) => p.id), [1]);
});

test('liveBandsAtTick: live-mode bands in the pool that contain the tick', async () => {
  await repo.insertBands(db, [band(1, { mode: 'live', liquidity: '5' }), band(2, { mode: 'live', tickLower: 300, tickUpper: 500 }), band(3)]);
  assert.deepEqual((await repo.liveBandsAtTick(db, 200)).map((b) => b.id), [1]);
  assert.deepEqual((await repo.liveBandsAtTick(db, 300)).map((b) => b.id), [2]);
});

{
  const { insertSwaps, swapsAfter, swapAtOrBefore } = require('./swaps');
  const { insertTrade, getTrade, markSelfCross } = require('./trades');
  const at = (blockNumber, logIndex) => ({ txHash: `0x${String(blockNumber * 100 + logIndex).padStart(64, '0')}`, logIndex, blockNumber, blockTime: blockNumber, side: 'buy', quote: 1, ours: false });

  test('swapsAfter and swapAtOrBefore walk the swaps by (blockNumber, logIndex): the band book\'s fee cursor', async () => {
    await insertSwaps(db, [at(10, 0), at(10, 2), at(11, 1), at(12, 0)]);
    assert.deepEqual((await swapsAfter(db, { blockNumber: 10, logIndex: 0 }, 11)).map((s) => [s.blockNumber, s.logIndex]), [[10, 2], [11, 1]]);
    const prev = await swapAtOrBefore(db, { blockNumber: 11, logIndex: 0 });
    assert.deepEqual([prev.blockNumber, prev.logIndex], [10, 2]);
    assert.equal(await swapAtOrBefore(db, { blockNumber: 9, logIndex: 99 }), null);
  });

  test('markSelfCross records the bands a trade crossed', async () => {
    const t = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'buy', blockTime: 1 });
    await markSelfCross(db, t.id, { bandIds: [71], at: new Date(0) });
    assert.deepEqual((await getTrade(db, t.id)).selfCross, { bandIds: [71], at: new Date(0) });
  });
}

test('a band or post with an unknown status or mode is refused on insert, and status changes are validated', async () => {
  await assert.rejects(repo.insertBands(db, [band(1, { status: 'bogus' })]), /unknown band status/);
  await assert.rejects(repo.insertBands(db, [band(1, { mode: 'dry' })]), /unknown mode/);
  await assert.rejects(repo.insertPost(db, { id: 1, mode: 'paper', status: 'bogus' }), /unknown post status/);
  await assert.rejects(repo.insertPost(db, { id: 1, mode: 'x', status: 'pending' }), /unknown mode/);
  assert.equal(await db.collection('bands').countDocuments(), 0);
  await repo.insertPost(db, { id: 1, mode: 'paper', status: 'pending' });
  await assert.rejects(repo.setPostStatus(db, 1, { set: { status: 'bogus' } }), /unknown post status/);
  await assert.rejects(repo.setPostStatus(db, 1, { from: ['bogus'], set: { status: 'landed' } }), /unknown post status/);
  await repo.insertBands(db, [band(1)]);
  await assert.rejects(repo.setBandStatus(db, 1, { from: ['live'], to: 'bogus' }), /unknown band status/);
  await assert.rejects(repo.setBandStatus(db, 1, { from: ['bogus'], to: 'live' }), /unknown band status/);
});

test('postsPage needs a mode or modes: all, and a sound cursor', async () => {
  await repo.insertPost(db, { id: 1, mode: 'paper', status: 'landed' });
  await repo.insertPost(db, { id: 2, mode: 'live', status: 'landed' });
  await assert.rejects(repo.postsPage(db, {}), /needs a mode/);
  assert.deepEqual((await repo.postsPage(db, { modes: 'all' })).map((p) => p.id), [2, 1]);
  await assert.rejects(repo.postsPage(db, { mode: 'paper', before: 'abc' }), /before/);
  await assert.rejects(repo.postsPage(db, { mode: 'paper', before: 0 }), /before/);
  await assert.rejects(repo.postsPage(db, { mode: 'paper', before: 1.5 }), /before/);
});

test('swapsAfter bounds both clauses by toBlock and checks its position; markSelfCross reports a match', async () => {
  const { insertSwaps, swapsAfter } = require('./swaps');
  const { insertTrade, markSelfCross } = require('./trades');
  const sw = (blockNumber, logIndex) => ({ txHash: `0x${String(blockNumber * 100 + logIndex).padStart(64, '0')}`, logIndex, blockNumber, blockTime: blockNumber, side: 'buy', quote: 1, ours: false });
  await insertSwaps(db, [sw(10, 1), sw(10, 2), sw(11, 0)]);
  assert.deepEqual((await swapsAfter(db, { blockNumber: 10, logIndex: 0 }, 9)).map((s) => s.logIndex), [], 'same block past toBlock');
  assert.equal((await swapsAfter(db, { blockNumber: 10, logIndex: 0 }, 10)).length, 2);
  assert.throws(() => swapsAfter(db, { blockNumber: 1.5, logIndex: 0 }, 10), /position/);
  assert.throws(() => swapsAfter(db, { blockNumber: 1, logIndex: '0' }, 10), /position/);
  const t = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'buy', blockTime: 1 });
  assert.equal(await markSelfCross(db, t.id, { bandIds: [1], at: new Date(0) }), true);
  assert.equal(await markSelfCross(db, 9999, { bandIds: [1], at: new Date(0) }), false);
  await assert.rejects(markSelfCross(db, t.id, { bandIds: 1, at: new Date(0) }), /bandIds/);
});
