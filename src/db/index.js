'use strict';
const { MongoClient } = require('mongodb');

// No module-level singleton: each entry connects once and passes `db` to every repository function.
async function connect(uri, dbName) {
  if (!uri) throw new Error('connect needs a MongoDB uri');
  if (!dbName) throw new Error('connect needs a database name');
  const client = new MongoClient(uri);
  await client.connect();
  return { client, db: client.db(dbName) };
}

const DAY_SEC = 86_400;

// Drops an index a later one makes redundant; one that is not there (a fresh database, or a second run) is fine.
async function dropIndex(collection, name) {
  try {
    await collection.dropIndex(name);
  } catch (err) {
    if (err && (err.codeName === 'IndexNotFound' || err.codeName === 'NamespaceNotFound' || err.code === 27 || err.code === 26)) return;
    throw err;
  }
}

// Every index the shared document shapes name, plus the ones their queries need. Idempotent:
// both entries call it at start. Later tasks add theirs here.
async function ensureIndexes(db) {
  const c = (name) => db.collection(name);
  await Promise.all([
    c('swaps').createIndex({ txHash: 1, logIndex: 1 }, { unique: true }),
    c('swaps').createIndex({ blockTime: 1 }),
    c('swaps').createIndex({ blockNumber: -1, logIndex: -1 }),
    c('swaps').createIndex({ trader: 1, side: 1, blockTime: -1 }), // lastSwapTimeOf: the trading wallet's own last buy or sell (opposite_side_gap, live)
    c('snapshots').createIndex({ at: 1 }, { expireAfterSeconds: 7 * DAY_SEC }),
    c('snapshots').createIndex({ at: -1, _id: -1 }), // latestSnapshot's sort
    c('anomalies').createIndex({ key: 1 }, { unique: true }),
    c('anomalies').createIndex({ expiresAt: 1 }), // liveAnomalies
    c('intel').createIndex({ id: 1 }, { unique: true }),
    c('intel').createIndex({ at: -1 }), // the day's Claude spend (spentToday)
    c('decisions').createIndex({ id: 1 }, { unique: true }),
    c('decisions').createIndex({ mode: 1, versionId: 1, at: -1 }), // stage 2 spec 12: one version's decisions (shadow trials)
    c('decisions').createIndex({ mode: 1, at: -1 }), // decisionCounts (the public performance count) matches { mode, at range }, which the index above cannot serve
    // adoptOrphans, every live tick: only the decisions still live_pending, a handful at most.
    c('decisions').createIndex({ outcome: 1, id: 1 }, { partialFilterExpression: { outcome: 'live_pending' } }),
    c('trades').createIndex({ id: 1 }, { unique: true }),
    c('trades').createIndex({ mode: 1, blockTime: -1 }), // tradeStats' windows and last trade
    // tradeStats' last-side lookups (lastOf), in their own sort: lastBuyAt and lastSellAt by side,
    // lastTradeAt over every side (its { mode, status } prefix also serves hasPendingTrade, tradeStats
    // and resolvePendingTrades). A shadow's versionId is a small residual filter.
    c('trades').createIndex({ mode: 1, side: 1, status: 1, blockTime: -1, id: -1 }),
    c('trades').createIndex({ mode: 1, status: 1, blockTime: -1, id: -1 }),
    // unbookedTrades, hasUnbookedTrade: only a trade not yet booked onto its row carries booked false.
    c('trades').createIndex({ mode: 1, booked: 1 }, { partialFilterExpression: { booked: false } }),
    c('trades').createIndex({ mode: 1, markouts: 1 }), // stage 2 spec 12: the learner's trades still to measure
    // One trade per decision (insertTradeOnce). Partial: a trade without a decision id (null or
    // absent) is not constrained; `$type: 'number'` because `$exists` would also match a null.
    c('trades').createIndex({ decisionId: 1 }, { unique: true, partialFilterExpression: { decisionId: { $type: 'number' } } }),
    // The burn (src/db/burns.js): the trades that owe (burnTotals), one paper burn per trade, and the
    // burns by mode and status (burnTotals, blockingBurn) and newest first (lastBurn, burnsPage).
    c('trades').createIndex({ mode: 1, burnOwedRaw: 1 }, { partialFilterExpression: { burnOwedRaw: { $exists: true } } }),
    c('burns').createIndex({ id: 1 }, { unique: true }),
    c('burns').createIndex({ mode: 1, tradeId: 1 }, { unique: true, partialFilterExpression: { tradeId: { $type: 'number' } } }),
    c('burns').createIndex({ mode: 1, status: 1 }),
    c('burns').createIndex({ mode: 1, id: -1 }),
    c('pnl_daily').createIndex({ mode: 1, day: 1 }, { unique: true }),
    c('funding').createIndex({ id: 1 }, { unique: true }),
    c('sends').createIndex({ cycle_id: 1, leg: 1, step: 1 }, { unique: true }),
    c('sends').createIndex({ status: 1 }),
    c('commands').createIndex({ id: 1 }, { unique: true }),
    c('commands').createIndex({ status: 1, id: 1 }),
    c('events').createIndex({ seq: 1 }, { unique: true }),
    c('events').createIndex({ at: 1 }, { expireAfterSeconds: DAY_SEC }),
    c('strategies').createIndex({ seq: -1 }, { unique: true }),
    c('strategies').createIndex({ status: 1 }), // versionsWithStatus
    // The learner's cycles (stage 2 spec 12): pages and the notebook by seq, the day's learning spend
    // (learnSpentToday) by startedAt, and the unfinished and latest finished cycle (latestTrackRecord).
    c('learning_cycles').createIndex({ seq: -1 }, { unique: true }),
    c('learning_cycles').createIndex({ startedAt: -1 }),
    c('learning_cycles').createIndex({ status: 1, seq: -1 }),
    // The corpus (spec 12): the unique key of a corpus swap (also insertSwaps' upsert filter, which
    // adds a row's poolId; every corpus read names its pool), the replay's reads by pool and time, and
    // pruneCorpus ({ blockTime }).
    c('corpus_swaps').createIndex({ poolId: 1, txHash: 1, logIndex: 1 }, { unique: true }),
    c('corpus_swaps').createIndex({ poolId: 1, blockTime: 1 }),
    c('corpus_swaps').createIndex({ blockTime: 1 }),
    // Module A's evaluations (Module A plan, Task 7): numbered, and one a minute.
    c('module_scores').createIndex({ id: 1 }, { unique: true }),
    c('module_scores').createIndex({ minute: 1 }, { unique: true }),
  ]);
  // Only once its replacement exists: { mode, status } is a strict prefix of { mode, status, blockTime, id }.
  await dropIndex(c('trades'), 'mode_1_status_1');
}

module.exports = { connect, ensureIndexes };
