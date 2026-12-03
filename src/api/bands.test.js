'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { fingerprint } = require('./auth');
const { listCommands } = require('../db/commands');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

const KEY = 'operator-test-key-0123456789';
let mongo;
let db;
// startMongo builds every index once; each app starts from empty collections (clearDatabase, which
// drops no tables: see test/helpers/mongo.js).
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn, seed = async () => {}) {
  const config = liveConfig({ OPERATOR_API_KEY: KEY, BANDS_MAX_PCT: '40', ...env });
  await clearDatabase(db);
  await seedApi(db, config);
  await seed(config);
  const server = await listen(createApp({ db, config, now: () => NOW }));
  const op = (method, p, body, key = KEY) => request(server.base, `/api/operator${p}`, { method, body, headers: key ? { 'x-api-key': key } : {} });
  const get = (p) => request(server.base, `/api${p}`);
  try { return await fn({ op, get, config }); } finally { await server.close(); }
}

// Everything but `commands` and its counter: the operator routes write nothing else.
async function everythingElse() {
  const out = {};
  for (const { name } of await db.listCollections().toArray()) {
    if (name === 'commands') continue;
    const docs = await db.collection(name).find(name === 'counters' ? { _id: { $ne: 'commands' } } : {}).toArray();
    out[name] = JSON.stringify(docs);
  }
  return out;
}

test('POST /api/operator/bands stores bands_on or bands_off; remove-all stores bands_remove_all; bandsMaxPct is a limit (spec §A10.4)', async () => {
  await withApp({}, async ({ op }) => {
    assert.equal((await op('POST', '/bands', { on: true })).status, 202);
    assert.equal((await op('POST', '/bands', { on: false, reason: 'thin pool' })).status, 202);
    assert.equal((await op('POST', '/bands/remove-all', { reason: 'checking' })).status, 202);
    assert.equal((await op('PUT', '/limits', { bandsMaxPct: 25 })).status, 202);
    assert.equal((await op('POST', '/pause', { reason: 'm', removeBands: true })).status, 202);
    const rows = (await listCommands(db, { limit: 10 })).sort((a, b) => a.id - b.id);
    assert.deepEqual(rows.map((c) => [c.type, c.body]), [
      ['bands_on', {}], ['bands_off', { reason: 'thin pool' }], ['bands_remove_all', { reason: 'checking' }], ['limits', { bandsMaxPct: 25 }], ['pause', { reason: 'm', removeBands: true }],
    ]);
    const bad = await op('POST', '/bands', { reason: 'x' });
    assert.deepEqual([bad.status, bad.body.error.message], [400, 'on: true or false']);
    assert.equal((await op('POST', '/bands', { on: false })).status, 400, 'bands_off needs a reason');
    assert.equal((await op('POST', '/bands/remove-all', {})).status, 400);
    const over = await op('PUT', '/limits', { bandsMaxPct: 61 });
    assert.deepEqual([over.status, over.body.error.code, over.body.error.ceiling], [422, 'above_ceiling', 60]);
  });
});

test('the band routes are the operator\'s: 401 without the key, 503 with none configured; each 202 names its pending command, stored with the key\'s fingerprint, and nothing else is written', async () => {
  await withApp({ OPERATOR_API_KEY: '' }, async ({ op }) => {
    assert.deepEqual([(await op('POST', '/bands', { on: true })).status, (await op('POST', '/bands/remove-all', { reason: 'x' })).status], [503, 503]);
  });
  await withApp({}, async ({ op }) => {
    for (const key of [null, 'wrong-key-0123456789abcdef']) {
      assert.equal((await op('POST', '/bands', { on: false, reason: 'x' }, key)).status, 401);
      assert.equal((await op('POST', '/bands/remove-all', { reason: 'x' }, key)).status, 401);
    }
    assert.equal(await db.collection('commands').countDocuments(), 0);
    const before = await everythingElse();
    const r = await op('POST', '/bands/remove-all', { reason: 'checking' });
    assert.deepEqual([r.status, r.body], [202, { command: { id: 1, status: 'pending' } }]);
    const off = await op('POST', '/bands', { on: false, reason: 'thin' });
    assert.deepEqual(off.body, { command: { id: 2, status: 'pending' } });
    const rows = await db.collection('commands').find().sort({ id: 1 }).toArray();
    assert.ok(rows.every((c) => c.by === fingerprint(KEY) && c.status === 'pending'));
    assert.deepEqual(await everythingElse(), before, 'the server wrote only the commands');
  });
});

test('a band route answers a bad body at once and stores nothing: not an object, `on` not a boolean, an unknown field, a missing or long reason', async () => {
  await withApp({}, async ({ op }) => {
    const cases = [
      ['/bands', [], 'on: true or false'],
      ['/bands', { on: 'true' }, 'on: true or false'],
      ['/bands', { on: 1 }, 'on: true or false'],
      ['/bands', { on: true, reason: 'x' }, 'unknown field "reason"'],
      ['/bands', { on: false, reason: 'x', removeBands: true }, 'unknown field "removeBands"'],
      ['/bands', { on: false, reason: '   ' }, 'reason: a non-empty string is required'],
      ['/bands', { on: false, reason: 'x'.repeat(201) }, 'reason: at most 200 characters'],
      ['/bands/remove-all', { reason: 'x', on: false }, 'unknown field "on"'],
      ['/bands/remove-all', [], 'the body must be a JSON object'],
    ];
    for (const [p, body, message] of cases) {
      const r = await op('POST', p, body);
      assert.deepEqual([r.status, r.body && r.body.error.code, r.body && r.body.error.message], [400, 'bad_request', message], `${p} ${JSON.stringify(body)}`);
    }
    assert.equal((await op('POST', '/pause', { reason: 'm', removeBands: 'yes' })).status, 400);
    assert.equal((await op('POST', '/kill', { reason: 'm', removeBands: true })).status, 400);
    assert.equal((await op('POST', '/live', { bands: true })).status, 400, 'the live switch has no bands key in Part A');
    assert.equal(await db.collection('commands').countDocuments(), 0, 'a refused command is never stored');
  });
});
