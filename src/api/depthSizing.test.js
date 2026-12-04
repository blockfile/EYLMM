'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');
const { eventView, statusView } = require('./serialize');
const { patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

// Depth sizing in GET /api/status and the status event (depth sizing spec 6): always there; with
// SIZE_TO_DEPTH off every field but `on` is null, whatever the state holds.
const OFF = { on: false, targetBps: null, probeQuote: null, buyCapQuote: null, sellCapQuote: null };
// What the agent stores each tick while it is on (state.depthSizing).
const STORED = { targetBps: 70, probeQuote: 7, buyCapQuote: 7.000001, sellCapQuote: 6.5 };
const ON_ENV = { SIZE_TO_DEPTH: 'true' };

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn) {
  const config = liveConfig(env);
  await clearDatabase(db);
  await seedApi(db, config);
  const server = await listen(createApp({ db, config, now: () => NOW }));
  try { return await fn({ base: server.base, config }); } finally { await server.close(); }
}

test('statusView: off shows on false and every other field null, even with a stored block', () => {
  const config = liveConfig();
  assert.deepEqual(statusView({ config, state: null, nowMs: NOW }).depthSizing, OFF);
  assert.deepEqual(statusView({ config, state: { depthSizing: STORED }, nowMs: NOW }).depthSizing, OFF);
});

test('statusView: on shows the stored target, probe amount and caps; nothing stored yet shows them null', () => {
  const config = liveConfig(ON_ENV);
  assert.deepEqual(statusView({ config, state: { depthSizing: STORED }, nowMs: NOW }).depthSizing, { on: true, ...STORED });
  assert.deepEqual(statusView({ config, state: {}, nowMs: NOW }).depthSizing, { ...OFF, on: true });
  assert.deepEqual(statusView({ config, state: null, nowMs: NOW }).depthSizing, { ...OFF, on: true });
});

test('statusView: a stored value that is not a finite number shows as null; anything stored beyond the four fields is not shown', () => {
  const config = liveConfig(ON_ENV);
  const v = statusView({ config, state: { depthSizing: { targetBps: '70', probeQuote: NaN, buyCapQuote: null, sellCapQuote: Infinity, by: 'ab12cd34', depth: [1] } }, nowMs: NOW }).depthSizing;
  assert.deepEqual(v, { ...OFF, on: true });
  assert.deepEqual(statusView({ config, state: { depthSizing: 'on' }, nowMs: NOW }).depthSizing, { ...OFF, on: true });
  assert.deepEqual(statusView({ config, state: { depthSizing: [STORED] }, nowMs: NOW }).depthSizing, { ...OFF, on: true });
});

test('GET /api/status -> depthSizing: always there, off by default; on, the agent\'s stored values', async () => {
  await withApp({}, async ({ base }) => {
    assert.deepEqual((await request(base, '/api/status')).body.depthSizing, OFF);
    await patchState(db, { depthSizing: STORED });
    assert.deepEqual((await request(base, '/api/status')).body.depthSizing, OFF, 'off: a block left by an earlier run is not shown');
  });
  await withApp(ON_ENV, async ({ base }) => {
    assert.deepEqual((await request(base, '/api/status')).body.depthSizing, { ...OFF, on: true });
    await patchState(db, { depthSizing: STORED });
    const v = (await request(base, '/api/status')).body.depthSizing;
    assert.deepEqual(v, { on: true, ...STORED });
    assert.deepEqual(Object.keys(v), ['on', 'targetBps', 'probeQuote', 'buyCapQuote', 'sellCapQuote']);
  });
});

test('a status event carries depthSizing as GET /api/status does', () => {
  for (const [env, want] of [[{}, OFF], [ON_ENV, { on: true, ...STORED }]]) {
    const config = liveConfig(env);
    const ev = eventView({ seq: 9, type: 'status', data: { state: { depthSizing: STORED }, effectiveState: null, command: null, reason: 'started' } }, { config, pool: POOL, nowMs: NOW });
    assert.deepEqual(ev.data.depthSizing, want);
    assert.deepEqual(ev.data.depthSizing, statusView({ config, state: { depthSizing: STORED }, nowMs: NOW }).depthSizing);
  }
});

test('docs/API.md shows depthSizing in the status example and the stream\'s status example', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
  const status = doc.slice(doc.indexOf('\n### `GET /api/status`\n'), doc.indexOf('\n### `GET /api/market`\n'));
  assert.match(status, /"depthSizing": \{"on": (true|false), "targetBps": [^,]+, "probeQuote": [^,]+, "buyCapQuote": [^,]+, "sellCapQuote": [^}]+\}/);
  const stream = doc.slice(doc.indexOf('\nExamples of `data`, one per type:\n'));
  assert.match(stream.slice(0, stream.indexOf('\n`support`\n')), /"depthSizing": \{"on": /);
});
