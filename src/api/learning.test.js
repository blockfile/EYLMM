'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createApp } = require('./app');
const { sseHandler } = require('./sse');
const { emitEvent } = require('../db/events');
const { patchState } = require('../db/state');
const { insertDecision } = require('../db/decisions');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { spyDb } = require('../../test/helpers/dbProxy');
const { listen, request, readSse } = require('../../test/helpers/http');
const { seedApi, NOW, STRANGER } = require('../../test/helpers/apiSeed');
const { seedLearning, STATE_STRATEGY, WINNER_EVIDENCE } = require('../../test/helpers/learnSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');
const { shortHash } = require('../market/price');

const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
// A 20-byte address on its own (not inside a pool id or a tx hash, which are public).
const ADDRESS = /(?<![0-9a-fA-Fx])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
let mongo;
let db;
let server;
const config = liveConfig();
const get = (path) => request(server.base, path);

test.before(async () => {
  mongo = await startMongo();
  db = mongo.db;
  server = await listen(createApp({ db, config, now: () => NOW }));
});
// Each test from the same seed (M14): no test sees what an earlier one wrote.
test.beforeEach(async () => {
  await clearDatabase(db);
  await seedApi(db, config);
  await seedLearning(db, config);
});
test.after(async () => { await server.close(); await mongo.stop(); });

test('GET /api/strategy: the active version in full, the proposal in brief, the baseline label, the two auto keys', async () => {
  const r = await get('/api/strategy');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ['baseline', 'active', 'shadow', 'probation', 'rollbackDue', 'proposed', 'auto']);
  assert.equal(r.body.baseline, 'v1.0');
  assert.equal(r.body.active.id, 'v1.1');
  assert.equal(r.body.active.source, 'learned');
  assert.equal(r.body.active.parentId, 'v1.0');
  assert.deepEqual(r.body.active.changes, [{ param: 'edgeBps', from: 50, to: 80 }]);
  assert.equal(r.body.active.params.edgeBps, 80);
  assert.equal(r.body.active.params.states.calm.thresholdMult, 1);
  assert.match(r.body.active.activatedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(r.body.active.evidence.replay.validation.segments.length, 2, 'one version keeps its per-day rows');
  assert.equal(r.body.shadow, null);
  assert.equal(r.body.probation, null);
  assert.equal(r.body.rollbackDue, null);
  assert.deepEqual(Object.keys(r.body.proposed), ['id', 'label', 'status', 'statusAt', 'changes', 'explanation']);
  assert.deepEqual([r.body.proposed.id, r.body.proposed.status], ['v1.2', 'proposed']);
  assert.deepEqual(r.body.proposed.changes, [{ param: 'states.volatile.sizeMult', from: 0.5, to: 0.3 }, { param: 'states.thin.allowBuys', from: true, to: false }], 'in PARAMS order');
  assert.deepEqual(r.body.auto, { env: false, runtime: false, live: false });
});

test('GET /api/strategy shows a shadow trial and a probation with their hours left, a due rollback, and the runtime key', async () => {
  try {
    await patchState(db, { strategy: { activeId: 'v1.1', shadowId: 'v1.2', shadowStartedAt: new Date(NOW - 6 * HOUR), probation: null }, 'switches.learning': true });
    const trial = await get('/api/strategy');
    assert.deepEqual([trial.body.shadow.kind, trial.body.shadow.version.id, trial.body.shadow.hoursLeft], ['trial', 'v1.2', 18]);
    assert.equal(trial.body.shadow.endsAt, iso(NOW + 18 * HOUR));
    assert.deepEqual(trial.body.auto, { env: false, runtime: true, live: false }, 'the environment key is off, so auto is not live');
    await patchState(db, {
      strategy: {
        activeId: 'v1.2', shadowId: 'v1.1', shadowStartedAt: new Date(NOW - 18 * HOUR), probation: { previousId: 'v1.1', until: new Date(NOW + 30 * HOUR) },
        rollbackDue: { reason: 'loss_limit: daily_loss on the paper row', at: new Date(NOW - 5000) },
      },
    });
    const prob = await get('/api/strategy');
    assert.equal(prob.body.active.id, 'v1.2');
    assert.deepEqual([prob.body.shadow.kind, prob.body.shadow.version.id], ['probation', 'v1.1']);
    assert.deepEqual(prob.body.probation, { previousId: 'v1.1', until: iso(NOW + 30 * HOUR), hoursLeft: 30 });
    assert.deepEqual(prob.body.rollbackDue, { reason: 'loss_limit: daily_loss on the paper row', at: iso(NOW - 5000) });
    const status = await get('/api/status');
    assert.deepEqual(status.body.strategy, { active: 'v1.2', shadow: 'v1.1', probation: { previousId: 'v1.1', until: iso(NOW + 30 * HOUR) } });
  } finally {
    await patchState(db, { strategy: { ...STATE_STRATEGY }, 'switches.learning': false });
  }
});

test('GET /api/status: strategy labels and the learning switch', async () => {
  const r = await get('/api/status');
  assert.deepEqual(r.body.strategy, { active: 'v1.1', shadow: null, probation: null });
  assert.deepEqual(r.body.switches.learning, { env: false, runtime: false, live: false });
});

test('GET /api/strategy/versions: every version, newest first, paged by seq, without the per-day replay rows', async () => {
  const all = await get('/api/strategy/versions');
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.items.map((v) => [v.id, v.status]), [['v1.3', 'rejected'], ['v1.2', 'proposed'], ['v1.1', 'active'], ['v1.0', 'retired']]);
  assert.equal(all.body.next, null);
  assert.equal(all.body.items[3].source, 'baseline');
  assert.equal(all.body.items[3].parentId, null);
  assert.ok(all.body.items[3].retiredAt, 'a retired version has its time');
  assert.equal(all.body.items[0].reason, 'the shadow lost to the paper row, see [url]');
  const { segments, ...validation } = WINNER_EVIDENCE.replay.validation;
  assert.deepEqual(all.body.items[2].evidence.replay.validation, validation);
  assert.ok(!all.text.includes('"segments"'), 'a list never carries the per-day rows');
  const p1 = await get('/api/strategy/versions?limit=2');
  assert.deepEqual(p1.body.items.map((v) => v.id), ['v1.3', 'v1.2']);
  assert.equal(p1.body.next, 3);
  const p2 = await get(`/api/strategy/versions?limit=2&before=${p1.body.next}`);
  assert.deepEqual(p2.body.items.map((v) => v.id), ['v1.1', 'v1.0']);
  assert.equal(p2.body.next, 1);
  const p3 = await get(`/api/strategy/versions?limit=2&before=${p2.body.next}`);
  assert.deepEqual([p3.body.items, p3.body.next], [[], null]);
  assert.equal((await get('/api/strategy/versions?limit=500')).status, 400);
});

test('GET /api/strategy/versions/:id: one version with its whole evidence; an unknown or malformed id is 404', async () => {
  const r = await get('/api/strategy/versions/v1.1');
  assert.equal(r.status, 200);
  assert.equal(r.body.id, 'v1.1');
  assert.equal(r.body.cycleId, 'c2');
  assert.deepEqual(r.body.evidence.replay.validation, WINNER_EVIDENCE.replay.validation);
  assert.deepEqual(r.body.evidence.shadow.from, iso(NOW - 3 * 24 * HOUR));
  assert.match(r.body.explanation, /edge was too tight/);
  for (const id of ['v1.99', 'v9.9', 'nope', 'constructor', 'v1.', 'v1.1234567']) {
    const bad = await get(`/api/strategy/versions/${id}`);
    assert.deepEqual([bad.status, bad.body.error.code], [404, 'not_found'], id);
  }
});

test('GET /api/learning: cycles newest first, paged by seq, each with its steps, candidates, research and outcome', async () => {
  const r = await get('/api/learning');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items.map((c) => [c.id, c.status]), [['c3', 'running'], ['c2', 'finished'], ['c1', 'finished']]);
  assert.equal(r.body.next, null);
  const c2 = r.body.items[1];
  assert.deepEqual(Object.keys(c2.steps), ['collect', 'measure', 'search', 'research', 'validate', 'explain', 'shadow']);
  assert.deepEqual([c2.steps.collect.status, c2.steps.collect.at, c2.steps.collect.error], ['done', iso(NOW - 24 * HOUR + 60_000), null]);
  assert.equal(c2.steps.collect.result.corpusSwaps, 120000);
  assert.deepEqual(c2.steps.measure.result, { fills: { paper: 14, live: 0, shadow: 0 } });
  assert.equal(c2.steps.validate.result.winner, 's7');
  assert.equal(c2.steps.validate.result.validationRows, undefined, 'the per-day rows are not served');
  assert.deepEqual(c2.winner, { versionId: 'v1.1', candidateId: 's7' });
  assert.equal(c2.outcome, 'shadow_queued');
  assert.deepEqual(c2.modelError, { n: 20, medianBps: 3.1, p90Bps: 9.8, refused: false });
  assert.deepEqual(c2.trackRecord.from, iso(NOW - 7 * 24 * HOUR));
  assert.deepEqual(c2.candidates.map((c) => [c.id, c.source, c.pass]), [['s7', 'search', true], ['claude-1', 'claude', false]]);
  assert.deepEqual(c2.candidates[0].training, { n: 120, score: 0.42, breached: 0 });
  assert.deepEqual(c2.candidates[0].changes, [{ param: 'edgeBps', from: 50, to: 62.5 }]);
  assert.equal(c2.candidates[0].params, undefined, 'a candidate\'s full parameters are not repeated: `changes` says what differs');
  assert.deepEqual([c2.candidates[0].hypothesis, c2.candidates[1].hypothesis], [null, 'Buys in thin books lose to adverse flow.']);
  assert.deepEqual(c2.research.hypotheses[0].applied, [{ param: 'states.thin.allowBuys', from: true, to: false }]);
  assert.equal(c2.research.note, 'Watch the thin state next time.');
  assert.equal(c2.research.costUsd, 0.21);
  assert.equal(c2.costUsd, 0.21);
  const c1 = r.body.items[2];
  assert.deepEqual([c1.outcome, c1.steps.shadow.status, c1.steps.shadow.result], ['no_winner', 'skipped', { reason: 'no_winner' }]);
  const running = r.body.items[0];
  assert.deepEqual([running.steps.collect.status, running.steps.search, running.finishedAt, running.research, running.winner, running.outcome], ['done', null, null, null, null, null]);
  const p1 = await get('/api/learning?limit=2');
  assert.deepEqual(p1.body.items.map((c) => c.id), ['c3', 'c2']);
  assert.equal(p1.body.next, 2);
  const p2 = await get(`/api/learning?limit=2&before=${p1.body.next}`);
  assert.deepEqual(p2.body.items.map((c) => c.id), ['c1']);
  assert.equal(p2.body.next, null);
});

test('GET /api/learning/latest: the latest finished cycle, and the one running now', async () => {
  const r = await get('/api/learning/latest');
  assert.equal(r.status, 200);
  assert.equal(r.body.cycle.id, 'c2');
  assert.equal(r.body.running.id, 'c3');
  assert.equal(r.body.cycle.measurement.paper.fills, 14);
  assert.equal(r.body.cycle.steps.validate.result.validationRows, undefined);
});

test('GET /api/performance: one mode\'s markout means, adverse share, cost, outcomes and blocked counts over the window', async () => {
  const r = await get('/api/performance?mode=paper');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ['mode', 'windowDays', 'from', 'to', 'fills', 'markouts', 'adverse', 'costBps', 'pnlByState', 'outcomes', 'blockedBy', 'bands']);
  assert.equal(r.body.mode, 'paper');
  assert.equal(r.body.windowDays, 30);
  assert.equal(r.body.to, iso(NOW));
  assert.equal(r.body.from, iso(NOW - 30 * 24 * HOUR));
  assert.equal(r.body.fills, 2);
  assert.deepEqual(r.body.markouts, { m1: 3, m5: -1, m30: 4 });
  assert.equal(r.body.costBps, 4);
  assert.equal(r.body.adverse.share, 0.5, 'one of the two fills has a negative 5-minute markout');
  assert.deepEqual(Object.keys(r.body.pnlByState.calm).sort(), ['buy', 'sell']);
  assert.equal(r.body.pnlByState.calm.sell.volumeQuote, 1, 'the quote side of the sell, in the pool\'s decimals');
  assert.deepEqual(r.body.outcomes, { wait: 1, paper_filled: 2, blocked: 1 });
  assert.deepEqual(r.body.blockedBy, { price_impact: 1 });
  const dflt = await get('/api/performance');
  assert.equal(dflt.body.mode, 'paper', 'the current mode by default');
  const shadow = await get('/api/performance?mode=shadow');
  assert.equal(shadow.status, 200);
  assert.deepEqual([shadow.body.mode, shadow.body.fills, shadow.body.markouts.m5, shadow.body.outcomes], ['shadow', 1, null, { shadow_filled: 1 }]);
  assert.equal((await get('/api/performance?mode=live')).body.fills, 0);
  const bad = await get('/api/performance?mode=moon');
  assert.deepEqual([bad.status, bad.body.error.code], [400, 'bad_request']);
  assert.equal((await get('/api/performance?mode=paper&mode=live')).status, 400);
});

test('GET /api/trades items carry markouts, costBps and versionId', async () => {
  const r = await get('/api/trades?mode=paper');
  const [newest, older] = r.body.items;
  assert.deepEqual([newest.markouts, newest.costBps, newest.versionId], [{ m1: 4, m5: 2, m30: 2 }, 5, 'v1.1']);
  assert.deepEqual([older.markouts, older.costBps], [{ m1: 2, m5: -4, m30: 6 }, 3]);
});

test('the decision and trade lists leave the shadow out unless ?mode=shadow asks for it', async () => {
  const decisions = await get('/api/decisions');
  assert.ok(decisions.body.items.every((d) => d.mode === 'paper'));
  const shadowDecisions = await get('/api/decisions?mode=shadow');
  assert.deepEqual(shadowDecisions.body.items.map((d) => [d.mode, d.outcome, d.versionId]), [['shadow', 'shadow_filled', 'v1.2']]);
  const shadowTrades = await get('/api/trades?mode=shadow');
  assert.equal(shadowTrades.body.mode, 'shadow');
  assert.deepEqual(shadowTrades.body.items.map((t) => [t.mode, t.versionId]), [['shadow', 'v1.2']]);
  assert.deepEqual([(await get('/api/trades?mode=moon')).status, (await get('/api/decisions?mode=moon')).body.error.message], [400, 'mode: paper, live or shadow']);
});

// The shadow's valuation is in its own trial (GET /api/strategy, GET /api/performance?mode=shadow): the P&L routes would show it
// with null capital, so they refuse it.
test('GET /api/pnl and /api/pnl/daily refuse ?mode=shadow with a 400; paper and live still answer', async () => {
  await db.collection('portfolio').insertOne({ _id: 'shadow', versionId: 'v1.2', startedAt: new Date(NOW - 3_600_000), quoteRaw: '1', tokenRaw: '0' });
  try {
    for (const path of ['/api/pnl?mode=shadow', '/api/pnl/daily?mode=shadow']) {
      const r = await get(path);
      assert.deepEqual([r.status, r.body.error.code, r.body.error.message], [400, 'bad_request', 'mode: paper or live'], path);
    }
    assert.equal((await get('/api/pnl?mode=paper')).status, 200);
    assert.equal((await get('/api/pnl/daily?mode=live')).status, 200);
  } finally {
    await db.collection('portfolio').deleteOne({ _id: 'shadow' });
  }
});

// Task 8's measurement reads a mode's whole 30-day window, for anyone: each mode's answer is kept for 60 s (as stage 1 keeps
// /market/history's), so a burst of requests reads MongoDB once.
test('GET /api/performance is cached for 60 s per mode: a repeat reads neither decisions nor trades, and the counts stand', async () => {
  let t = NOW;
  const spy = spyDb(db);
  const srv = await listen(createApp({ db: spy.db, config, now: () => t }));
  const measured = () => spy.calls.filter((c) => c.collection === 'decisions' || c.collection === 'trades').length;
  let added = null;
  try {
    const first = await request(srv.base, '/api/performance?mode=paper');
    assert.deepEqual([first.status, first.body.outcomes], [200, { wait: 1, paper_filled: 2, blocked: 1 }]);
    const reads = measured();
    assert.ok(reads > 0);
    added = await insertDecision(db, { at: new Date(NOW - 10_000), mode: 'paper', versionId: 'v1.1', mid: 0.001, checks: [], outcome: 'wait', tradeId: null, error: null });
    t = NOW + 59_000;
    const cached = await request(srv.base, '/api/performance');
    assert.deepEqual(cached.body, first.body, 'the current mode (paper) shares the cache: a repeat within that time gets the same answer, including the from and to it was measured with');
    assert.equal(measured(), reads, 'nothing measured again within 60 s');
    const shadow = await request(srv.base, '/api/performance?mode=shadow');
    assert.equal(shadow.body.mode, 'shadow', 'each mode has its own answer');
    assert.ok(measured() > reads);
    t = NOW + 60_001;
    const fresh = await request(srv.base, '/api/performance?mode=paper');
    assert.deepEqual([fresh.body.outcomes.wait, fresh.body.to], [2, new Date(NOW + 60_000).toISOString()]);
  } finally {
    if (added) await db.collection('decisions').deleteOne({ id: added.id });
    await srv.close();
  }
});

// The list routes leave in MongoDB what they never serve: each cycle's per-day validation rows and its candidates' full
// params, and each version's per-day replay rows (one version, GET /api/strategy/versions/:id, keeps them).
test('the cycle and version lists ask MongoDB to leave out what they never serve; the answers are unchanged', async () => {
  const spy = spyDb(db);
  const srv = await listen(createApp({ db: spy.db, config, now: () => NOW }));
  try {
    const projections = (name) => spy.readsOf(name).filter((c) => c.op === 'find' || c.op === 'findOne').map((c) => (c.args[1] && c.args[1].projection) || null);
    const cycles = await request(srv.base, '/api/learning');
    const latest = await request(srv.base, '/api/learning/latest');
    assert.deepEqual(projections('learning_cycles'), Array(3).fill({ 'steps.validate.result.validationRows': 0, 'candidates.params': 0 }));
    assert.deepEqual(cycles.body, (await get('/api/learning')).body);
    assert.deepEqual(latest.body, (await get('/api/learning/latest')).body);
    const versions = await request(srv.base, '/api/strategy/versions');
    assert.deepEqual(projections('strategies'), [{ 'evidence.replay.validation.segments': 0, 'evidence.replay.baseline.segments': 0 }]);
    assert.deepEqual(versions.body, (await get('/api/strategy/versions')).body);
  } finally {
    await srv.close();
  }
});

test('GET /api/intel/track-record: the table of the latest finished cycle', async () => {
  const r = await get('/api/intel/track-record');
  assert.equal(r.status, 200);
  assert.equal(r.body.cycleId, 'c2');
  assert.equal(r.body.at, iso(NOW - 24 * HOUR + 25 * 60_000));
  assert.equal(r.body.from, iso(NOW - 7 * 24 * HOUR));
  assert.equal(r.body.to, iso(NOW - 3 * HOUR));
  assert.deepEqual(r.body.byState.calm, { n: 31, confirmedPct: 80.6, meanVol: 0.0041, meanChangePct: -0.12, pnlQuote: 0.31 });
  assert.equal((await get('/api/intel/latest')).status, 200, 'the stage 1 route next to it still answers');
});

test('with nothing learned yet: strategy is 503 no_data, the lists are empty, latest and the track record are empty', async () => {
  const empty = await startMongo();
  const srv = await listen(createApp({ db: empty.db, config, now: () => NOW }));
  try {
    const strategy = await request(srv.base, '/api/strategy');
    assert.deepEqual([strategy.status, strategy.body.error.code], [503, 'no_data']);
    assert.deepEqual((await request(srv.base, '/api/strategy/versions')).body, { items: [], next: null });
    assert.deepEqual((await request(srv.base, '/api/learning')).body, { items: [], next: null });
    assert.deepEqual((await request(srv.base, '/api/learning/latest')).body, { cycle: null, running: null });
    assert.deepEqual((await request(srv.base, '/api/intel/track-record')).body, { cycleId: null, at: null, from: null, to: null, byState: {} });
    const perf = await request(srv.base, '/api/performance?mode=paper');
    assert.deepEqual([perf.status, perf.body.fills, perf.body.markouts], [200, 0, { m1: null, m5: null, m30: null }]);
    const status = await request(srv.base, '/api/status');
    assert.deepEqual(status.body.strategy, { active: 'v1.0', shadow: null, probation: null }, 'a stage 1 database reads as the baseline');
  } finally {
    await srv.close();
    await empty.stop();
  }
});

test('Claude\'s text and stored errors on the learning routes lose URLs, addresses and long hex; the explanation keeps its length', async () => {
  const paths = ['/api/strategy', '/api/strategy/versions', '/api/strategy/versions/v1.3', '/api/learning', '/api/learning/latest', '/api/intel/track-record', '/api/performance?mode=paper'];
  for (const p of paths) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.ok(!r.text.toLowerCase().includes(STRANGER.slice(2).toLowerCase()), `${p} leaks an address`);
    assert.ok(!r.text.includes('leak.example'), `${p} leaks a url`);
    assert.ok(!ADDRESS.test(r.text), `${p} has an address`);
  }
  const c2 = (await get('/api/learning')).body.items[1];
  assert.equal(c2.research.diagnosis[0], `Fills after a buy lose in the next 5 minutes; a wallet ${shortHash(STRANGER)} sells into them, see [url]`, 'stage 1\'s URL pattern takes the full stop with it');
  assert.equal(c2.explanation, `The edge was too tight. A wider one waits for a bigger gap, as the ${shortHash(STRANGER)} flow shows.`);
  assert.equal(c2.candidates[1].reasons[0], `stress_thin_score: a wallet ${shortHash(STRANGER)} and [url]`);
  assert.deepEqual(c2.steps.collect.result.corpusGaps[0], { token: shortHash(STRANGER), poolId: c2.steps.collect.result.corpusGaps[0].poolId, fromBlock: 1, toBlock: 2, reason: 'rpc failed at [url]' });
  const long = `${'plain words '.repeat(60)}and https://leak.example/k`;
  await db.collection('learning_cycles').updateOne({ _id: 'c1' }, { $set: { explanation: long, 'steps.collect.error': `rpc failed at https://rpc.example/v2/SECRETKEY ${'ab'.repeat(100)}`, outcome: 'failed: https://rpc.example/v2/SECRETKEY' } });
  try {
    const r = await get('/api/learning');
    const c1 = r.body.items[2];
    assert.ok(c1.explanation.length > 300 && c1.explanation.length <= 1003, 'cut at 1000, not at 300');
    assert.ok(c1.explanation.endsWith('and [url]'));
    assert.equal(c1.steps.collect.error, 'rpc failed at [url] [hex]');
    assert.equal(c1.outcome, 'failed: [url]');
    assert.ok(!r.text.includes('SECRETKEY'));
  } finally {
    await db.collection('learning_cycles').updateOne({ _id: 'c1' }, { $set: { explanation: null, outcome: 'no_winner', 'steps.collect.error': null } });
  }
});

test('a malformed before cursor is a 400 bad_request on the new paged routes', async () => {
  for (const route of ['/api/strategy/versions', '/api/learning']) {
    for (const bad of ['abc', '1.5', '-1', '1e3', 'v1.2', '0']) {
      const r = await get(`${route}?before=${encodeURIComponent(bad)}`);
      assert.equal(r.status, 400, `${route}?before=${bad}`);
      assert.equal(r.body.error.code, 'bad_request', `${route}?before=${bad}`);
    }
  }
});

test('the new public routes use the public rate limit (PUBLIC_RATE_PER_MIN)', async () => {
  const srv = await listen(createApp({ db, config: liveConfig({ PUBLIC_RATE_PER_MIN: '2' }), now: () => NOW }));
  try {
    assert.equal((await request(srv.base, '/api/strategy')).status, 200);
    assert.equal((await request(srv.base, '/api/learning/latest')).status, 200);
    const third = await request(srv.base, '/api/performance?mode=paper');
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) > 0);
  } finally {
    await srv.close();
  }
});

test('GET /api/stream carries learning events as { reason, versionId, cycleId, detail }, detail cleaned', async () => {
  const app = express();
  app.get('/stream', sseHandler({ db, config, now: () => NOW, pollMs: 20, keepAliveMs: 5000 }));
  const srv = await listen(app);
  try {
    const seq = await emitEvent(db, 'learning', { reason: 'rejected', versionId: 'v1.2', cycleId: null, detail: { reason: `see https://leak.example/k from ${STRANGER}` } });
    const { frames } = await readSse(`${srv.base}/stream`, { headers: { 'last-event-id': String(seq - 1) }, until: (f) => f.some((x) => x.event === 'learning') });
    const ev = frames.find((f) => f.event === 'learning');
    assert.equal(ev.id, String(seq));
    assert.deepEqual(ev.data, { reason: 'rejected', versionId: 'v1.2', cycleId: null, detail: { reason: `see [url] from ${shortHash(STRANGER)}` } });
  } finally {
    await srv.close();
  }
});
