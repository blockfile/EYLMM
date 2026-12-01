'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createApp } = require('./app');
const { ensureIndexes } = require('../db/index');
const { startMongo } = require('../../test/helpers/mongo');
const { listen, request, readSse } = require('../../test/helpers/http');
const { liveConfig } = require('../../test/helpers/liveWorld');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; await db.dropDatabase(); await ensureIndexes(db); });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn, appDb = db, extra = {}) {
  const server = await listen(createApp({ db: appDb, config: liveConfig(env), ...extra }));
  try { return await fn(server.base); } finally { await server.close(); }
}

test('CORS answers only the configured origins, and allows x-api-key on a preflight', async () => {
  await withApp({ CORS_ORIGINS: 'https://app.example' }, async (base) => {
    const ok = await request(base, '/api/health', { headers: { origin: 'https://app.example' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://app.example');
    const other = await request(base, '/api/health', { headers: { origin: 'https://evil.example' } });
    assert.equal(other.headers.get('access-control-allow-origin'), null);
    const pre = await request(base, '/api/operator/pause', { method: 'OPTIONS', headers: { origin: 'https://app.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-api-key,content-type' } });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get('access-control-allow-headers'), /x-api-key/);
  });
});

test('errors are JSON: 404, a bad JSON body, and a 500 that names nothing internal', async () => {
  await withApp({}, async (base) => {
    const nf = await request(base, '/api/nope');
    assert.deepEqual([nf.status, nf.body.error.code], [404, 'not_found']);
    const bad = await request(base, '/api/health', { method: 'POST', body: '{nope' });
    assert.deepEqual([bad.status, bad.body.error.code], [400, 'bad_json']);
  });
  const broken = { collection: () => { throw new Error('MongoServerSelectionError: connect ECONNREFUSED db-7.internal:27017'); } };
  await withApp({}, async (base) => {
    const r = await request(base, '/api/health');
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { error: { code: 'internal', message: 'something went wrong' } });
    assert.doesNotMatch(r.text, /internal:27017|Mongo/);
  }, broken);
});

test('public routes are rate-limited per address (PUBLIC_RATE_PER_MIN)', async () => {
  await withApp({ PUBLIC_RATE_PER_MIN: '2' }, async (base) => {
    assert.equal((await request(base, '/api/health')).status, 200);
    assert.equal((await request(base, '/api/limits')).status, 200);
    const third = await request(base, '/api/health');
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) > 0);
  });
});

test('the public limit counts public routes only: unknown /api paths and a mounted operator router do not use it up', async () => {
  const express = require('express');
  const operator = express.Router();
  operator.post('/pause', (req, res) => res.json({ ok: true }));
  await withApp({ PUBLIC_RATE_PER_MIN: '2' }, async (base) => {
    for (let i = 0; i < 6; i += 1) assert.equal((await request(base, '/api/nope')).status, 404);
    for (let i = 0; i < 6; i += 1) assert.equal((await request(base, '/api/operator/pause', { method: 'POST', body: {} })).status, 200);
    assert.equal((await request(base, '/api/health')).status, 200);
    assert.equal((await request(base, '/api/health')).status, 200);
    assert.equal((await request(base, '/api/health')).status, 429);
    assert.equal((await request(base, '/api/stream')).status, 429, 'the stream shares the public quota');
    assert.equal((await request(base, '/api/operator/pause', { method: 'POST', body: {} })).status, 200, 'still not limited');
  }, db, { operator });
});

test('GET /api/stream is an event stream', async () => {
  await withApp({}, async (base) => {
    const { status, headers } = await readSse(`${base}/api/stream`, { until: (f, raw) => raw.length > 0, timeoutMs: 2000 });
    assert.equal(status, 200);
    assert.match(headers.get('content-type'), /^text\/event-stream/);
  });
});

test('the API never loads a wallet, a sender or the funding code', () => {
  const root = path.join(__dirname, '..', '..');
  const script = "require('./src/api/app'); console.log(JSON.stringify(Object.keys(require.cache)))";
  const r = spawnSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const loaded = JSON.parse(r.stdout).map((p) => path.relative(root, p).split(path.sep).join('/'));
  const forbidden = loaded.filter((p) => /^src\/(send\/|wallets\.js|funding\/|exec\/live\.js|agent\/tick\.js)/.test(p));
  assert.deepEqual(forbidden, []);
});
