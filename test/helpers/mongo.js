'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
const { connect, ensureIndexes } = require('../../src/db/index');

// An in-memory mongod and a connected `db`, with every index ensureIndexes creates (as both entry
// files do at start); `{ indexes: false }` for a bare database. Nothing in process.env is touched.
// Call stop() in test.after: it closes the client and the mongod.
async function startMongo({ indexes = true } = {}) {
  const mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  let client = null;
  try {
    const out = await connect(uri, 'elymm_test');
    client = out.client;
    if (indexes) await ensureIndexes(out.db);
    return { db: out.db, uri, stop: async () => { await client.close(); await mongod.stop(); } };
  } catch (err) {
    // A failing setup must not leave mongod running and hang the suite.
    if (client) await client.close().catch(() => {});
    await mongod.stop();
    throw err;
  }
}

module.exports = { startMongo };
