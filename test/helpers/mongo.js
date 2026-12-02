'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
const { connect, ensureIndexes } = require('../../src/db/index');

// An in-memory mongod and a connected `db`, with every index ensureIndexes creates (as both entry
// files do at start); `{ indexes: false }` for a bare database. Nothing in process.env is touched.
// Call stop() in test.after: it closes the client and the mongod. The mongod runs with its TTL monitor
// off: fixtures are dated by a fake clock (2026-12-01) and the monitor deletes by real time, so a row
// older than a TTL index's window (events 1 day, snapshots 7) would vanish mid-test. The indexes stay.
// The mongod binary is pinned to the version already in mongodb-memory-server's cache
// (~/.cache/mongodb-binaries), so a new package default never downloads another one mid-run (final
// review M14). In CI, set MONGOMS_RUNTIME_DOWNLOAD=false so a missing binary fails at once instead.
const MONGOD_VERSION = '7.0.24';

async function startMongo({ indexes = true } = {}) {
  const mongod = await MongoMemoryServer.create({ binary: { version: MONGOD_VERSION }, instance: { args: ['--setParameter', 'ttlMonitorEnabled=false'] } });
  const uri = mongod.getUri();
  let client = null;
  try {
    const out = await connect(uri, 'elymm_test');
    client = out.client;
    if (indexes) await ensureIndexes(out.db);
    return { db: out.db, uri, stop: async () => { try { await client.close(); } finally { await mongod.stop(); } } };
  } catch (err) {
    // A failing setup must not leave mongod running and hang the suite.
    if (client) await client.close().catch(() => {});
    await mongod.stop();
    throw err;
  }
}

// Empties every collection and keeps it, with its indexes: a reset between tests that creates and
// drops no tables. dropDatabase + ensureIndexes before each test drops and recreates every
// collection and index, and each is a WiredTiger table file that mongod deletes only after a
// checkpoint. A file with many tests piles up thousands of them, and mongod's first checkpoint
// (60 s after start) must work through them all; stopped during it, a mongod on Windows took 12 s
// to exit, past mongodb-memory-server's 10 s SIGINT wait (it then warns and sends SIGKILL).
async function clearDatabase(db) {
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  await Promise.all(collections.filter((c) => !c.name.startsWith('system.')).map((c) => db.collection(c.name).deleteMany({})));
}

module.exports = { startMongo, clearDatabase, MONGOD_VERSION };
