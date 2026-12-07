'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { connect, ensureIndexes } = require('./index');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo({ indexes: false }); });
// Each test from a database with no collection and no index (M14): each makes its own indexes.
test.beforeEach(async () => { await mongo.db.dropDatabase(); });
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

test('ensureIndexes creates the strategies indexes: a unique seq and a status index', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  const list = await indexes(db, 'strategies');
  assert.equal(find(list, { seq: -1 }).unique, true);
  assert.ok(find(list, { status: 1 }), 'versionsWithStatus: strategies {status:1}');
  await db.collection('strategies').insertOne({ _id: 'v9.1', seq: 91 });
  await assert.rejects(db.collection('strategies').insertOne({ _id: 'v9.2', seq: 91 }), (e) => e.code === 11000);
});

test('ensureIndexes creates the indexes the hot queries need (final review item 6)', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  assert.ok(find(await indexes(db, 'snapshots'), { at: -1, _id: -1 }), 'latestSnapshot: snapshots {at:-1,_id:-1}');
  assert.ok(find(await indexes(db, 'anomalies'), { expiresAt: 1 }), 'liveAnomalies: anomalies {expiresAt:1}');
  assert.equal(find(await indexes(db, 'trades'), { mode: 1, status: 1 }), undefined, '{mode:1,status:1} is a prefix of the lastTradeAt index, so it is not kept');
  assert.ok(find(await indexes(db, 'trades'), { mode: 1, blockTime: -1 }), 'tradeStats: trades {mode:1,blockTime:-1}');
  assert.ok(find(await indexes(db, 'trades'), { mode: 1, side: 1, status: 1, blockTime: -1, id: -1 }), 'lastBuyAt, lastSellAt: trades {mode:1,side:1,status:1,blockTime:-1,id:-1}');
  assert.ok(find(await indexes(db, 'trades'), { mode: 1, status: 1, blockTime: -1, id: -1 }), 'lastTradeAt: trades {mode:1,status:1,blockTime:-1,id:-1}');
  const unbooked = find(await indexes(db, 'trades'), { mode: 1, booked: 1 });
  assert.ok(unbooked, 'unbookedTrades, hasUnbookedTrade: trades {mode:1,booked:1}');
  assert.deepEqual(unbooked.partialFilterExpression, { booked: false });
  assert.ok(find(await indexes(db, 'intel'), { at: -1 }), 'spentToday: intel {at:-1}');
  const byDecision = find(await indexes(db, 'trades'), { decisionId: 1 });
  assert.ok(byDecision, 'trades {decisionId:1}');
  assert.equal(byDecision.unique, true);
  assert.deepEqual(byDecision.partialFilterExpression, { decisionId: { $type: 'number' } });
});

test('ensureIndexes creates the indexes of review 2026-12-08 (integrity-2): the trading wallet\'s own last swap of a side, and the live decisions still live_pending', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  assert.ok(find(await indexes(db, 'swaps'), { trader: 1, side: 1, blockTime: -1 }), 'lastSwapTimeOf: swaps {trader:1,side:1,blockTime:-1}');
  const pending = find(await indexes(db, 'decisions'), { outcome: 1, id: 1 });
  assert.ok(pending, 'adoptOrphans: decisions {outcome:1,id:1}');
  assert.deepEqual(pending.partialFilterExpression, { outcome: 'live_pending' });
});

test('ensureIndexes creates stage 2 spec 12\'s indexes for the shadow and the learner: trades {mode, markouts} and decisions {mode, versionId, at}', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  assert.ok(find(await indexes(db, 'trades'), { mode: 1, markouts: 1 }), 'trades {mode:1,markouts:1}');
  assert.ok(find(await indexes(db, 'decisions'), { mode: 1, versionId: 1, at: -1 }), 'decisions {mode:1,versionId:1,at:-1}');
});

test('ensureIndexes creates the learning cycles\' indexes (stage 2 spec 12)', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  const list = await indexes(db, 'learning_cycles');
  assert.equal(find(list, { seq: -1 }).unique, true);
  assert.ok(find(list, { startedAt: -1 }), 'learning_cycles {startedAt:-1}');
  assert.ok(find(list, { status: 1, seq: -1 }), 'unfinishedCycle, latestTrackRecord: learning_cycles {status:1,seq:-1}');
});

test('decisions has a { mode, at } index, and the public performance count match examines no more documents than it returns', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  assert.ok(find(await indexes(db, 'decisions'), { mode: 1, at: -1 }), 'decisions {mode:1,at:-1}');
  const t0 = Date.UTC(2026, 11, 1);
  await db.collection('decisions').insertMany(Array.from({ length: 500 }, (_, i) => ({
    id: i + 1, mode: i % 2 ? 'paper' : 'live', versionId: 'v1.0', at: new Date(t0 + i * 60_000), outcome: 'wait',
  })));
  const match = { mode: 'paper', at: { $gte: new Date(t0 + 100 * 60_000), $lte: new Date(t0 + 199 * 60_000) } };
  const stats = (await db.collection('decisions').find(match).explain('executionStats')).executionStats;
  assert.equal(stats.nReturned, 50);
  assert.ok(stats.totalDocsExamined <= stats.nReturned, `examined ${stats.totalDocsExamined} for ${stats.nReturned}`);
});

test('latestSnapshot\'s sort is served by an index, not a collection scan', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  const snaps = db.collection('snapshots');
  await snaps.insertMany([1, 2, 3].map((i) => ({ at: new Date(Date.UTC(2026, 11, 1, 12, 0, i)), mid: i })));
  const plan = JSON.stringify((await snaps.find({}).sort({ at: -1, _id: -1 }).limit(1).explain('queryPlanner')).queryPlanner.winningPlan);
  assert.match(plan, /IXSCAN/);
  assert.doesNotMatch(plan, /COLLSCAN/);
  assert.doesNotMatch(plan, /"stage":"SORT"/, 'no in-memory sort');
});

test('the decisionId index refuses a second trade for one decision, and leaves trades without one alone', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  const trades = db.collection('trades');
  await trades.insertOne({ id: 9101, decisionId: 77 });
  await assert.rejects(trades.insertOne({ id: 9102, decisionId: 77 }), (e) => e.code === 11000);
  await trades.insertOne({ id: 9103, decisionId: null });
  await trades.insertOne({ id: 9104, decisionId: null });
  await trades.insertOne({ id: 9105 });
  await trades.insertOne({ id: 9106 });
});

test('the unique swap index refuses a second copy of a log', async () => {
  await ensureIndexes(mongo.db); // its own indexes: it relied on an earlier test's (M14)
  const swaps = mongo.db.collection('swaps');
  await swaps.insertOne({ txHash: '0x01', logIndex: 0 });
  await assert.rejects(swaps.insertOne({ txHash: '0x01', logIndex: 0 }), (e) => e.code === 11000);
});

test('ensureIndexes creates no corpus_swaps index on { txHash, logIndex } alone: every corpus read names its pool', async () => {
  const { db } = mongo;
  await db.collection('corpus_swaps').drop().catch(() => {});
  await ensureIndexes(db);
  const list = await indexes(db, 'corpus_swaps');
  assert.equal(find(list, { txHash: 1, logIndex: 1 }), undefined);
  assert.equal(find(list, { poolId: 1, txHash: 1, logIndex: 1 }).unique, true);
});

test('ensureIndexes drops the old trades {mode, status} index that an earlier version created, and is fine without it', async () => {
  const { db } = mongo;
  await db.collection('trades').createIndex({ mode: 1, status: 1 });
  assert.ok(find(await indexes(db, 'trades'), { mode: 1, status: 1 }), 'the old index is there');
  await ensureIndexes(db);
  assert.equal(find(await indexes(db, 'trades'), { mode: 1, status: 1 }), undefined);
  await ensureIndexes(db);
  assert.ok(find(await indexes(db, 'trades'), { mode: 1, status: 1, blockTime: -1, id: -1 }));
});

test('ensureIndexes creates the burn indexes: a unique id, one paper burn per trade, and the owed trades', async () => {
  const { db } = mongo;
  await ensureIndexes(db);
  const list = await indexes(db, 'burns');
  assert.equal(find(list, { id: 1 }).unique, true);
  const perTrade = find(list, { mode: 1, tradeId: 1 });
  assert.equal(perTrade.unique, true);
  assert.deepEqual(perTrade.partialFilterExpression, { tradeId: { $type: 'number' } });
  assert.ok(find(list, { mode: 1, status: 1 }), 'burnTotals, blockingBurn: burns {mode:1,status:1}');
  assert.ok(find(list, { mode: 1, id: -1 }), 'lastBurn, burnsPage: burns {mode:1,id:-1}');
  const owed = find(await indexes(db, 'trades'), { mode: 1, burnOwedRaw: 1 });
  assert.ok(owed, 'burnTotals: trades {mode:1,burnOwedRaw:1}');
  assert.deepEqual(owed.partialFilterExpression, { burnOwedRaw: { $exists: true } });
  const b = db.collection('burns');
  await b.insertOne({ id: 1, mode: 'paper', tradeId: 5 });
  await assert.rejects(b.insertOne({ id: 2, mode: 'paper', tradeId: 5 }), (e) => e.code === 11000);
  await b.insertOne({ id: 3, mode: 'live', tradeId: null });
  await b.insertOne({ id: 4, mode: 'live', tradeId: null });
});
