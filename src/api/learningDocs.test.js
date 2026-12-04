'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');
const { eventView } = require('./serialize');
const { applyCommands } = require('../agent/commands');
const { insertCommand } = require('../db/commands');
const { patchState } = require('../db/state');
const { startMongo } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL } = require('../../test/helpers/apiSeed');
const { seedLearning, STATE_STRATEGY } = require('../../test/helpers/learnSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

// docs/API.md is the contract a frontend is built on. For each route this task adds, the first ```json block under its heading must
// have the same keys, at every level, and the same scalar types as the live answer; a field the docs or the code has and the other
// lacks fails here. Where either side is null the field is not compared (an example may show a value where the seed has none).
// Maps whose keys are data (per state, per check, per step result) are compared one level only.
const DOC = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
const FREE = ['evidence', 'measurement', 'result', 'detail', 'training', 'validation', 'stress', 'own', 'changes', 'dropped', 'applied', 'byState', 'pnlByState', 'outcomes', 'blockedBy'];

function exampleUnder(heading) {
  const start = DOC.indexOf(`\n### ${heading}\n`);
  assert.ok(start >= 0, `docs/API.md has no section "### ${heading}"`);
  const next = DOC.indexOf('\n### ', start + 5);
  const section = DOC.slice(start, next < 0 ? undefined : next);
  const m = section.match(/```json\n([\s\S]*?)\n```/);
  assert.ok(m, `"### ${heading}" has no json example`);
  return JSON.parse(m[1]);
}

// One of the stream's "Examples of data": the json block after a line that is just the event type in backticks.
function streamExample(type) {
  const start = DOC.indexOf('\nExamples of `data`, one per type:\n');
  assert.ok(start >= 0, 'docs/API.md has no stream examples');
  const fence = '```';
  const at = DOC.indexOf(`\n\`${type}\`\n\n${fence}json\n`, start);
  assert.ok(at >= 0, `the stream examples have none for "${type}"`);
  const from = DOC.indexOf(`${fence}json\n`, at) + `${fence}json\n`.length;
  return JSON.parse(DOC.slice(from, DOC.indexOf(`\n${fence}`, from)));
}

function shapeDiff(real, example, where = '$') {
  if (real === null || real === undefined || example === null || example === undefined) return [];
  if (Array.isArray(real) || Array.isArray(example)) {
    if (!Array.isArray(real) || !Array.isArray(example)) return [`${where}: one is an array, the other is not`];
    return real.length && example.length ? shapeDiff(real[0], example[0], `${where}[0]`) : [];
  }
  if (typeof real === 'object' || typeof example === 'object') {
    if (typeof real !== typeof example) return [`${where}: ${typeof real} in the answer, ${typeof example} in the docs`];
    const out = [];
    for (const k of Object.keys(real)) if (!Object.hasOwn(example, k)) out.push(`${where}.${k}: in the answer, not in the docs`);
    for (const k of Object.keys(example)) if (!Object.hasOwn(real, k)) out.push(`${where}.${k}: in the docs, not in the answer`);
    for (const k of Object.keys(real)) if (Object.hasOwn(example, k) && !FREE.includes(k)) out.push(...shapeDiff(real[k], example[k], `${where}.${k}`));
    return out;
  }
  return typeof real === typeof example ? [] : [`${where}: ${typeof real} in the answer, ${typeof example} in the docs`];
}

let mongo;
let db;
let server;
const config = liveConfig();
const get = async (p) => (await request(server.base, p)).body;
const HOUR = 3_600_000;
const ON_PROBATION = {
  activeId: 'v1.2', shadowId: 'v1.1', shadowStartedAt: new Date(NOW - 18 * HOUR), probation: { previousId: 'v1.1', until: new Date(NOW + 30 * HOUR) },
  rollbackDue: { reason: 'loss_limit: daily_loss on the paper row', at: new Date(NOW) },
};

test.before(async () => {
  mongo = await startMongo();
  db = mongo.db;
  await seedApi(db, config);
  await seedLearning(db, config);
  server = await listen(createApp({ db, config, now: () => NOW }));
});
test.after(async () => { await server.close(); await mongo.stop(); });

test('shapeDiff itself: finds a missing key, an extra key and a wrong type, and skips nulls and free maps', () => {
  assert.deepEqual(shapeDiff({ a: 1, b: 2 }, { a: 1 }), ['$.b: in the answer, not in the docs']);
  assert.deepEqual(shapeDiff({ a: 1 }, { a: 1, c: 1 }), ['$.c: in the docs, not in the answer']);
  assert.deepEqual(shapeDiff({ a: 1 }, { a: 'x' }), ['$.a: number in the answer, string in the docs']);
  assert.deepEqual(shapeDiff({ a: null, items: [{ x: 1 }] }, { a: { y: 1 }, items: [{ x: 2 }] }), []);
  assert.deepEqual(shapeDiff({ outer: { byState: { calm: 1 } } }, { outer: { byState: { volatile: 2 } } }), [], 'a free map\'s own entries are not compared');
  assert.deepEqual(shapeDiff({ outer: { byState: {} } }, { outer: {} }), ['$.outer.byState: in the answer, not in the docs'], 'but the key itself must be documented');
  assert.deepEqual(shapeDiff({ items: [{ x: 1, y: 1 }] }, { items: [{ x: 1 }] }), ['$.items[0].y: in the answer, not in the docs']);
});

test('every route and field this task adds is documented with an example that has the answer\'s keys', async () => {
  await patchState(db, { strategy: ON_PROBATION });
  const strategy = await get('/api/strategy');
  await patchState(db, { strategy: { ...STATE_STRATEGY } });
  assert.ok(strategy.shadow && strategy.probation && strategy.rollbackDue && strategy.proposed, 'every part of the answer is filled, so every part is compared');
  const c2 = (await get('/api/learning')).items.filter((c) => c.id === 'c2');
  const problems = [
    ...shapeDiff(strategy, exampleUnder('`GET /api/strategy`')).map((p) => `/api/strategy ${p}`),
    ...shapeDiff(await get('/api/strategy/versions'), exampleUnder('`GET /api/strategy/versions?limit=&before=`')).map((p) => `/api/strategy/versions ${p}`),
    ...shapeDiff(await get('/api/strategy/versions/v1.1'), exampleUnder('`GET /api/strategy/versions/:id`')).map((p) => `/api/strategy/versions/:id ${p}`),
    ...shapeDiff({ items: c2, next: null }, exampleUnder('`GET /api/learning?limit=&before=`')).map((p) => `/api/learning ${p}`),
    ...shapeDiff(await get('/api/learning/latest'), exampleUnder('`GET /api/learning/latest`')).map((p) => `/api/learning/latest ${p}`),
    ...shapeDiff(await get('/api/performance?mode=paper'), exampleUnder('`GET /api/performance?mode=`')).map((p) => `/api/performance ${p}`),
    ...shapeDiff(await get('/api/intel/track-record'), exampleUnder('`GET /api/intel/track-record`')).map((p) => `/api/intel/track-record ${p}`),
  ];
  assert.deepEqual(problems, []);
});

test('the status, decision and trade examples carry the stage 2 fields; the operator routes and the learning event are documented', async () => {
  await patchState(db, { strategy: ON_PROBATION });
  const status = await get('/api/status');
  await patchState(db, { strategy: { ...STATE_STRATEGY } });
  // The whole answer against the whole example: shapeDiff skips a side that is missing, so a field-by-field check would pass on docs
  // that lack `strategy` altogether.
  assert.deepEqual(shapeDiff(status, exampleUnder('`GET /api/status`')), []);
  assert.deepEqual(shapeDiff(await get('/api/trades?mode=paper'), exampleUnder('`GET /api/trades?mode=&limit=&before=`')), []);
  assert.deepEqual(shapeDiff(await get('/api/decisions'), exampleUnder('`GET /api/decisions?mode=&limit=&before=`')), []);
  for (const heading of ['`POST /api/operator/strategy/approve`', '`POST /api/operator/strategy/reject`', '`POST /api/operator/strategy/rollback`', '`POST /api/operator/learning/run`']) {
    assert.ok(DOC.includes(`\n### ${heading}\n`), `docs/API.md has no section "${heading}"`);
  }
  assert.match(DOC, /\| `learning` \|/, 'the stream table lists the learning event');
  for (const reason of ['cycle_finished', 'shadow_started', 'proposed', 'activated', 'rejected', 'rolled_back', 'probation_passed']) assert.ok(DOC.includes(`"${reason}"`), `the learning reason ${reason} is documented`);
});

// Last: it applies a command, so the strategy the other tests read changes.
test('the stream\'s learning example has the shape of the event the agent emits (an operator\'s approval)', async () => {
  await insertCommand(db, { type: 'strategy_activate', body: { versionId: 'v1.2' }, by: 'e6392abc' });
  await applyCommands({ db, config, nowMs: NOW });
  const ev = await db.collection('events').findOne({ type: 'learning' }, { sort: { seq: -1 } });
  const real = eventView(ev, { config, pool: POOL, nowMs: NOW }).data;
  const doc = streamExample('learning');
  assert.equal(real.reason, doc.reason);
  assert.deepEqual(shapeDiff(real, doc), []);
  assert.deepEqual(shapeDiff(real.detail, doc.detail), [], 'detail is a free map elsewhere, but this example\'s is the activated shape');
});

test('support mode is documented: its route, its status field and reason, its event, its risk check, and its settings', () => {
  assert.ok(DOC.includes('\n### `POST /api/operator/support`\n'), 'the route has its section');
  assert.match(DOC, /\| `support` \|/, 'the stream table lists the support event');
  assert.ok(DOC.includes('`"support"`'), 'the status reason is documented');
  assert.ok(DOC.includes('`frontrun_guard`'), 'the risk check is documented');
  const started = {
    on: true, since: new Date(NOW - 3_600_000), startQuote: 1000, budgetPct: 10, feesInQuote: 40, outQuote: 25, capitalQuote: 950, mode: 'live',
    by: 'ab12cd34', at: new Date(NOW - 3_700_000), offAt: null, offReason: null, fundingKeys: [],
  };
  const real = eventView({ seq: 1, type: 'support', data: { support: started } }, { config, pool: POOL, nowMs: NOW }).data;
  assert.deepEqual(shapeDiff(real, streamExample('support')), []);
  assert.deepEqual(shapeDiff(real, streamExample('status').support), [], 'the stream\'s status example carries it too');
  assert.deepEqual(shapeDiff(real, exampleUnder('`GET /api/status`').support), [], 'the status example carries it too');
  assert.ok(!('by' in real) && !('fundingKeys' in real), 'the public view leaves out by and fundingKeys');
  for (const reason of ['operator', 'budget_spent', 'kill', 'mode_changed', 'not_allowed']) assert.ok(DOC.includes(`"${reason}"`), `the turn-off reason ${reason} is documented`);
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
  const [readme, env, deploy] = [read('README.md'), read('.env.example'), read('DEPLOY.md')];
  for (const name of ['SUPPORT_MODE_ALLOWED', 'SUPPORT_BUDGET_PCT', 'SUPPORT_BAND_FEE_MULT', 'SUPPORT_EDGE_BPS', 'SUPPORT_SELL_MULT', 'SUPPORT_TARGET_TOKEN_PCT', 'SUPPORT_FRONTRUN_PCT']) {
    assert.match(readme, new RegExp(`\\b${name}\\b`), `${name} is missing from the README`);
    assert.match(env, new RegExp(`^# .*\\n${name}=|^${name}=`, 'm'), `${name} is missing from .env.example`);
  }
  for (const s of ['SUPPORT_MODE_ALLOWED=true', '/api/operator/support', 'FUNDING_AI_PCT=100', 'AI_MAX_CAPITAL_QUOTE', '"on":false']) assert.ok(deploy.includes(s), `DEPLOY.md says ${s}`);
});
