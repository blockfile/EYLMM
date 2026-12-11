'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');
const { eventView, statusView, moduleAEvaluationView } = require('./serialize');
const { patchState } = require('../db/state');
const { insertScore } = require('../db/moduleA');
const { rowOf } = require('../engine/moduleA');
const { healthScore } = require('../engine/moduleAScores');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

// Module A in GET /api/status, the status event, GET /api/module-a/evaluations and the module_a
// event (Module A plan, Task 10; V2.0 9.2-9.7). Watch-only: these are views, nothing more.
const FENCE = '`'.repeat(3);
const ON_ENV = { A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
const OFF = { on: false, id: null, minute: null, outcome: null, reason: null, verdict: null, health: null, timeframe: null, mark: null, young: null, episode: null };
const EMPTY_ON = { ...OFF, on: true };
const KEYS = [
  'id', 'at', 'minute', 'mode', 'scoreVersion', 'outcome', 'reason', 'ageH', 'young', 'mark', 'trigger', 'episode', 'change', 'health', 'timeframe', 'cost', 'sizing',
  'ownShare', 'blocks', 'vetoes', 'verdict', 'unchecked',
];
const EMPTY_ROW = Object.fromEntries(KEYS.map((k) => [k, ['blocks', 'vetoes', 'unchecked'].includes(k) ? [] : null]));
// Every key path of an object, the contents of arrays left out: the shape the docs must show.
const keysDeep = (x, at = '') => (x !== null && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).flatMap((k) => [`${at}${k}`, ...keysDeep(x[k], `${at}${k}.`)]) : []);

// Minute M is 11:59, scored at 12:00. The high was at 07:00; episode 2 ended with its low at 0.0008.
// At 11:59 the close of 0.00072 is 10% under that low, so re-entry opens episode 3, which waits:
// that close is a new low inside S6.
const M = Date.parse('2026-12-01T11:59:00Z') / 60_000;
const HIGH = { high: 0.0012, highMinute: M - 300 };
const TRIGGER = { ...HIGH, close: 0.00072, d: 0.4, dmax: 0.4, opened: true, reasons: [] };
const TRIGGER_VIEW = { high: 0.0012, highAt: '2026-12-01T07:00:00.000Z', close: 0.00072, d: 0.4, dmax: 0.4, opened: true, reasons: [] };
const TRIGGER1 = { ...HIGH, close: 0.00081, d: 0.325, dmax: 0.3333, opened: false, reasons: ['reentry_blocked'] };
const EPISODE = {
  id: 3, state: 'wait', triggerSec: (M + 1) * 60, triggerMinute: M, ...HIGH, low: 0.00072, d: 0.4, dmax: 0.4, severe: false, severeSec: null, approved: false,
  eligibleSec: null, endedSec: null, endReason: null,
};
const EPISODE_VIEW = {
  id: 3, state: 'wait', triggerAt: '2026-12-01T12:00:00.000Z', high: 0.0012, highAt: '2026-12-01T07:00:00.000Z', low: 0.00072, d: 0.4, dmax: 0.4, severe: false,
  severeAt: null, eligibleAt: null, endedAt: null, endReason: null,
};
const HEALTH = healthScore({
  h1: { value: 5.5 }, h2: { value: 0.2 }, h3: { value: 1.2 }, h4: { value: 16 }, h5: { value: 0.1 }, h6: { value: 0.4 }, h7: { value: 0.012 }, h8: { value: 0.25, silentMin: 75 },
});
const seg = (points, weight, low, ref, value, more = {}) => ({ points, weight, reason: points ? null : 'band', short: false, dropped: false, held: null, low, ref, value, ...more });
const TIMEFRAME = {
  total: 80, young: false, s5Held: true, s6Held: false,
  segments: {
    s1: seg(10, 10, 0.00094, 0.00101, -0.0495), s2: seg(20, 20, 0.00097, 0.00094, 0.00097), s3: seg(10, 20, 0.0008, null, 0.00085),
    s4: seg(25, 25, 0.00082, 0.0008, 0.00082), s5: seg(15, 15, 0.00081, 0.0008, 0.00081, { held: true }), s6: seg(0, 10, 0.00072, 0.0008, 0.00072, { held: false }),
  },
};
const COST = { f: 0.003, block: 4_100_000, qPlan: 2.5, iBuy: 0.004, iBuySource: 'probe', rtc: 0.01, k: 1, floor: 0.01 };
const SIZING = { capitalQuote: 100, ceiling: 10, position: 10, n1: 2.5, n2: 2.5, W: 5, qPlan: 2.5 };
const SCORED = { mode: 'paper', outcome: 'scored', young: false, mark: 80, health: HEALTH, timeframe: TIMEFRAME, cost: COST, sizing: SIZING, ownShare: 0.04, vetoes: [] };
const ROW1 = rowOf({ ...SCORED, M: M - 1, nowMs: NOW - 59_600, ageSec: 9 * 86400 - 60, trigger: TRIGGER1, episode: null, change: null, blocks: [], verdict: 'none' });
const ROW = rowOf({
  ...SCORED, M, nowMs: NOW + 400, ageSec: 9 * 86400, trigger: TRIGGER, episode: EPISODE, change: { from: 'candidate', to: 'wait', reason: null }, blocks: ['s6_failed'], verdict: 'wait',
});
const VIEW = {
  id: 2, at: '2026-12-01T12:00:00.400Z', minute: '2026-12-01T12:00:00.000Z', mode: 'paper', scoreVersion: 'a1.0', outcome: 'scored', reason: null, ageH: 216, young: false,
  mark: 80, trigger: TRIGGER_VIEW, episode: EPISODE_VIEW, change: { from: 'candidate', to: 'wait', reason: null }, health: HEALTH, timeframe: TIMEFRAME, cost: COST,
  sizing: SIZING, ownShare: 0.04, blocks: ['s6_failed'], vetoes: [], verdict: 'wait', unchecked: [],
};
const VIEW1 = {
  ...VIEW, id: 1, at: '2026-12-01T11:59:00.400Z', minute: '2026-12-01T11:59:00.000Z', ageH: (9 * 86400 - 60) / 3600,
  trigger: { ...TRIGGER_VIEW, close: 0.00081, d: 0.325, dmax: 0.3333, opened: false, reasons: ['reentry_blocked'] }, episode: null, change: null, blocks: [], verdict: 'none',
};
// What the agent stores after minute M (state.moduleA, Task 8), and what the status shows of it.
const STORED = {
  lastMinute: M, coveredFrom: (M - 12959) * 60, episodeCount: 3, episode: EPISODE, lastEnded: { id: 2, endedSec: (M - 89) * 60, endMinute: M - 90, low: 0.0008, triggerMinute: M - 200, lowFinal: true },
  last: { id: 2, t: (M + 1) * 60, outcome: 'scored', reason: null, verdict: 'wait', health: 91, timeframe: 80, mark: 80, young: false },
};
const STATUS = {
  on: true, id: 2, minute: '2026-12-01T12:00:00.000Z', outcome: 'scored', reason: null, verdict: 'wait', health: 91, timeframe: 80, mark: 80, young: false, episode: EPISODE_VIEW,
};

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

test('statusView: off shows on false and every other field null, whatever the state holds; on, the last minute and the open episode; a value it does not know shows as null', () => {
  const off = liveConfig();
  assert.deepEqual(statusView({ config: off, state: null, nowMs: NOW }).moduleA, OFF);
  assert.deepEqual(statusView({ config: off, state: { moduleA: STORED }, nowMs: NOW }).moduleA, OFF);
  const on = liveConfig(ON_ENV);
  assert.deepEqual(statusView({ config: on, state: { moduleA: STORED }, nowMs: NOW }).moduleA, STATUS);
  for (const moduleA of [undefined, 'scored', [STORED]]) assert.deepEqual(statusView({ config: on, state: { moduleA }, nowMs: NOW }).moduleA, EMPTY_ON);
  assert.deepEqual(statusView({ config: on, state: null, nowMs: NOW }).moduleA, EMPTY_ON);
  const odd = {
    ...STORED,
    episode: { ...EPISODE, state: 'open', highMinute: 'x', d: NaN, endReason: 'boom', note: 'KEY123' },
    last: { ...STORED.last, t: 1e20, outcome: 'great', reason: 'mongodb://user:KEY123@host', verdict: 'buy', health: '91', young: 'no' },
  };
  const v = statusView({ config: on, state: { moduleA: odd }, nowMs: NOW }).moduleA;
  assert.deepEqual(v, { ...EMPTY_ON, id: 2, timeframe: 80, mark: 80, episode: { ...EPISODE_VIEW, state: null, highAt: null, d: null } });
  assert.ok(!JSON.stringify(v).includes('KEY123'));
  assert.equal(statusView({ config: on, state: { moduleA: { ...STORED, episode: { ...EPISODE, id: 0 } } }, nowMs: NOW }).moduleA.episode, null, 'not an episode');
});

test('GET /api/status -> moduleA: always there, off by default; on, what the agent stored; the status event carries the same', async () => {
  await withApp({}, async ({ base }) => {
    assert.deepEqual((await request(base, '/api/status')).body.moduleA, OFF);
    await patchState(db, { moduleA: STORED });
    assert.deepEqual((await request(base, '/api/status')).body.moduleA, OFF, 'off: a block left by an earlier run is not shown');
  });
  await withApp(ON_ENV, async ({ base, config }) => {
    assert.deepEqual((await request(base, '/api/status')).body.moduleA, EMPTY_ON);
    await patchState(db, { moduleA: STORED });
    const v = (await request(base, '/api/status')).body.moduleA;
    assert.deepEqual(v, STATUS);
    assert.deepEqual(Object.keys(v), Object.keys(OFF));
    const ev = eventView({ seq: 9, type: 'status', data: { state: { moduleA: STORED }, effectiveState: null, command: null, reason: 'started' } }, { config, pool: POOL, nowMs: NOW });
    assert.deepEqual(ev.data.moduleA, STATUS);
  });
});

test('GET /api/module-a/evaluations: newest first, paged by id, a bad cursor refused; each item is the module_a event\'s data', async () => {
  await withApp(ON_ENV, async ({ base, config }) => {
    const get = (q = '') => request(base, `/api/module-a/evaluations${q}`);
    assert.deepEqual((await get()).body, { items: [], next: null });
    await insertScore(db, ROW1);
    const saved = await insertScore(db, ROW);
    assert.deepEqual((await get()).body, { items: [VIEW, VIEW1], next: null });
    assert.deepEqual((await get('?limit=1')).body, { items: [VIEW], next: 2 });
    assert.deepEqual((await get('?limit=1&before=2')).body, { items: [VIEW1], next: 1 });
    assert.deepEqual((await get('?before=1')).body, { items: [], next: null });
    for (const q of ['?before=x', '?before=0', '?limit=0', '?limit=201']) assert.equal((await get(q)).status, 400, q);
    assert.deepEqual(Object.keys((await get()).body.items[0]), KEYS);
    assert.deepEqual(eventView({ seq: 5, type: 'module_a', data: saved }, { config, pool: POOL, nowMs: NOW }), { id: 5, type: 'module_a', data: VIEW });
  });
  await withApp({}, async ({ base }) => {
    await insertScore(db, ROW);
    assert.deepEqual((await request(base, '/api/module-a/evaluations')).body.items, [{ ...VIEW, id: 1 }], 'off, the rows an earlier run wrote are still served');
  });
});

test('moduleAEvaluationView: only its own fields, enum values it knows and finite numbers; anything else shows as null or is left out', () => {
  const v = moduleAEvaluationView({
    ...ROW, id: 2, _id: 'x', token: 'KEY123', mode: 'shadow', scoreVersion: 7, outcome: 'great', reason: 'mongodb://user:KEY123@host', ageSec: '3600', young: 1, mark: Infinity,
    trigger: { ...TRIGGER, highMinute: 1.5, opened: 'yes', reasons: ['too_young', 'because', 3, 'paused'] },
    episode: { ...EPISODE, id: 0 },
    change: { from: 'wait', to: 'open', reason: 'boom' },
    health: { total: '91', metrics: { h1: { value: 'a', points: 20, reason: 'band', note: 'KEY123' }, h12: { value: 1 } } },
    timeframe: { total: 80, young: 'no', segments: { s1: { points: 10, short: 'no', why: 'KEY123' }, s7: {} } },
    cost: { f: '0.003', rtc: NaN, block: 1.5, iBuySource: 'guess' }, sizing: [SIZING], ownShare: -Infinity,
    blocks: ['own_sells', 'nope', 'paused'], vetoes: 'manipulated', verdict: 'buy', unchecked: ['verification', 'x', 'mode'],
  });
  assert.deepEqual(Object.keys(v), KEYS);
  assert.ok(!JSON.stringify(v).includes('KEY123'));
  assert.deepEqual([v.mode, v.scoreVersion, v.outcome, v.reason, v.ageH, v.young, v.mark, v.episode, v.sizing, v.ownShare, v.verdict], Array(11).fill(null));
  assert.deepEqual(v.trigger, { ...TRIGGER_VIEW, highAt: null, opened: null, reasons: ['paused', 'too_young'] });
  assert.deepEqual(v.change, { from: 'wait', to: null, reason: null });
  assert.equal(v.health.total, null);
  assert.deepEqual(Object.keys(v.health.metrics), ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9', 'h10', 'h11']);
  assert.deepEqual(v.health.metrics.h1, { value: null, points: 20, reason: 'band' });
  assert.deepEqual(v.health.metrics.h8, { value: null, points: null, reason: null, silentMin: null });
  assert.deepEqual(Object.keys(v.timeframe.segments), ['s1', 's2', 's3', 's4', 's5', 's6']);
  assert.deepEqual(v.timeframe.segments.s1, { points: 10, weight: null, reason: null, short: null, dropped: null, held: null, low: null, ref: null, value: null });
  assert.deepEqual([v.timeframe.total, v.timeframe.young, v.timeframe.s5Held], [80, null, null]);
  assert.deepEqual(v.cost, { f: null, block: null, qPlan: null, iBuy: null, iBuySource: null, rtc: null, k: null, floor: null });
  assert.deepEqual([v.blocks, v.vetoes, v.unchecked], [['paused', 'own_sells'], [], ['mode', 'verification']]);
  assert.deepEqual(moduleAEvaluationView(null), EMPTY_ROW);
  assert.deepEqual(moduleAEvaluationView('row'), EMPTY_ROW);
});

test('docs/API.md documents Module A: the status field and example, the route with an item of its whole shape, the cursor, the stream row and examples', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
  // The first json block at or after `at`.
  const block = (at) => {
    assert.ok(at >= 0);
    const from = doc.indexOf(`${FENCE}json\n`, at) + FENCE.length + 5;
    return JSON.parse(doc.slice(from, doc.indexOf(`\n${FENCE}`, from)));
  };
  const on = liveConfig(ON_ENV);
  const status = block(doc.indexOf('\n### `GET /api/status`\n'));
  assert.deepEqual(keysDeep(status.moduleA), keysDeep(statusView({ config: on, state: { moduleA: STORED }, nowMs: NOW }).moduleA));
  const route = block(doc.indexOf('\n### `GET /api/module-a/evaluations?limit=&before=`\n'));
  assert.deepEqual(Object.keys(route), ['items', 'next']);
  assert.deepEqual(keysDeep(route.items[0]), keysDeep(moduleAEvaluationView({ id: 2, ...ROW })), 'an item has every field, at every level, in order');
  const stream = doc.indexOf('\nExamples of `data`, one per type:\n');
  assert.deepEqual(block(doc.indexOf(`\n\`status\`\n\n${FENCE}json\n`, stream)).moduleA, OFF, 'the stream\'s status example: off');
  assert.deepEqual(Object.keys(block(doc.indexOf(`\n\`module_a\`\n\n${FENCE}json\n`, stream))), KEYS, 'the stream\'s module_a example');
  assert.match(doc, /\| `module_a` \|/, 'the stream table lists module_a');
  assert.match(doc, /\| [^|\n]*`\/api\/module-a\/evaluations`[^|\n]* \| the item's `id`/, 'the cursor table');
  assert.equal(doc.split('\n- `moduleA`: ').length - 1, 1, 'the status field is described');
  for (const s of ['A_SCORES', 'watch-only', '"too_young"', '"floor_miss"', '"s6_failed"', '"swaps_behind"', '"backfill_running"', '"timeout"', '"too_many_swaps"', '"cap"', '`unchecked`']) {
    assert.ok(doc.includes(s), `docs/API.md says ${s}`);
  }
});
