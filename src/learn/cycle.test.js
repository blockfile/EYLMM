'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity, ZeroAddress } = require('ethers');
const { createCycleRunner, collectHistory, loadReplayMarkets, limitsOf, LeaseLostError } = require('./cycle');
const { getState, patchState } = require('../db/state');
const { insertCommand, pendingCommands } = require('../db/commands');
const { insertTrade } = require('../db/trades');
const { CYCLE_STEPS, insertCycle, setCycleStep, getCycle, unfinishedCycle } = require('../db/learning');
const { ensureBaseline, getVersion, insertCandidate, setVersionStatus, baselineRanges, learnRangesOf } = require('../strategy/versions');
const { baselineParams, rangesFor, validateParams, withParam, diffParams, strategyOf } = require('../strategy/params');
const { LENS } = require('../montra/abi');
const { guardSends } = require('../send/dryrun');
const { SEND_METHODS } = require('../rpc/client');
const { startMongo } = require('../../test/helpers/mongo');
const { testConfig } = require('../../test/helpers/montra');
const { fakeClock } = require('../../test/helpers/clock');
const { quietLog } = require('../../test/helpers/liveWorld');
const { fakeRpc, overlayRpc } = require('../../test/helpers/fakeRpc');
const { ethCallHandler } = require('../../test/helpers/ethCall');
const { poolViewOf } = require('../../test/helpers/pool');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { spyDb, fakeCollect, fakeMarkets, fakeResearcher, LEARNER_COLLECTIONS } = require('../../test/helpers/learnFakes');
const { dbWithMethods } = require('../../test/helpers/dbProxy');

const ADDRESS = /0x[0-9a-fA-F]{40}/;
const HOUR_MS = 3_600_000;
const DAY_SEC = 86_400;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const NOW_SEC = NOW_MS / 1000;
const Q96 = 1n << 96n;

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => {
  for (const c of ['learning_cycles', 'counters', 'strategies', 'commands', 'events', 'state', 'corpus_launches', 'corpus_tokens', 'corpus_swaps', 'swaps', 'trades', 'decisions']) {
    await db.collection(c).deleteMany({});
  }
});

// A version scores 1.06 or more on every segment once its edge is at least 60 bps, and 0 below.
const edgeScore = (strategy) => (strategy.edgeBps >= 60 ? 1 + strategy.edgeBps / 1000 : 0);

// A runner on the fakes. make(opts) builds another on the same fakes (a restarted learner).
async function setup({ score = edgeScore, researcher = fakeResearcher(), collectOpts = {}, runnerOpts = {} } = {}) {
  const config = testConfig();
  const clock = fakeClock(NOW_MS);
  const log = quietLog();
  await getState(db, config); // the state document a running agent leaves
  await ensureBaseline(db, config);
  const spy = spyDb(db);
  const collect = fakeCollect({ nowSec: NOW_SEC, ...collectOpts });
  const markets = fakeMarkets({ nowSec: NOW_SEC, score });
  const make = (opts = {}) => createCycleRunner({
    db: spy.db, rpc: null, config, researcher, now: clock.now, log, poolInfo: poolInfoFixture(),
    collect: collect.collect, loadMarkets: markets.loadMarkets, ...runnerOpts, ...opts,
  });
  return { config, clock, log, spy, collect, markets, researcher, make, runner: make() };
}

const learningEvents = async () => (await db.collection('events').find({ type: 'learning' }).sort({ seq: 1 }).toArray()).map((e) => e.data);
function assertLearnerWritesOnly(spy) {
  assert.deepEqual(spy.writes.filter((w) => w.collection === 'state'), [], 'the learner never writes state');
  for (const w of spy.writes) assert.ok(LEARNER_COLLECTIONS.includes(w.collection), `the learner wrote ${w.collection} (${w.op})`);
}

test('a cycle that finds a better version persists every step in order, writes the winner as a candidate, and queues its shadow trial; it never writes state', async () => {
  const s = await setup();
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });

  assert.equal(cycle._id, 'c1');
  assert.equal(cycle.status, 'finished');
  assert.equal(cycle.outcome, 'shadow_queued');
  assert.equal(cycle.baselineId, 'v1.0');
  assert.equal(cycle.finishedAt.getTime(), NOW_MS);
  assert.deepEqual(Object.keys(cycle.steps), [...CYCLE_STEPS]);
  assert.deepEqual(CYCLE_STEPS.map((n) => cycle.steps[n].status), ['done', 'done', 'done', 'done', 'done', 'done', 'done']);
  assert.equal(s.collect.calls.length, 1);

  // The search kept its best 3 on training; Claude's candidate joined them for validation.
  const validated = cycle.candidates.filter((c) => !c.reasons.includes('training_rank'));
  assert.equal(validated.filter((c) => c.source === 'search').length, 3);
  assert.deepEqual(cycle.candidates.filter((c) => c.source === 'claude').map((c) => c.id), ['claude-1']);
  assert.equal(cycle.candidates.filter((c) => c.source === 'search').length, s.config.learn.searchSize, 'every search candidate is kept');
  assert.ok(validated.every((c) => typeof c.pass === 'boolean'));
  assert.equal(cycle.steps.search.result.top.length, 3);
  assert.equal(cycle.research.diagnosis[0], 'buys into small dips paid more than they made');
  assert.equal(cycle.candidates.find((c) => c.id === 'claude-1').hypothesis, 'a wider edge waits out the noise');
  assert.equal(cycle.steps.validate.result.ownGateOpen, true);
  assert.equal(cycle.steps.validate.result.modelErrorRefused, false);
  assert.deepEqual(cycle.modelError, { n: 0, medianBps: null, p90Bps: null, refused: false });
  assert.deepEqual(Object.keys(cycle.measurement), ['paper', 'live', 'shadow']);
  assert.ok(cycle.trackRecord && typeof cycle.trackRecord.byState === 'object', 'the whole track record is stored');

  // The winner: a wider edge, written as a candidate version from the active one.
  const winner = cycle.candidates.find((c) => c.id === cycle.winner.candidateId);
  assert.equal(winner.pass, true);
  const v = await getVersion(db, cycle.winner.versionId);
  assert.equal(v.status, 'candidate');
  assert.equal(v.source, 'learned');
  assert.equal(v.parentId, 'v1.0');
  assert.equal(v.cycleId, 'c1');
  assert.deepEqual(v.params, winner.params);
  assert.ok(v.params.edgeBps >= 60);
  assert.ok(v.changes.some((ch) => ch.param === 'edgeBps' && ch.from === 50 && ch.to >= 60));
  assert.equal(validateParams(v.params, rangesFor(s.config, baselineParams(s.config))).ok, true);
  assert.equal(v.explanation, cycle.explanation);
  assert.match(v.explanation, /^The edge went from 50 to 60 bps/);
  assert.equal(v.evidence.replay.ownGateOpen, true, 'ten own-token days open the gate at seven');
  // The cycle's candidates keep summaries only (the notebook sends them to Claude); the per-day
  // rows stay with the validate step and the winner's evidence.
  assert.doesNotMatch(JSON.stringify(cycle.candidates), /"segments"/);
  assert.ok(cycle.candidates.filter((c) => c.source === 'search').every((c) => JSON.stringify(Object.keys(c.training)) === '["n","score","breached"]'), 'one training shape for every search candidate');
  assert.ok(cycle.candidates.filter((c) => c.source === 'claude').every((c) => c.training === null), 'Claude candidates have no training score (cleanup 9.7)');
  assert.deepEqual(Object.keys(winner.validation), ['n', 'score', 'breached', 'winPct']);
  assert.equal(v.evidence.replay.validation.segments.length, 6);
  assert.equal(v.evidence.replay.baseline.segments.length, 6);
  assert.equal(cycle.steps.validate.result.validationRows.baseline.length, 6);
  assert.equal(cycle.steps.validate.result.validationRows[winner.id].length, 6);

  // The agent is asked, once, to shadow it.
  const queued = await pendingCommands(db, { types: ['strategy_shadow'] });
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].body, { versionId: v._id });
  assert.equal(queued[0].by, 'learner');

  assert.equal(cycle.costUsd, 0.5, 'research 0.4 + explanation 0.1');
  assert.deepEqual(await learningEvents(), [{ reason: 'cycle_finished', cycleId: 'c1', detail: 'shadow_queued', versionId: v._id }]);
  assertLearnerWritesOnly(s.spy);

  // Claude saw numbers and labels: the search's top 3, the active version, no address anywhere.
  const input = s.researcher.inputs.research[0];
  assert.equal(input.searchTop.length, 3);
  assert.equal(input.active.id, 'v1.0');
  assert.deepEqual(input.ranges, rangesFor(s.config, baselineParams(s.config)));
  assert.doesNotMatch(JSON.stringify(input), ADDRESS);
  assert.doesNotMatch(JSON.stringify(input), /"segments"/, 'no per-segment list');
  // The explanation's evidence is the winner against the baseline (Task 13's shape).
  const explained = s.researcher.inputs.explain[0];
  assert.deepEqual(Object.keys(explained.evidence).sort(), ['gain', 'ownGateOpen', 'segments', 'stressOk', 'winPct']);
  assert.ok(explained.evidence.gain >= 1.06);
  assert.deepEqual([explained.evidence.winPct, explained.evidence.segments, explained.evidence.stressOk, explained.evidence.ownGateOpen], [100, 6, true, true]);
  assert.ok(explained.changes.some((ch) => ch.param === 'edgeBps' && ch.from === 50));
  assert.doesNotMatch(JSON.stringify(explained), ADDRESS);
});

test('a cycle where nothing beats the active version ends no_winner: no version, no command, explain and shadow skipped', async () => {
  const s = await setup({ score: () => 1 });
  const cycle = await s.runner.runCycle({ trigger: 'operator' });
  assert.equal(cycle.trigger, 'operator');
  assert.equal(cycle.status, 'finished');
  assert.equal(cycle.outcome, 'no_winner');
  assert.equal(cycle.winner, null);
  assert.equal(cycle.explanation, null);
  assert.deepEqual(CYCLE_STEPS.map((n) => cycle.steps[n].status), ['done', 'done', 'done', 'done', 'done', 'skipped', 'skipped']);
  const validated = cycle.candidates.filter((c) => !c.reasons.includes('training_rank'));
  assert.equal(validated.length, 4, '3 from the search and Claude\'s');
  assert.ok(validated.every((c) => c.pass === false && c.reasons.length > 0));
  assert.equal(await db.collection('strategies').countDocuments(), 1, 'v1.0 only');
  assert.equal(await db.collection('commands').countDocuments(), 0);
  assert.equal(s.researcher.inputs.explain.length, 0, 'no explanation without a winner');
  assert.deepEqual(await learningEvents(), [{ reason: 'cycle_finished', cycleId: 'c1', detail: 'no_winner' }]);
  assertLearnerWritesOnly(s.spy);
});

test('a refused model error stops a winner: every candidate is judged and recorded, none is shadowed, and the cycle says why', async () => {
  const s = await setup();
  // One own swap the replay can price from (mid 1, a 0.2 % hook fee), and 20 paper fills that got a
  // tenth of what the model prices: the median error is far above LEARN_MAX_MODEL_ERROR_BPS.
  await db.collection('swaps').insertOne({
    txHash: `0x${'01'.repeat(32)}`, logIndex: 0, blockNumber: 100, blockTime: NOW_SEC - 7200, side: 'buy',
    quoteRaw: '998000000000000000', tokenRaw: '998000000000000000', feeRaw: '2000000000000000', priceAfter: 1,
    sqrtPriceX96: Q96.toString(), liquidity: (10n ** 24n).toString(), tick: 0, lpFeePips: 0,
  });
  for (let i = 0; i < 20; i += 1) {
    await insertTrade(db, {
      mode: 'paper', versionId: 'v1.0', side: 'buy', status: 'filled', blockNumber: 101 + i, blockTime: NOW_SEC - 3600 + i,
      amountInRaw: String(10n ** 18n), amountOutRaw: String(10n ** 17n), quoteRaw: String(10n ** 18n), tokenRaw: String(10n ** 17n), price: 10, feeRaw: '0', gasWei: '0',
    });
  }
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'finished');
  assert.equal(cycle.outcome, 'model_error');
  assert.equal(cycle.modelError.n, 20);
  assert.equal(cycle.modelError.refused, true);
  assert.equal(cycle.steps.validate.result.modelErrorRefused, true);
  assert.equal(cycle.winner, null);
  const validated = cycle.candidates.filter((c) => !c.reasons.includes('training_rank'));
  assert.ok(validated.every((c) => c.pass === false && c.reasons.includes('model_error')));
  assert.deepEqual(cycle.candidates.find((c) => c.id === 'claude-1').reasons, ['model_error'], 'it passed every other rule');
  assert.equal(cycle.steps.shadow.result.reason, 'model_error');
  assert.equal(await db.collection('strategies').countDocuments(), 1, 'v1.0 only');
  assert.equal(await db.collection('commands').countDocuments(), 0);
  assert.deepEqual(await learningEvents(), [{ reason: 'cycle_finished', cycleId: 'c1', detail: 'model_error' }]);
});

test('a learner that dies during research resumes the cycle there: collect and search are not run again', async () => {
  const s = await setup({ researcher: fakeResearcher({ fail: new LeaseLostError('learner-1') }) });
  await assert.rejects(s.runner.runCycle({ trigger: 'schedule' }), LeaseLostError);
  const before = await getCycle(db, 'c1');
  assert.equal(before.status, 'running');
  assert.deepEqual(Object.keys(before.steps), ['collect', 'measure', 'search']);

  s.clock.advance(10 * 60_000);
  const researcher = fakeResearcher();
  const after = await s.make({ researcher }).resume();
  assert.equal(after._id, 'c1');
  assert.equal(after.status, 'finished');
  assert.equal(after.outcome, 'shadow_queued');
  assert.deepEqual(Object.keys(after.steps), [...CYCLE_STEPS]);
  assert.equal(s.collect.calls.length, 1, 'collect ran once');
  assert.equal(after.steps.search.at.getTime(), before.steps.search.at.getTime(), 'search was not run again');
  assert.equal(after.steps.research.at.getTime(), NOW_MS + 10 * 60_000);
  const top = before.candidates.filter((c) => c.pass === null).map((c) => c.id);
  assert.deepEqual(researcher.inputs.research[0].searchTop.map((c) => c.id), top);
  assert.equal(await unfinishedCycle(db), null);
});

test('an unfinished cycle older than LEARN_EVERY_HOURS is closed as abandoned; a younger one is resumed', async () => {
  const s = await setup();
  await insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(NOW_MS - 25 * HOUR_MS) });
  await setCycleStep(db, 'c1', 'collect', { status: 'done', result: { nowSec: NOW_SEC - 25 * 3600, fromSec: 0, toBlock: 1 }, at: new Date(NOW_MS - 25 * HOUR_MS) });
  const old = await s.runner.resume();
  assert.equal(old._id, 'c1');
  assert.equal(old.status, 'abandoned');
  assert.equal(old.outcome, 'abandoned');
  assert.equal(old.finishedAt.getTime(), NOW_MS);
  assert.deepEqual(Object.keys(old.steps), ['collect']);
  assert.equal(s.markets.calls.load, 0, 'nothing of it was run');
  assert.equal(await unfinishedCycle(db), null);
  assert.deepEqual(await learningEvents(), [{ reason: 'cycle_finished', cycleId: 'c1', detail: 'abandoned' }]);

  await insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(NOW_MS - 23 * HOUR_MS) });
  const young = await s.runner.resume();
  assert.equal(young._id, 'c2');
  assert.equal(young.status, 'finished');
  assert.equal(await s.runner.resume(), null, 'nothing left to resume');
});

test('a winner found while another version is in its trial is recorded on the cycle only', async () => {
  const s = await setup();
  const base = baselineParams(s.config);
  const params = withParam(base, 'sizeScale', 0.8);
  const other = await insertCandidate(db, { config: s.config, params, parentId: 'v1.0', cycleId: 'c0', changes: diffParams(base, params) });
  await setVersionStatus(db, other._id, 'shadow');
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'finished');
  assert.equal(cycle.outcome, 'winner_pending');
  assert.ok(cycle.winner.candidateId);
  assert.equal(cycle.winner.versionId, null);
  assert.equal(cycle.steps.shadow.result.pending, `${other._id} is shadow`);
  assert.equal(await db.collection('strategies').countDocuments(), 2, 'v1.0 and the one in its trial');
  assert.equal((await pendingCommands(db, { types: ['strategy_shadow'] })).length, 0);
});

test('a winner is held on the cycle while any trial or change of version is pending: probation, a proposal, a queued shadow, rollback or activation, or a new active version', async () => {
  const until = new Date(NOW_MS + 24 * HOUR_MS);
  const cases = [
    ['on probation', async () => patchState(db, { strategy: { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: { previousId: 'v1.9', until } } }), 'v1.0 is on probation'],
    ['a proposal', async (s) => {
      const base = baselineParams(s.config);
      const v = await insertCandidate(db, { config: s.config, params: withParam(base, 'sizeScale', 0.8), parentId: 'v1.0', cycleId: 'c0', changes: [] });
      await setVersionStatus(db, v._id, 'proposed');
    }, 'v1.1 is proposed'],
    ['a queued shadow', async () => insertCommand(db, { type: 'strategy_shadow', body: { versionId: 'v1.7' }, by: 'learner' }), 'a strategy_shadow for v1.7 is queued'],
    ['a queued rollback', async () => insertCommand(db, { type: 'strategy_rollback', body: { toId: 'v1.3' }, by: 'learner' }), 'a strategy_rollback to v1.3 is queued'],
    ['a queued activation', async () => insertCommand(db, { type: 'strategy_activate', body: { versionId: 'v1.4' }, by: 'ab12cd34' }), 'a strategy_activate for v1.4 is queued'],
    ['a new active version', null, 'the active version changed from v1.0 to v1.5 during the cycle'],
  ];
  for (const [what, arrange, pending] of cases) {
    for (const c of ['learning_cycles', 'counters', 'strategies', 'commands', 'events', 'state']) await db.collection(c).deleteMany({});
    // The new active version arrives while the cycle runs (at its collect step).
    const s = await setup(arrange ? {} : { collectOpts: { onCall: () => patchState(db, { 'strategy.activeId': 'v1.5' }) } });
    if (arrange) await arrange(s);
    const commandsBefore = await db.collection('commands').countDocuments();
    const cycle = await s.runner.runCycle({ trigger: 'schedule' });
    assert.equal(cycle.outcome, 'winner_pending', what);
    assert.equal(cycle.steps.shadow.result.pending, pending, what);
    assert.equal(cycle.winner.versionId, null, what);
    assert.equal(await db.collection('commands').countDocuments(), commandsBefore, `${what}: nothing queued`);
  }
});

test('a failed step ends the cycle as failed, with the error on the step and a cycle_finished event', async () => {
  const s = await setup({ collectOpts: { onCall: () => { throw new Error('rpc down'); } } });
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'failed');
  assert.equal(cycle.outcome, 'failed');
  assert.deepEqual(Object.keys(cycle.steps), ['collect']);
  assert.deepEqual(cycle.steps.collect, { status: 'failed', at: new Date(NOW_MS), result: null, error: 'rpc down' });
  assert.equal(s.markets.calls.load, 0);
  assert.deepEqual(await learningEvents(), [{ reason: 'cycle_finished', cycleId: 'c1', detail: 'failed' }]);
  // A learner that died between recording the failed step and closing the cycle: resume closes it.
  await insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(NOW_MS) });
  await setCycleStep(db, 'c2', 'collect', { status: 'failed', error: 'rpc down', at: new Date(NOW_MS) });
  assert.equal((await s.runner.resume()).status, 'failed');
  assert.equal(s.collect.calls.length, 1, 'the failed step is not run again');
});

// Hardening Task 4 (stage 1 parked M-3): a corrupt stored limit pauses the agent; the learner does
// not measure with it (a replay or a trial scored with it would score garbage).
test('while a stored runtime limit is corrupt a cycle does not measure: it stops at its first step (limits_corrupt), as failed, and runs once the limits are valid', async () => {
  const s = await setup();
  await patchState(db, { 'limits.maxTradePct': 'lots' });
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.deepEqual([cycle.status, cycle.outcome], ['failed', 'limits_corrupt'], 'failed: the learner tries again an hour later');
  assert.deepEqual(Object.keys(cycle.steps), ['collect']);
  assert.equal(cycle.steps.collect.status, 'failed');
  assert.match(cycle.steps.collect.error, /^limits_corrupt: stored runtime limits not valid: maxTradePct;/);
  assert.equal(s.collect.calls.length, 0, 'nothing collected');
  assert.equal(s.markets.calls.load, 0, 'nothing replayed');
  assert.deepEqual(await learningEvents(), [{ reason: 'cycle_finished', cycleId: 'c1', detail: 'limits_corrupt' }]);
  assert.ok(s.log.lines.some((l) => l.level === 'error' && /^cycle c1: collect not run: limits_corrupt/.test(l.message)));
  // Stored limits that are not an object, null among them: the same.
  for (const limits of ['garbage', null]) {
    await patchState(db, { limits });
    const c = await s.runner.runCycle({ trigger: 'schedule' });
    assert.deepEqual([c.status, c.outcome], ['failed', 'limits_corrupt'], String(limits));
  }
  // Valid again (the operator's limits command): the next cycle runs.
  await patchState(db, { limits: { ...s.config.limits } });
  const after = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(after.status, 'finished');
  assertLearnerWritesOnly(s.spy);
});

test('a stored limit found corrupt during a cycle stops it before its next step', async () => {
  // The agent restarts during the collect step and finds a corrupt stored limit.
  const s = await setup({ collectOpts: { onCall: () => patchState(db, { 'limits.maxDrawdownPct': -1 }) } });
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.deepEqual([cycle.status, cycle.outcome], ['failed', 'limits_corrupt']);
  assert.deepEqual([cycle.steps.collect.status, cycle.steps.measure.status], ['done', 'failed']);
  assert.match(cycle.steps.measure.error, /^limits_corrupt: stored runtime limits not valid: maxDrawdownPct;/);
  assert.equal(s.markets.calls.load, 0, 'nothing replayed');
});

test('a failed research call degrades: the step is marked failed, the search candidates go on alone, and the cycle finishes', async () => {
  const s = await setup({ researcher: fakeResearcher({ error: 'timeout after 120000 ms' }) });
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'finished');
  assert.deepEqual(cycle.steps.research, { status: 'failed', at: new Date(NOW_MS), result: { candidates: 0, dropped: 0 }, error: 'timeout after 120000 ms' });
  assert.equal(cycle.research.error, 'timeout after 120000 ms');
  assert.equal(cycle.steps.validate.status, 'done');
  const validated = cycle.candidates.filter((c) => !c.reasons.includes('training_rank'));
  assert.deepEqual(validated.map((c) => c.source), ['search', 'search', 'search']);
  assert.ok(validated.every((c) => typeof c.pass === 'boolean'));
});

test('the heartbeat keeps beating while a Claude call is out, and a lease lost meanwhile stops the cycle once the call returns', async () => {
  let calling = false;
  let during = 0;
  // A research call that lasts until the heartbeat has beaten `want` times during it (M14: not a
  // fixed 60 ms against 5 ms beats). Claude's calls take up to LEARN_TIMEOUT_MS, longer than the
  // lease. A heartbeat that never beats fails the call after 10 s instead of hanging the suite.
  let want = 0;
  let beats = 0;
  let wake = null;
  const beat = () => { beats += 1; if (wake && beats >= want) { wake(); wake = null; } };
  const researcher = fakeResearcher();
  const research = researcher.research;
  researcher.research = async (input) => {
    calling = true;
    beats = 0;
    let timer;
    try {
      await Promise.race([
        new Promise((r) => { wake = r; }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${beats} of ${want} heartbeats during the call`)), 10_000); }),
      ]);
      return await research(input);
    } finally {
      clearTimeout(timer);
      calling = false;
    }
  };
  want = 3;
  const s = await setup({ researcher, runnerOpts: { beatMs: 5, heartbeat: async () => { if (calling) { during += 1; beat(); } } } });
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'finished');
  assert.ok(during >= 3, `${during} heartbeats while the research call was out`);

  // A lease lost during the call: the cycle stops at research, left for the next learner.
  want = 1;
  const lost = s.make({ beatMs: 5, heartbeat: async () => { if (calling) { beat(); throw new LeaseLostError('learner-1'); } } });
  await assert.rejects(lost.runCycle({ trigger: 'schedule' }), LeaseLostError);
  assert.deepEqual(Object.keys((await unfinishedCycle(db)).steps), ['collect', 'measure', 'search']);

  // Any other heartbeat failure (a database blip) is logged, and the beating goes on: research
  // still finishes, and the cycle with it.
  await db.collection('learning_cycles').deleteMany({});
  let beatsAfterBlip = 0;
  let blipped = false;
  want = 2;
  const blip = s.make({
    beatMs: 5,
    heartbeat: async () => {
      if (!calling) return;
      beat();
      if (!blipped) { blipped = true; throw new Error('connection reset'); }
      beatsAfterBlip += 1;
    },
  });
  const ok = await blip.runCycle({ trigger: 'schedule' });
  assert.equal(ok.status, 'finished');
  assert.equal(ok.steps.research.status, 'done');
  assert.ok(beatsAfterBlip >= 1, 'it kept beating after the failed one');
  assert.ok(s.log.lines.some((l) => l.level === 'warn' && /heartbeat failed during a Claude call: connection reset/.test(l.message)));
});

test('a stop between steps leaves the cycle running; resume carries on at the next step', async () => {
  let stop = false;
  const s = await setup({ collectOpts: { onCall: () => { stop = true; } }, runnerOpts: { shouldStop: () => stop } });
  const first = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(first.status, 'running');
  assert.deepEqual(Object.keys(first.steps), ['collect']);
  stop = false;
  const done = await s.runner.resume();
  assert.equal(done.status, 'finished');
  assert.equal(s.collect.calls.length, 1);
});

test('the search and validation replay each segment once per version: the evaluation reads the results already replayed', async () => {
  const s = await setup();
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'finished');
  // 14 training and 6 validation segments; 24 search candidates and the baseline on training, then
  // the 3 kept, Claude's and the baseline on validation and its 3 stress scenarios. Claude's
  // candidate gets no training run (cleanup 9.7).
  assert.equal(s.markets.calls.run, 14 * 25 + 6 * 4 * 5);
});

// The lens's poolView, answering one pool's anti-snipe end; anything else is unknown.
function lensCall(earlyBuyFeeUntil = 0) {
  const p = poolInfoFixture();
  return ethCallHandler({ [p.addresses.lens]: { iface: LENS, fns: {
    poolView: () => poolViewOf({ key: p.key, quoteIsCurrency0: true, earlyBuyFeeUntil, sqrtPriceX96: Q96, tick: 0, activeLiquidity: 10n ** 21n, totalFee: 0, creatorFee: 0, buyFee: 0 }),
  } } });
}

test('with its own collect and replay on an empty chain, a cycle reads the chain, sends nothing, writes no state, and finds no winner', async () => {
  const config = testConfig();
  const clock = fakeClock(NOW_MS);
  await getState(db, config);
  await ensureBaseline(db, config);
  // A corpus swap older than the window plus 7 days: the collect step prunes it, although the
  // corpus choice failed (the registry cannot be read here).
  await db.collection('corpus_swaps').insertOne({ poolId: `0x${'cc'.repeat(32)}`, txHash: '0x0c', logIndex: 0, blockNumber: 1, blockTime: NOW_SEC - 40 * DAY_SEC });
  const head = { number: '0x2710', timestamp: `0x${NOW_SEC.toString(16)}`, baseFeePerGas: '0x1', hash: `0x${'11'.repeat(32)}` };
  const chain = fakeRpc({ eth_getBlockByNumber: () => head, eth_blockNumber: () => head.number, eth_getLogs: () => [], eth_call: lensCall(0) });
  // overlayRpc outside guardSends records every call the learner makes, a refused send included.
  const rpc = overlayRpc(guardSends(chain, { dryRun: true }), {});
  const spy = spyDb(db);
  const runner = createCycleRunner({ db: spy.db, rpc, config, researcher: null, now: clock.now, log: quietLog(), poolInfo: poolInfoFixture() });
  const cycle = await runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'finished');
  assert.equal(cycle.outcome, 'no_winner');
  assert.equal(cycle.steps.collect.status, 'done');
  const r = cycle.steps.collect.result;
  assert.deepEqual([r.toBlock, r.nowSec, r.fromSec, r.antiSnipeUntilSec], [10_000, NOW_SEC, NOW_SEC - 30 * DAY_SEC, 0]);
  assert.deepEqual(r.antiSnipe, { [poolInfoFixture().poolId]: 0 });
  assert.deepEqual(r.gaps.map((g) => g.part), ['corpus_choice']);
  assert.equal(r.pruned, 1);
  assert.equal(r.ownStuck, null, 'the own backfill was not stuck');
  assert.equal(await db.collection('corpus_swaps').countDocuments(), 0);
  assert.equal(cycle.steps.research.status, 'skipped');
  assert.equal(cycle.steps.search.result.segments.training, 0);
  assert.ok(rpc.calls.some((c) => c.method === 'eth_getBlockByNumber'), 'it read the chain');
  assert.deepEqual(rpc.calls.filter((c) => SEND_METHODS.has(c.method)), [], 'no send method was ever called');
  assertLearnerWritesOnly(spy);
});

test('collectHistory reads through the heartbeat, defers the corpus choice while the launch scan is behind, and lets a lost lease through', async () => {
  const config = testConfig();
  const head = { number: toQuantity(50_000_100), timestamp: `0x${NOW_SEC.toString(16)}`, baseFeePerGas: '0x1' };
  const chain = fakeRpc({ eth_getBlockByNumber: () => head, eth_getLogs: () => [], eth_call: lensCall(NOW_SEC - 40 * DAY_SEC) });
  let beats = 0;
  const out = await collectHistory({ db, rpc: chain, config, poolInfo: poolInfoFixture(), log: quietLog(), heartbeat: async () => { beats += 1; } });
  assert.ok(beats >= chain.calls.length, `every read went through the heartbeat (${beats} beats, ${chain.calls.length} reads)`);
  assert.equal(out.launches.cursor, 49_999_999, 'one call scans 5,000 queries of 10,000 blocks');
  assert.deepEqual(out.gaps, [{ part: 'corpus_choice', error: 'deferred: the launch scan has read to block 49999999 of 50000100' }]);
  assert.equal(out.antiSnipeUntilSec, NOW_SEC - 40 * DAY_SEC);
  assert.equal(chain.calls.filter((c) => c.method === 'eth_call').length, 1, 'the corpus was not chosen: no registry read, only the pool\'s anti-snipe end');

  let n = 0;
  const lost = collectHistory({ db, rpc: chain, config, poolInfo: poolInfoFixture(), log: quietLog(), heartbeat: async () => { n += 1; if (n === 3) throw new LeaseLostError('learner-1'); } });
  await assert.rejects(lost, LeaseLostError, 'a lost lease is never recorded as a gap');

  // Without the pool's anti-snipe end the own token cannot be replayed safely: the step fails.
  const blind = fakeRpc({ eth_getBlockByNumber: () => head, eth_getLogs: () => [] });
  await assert.rejects(collectHistory({ db, rpc: blind, config, poolInfo: poolInfoFixture(), log: quietLog() }), /eth_call/);
});

// A recorded swap of a pool at mid 1 (HYPE quote as currency0, 18 decimals), as ingest stores it.
let swapSeq = 0;
function recorded(blockTime, { fee = true, extra = {} } = {}) {
  swapSeq += 1;
  return {
    txHash: `0x${swapSeq.toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber: 1_000_000 + swapSeq, blockTime,
    trader: `trader-${swapSeq % 5}`, side: swapSeq % 2 ? 'sell' : 'buy', quoteRaw: '998000000000000000', tokenRaw: '998000000000000000',
    quote: 0.998, token: 0.998, priceAfter: 1, feeRaw: fee ? '2000000000000000' : null, protocolPartRaw: null, ours: false,
    sqrtPriceX96: Q96.toString(), liquidity: '1000000000000000000000', tick: 0, lpFeePips: 0, ...extra,
  };
}
// 30 swaps over one UTC day, one every 48 min.
const daySwaps = (daySec, opts) => Array.from({ length: 30 }, (_, k) => recorded(daySec + 60 + k * 2880, opts));

test('loadReplayMarkets: whole days after the anti-snipe window, a day it cannot price dropped, a token without an anti-snipe end skipped; runSegment builds a segment\'s market once', async () => {
  const config = testConfig();
  const D = Date.UTC(2026, 10, 20) / 1000;
  const own = poolInfoFixture();
  const P2 = `0x${'c2'.repeat(32)}`;
  const P3 = `0x${'c3'.repeat(32)}`;
  // Day 0: the anti-snipe window to 12:00 (its swaps carry a fee, all before 12:00). Day 1: no
  // swap carries a paired fee, and none from the morning before it may be used. Days 2 and 3: fine.
  await db.collection('swaps').insertMany([
    ...daySwaps(D).filter((w) => w.blockTime < D + 43_200),
    ...daySwaps(D + DAY_SEC, { fee: false }),
    ...daySwaps(D + 2 * DAY_SEC),
    ...daySwaps(D + 3 * DAY_SEC),
  ]);
  await db.collection('corpus_tokens').insertMany([
    { _id: '0xt2', token: '0xt2', poolId: P2, quote: ZeroAddress, quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18, active: true, rank: 0 },
    { _id: '0xt3', token: '0xt3', poolId: P3, quote: ZeroAddress, quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18, active: true, rank: 1 },
  ]);
  await db.collection('corpus_swaps').insertMany([
    ...daySwaps(D + 3 * DAY_SEC).map((w) => ({ ...w, poolId: P2 })),
    ...daySwaps(D + 3 * DAY_SEC).map((w) => ({ ...w, poolId: P3 })),
  ]);
  let reads = 0;
  const counted = dbWithMethods(db, ['swaps', 'corpus_swaps'], (p, call) => (p === 'find' || p === 'findOne' ? (...args) => { reads += 1; return call(...args); } : null));
  const nowSec = D + 4 * DAY_SEC + 21_600;
  const window = { nowSec, fromSec: nowSec - 30 * DAY_SEC, antiSnipe: { [own.poolId]: D + 43_200, [P2]: 0 } };
  await assert.rejects(loadReplayMarkets({ db: counted, config, poolInfo: own, window, limits: config.limits }), /startTokenPct/, 'the baseline\'s split is required');
  const m = await loadReplayMarkets({ db: counted, config, poolInfo: own, window, limits: config.limits, startTokenPct: baselineParams(config).targetTokenPct });
  const day = (k) => new Date((D + k * DAY_SEC) * 1000).toISOString().slice(0, 10);
  assert.equal(m.ownPoolId, own.poolId);
  assert.deepEqual(Object.keys(m.segmentsByToken), [own.poolId, P2, P3]);
  assert.deepEqual(m.segmentsByToken[own.poolId].map((g) => g.id), [`${own.poolId}:${day(2)}`, `${own.poolId}:${day(3)}`]);
  assert.ok(m.segmentsByToken[own.poolId].every((g) => g.poolId === own.poolId));
  assert.deepEqual(m.segmentsByToken[P2].map((g) => g.id), [`${P2}:${day(3)}`]);
  assert.deepEqual(m.segmentsByToken[P3], []);
  assert.deepEqual(m.skipped, [{ poolId: P3, reason: 'its anti-snipe end could not be read' }]);
  assert.deepEqual(m.dropped.map((x) => x.id), [`${own.poolId}:${day(1)}`]);
  assert.match(m.dropped[0].error, /paired fee/);

  const [seg2, seg3] = m.segmentsByToken[own.poolId];
  const base = strategyOf(baselineParams(config));
  const wide = strategyOf(withParam(baselineParams(config), 'edgeBps', 80));
  reads = 0;
  const first = await m.runSegment(seg2, base, null);
  assert.equal(reads, 2, 'the segment\'s swaps and the one before its warm-up');
  assert.ok(Number.isFinite(first.score));
  assert.deepEqual(await m.runSegment(seg2, base, null), first, 'the same version on the same market scores the same');
  await m.runSegment(seg2, wide, null);
  for (const kind of ['thin', 'selloff', 'abnormal']) {
    for (const strategy of [base, wide]) assert.ok(Number.isFinite((await m.runSegment(seg2, strategy, kind)).score), kind);
  }
  assert.equal(reads, 2, 'every version and stress scenario of one segment reuses its market');
  await m.runSegment(seg3, base, null);
  await m.runSegment(m.segmentsByToken[P2][0], base, 'selloff');
  assert.equal(reads, 6);
});

// EXCLUDED_WALLETS (2026-12-08): the replay leaves the owner's wallets out as the agent does, so
// every market a cycle prepares is prepared with the config's, and the replay takes it.
test('loadReplayMarkets prepares every market with the config\'s EXCLUDED_WALLETS: the replays, stressed or not, run on it', async () => {
  const config = { ...testConfig(), excludedWallets: ['trader-1'] };
  const D = Date.UTC(2026, 10, 20) / 1000;
  const own = poolInfoFixture();
  await db.collection('swaps').insertMany([...daySwaps(D), ...daySwaps(D + DAY_SEC)]);
  const nowSec = D + 2 * DAY_SEC + 21_600;
  const window = { nowSec, fromSec: nowSec - 30 * DAY_SEC, antiSnipe: { [own.poolId]: 0 } };
  const m = await loadReplayMarkets({ db, config, poolInfo: own, window, limits: config.limits, startTokenPct: baselineParams(config).targetTokenPct });
  const [seg] = m.segmentsByToken[own.poolId];
  const base = strategyOf(baselineParams(config));
  assert.ok(Number.isFinite((await m.runSegment(seg, base, null)).score));
  assert.ok(Number.isFinite((await m.runSegment(seg, base, 'abnormal')).score), 'a stress scenario too');
});

// Final-review item 3: every version a cycle replays starts from the same split, the cycle's
// baseline's (the active version's) targetTokenPct, not each version's own.
test('every version a cycle replays starts from the active version\'s split: loadMarkets is given its targetTokenPct', async () => {
  const s = await setup();
  const base = baselineParams(s.config);
  const params = withParam(base, 'targetTokenPct', 40);
  const v = await insertCandidate(db, { config: s.config, params, parentId: 'v1.0', cycleId: null, changes: diffParams(base, params) });
  await setVersionStatus(db, v._id, 'active');
  await patchState(db, { 'strategy.activeId': v._id });
  const seen = [];
  const markets = fakeMarkets({ nowSec: NOW_SEC, score: edgeScore, onLoad: (args) => { seen.push(args.startTokenPct); } });
  const cycle = await s.make({ loadMarkets: markets.loadMarkets }).runCycle({ trigger: 'schedule' });
  assert.equal(cycle.baselineId, v._id);
  assert.equal(cycle.status, 'finished');
  assert.deepEqual(seen, [40], 'one load, at the active version\'s 40 %');
});

// What two runs of a cycle must agree on: every candidate, the scores, the gates' verdicts and the
// winner (times and costs aside).
const decided = (cycle) => ({
  candidates: cycle.candidates, winner: cycle.winner, outcome: cycle.outcome,
  search: cycle.steps.search.result, validate: cycle.steps.validate.result,
});

test('determinism: the same inputs give the same candidates, scores and winner (fake markets)', async () => {
  const score = (s, seg) => (s.edgeBps - 50) / 10 - Math.abs(s.targetTokenPct - 50) / 20 - s.refHalflifeMin / 1000 + (seg.fromSec % 7) / 100;
  const runs = [];
  for (let k = 0; k < 2; k += 1) {
    for (const c of ['learning_cycles', 'counters', 'strategies', 'commands', 'events', 'state']) await db.collection(c).deleteMany({});
    const s = await setup({ score });
    runs.push(decided(await s.runner.runCycle({ trigger: 'schedule' })));
  }
  assert.ok(runs[0].winner && runs[0].winner.candidateId, 'there is a winner to agree on');
  assert.deepEqual(runs[1], runs[0]);
});

test('determinism: on recorded swaps, the replay, the search, the stress scenarios and the gates give the same result twice', async () => {
  const config = testConfig({ LEARN_STEP_SEC: '300', LEARN_SEARCH_SIZE: '6' });
  const own = poolInfoFixture();
  const D = Date.UTC(2026, 10, 20) / 1000;
  const nowSec = D + 4 * DAY_SEC + 21_600;
  // Four days of a pool whose mid swings ±5 % around 1, so versions trade and score apart.
  const swaps = [];
  for (let d = 0; d < 4; d += 1) {
    swaps.push(...daySwaps(D + d * DAY_SEC).map((w, k) => {
      const mid = 1 + 0.05 * Math.sin((d * 30 + k) / 3);
      return { ...w, priceAfter: mid, sqrtPriceX96: (BigInt(Math.round(Math.sqrt(1 / mid) * 2 ** 48)) * (1n << 48n)).toString() };
    }));
  }
  const collect = async () => ({ toBlock: 1, nowSec, fromSec: nowSec - 30 * DAY_SEC, antiSnipe: { [own.poolId]: 0 }, gaps: [] });
  const runs = [];
  for (let k = 0; k < 2; k += 1) {
    for (const c of ['learning_cycles', 'counters', 'strategies', 'commands', 'events', 'state', 'swaps']) await db.collection(c).deleteMany({});
    await db.collection('swaps').insertMany(swaps.map((w) => ({ ...w })));
    await getState(db, config);
    await ensureBaseline(db, config);
    const runner = createCycleRunner({ db, rpc: null, config, researcher: null, now: fakeClock(NOW_MS).now, log: quietLog(), poolInfo: own, collect });
    const cycle = await runner.runCycle({ trigger: 'schedule' });
    assert.equal(cycle.status, 'finished');
    runs.push(decided(cycle));
  }
  assert.deepEqual(runs[0].search.segments, { tokens: 1, own: 4, training: 3, validation: 1, skipped: [], dropped: [] });
  assert.equal(runs[0].candidates.length, 6);
  assert.ok(new Set(runs[0].candidates.map((c) => c.training.score)).size > 1, 'the versions scored apart');
  assert.deepEqual(runs[1], runs[0]);
});

// ---------- cleanup Task 9 ----------

// 9.1 (s2-65): a step's result is not written once the lease is gone.
test('a lease lost while a step ran discards the step\'s result: the heartbeat after the step throws before setCycleStep', async () => {
  let beats = 0;
  const s = await setup({ runnerOpts: { heartbeat: async () => { beats += 1; if (beats === 2) throw new LeaseLostError('learner-1'); } } });
  await assert.rejects(s.runner.runCycle({ trigger: 'schedule' }), LeaseLostError);
  const cycle = await getCycle(db, 'c1');
  assert.equal(cycle.steps && cycle.steps.collect, undefined, 'the collect result was not recorded');
  // The failure path is fenced the same way: a step that throws, then a lease lost, records nothing.
  let n = 0;
  const f = await setup({
    collectOpts: { onCall: () => { throw new Error('rpc down'); } },
    runnerOpts: { heartbeat: async () => { n += 1; if (n === 2) throw new LeaseLostError('learner-1'); } },
  });
  await db.collection('learning_cycles').deleteMany({});
  await db.collection('counters').deleteMany({ _id: 'cycle' });
  await assert.rejects(f.runner.runCycle({ trigger: 'schedule' }), LeaseLostError);
  const failed = await db.collection('learning_cycles').findOne({});
  assert.equal(failed.steps && failed.steps.collect, undefined, 'the failure was not recorded either');
  assert.equal(failed.status, 'running');
});

// 9.2 (hd-12): the search and the researcher use the overlap of the learner's and the agent's ranges.
test('the search and the researcher use the agent\'s narrower ranges: no candidate leaves them', async () => {
  const s = await setup();
  const narrow = { ...(await baselineRanges(db, s.config)), edgeBps: [40, 45] };
  await patchState(db, { learnRanges: learnRangesOf(narrow) });
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'finished');
  const search = cycle.candidates.filter((c) => c.source === 'search');
  const edges = search.flatMap((c) => c.changes.filter((ch) => ch.param === 'edgeBps').map((ch) => ch.to));
  assert.ok(edges.length > 0, 'the search moved edgeBps');
  for (const e of edges) assert.ok(e >= 40 && e <= 45, `edgeBps ${e} is inside the agent's [40, 45]`);
  assert.deepEqual(s.researcher.inputs.research[0].ranges.edgeBps, [40, 45]);
});

// 9.3 (hd-18): stored limits that are not an object never spread into the environment's.
test('limitsOf reads only a plain object of stored limits: a string or an array adds no keys', async () => {
  const s = await setup();
  assert.deepEqual(limitsOf(s.config, { limits: 'abc' }), s.config.limits);
  assert.deepEqual(limitsOf(s.config, { limits: ['x'] }), s.config.limits);
  assert.deepEqual(limitsOf(s.config, null), s.config.limits);
  assert.deepEqual(limitsOf(s.config, { limits: { maxTradePct: 1 } }), { ...s.config.limits, maxTradePct: 1 });
});

// 9.4 (hd-19)
test('a resumed cycle whose recorded step failed limits_corrupt finishes with outcome limits_corrupt', async () => {
  const s = await setup();
  await insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(NOW_MS) });
  await setCycleStep(db, 'c1', 'collect', { status: 'failed', error: 'limits_corrupt: stored runtime limits not valid: maxTradePct; x', at: new Date(NOW_MS) });
  const done = await s.runner.resume();
  assert.deepEqual([done.status, done.outcome], ['failed', 'limits_corrupt']);
  assert.equal(s.collect.calls.length, 0);
});

// M4 (final review): the collect's heartbeat beats after each read as well as before it. One read
// can last minutes (429 retries), and a lease lost meanwhile must stop the collect before it writes
// what that read returned.
test('M4: a lease lost during a read stops the collect before it writes what the read returned: no launch, no cursor', async () => {
  const { launchWorld, tokenAt } = require('../../test/helpers/launches');
  const w = launchWorld({ latest: 1_000, launches: [{ token: tokenAt(1), block: 500 }] });
  let lost = false;
  // The lease is lost while the factory's log scan is out.
  const rpc = overlayRpc(w.rpc, { eth_getLogs: async (params, next) => { const out = await next(); lost = true; return out; } });
  const heartbeat = async () => { if (lost) throw new LeaseLostError('learner-1'); };
  await assert.rejects(collectHistory({ db, rpc, config: testConfig(), poolInfo: poolInfoFixture(), log: quietLog(), heartbeat }), LeaseLostError);
  // corpus_launches holds the launches and the scan's cursor (src/db/corpus.js).
  assert.deepEqual(await db.collection('corpus_launches').find().toArray(), [], 'no launch and no cursor written');
});
