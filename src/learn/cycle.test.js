'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity, ZeroAddress } = require('ethers');
const { createCycleRunner, collectHistory, loadReplayMarkets, LeaseLostError } = require('./cycle');
const { getState } = require('../db/state');
const { pendingCommands } = require('../db/commands');
const { insertTrade } = require('../db/trades');
const { CYCLE_STEPS, insertCycle, setCycleStep, getCycle, unfinishedCycle } = require('../db/learning');
const { ensureBaseline, getVersion, insertCandidate, setVersionStatus } = require('../strategy/versions');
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
  const researcher = fakeResearcher();
  const research = researcher.research;
  // A research call that takes 60 ms (Claude's take up to LEARN_TIMEOUT_MS, longer than the lease).
  researcher.research = async (input) => {
    calling = true;
    try {
      await new Promise((r) => { setTimeout(r, 60); });
      return await research(input);
    } finally {
      calling = false;
    }
  };
  const s = await setup({ researcher, runnerOpts: { beatMs: 5, heartbeat: async () => { if (calling) during += 1; } } });
  const cycle = await s.runner.runCycle({ trigger: 'schedule' });
  assert.equal(cycle.status, 'finished');
  assert.ok(during >= 3, `${during} heartbeats while the research call was out`);

  // A lease lost during the call: the cycle stops at research, left for the next learner.
  const lost = s.make({ beatMs: 5, heartbeat: async () => { if (calling) throw new LeaseLostError('learner-1'); } });
  await assert.rejects(lost.runCycle({ trigger: 'schedule' }), LeaseLostError);
  assert.deepEqual(Object.keys((await unfinishedCycle(db)).steps), ['collect', 'measure', 'search']);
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
  // the 3 kept, Claude's and the baseline on validation and its 3 stress scenarios, and Claude's on
  // training (the evaluation reports every candidate's training score).
  assert.equal(s.markets.calls.run, 14 * 25 + 6 * 4 * 5 + 14);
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
  const counted = new Proxy(db, {
    get(target, prop) {
      if (prop !== 'collection') {
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      }
      return (name) => {
        const coll = target.collection(name);
        return new Proxy(coll, {
          get(c, p) {
            const v = Reflect.get(c, p, c);
            if (typeof v !== 'function') return v;
            return (...args) => { if (['find', 'findOne'].includes(p) && ['swaps', 'corpus_swaps'].includes(name)) reads += 1; return v.apply(c, args); };
          },
        });
      };
    },
  });
  const nowSec = D + 4 * DAY_SEC + 21_600;
  const window = { nowSec, fromSec: nowSec - 30 * DAY_SEC, antiSnipe: { [own.poolId]: D + 43_200, [P2]: 0 } };
  const m = await loadReplayMarkets({ db: counted, config, poolInfo: own, window, limits: config.limits });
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
