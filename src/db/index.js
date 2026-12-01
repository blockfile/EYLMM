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

// Every index the shared document shapes name, plus the ones their queries need. Idempotent:
// both entries call it at start. Later tasks add theirs here.
async function ensureIndexes(db) {
  const c = (name) => db.collection(name);
  await Promise.all([
    c('swaps').createIndex({ txHash: 1, logIndex: 1 }, { unique: true }),
    c('swaps').createIndex({ blockTime: 1 }),
    c('swaps').createIndex({ blockNumber: -1, logIndex: -1 }),
    c('snapshots').createIndex({ at: 1 }, { expireAfterSeconds: 7 * DAY_SEC }),
    c('anomalies').createIndex({ key: 1 }, { unique: true }),
    c('intel').createIndex({ id: 1 }, { unique: true }),
    c('decisions').createIndex({ id: 1 }, { unique: true }),
    c('trades').createIndex({ id: 1 }, { unique: true }),
    c('pnl_daily').createIndex({ mode: 1, day: 1 }, { unique: true }),
    c('funding').createIndex({ id: 1 }, { unique: true }),
    c('sends').createIndex({ cycle_id: 1, leg: 1, step: 1 }, { unique: true }),
    c('sends').createIndex({ status: 1 }),
    c('commands').createIndex({ id: 1 }, { unique: true }),
    c('commands').createIndex({ status: 1, id: 1 }),
    c('events').createIndex({ seq: 1 }, { unique: true }),
    c('events').createIndex({ at: 1 }, { expireAfterSeconds: DAY_SEC }),
  ]);
}

module.exports = { connect, ensureIndexes };
