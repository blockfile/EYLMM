'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('./learning');
const { insertCommand } = require('./commands');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => {
  for (const c of ['learning_cycles', 'counters', 'strategies', 'commands', 'state', 'corpus_tokens', 'corpus_swaps', 'swaps', 'trades', 'decisions', 'snapshots']) {
    await db.collection(c).deleteMany({});
  }
});

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const HOUR = 3_600_000;

test('insertCycle numbers cycles c1, c2 … and starts each running with nothing done', async () => {
  const a = await L.insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(T0) });
  const b = await L.insertCycle(db, { trigger: 'operator', baselineId: 'v1.2', startedAt: new Date(T0 + 1000) });
  assert.deepEqual([a._id, a.seq, b._id, b.seq], ['c1', 1, 'c2', 2]);
  assert.deepEqual(await L.getCycle(db, 'c1'), {
    _id: 'c1', seq: 1, trigger: 'schedule', startedAt: new Date(T0), finishedAt: null, status: 'running', baselineId: 'v1.0',
    steps: {}, measurement: null, trackRecord: null, modelError: null, candidates: [], research: null,
    winner: null, explanation: null, costUsd: 0, outcome: null,
  });
  await assert.rejects(L.insertCycle(db, { trigger: 'cron', baselineId: 'v1.0' }), /trigger must be schedule or operator/);
});

test('setCycleStep writes a step and its fields at once, in the order the steps ran; addCycleCost adds up', async () => {
  await L.insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(T0) });
  const at = new Date(T0 + 5000);
  const modelError = { n: 0, medianBps: null, p90Bps: null, refused: false };
  const m = await L.setCycleStep(db, 'c1', 'measure', { status: 'done', result: { measured: 3 }, at }, { modelError });
  assert.deepEqual(m.steps.measure, { status: 'done', at, result: { measured: 3 }, error: null });
  assert.deepEqual(m.modelError, modelError);
  const r = await L.setCycleStep(db, 'c1', 'research', { status: 'failed', error: 'timeout', at });
  assert.deepEqual(r.steps.research, { status: 'failed', at, result: null, error: 'timeout' });
  assert.deepEqual(Object.keys(r.steps), ['measure', 'research']);
  await assert.rejects(L.setCycleStep(db, 'c1', 'deploy', { status: 'done' }), /unknown step "deploy"/);
  await assert.rejects(L.setCycleStep(db, 'c1', 'search', { status: 'running' }), /status must be done, failed or skipped/);
  await assert.rejects(L.setCycleStep(db, 'c9', 'search', { status: 'done' }), /no cycle c9/);
  await L.addCycleCost(db, 'c1', 0.25);
  await L.addCycleCost(db, 'c1', 0.5);
  await L.addCycleCost(db, 'c1', 0);
  assert.equal((await L.getCycle(db, 'c1')).costUsd, 0.75);
  assert.equal((await L.patchCycle(db, 'c1', { outcome: 'no_winner' })).outcome, 'no_winner');
  assert.deepEqual([...L.CYCLE_STEPS], ['collect', 'measure', 'search', 'research', 'validate', 'explain', 'shadow']);
});

test('the unfinished, latest and latest finished cycles, the notebook\'s last finished ones, and pages newest first', async () => {
  const statuses = ['finished', 'failed', 'finished', 'abandoned', 'running'];
  for (const [i, status] of statuses.entries()) {
    const c = await L.insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(T0 + i * HOUR) });
    if (status !== 'running') await L.patchCycle(db, c._id, { status, finishedAt: new Date(T0 + i * HOUR + 1000) });
  }
  assert.equal((await L.unfinishedCycle(db))._id, 'c5');
  assert.equal((await L.latestCycle(db))._id, 'c5');
  assert.equal((await L.latestFinishedCycle(db))._id, 'c3');
  assert.deepEqual((await L.lastCycles(db, 10)).map((c) => c._id), ['c3', 'c1']);
  assert.deepEqual((await L.lastCycles(db, 1)).map((c) => c._id), ['c3']);
  assert.deepEqual(await L.lastCycles(db, 0), []);
  assert.deepEqual((await L.cyclesPage(db)).map((c) => c.seq), [5, 4, 3, 2, 1]);
  assert.deepEqual((await L.cyclesPage(db, { limit: 2 })).map((c) => c.seq), [5, 4]);
  assert.deepEqual((await L.cyclesPage(db, { limit: 2, before: 4 })).map((c) => c.seq), [3, 2]);
  await assert.rejects(L.cyclesPage(db, { before: 'x' }), /before: not a cycle cursor/);
  await L.patchCycle(db, 'c5', { status: 'finished' });
  assert.equal(await L.unfinishedCycle(db), null);
});

// The API's cycle routes leave in MongoDB what they never serve (the per-day validation rows, each candidate's full params).
test('cyclesPage, latestFinishedCycle and unfinishedCycle take a projection; without one the whole cycle is read', async () => {
  const leaveOut = { 'steps.validate.result.validationRows': 0, 'candidates.params': 0 };
  const steps = { validate: { status: 'done', at: new Date(T0), result: { evaluated: 1, validationRows: { baseline: [{ id: 'p:d', score: 1 }] } }, error: null } };
  const candidates = [{ id: 's1', changes: [{ param: 'edgeBps', from: 50, to: 60 }], params: { edgeBps: 60 }, pass: true }];
  for (const status of ['finished', 'running']) {
    const c = await L.insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(T0) });
    await L.patchCycle(db, c._id, { status, steps, candidates });
  }
  const trimmed = [...await L.cyclesPage(db, { projection: leaveOut }), await L.latestFinishedCycle(db, { projection: leaveOut }), await L.unfinishedCycle(db, { projection: leaveOut })];
  assert.deepEqual(trimmed.map((c) => c._id), ['c2', 'c1', 'c1', 'c2']);
  for (const c of trimmed) {
    assert.deepEqual(c.steps.validate.result, { evaluated: 1 });
    assert.deepEqual(c.candidates, [{ id: 's1', changes: [{ param: 'edgeBps', from: 50, to: 60 }], pass: true }]);
    assert.equal(c.status === 'finished' || c.status === 'running', true);
  }
  const whole = [...await L.cyclesPage(db), await L.latestFinishedCycle(db), await L.unfinishedCycle(db)];
  for (const c of whole) assert.deepEqual([c.steps.validate.result.validationRows.baseline.length, c.candidates[0].params], [1, { edgeBps: 60 }]);
});

test('the learner reads state without creating it, notes one key of a version\'s evidence, and finds its version and command', async () => {
  assert.equal(await L.stateForLearner(db), null);
  assert.equal(await db.collection('state').countDocuments(), 0, 'reading inserted nothing');
  await db.collection('state').insertOne({ _id: 'agent', limits: { maxTradePct: 3 } });
  assert.equal((await L.stateForLearner(db)).limits.maxTradePct, 3);
  await db.collection('strategies').insertMany([
    { _id: 'v1.1', seq: 2, cycleId: 'c4', status: 'shadow', evidence: { replay: { score: 1 }, shadow: null } },
    { _id: 'v1.2', seq: 3, cycleId: 'c5', status: 'candidate', evidence: null },
  ]);
  await L.noteVersionEvidence(db, 'v1.1', 'shadow', { pass: true });
  await L.noteVersionEvidence(db, 'v1.2', 'shadow', { pass: false });
  assert.deepEqual((await db.collection('strategies').findOne({ _id: 'v1.1' })).evidence, { replay: { score: 1 }, shadow: { pass: true } });
  assert.deepEqual((await db.collection('strategies').findOne({ _id: 'v1.2' })).evidence, { shadow: { pass: false } });
  assert.equal((await db.collection('strategies').findOne({ _id: 'v1.1' })).status, 'shadow', 'the status is the agent\'s');
  assert.equal((await L.versionOfCycle(db, 'c4'))._id, 'v1.1');
  assert.equal(await L.versionOfCycle(db, 'c9'), null);
  await insertCommand(db, { type: 'strategy_shadow', body: { versionId: 'v1.1' }, by: 'learner' });
  assert.equal((await L.commandFor(db, 'strategy_shadow', 'v1.1')).by, 'learner');
  assert.equal(await L.commandFor(db, 'strategy_shadow', 'v1.2'), null);
});

test('the market reads: a pool\'s swaps by time in chain order (or only some fields), and the last swap before a time', async () => {
  const A = `0x${'a1'.repeat(32)}`;
  const B = `0x${'b2'.repeat(32)}`;
  await db.collection('swaps').insertMany([
    { txHash: '0x03', logIndex: 0, blockNumber: 30, blockTime: 300 },
    { txHash: '0x01', logIndex: 0, blockNumber: 10, blockTime: 100 },
    { txHash: '0x02', logIndex: 1, blockNumber: 20, blockTime: 200 },
    { txHash: '0x02', logIndex: 0, blockNumber: 20, blockTime: 200 },
  ]);
  await db.collection('corpus_swaps').insertMany([
    { poolId: A, txHash: '0x0a', logIndex: 0, blockNumber: 5, blockTime: 50 },
    { poolId: B, txHash: '0x0b', logIndex: 0, blockNumber: 6, blockTime: 60 },
  ]);
  const own = await L.marketSwaps(db, { collection: 'swaps', fromSec: 150, toSec: 300 });
  assert.deepEqual(own.map((s) => `${s.blockNumber}:${s.logIndex}`), ['20:0', '20:1', '30:0']);
  assert.equal(own[0]._id, undefined);
  assert.deepEqual(await L.marketSwaps(db, { collection: 'swaps', fromSec: 0, toSec: 250, fields: ['blockTime'] }), [{ blockTime: 100 }, { blockTime: 200 }, { blockTime: 200 }]);
  assert.deepEqual((await L.marketSwaps(db, { collection: 'corpus_swaps', poolId: A, fromSec: 0, toSec: 1000 })).map((s) => s.txHash), ['0x0a']);

  assert.equal((await L.swapBefore(db, { collection: 'swaps', beforeSec: 300 })).txHash, '0x02');
  assert.equal((await L.swapBefore(db, { collection: 'swaps', beforeSec: 300 })).logIndex, 1, 'the last in chain order');
  assert.equal(await L.swapBefore(db, { collection: 'swaps', beforeSec: 300, notBeforeSec: 201 }), null, 'none at or after notBeforeSec');
  assert.equal(await L.swapBefore(db, { collection: 'swaps', beforeSec: 100 }), null);
  assert.equal((await L.swapBefore(db, { collection: 'corpus_swaps', poolId: B, beforeSec: 1000 })).txHash, '0x0b');
});

test('the trial reads: a row\'s settled fills, the snapshots\' mids, loss blocks and live decisions', async () => {
  await db.collection('trades').insertMany([
    { id: 1, mode: 'shadow', versionId: 'v1.1', status: 'filled', blockTime: 200 },
    { id: 2, mode: 'shadow', versionId: 'v1.0', status: 'filled', blockTime: 210 },
    { id: 3, mode: 'shadow', versionId: 'v1.1', status: 'pending', blockTime: 220 },
    { id: 4, mode: 'paper', versionId: 'v1.0', status: 'reverted', blockTime: 230 },
    { id: 5, mode: 'shadow', versionId: 'v1.1', status: 'filled', blockTime: 90 },
  ]);
  assert.deepEqual((await L.trialFills(db, { mode: 'shadow', versionId: 'v1.1', fromSec: 100 })).map((t) => t.id), [1]);
  assert.deepEqual((await L.trialFills(db, { mode: 'paper', fromSec: 100 })).map((t) => t.id), [4]);

  for (let h = 0; h <= 3; h += 1) await db.collection('snapshots').insertOne({ at: new Date(T0 + h * HOUR), blockTime: T0 / 1000 + h * 3600, mid: h === 2 ? null : 1 + h, depth: [] });
  assert.deepEqual(await L.midPoints(db, T0, T0 + 3 * HOUR), [
    { at: new Date(T0), blockTime: T0 / 1000, mid: 1 },
    { at: new Date(T0 + HOUR), blockTime: T0 / 1000 + 3600, mid: 2 },
    { at: new Date(T0 + 3 * HOUR), blockTime: T0 / 1000 + 3 * 3600, mid: 4 },
  ]);

  const blocked = (id, code) => ({ id, at: new Date(T0 + HOUR), mode: 'shadow', versionId: 'v1.1', outcome: 'blocked', checks: [{ code: 'balance', ok: true }, { code, ok: false }] });
  await db.collection('decisions').insertOne(blocked(1, 'trade_gap'));
  assert.equal(await L.lossLimitBlocked(db, { versionId: 'v1.1', fromMs: T0, toMs: T0 + 2 * HOUR }), false);
  await db.collection('decisions').insertOne(blocked(2, 'drawdown'));
  assert.equal(await L.lossLimitBlocked(db, { versionId: 'v1.1', fromMs: T0, toMs: T0 + 2 * HOUR }), true);
  assert.equal(await L.lossLimitBlocked(db, { versionId: 'v1.1', fromMs: T0 + 2 * HOUR, toMs: T0 + 3 * HOUR }), false);
  assert.equal(await L.liveInWindow(db, T0, T0 + 3 * HOUR), false);
  await db.collection('decisions').insertOne({ id: 3, at: new Date(T0 + 2 * HOUR), mode: 'live', outcome: 'wait' });
  assert.equal(await L.liveInWindow(db, T0, T0 + 3 * HOUR), true);
});

test('cyclesPage refuses a before that is empty, zero or not a whole seq', async () => {
  for (const before of ['', 0, '0', -1, 1.5, 'abc']) {
    await assert.rejects(L.cyclesPage(db, { before }), /before: not a cycle cursor/, `before ${JSON.stringify(before)}`);
  }
});
