'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');
const { eventView, statusView, decisionView } = require('./serialize');
const { patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

// Module B in GET /api/status, the status event and each decision (Module B plan, Task 9; V2.0 8.2).
// Always there in the status; with B_MODES off every field but `on` is null, whatever the state holds.
const OFF = { on: false, mode: null, group: null, causes: null, since: null, tradeFrom: null, baseline: null, inputs: null };
const ON_ENV = { STRATEGY_MODE: 'candle', B_MODES: 'true', CANDLE_MIN_FLOW_QUOTE: '0.5' };
const sec = (text) => Date.parse(text) / 1000;
// What the agent stores (state.moduleB, Task 7), and what the API shows of it: an agent started at
// 11:00, covered from 11:31, WARMUP from 11:36.
const STORED = {
  coveredFrom: sec('2026-12-01T11:00:01Z'), mode: 'warmup', since: new Date('2026-12-01T11:36:00Z'), group: null, causes: [], tradeFromSec: sec('2026-12-01T11:36:00Z'),
  market: { mode: 'warmup', minute: sec('2026-12-01T11:58:00Z') / 60, episode: null, below: 'high' },
  baseline: { ready: false, samples: 0, median: null, mad: null, base: 1, bucketEnd: sec('2026-12-01T11:30:00Z') },
  inputs: { at: sec('2026-12-01T11:59:00Z'), v30: 3.2, ns30: 0.4, i30: -0.125, n30: 7, sellers30: 2, runs30: 1, hi30: 0.00101, p: 0.000985 },
};
const VIEW = {
  on: true, mode: 'warmup', group: null, causes: [], since: '2026-12-01T11:36:00.000Z', tradeFrom: '2026-12-01T11:36:00.000Z',
  baseline: { ready: false, samples: 0, median: null, mad: null, base: 1 },
  inputs: { at: '2026-12-01T11:59:00.000Z', v30: 3.2, ns30: 0.4, i30: -0.125, n30: 7, sellers30: 2, runs30: 1, hi30: 0.00101, p: 0.000985 },
};
const EMPTY_ON = { ...OFF, on: true, causes: [] };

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
  assert.deepEqual(statusView({ config, state: null, nowMs: NOW }).moduleB, OFF);
  assert.deepEqual(statusView({ config, state: { moduleB: STORED }, nowMs: NOW }).moduleB, OFF);
});

test('statusView: on shows the stored mode, the trade-from time, the baseline and the last inputs; RISK shows its group and causes in order', () => {
  const config = liveConfig(ON_ENV);
  assert.deepEqual(statusView({ config, state: { moduleB: STORED }, nowMs: NOW }).moduleB, VIEW);
  assert.deepEqual(statusView({ config, state: {}, nowMs: NOW }).moduleB, EMPTY_ON);
  assert.deepEqual(statusView({ config, state: null, nowMs: NOW }).moduleB, EMPTY_ON);
  const risk = statusView({ config, state: { moduleB: { ...STORED, mode: 'risk', group: 'stop', causes: ['paused', 'restart'], tradeFromSec: null } }, nowMs: NOW }).moduleB;
  assert.deepEqual([risk.mode, risk.group, risk.causes, risk.tradeFrom], ['risk', 'stop', ['restart', 'paused'], null]);
});

test('statusView: a value it does not know shows as null, a cause it does not know is left out, and nothing beyond its fields is shown', () => {
  const config = liveConfig(ON_ENV);
  const odd = {
    ...STORED, mode: 'turbo', group: 'stop', causes: ['restart', 'because', 7], since: 'never', tradeFromSec: 1e20, by: 'ab12cd34',
    baseline: { ready: 'yes', samples: '24', median: NaN, mad: Infinity, base: null, bucketEnd: 1 },
    inputs: { at: 'x', v30: NaN, ns30: '0.4', i30: null, n30: 7, sellers30: 2, runs30: 1, hi30: 0.00101, p: 0.000985, swaps: [1] },
  };
  const v = statusView({ config, state: { moduleB: odd }, nowMs: NOW }).moduleB;
  assert.deepEqual(v, {
    on: true, mode: null, group: null, causes: ['restart'], since: null, tradeFrom: null,
    baseline: { ready: false, samples: null, median: null, mad: null, base: null },
    inputs: { at: null, v30: null, ns30: null, i30: null, n30: 7, sellers30: 2, runs30: 1, hi30: 0.00101, p: 0.000985 },
  });
  assert.equal(statusView({ config, state: { moduleB: { ...STORED, mode: 'warmup', group: 'stop' } }, nowMs: NOW }).moduleB.group, null, 'a group only in RISK');
  assert.equal(statusView({ config, state: { moduleB: { ...STORED, mode: 'risk', group: 'half' } }, nowMs: NOW }).moduleB.group, null);
  assert.deepEqual(statusView({ config, state: { moduleB: { ...STORED, causes: 'restart' } }, nowMs: NOW }).moduleB.causes, []);
  assert.deepEqual(statusView({ config, state: { moduleB: 'risk' }, nowMs: NOW }).moduleB, EMPTY_ON);
  assert.deepEqual(statusView({ config, state: { moduleB: [STORED] }, nowMs: NOW }).moduleB, EMPTY_ON);
});

test('GET /api/status -> moduleB: always there, off by default; on, what the agent stored; the status event carries the same', async () => {
  await withApp({}, async ({ base }) => {
    assert.deepEqual((await request(base, '/api/status')).body.moduleB, OFF);
    await patchState(db, { moduleB: STORED });
    assert.deepEqual((await request(base, '/api/status')).body.moduleB, OFF, 'off: a block left by an earlier run is not shown');
  });
  await withApp(ON_ENV, async ({ base, config }) => {
    assert.deepEqual((await request(base, '/api/status')).body.moduleB, EMPTY_ON);
    await patchState(db, { moduleB: STORED });
    const v = (await request(base, '/api/status')).body.moduleB;
    assert.deepEqual(v, VIEW);
    assert.deepEqual(Object.keys(v), ['on', 'mode', 'group', 'causes', 'since', 'tradeFrom', 'baseline', 'inputs']);
    const ev = eventView({ seq: 9, type: 'status', data: { state: { moduleB: STORED }, effectiveState: null, command: null, reason: 'module_b' } }, { config, pool: POOL, nowMs: NOW });
    assert.deepEqual([ev.data.moduleB, ev.data.reason], [VIEW, 'module_b']);
  });
});

test('decisionView: a decision made with B_MODES on shows its mode, group and causes; one made with it off shows null', () => {
  const at = new Date(NOW);
  const made = (moduleB) => decisionView({ id: 1, at, mode: 'paper', outcome: 'wait', checks: [], ...(moduleB === undefined ? {} : { moduleB }) }, POOL).moduleB;
  assert.deepEqual(made({ mode: 'risk', group: 'stop', causes: ['restart'] }), { mode: 'risk', group: 'stop', causes: ['restart'] });
  assert.deepEqual(made({ mode: 'warmup', group: null, causes: [] }), { mode: 'warmup', group: null, causes: [] });
  assert.equal(made(undefined), null);
  assert.equal(made(null), null);
  assert.deepEqual(made({ mode: 'turbo', group: 'stop', causes: ['nope'] }), { mode: null, group: null, causes: [] });
  const ev = eventView({ seq: 3, type: 'decision', data: { id: 1, at, mode: 'paper', outcome: 'wait', checks: [], moduleB: { mode: 'low', group: null, causes: [] } } }, { config: liveConfig(ON_ENV), pool: POOL, nowMs: NOW });
  assert.deepEqual(ev.data.moduleB, { mode: 'low', group: null, causes: [] });
});

test('docs/API.md documents moduleB: the status example has the view\'s keys, the stream shows it off, the decisions carry it, the module_b reason and the waits', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
  // The first json block at or after `at`.
  const block = (at) => {
    assert.ok(at >= 0);
    const from = doc.indexOf('```json\n', at) + 8;
    return JSON.parse(doc.slice(from, doc.indexOf('\n```', from)));
  };
  const stream = doc.indexOf('\nExamples of `data`, one per type:\n');
  const status = block(doc.indexOf('\n### `GET /api/status`\n'));
  assert.deepEqual(Object.keys(status.moduleB), Object.keys(VIEW));
  assert.deepEqual(Object.keys(status.moduleB.baseline), Object.keys(VIEW.baseline));
  assert.deepEqual(Object.keys(status.moduleB.inputs), Object.keys(VIEW.inputs));
  for (const d of block(doc.indexOf('\n### `GET /api/decisions?mode=&limit=&before=`\n')).items) assert.ok(Object.hasOwn(d, 'moduleB'), `decision ${d.id} has moduleB`);
  assert.deepEqual(block(doc.indexOf('\n`status`\n\n```json\n', stream)).moduleB, OFF, 'the stream\'s status example: off');
  assert.ok(Object.hasOwn(block(doc.indexOf('\n`decision` (one `GET /api/decisions` item', stream)), 'moduleB'), 'the stream\'s decision example');
  assert.equal(doc.split('\n- `moduleB`: ').length - 1, 2, 'a bullet for the status field and one for the decision field');
  assert.ok(doc.includes('`"module_b"`'), 'the status reason');
  for (const s of ['(warmup: 50% size)', '`missed_candles`', 'B_MODES']) assert.ok(doc.includes(s), `docs/API.md says ${s}`);
});
