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

test('depth sizing is documented: its settings, how to run on a small pool, the status field, the two wait reasons, the decision\'s cap and the replay\'s limit', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8').replace(/\r\n/g, '\n');
  const [readme, deploy, api] = [read('README.md'), read('DEPLOY.md'), read('docs/API.md')];
  for (const name of ['SIZE_TO_DEPTH', 'DEPTH_TARGET_PCT']) assert.match(readme, new RegExp(`\\b${name}\\b`), `${name} is missing from the README`);
  // .env.example points at this section by name. A heading is ## or ###: a bash comment in a code
  // block starts with a single #. The section runs from the line after its heading to the next one.
  const at = deploy.search(/^##+ .*A small pool/m);
  assert.ok(at >= 0, 'DEPLOY.md has a section "A small pool"');
  const rest = deploy.slice(deploy.indexOf('\n', at));
  const end = rest.search(/^##+ /m);
  const section = end < 0 ? rest : rest.slice(0, end);
  for (const s of ['SIZE_TO_DEPTH=true', 'MAX_TRADE_QUOTE', 'MIN_TRADE_QUOTE']) assert.ok(section.includes(s), `DEPLOY.md's small pool section says ${s}`);
  assert.match(api, /\n- `depthSizing`: /, 'the status field is described');
  const waits = api.split('\n').find((l) => l.includes('For a wait, one of `inside_band`'));
  for (const reason of ['pool_too_thin', 'no_depth']) assert.ok(waits.includes(`\`${reason}\``), `the wait reason ${reason} is listed`);
  assert.ok(api.includes('`depthCapQuote`'), 'the decision document\'s cap is documented');
  for (const [name, doc] of [['README.md', readme], ['docs/API.md', api]]) assert.match(doc, /replay[^\n]*(depth cap|SIZE_TO_DEPTH)/, `${name} says the replay does not size to depth`);
});
