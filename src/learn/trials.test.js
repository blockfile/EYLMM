'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkTrials, seriesMeasures } = require('./trials');
const { getState, patchState } = require('../db/state');
const { savePortfolio } = require('../db/portfolio');
const { insertSnapshot } = require('../db/market');
const { insertTrade } = require('../db/trades');
const { insertDecision } = require('../db/decisions');
const { pendingCommands } = require('../db/commands');
const { newPortfolio } = require('../exec/portfolio');
const { ensureBaseline, insertCandidate, setVersionStatus, getVersion, baselineRanges, learnRangesOf } = require('../strategy/versions');
const { baselineParams, withParam, diffParams } = require('../strategy/params');
const { startMongo } = require('../../test/helpers/mongo');
const { testConfig } = require('../../test/helpers/montra');
const { quietLog } = require('../../test/helpers/liveWorld');

const E18 = 10n ** 18n;
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const T0S = T0 / 1000;
// What the agent stores as state.info.pool: a HYPE quote, 18 decimals both sides.
const POOL = { token: '0x7a11000000000000000000000000000000007a11', poolId: `0x${'aa'.repeat(32)}`, quoteIsNative: true, quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 };
const close = (actual, expected, eps = 1e-3) => assert.ok(Math.abs(actual - expected) <= eps, `${actual} is not within ${eps} of ${expected}`);

let mongo;
let db;
// No indexes: the snapshots' 7-day TTL index would delete these fixed-date snapshots on a later day.
test.before(async () => { mongo = await startMongo({ indexes: false }); db = mongo.db; });
test.after(async () => { if (mongo) await mongo.stop(); });
async function clear() {
  for (const c of ['state', 'strategies', 'commands', 'counters', 'portfolio', 'trades', 'decisions', 'snapshots']) await db.collection(c).deleteMany({});
}
test.beforeEach(clear);

const row = (quote, token, extra = {}) => ({ ...newPortfolio({ startQuoteRaw: quote * E18, startTokenRaw: token * E18, day: '2026-12-01' }), ...extra });
const buy = (mode, versionId, quote, tokens, sec) => insertTrade(db, {
  mode, versionId, side: 'buy', status: 'filled', blockTime: T0S + sec, quoteRaw: String(quote * E18), tokenRaw: String(tokens * E18), feeRaw: '0', gasWei: '0',
});
// One snapshot an hour from T0, the mid flat at 1: every score below comes from the fills.
async function flatMids(hours) {
  for (let h = 0; h <= hours; h += 1) await insertSnapshot(db, { at: new Date(T0 + h * HOUR), blockTime: T0S + h * 3600, mid: 1 });
}

// v1.0 (the baseline, active) and v1.1 (edgeBps 60, or trending_down's buys back on), and the
// state document a running agent leaves.
async function versions(config, { sideOn = false } = {}) {
  await ensureBaseline(db, config);
  const base = baselineParams(config);
  const params = sideOn ? withParam(base, 'states.trending_down.allowBuys', true) : withParam(base, 'edgeBps', 60);
  await insertCandidate(db, { config, params, parentId: 'v1.0', cycleId: 'c1', changes: diffParams(base, params) });
  await getState(db, config);
  await patchState(db, { 'info.pool': POOL });
}

// v1.1 in its shadow trial since T0, beside paper v1.0 holding 1000 in quote. The shadow row
// holds `shadow` [quote, token] now, after the buy `fill` [quote in, tokens out] half an hour in.
async function shadowTrial(config, { shadow = [900n, 110n], fill = [100n, 110n], trial = null } = {}) {
  await versions(config);
  await setVersionStatus(db, 'v1.1', 'shadow');
  await patchState(db, { strategy: { activeId: 'v1.0', shadowId: 'v1.1', shadowStartedAt: new Date(T0), probation: null } });
  await flatMids(24);
  await savePortfolio(db, 'paper', row(1000n, 0n));
  await savePortfolio(db, 'shadow', row(shadow[0], shadow[1], { mode: 'shadow', versionId: 'v1.1', startedAt: new Date(T0), trial }));
  if (fill) await buy('shadow', 'v1.1', fill[0], fill[1], 1800);
}

test('a shadow trial past LEARN_SHADOW_HOURS that scored within the tolerance of the paper row is proposed once, with its evidence on the version', async () => {
  const config = testConfig();
  await shadowTrial(config);
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 23 * HOUR }), [], 'not before 24 h');
  const actions = await checkTrials({ db, config, nowMs: T0 + 24 * HOUR });
  assert.deepEqual(actions.map((a) => [a.type, a.body]), [['strategy_propose', { versionId: 'v1.1' }]]);
  const [cmd] = await pendingCommands(db, { types: ['strategy_propose'] });
  assert.equal(cmd.by, 'learner');
  assert.equal(cmd.id, actions[0].commandId);
  // The shadow: 1000 → 1010 (+1 %), no drawdown, its token share 0 then 10.9 % against a 50 % target.
  const ev = (await getVersion(db, 'v1.1')).evidence.shadow;
  assert.equal(ev.mode, 'paper');
  assert.equal(ev.pass, true);
  assert.equal(ev.noTrades, false);
  assert.equal(ev.points, 25);
  assert.deepEqual([ev.shadow.fills, ev.main.fills], [1, 0]);
  close(ev.shadow.returnPct, 1);
  close(ev.shadow.maxDrawdownPct, 0);
  close(ev.shadow.inventoryDevPct, 39.5627);
  close(ev.shadow.score, 1 - 0.02 * 39.5627);
  close(ev.main.returnPct, 0);
  close(ev.main.inventoryDevPct, 50);
  close(ev.main.score, -1);
  assert.equal((await getVersion(db, 'v1.1')).status, 'shadow', 'the status is left to the agent');
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 24 * HOUR + 60_000 }), [], 'queued once: the next check waits for the agent');
});

// Final-review item 9: one drawdown formula. The replay divides by the segment's start capital
// (spec 7.4, "in percent of starting capital"); a trial divided by its running peak.
test('a trial\'s maxDrawdownPct is in percent of its starting capital, as the replay\'s; a breach is still the drawdown limit\'s own measure, from the peak', () => {
  const at = (h) => T0 + h * HOUR;
  const series = [{ atMs: at(0), capital: 100, share: 0.5 }, { atMs: at(1), capital: 200, share: 0.5 }, { atMs: at(2), capital: 150, share: 0.5 }];
  const m = seriesMeasures(series, 50, { maxDrawdownPct: 30, maxDailyLossPct: 100 });
  close(m.maxDrawdownPct, 50, 1e-9); // (200 - 150) / 100, not / 200
  close(m.returnPct, 50, 1e-9);
  assert.equal(m.breached, false, '25 % off the peak is inside a 30 % drawdown limit');
  assert.equal(seriesMeasures(series, 50, { maxDrawdownPct: 25, maxDailyLossPct: 100 }).breached, true, 'and trips a 25 % one');
});

test('a shadow that scored below the paper row by more than the tolerance is rejected, with the scores as the reason', async () => {
  const config = testConfig();
  await shadowTrial(config, { shadow: [900n, 80n], fill: [100n, 80n] });
  const [a, ...rest] = await checkTrials({ db, config, nowMs: T0 + 24 * HOUR });
  assert.deepEqual(rest, []);
  assert.equal(a.type, 'strategy_reject');
  assert.equal(a.body.versionId, 'v1.1');
  assert.equal(a.body.reason, 'shadow scored -4.84 against paper -1.00 (tolerance 0.25)');
  close(a.evidence.shadow.returnPct, -2);
  close(a.evidence.shadow.maxDrawdownPct, 2);
  assert.equal(a.evidence.shadow.breached, false, '2 % is inside the 5 % daily-loss and 15 % drawdown limits');
  assert.equal((await getVersion(db, 'v1.1')).evidence.shadow.pass, false);
  assert.equal((await pendingCommands(db, { types: ['strategy_reject'] }))[0].by, 'learner');
});

test('a shadow its own loss limits blocked is rejected even when it scored well', async () => {
  const config = testConfig();
  await shadowTrial(config);
  await insertDecision(db, {
    at: new Date(T0 + 2 * HOUR), mode: 'shadow', versionId: 'v1.1', blockNumber: 1, mid: 1, outcome: 'blocked', proposal: null,
    checks: [{ code: 'daily_loss', ok: false, detail: "today's P&L -60 <= -5% of 1000" }], tradeId: null, error: null,
  });
  const [a] = await checkTrials({ db, config, nowMs: T0 + 24 * HOUR });
  assert.equal(a.type, 'strategy_reject');
  assert.equal(a.body.reason, 'shadow breached a loss limit');
  assert.equal(a.evidence.shadow.breached, true);
});

test('a loss limit the agent recorded on the shadow row\'s trial counts as a breach, and the agent\'s own trial measures go in the evidence', async () => {
  const config = testConfig();
  const trial = {
    startCapitalQuote: 1000, capitalQuote: 1004, tokenValueShare: 0.1, peakCapitalQuote: 1006, maxDrawdownPct: 0.2,
    inventoryDevPctMs: 40 * 24 * HOUR, ms: 24 * HOUR, atMs: T0 + 24 * HOUR, breaches: [{ code: 'drawdown', at: new Date(T0 + 3 * HOUR) }],
  };
  await shadowTrial(config, { trial });
  const [a] = await checkTrials({ db, config, nowMs: T0 + 24 * HOUR });
  assert.equal(a.type, 'strategy_reject');
  assert.equal(a.body.reason, 'shadow breached a loss limit');
  assert.deepEqual(a.evidence.agentTrial, { returnPct: 0.4, maxDrawdownPct: 0.2, inventoryDevPct: 40, breaches: ['drawdown'] });
});

test('a trial with no trades by either side passes on the replay evidence alone and says so; one the agent has not started waits', async () => {
  const config = testConfig();
  await shadowTrial(config, { shadow: [500n, 500n], fill: null });
  await savePortfolio(db, 'shadow', row(500n, 500n, { mode: 'shadow', versionId: 'v1.0', startedAt: new Date(T0 - HOUR) }));
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 24 * HOUR }), [], 'the shadow row is still an earlier version\'s');
  await savePortfolio(db, 'shadow', row(500n, 500n, { mode: 'shadow', versionId: 'v1.1', startedAt: new Date(T0 - HOUR) }));
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 24 * HOUR }), [], 'the row is an earlier trial of this version');
  assert.equal(await db.collection('commands').countDocuments(), 0);
  await savePortfolio(db, 'shadow', row(500n, 500n, { mode: 'shadow', versionId: 'v1.1', startedAt: new Date(T0) }));
  const [a] = await checkTrials({ db, config, nowMs: T0 + 24 * HOUR });
  assert.equal(a.type, 'strategy_propose');
  assert.equal(a.evidence.noTrades, true);
  assert.match(a.evidence.note, /replay evidence alone/);
  assert.match((await getVersion(db, 'v1.1')).evidence.shadow.note, /replay evidence alone/);
});

test('when the agent traded live in the trial, the shadow is judged against the live row, by returns', async () => {
  const config = testConfig();
  await shadowTrial(config);
  // The live wallet holds 5000 now: 5x the shadow's capital. It bought 500 → 400 tokens (−2 %).
  await savePortfolio(db, 'live', row(4500n, 400n));
  await buy('live', 'v1.0', 500n, 400n, 1800);
  await insertDecision(db, { at: new Date(T0 + HOUR), mode: 'live', versionId: 'v1.0', blockNumber: 1, mid: 1, outcome: 'wait', proposal: null, checks: [], tradeId: null, error: null });
  const [a] = await checkTrials({ db, config, nowMs: T0 + 24 * HOUR });
  assert.equal(a.type, 'strategy_propose');
  assert.equal(a.evidence.mode, 'live');
  assert.deepEqual([a.evidence.shadow.fills, a.evidence.main.fills], [1, 1]);
  close(a.evidence.main.returnPct, -2);
  close(a.evidence.shadow.returnPct, 1);
});

test('auto mode queues a proposed version\'s activation only with both keys on and no side switched back on', async () => {
  const proposed = async (env, { learning, sideOn = false }) => {
    await clear();
    const config = testConfig(env);
    await versions(config, { sideOn });
    await setVersionStatus(db, 'v1.1', 'proposed');
    await patchState(db, { 'switches.learning': learning });
    return config;
  };
  let config = await proposed({ LEARN_AUTO_ALLOWED: 'true' }, { learning: true });
  assert.deepEqual((await checkTrials({ db, config, nowMs: T0 })).map((a) => [a.type, a.body]), [['strategy_activate', { versionId: 'v1.1' }]]);
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 60_000 }), [], 'queued once');

  config = await proposed({}, { learning: true });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 }), [], 'LEARN_AUTO_ALLOWED is off');
  config = await proposed({ LEARN_AUTO_ALLOWED: 'true' }, { learning: false });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 }), [], 'the runtime learning switch is off');
  config = await proposed({ LEARN_AUTO_ALLOWED: 'true' }, { learning: true, sideOn: true });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 }), [], 'trending_down buys back on: the operator decides');
  assert.equal(await db.collection('commands').countDocuments(), 0);
});

// Final-review item 6. The agent refuses (invalid_params, stale_parent) a version it would not run
// or never compared with the active one; the learner must not queue it either, or it would queue it
// again every minute, once each refusal is finished.
test('auto mode never queues an activation the agent would refuse: params outside its ranges, or a stale parent', async () => {
  const auto = { LEARN_AUTO_ALLOWED: 'true' };
  await versions(testConfig(auto));
  await setVersionStatus(db, 'v1.1', 'proposed');
  await patchState(db, { 'switches.learning': true });
  const narrowed = testConfig({ ...auto, LEARN_RANGE_EDGE_BPS: '10,55' }); // v1.1's edgeBps 60 is out
  assert.deepEqual(await checkTrials({ db, config: narrowed, nowMs: T0 }), [], 'outside the ranges');
  await db.collection('strategies').updateOne({ _id: 'v1.1' }, { $set: { parentId: 'v1.9' } });
  assert.deepEqual(await checkTrials({ db, config: testConfig(auto), nowMs: T0 }), [], 'measured against another version');
  assert.equal(await db.collection('commands').countDocuments(), 0);
});

// Stage 2 parked item 4: the agent and the learner may run with different LEARN_RANGE_*. What the
// agent would refuse is judged by the ranges it wrote to state.learnRanges at its start.
test('auto mode judges a proposed version by the agent\'s ranges, not the learner\'s LEARN_RANGE_*', async () => {
  const auto = { LEARN_AUTO_ALLOWED: 'true' };
  const wide = testConfig(auto);
  const narrowed = testConfig({ ...auto, LEARN_RANGE_EDGE_BPS: '10,55' }); // v1.1's edgeBps 60 is out
  await versions(wide);
  await setVersionStatus(db, 'v1.1', 'proposed');
  await patchState(db, { 'switches.learning': true, learnRanges: learnRangesOf(await baselineRanges(db, narrowed)) });
  assert.deepEqual(await checkTrials({ db, config: wide, nowMs: T0 }), [], 'the agent runs narrowed: it would refuse v1.1');
  assert.equal(await db.collection('commands').countDocuments(), 0);
  await patchState(db, { learnRanges: learnRangesOf(await baselineRanges(db, wide)) });
  const actions = await checkTrials({ db, config: narrowed, nowMs: T0 });
  assert.deepEqual(actions.map((a) => [a.type, a.body]), [['strategy_activate', { versionId: 'v1.1' }]], 'the agent runs wide: it accepts v1.1');
});

// Final review of stage 2.1, item 4: auto mode went on activating while a stored limit was corrupt.
// The new version's probation then ran with both rows paused (limits_corrupt), and passed unjudged
// later, which skipped the safety net. Like the comparisons, it waits for valid limits.
test('auto mode queues no activation while a stored runtime limit is corrupt; once the limits are valid it does', async () => {
  const config = testConfig({ LEARN_AUTO_ALLOWED: 'true' });
  await versions(config);
  await setVersionStatus(db, 'v1.1', 'proposed');
  await patchState(db, { 'switches.learning': true });
  for (const corrupt of [{ 'limits.maxDrawdownPct': 'lots' }, { limits: null }]) {
    await patchState(db, corrupt);
    assert.deepEqual(await checkTrials({ db, config, nowMs: T0 }), [], JSON.stringify(corrupt));
  }
  assert.equal(await db.collection('commands').countDocuments(), 0);
  await patchState(db, { limits: { ...config.limits } });
  assert.deepEqual((await checkTrials({ db, config, nowMs: T0 + 60_000 })).map((a) => [a.type, a.body]), [['strategy_activate', { versionId: 'v1.1' }]]);
});

// v1.1 active since T0 on probation until T0 + 48 h, with v1.0 (retired) as the shadow. The paper
// row (v1.1) and the shadow row (v1.0) each made the buy given ([quote in, tokens out]) half an
// hour in, or none. With `second`, one activation later: v1.2 (edgeBps 52) on probation, and
// v1.1 (edgeBps 60, retired) its previous version and shadow.
async function probation(config, { paper = null, shadow = null, rollbackDue = null, second = false } = {}) {
  await versions(config);
  let [previousId, activeId] = ['v1.0', 'v1.1'];
  await setVersionStatus(db, 'v1.1', 'active');
  await setVersionStatus(db, 'v1.0', 'retired');
  if (second) {
    const from = (await getVersion(db, 'v1.1')).params;
    const params = withParam(from, 'edgeBps', 52);
    await insertCandidate(db, { config, params, parentId: 'v1.1', cycleId: 'c2', changes: diffParams(from, params) });
    await setVersionStatus(db, 'v1.1', 'retired');
    await setVersionStatus(db, 'v1.2', 'active');
    [previousId, activeId] = ['v1.1', 'v1.2'];
  }
  await patchState(db, { strategy: { activeId, shadowId: previousId, shadowStartedAt: new Date(T0), probation: { previousId, until: new Date(T0 + 48 * HOUR) }, ...(rollbackDue ? { rollbackDue } : {}) } });
  await flatMids(48);
  await savePortfolio(db, 'paper', paper ? row(1000n - paper[0], paper[1]) : row(1000n, 0n));
  await savePortfolio(db, 'shadow', row(shadow ? 1000n - shadow[0] : 1000n, shadow ? shadow[1] : 0n, { mode: 'shadow', versionId: previousId, startedAt: new Date(T0) }));
  if (paper) await buy('paper', activeId, paper[0], paper[1], 1800);
  if (shadow) await buy('shadow', previousId, shadow[0], shadow[1], 1800);
}

// Stage 2 parked item 1: the agent refuses a rollback to a version outside its ranges (invalid_params),
// so the learner's rollback names one it accepts: v1.0, which the ranges are built around.
test('at the end of probation the learner rolls back to v1.0 when the previous version fails the agent\'s ranges', async () => {
  const config = testConfig();
  await probation(config, { paper: [100n, 80n], shadow: [100n, 110n], second: true });
  await patchState(db, { learnRanges: learnRangesOf(await baselineRanges(db, testConfig({ LEARN_RANGE_EDGE_BPS: '10,55' }))) });
  const [a, ...rest] = await checkTrials({ db, config, nowMs: T0 + 48 * HOUR });
  assert.deepEqual(rest, []);
  assert.equal(a.type, 'strategy_rollback');
  assert.deepEqual(a.body, { toId: 'v1.0', reason: 'probation: v1.1 scored 0.21 against v1.2 -4.84 (margin 0.25); v1.1 fails the agent\'s ranges, so the rollback is to v1.0' });
  const ev = (await getVersion(db, 'v1.2')).evidence.probation;
  assert.deepEqual([ev.pass, ev.reason], [false, a.body.reason]);
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR + 60_000 }), [], 'queued once');
});

test('at the end of probation the learner queues no rollback the agent would refuse: with no acceptable target it warns once per probation', async () => {
  const config = testConfig();
  await probation(config, { paper: [100n, 80n], shadow: [100n, 110n], second: true });
  // Ranges that v1.2 (52) passes, and v1.1 (60) and v1.0 (50) fail. The agent never writes such
  // ranges (they are built around v1.0), but the learner does not count on it.
  await patchState(db, { learnRanges: { ...learnRangesOf(await baselineRanges(db, config)), edgeBps: [51, 55] } });
  const log = quietLog();
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR, log }), []);
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR + 60_000, log }), [], 'nor on the next check');
  assert.equal(await db.collection('commands').countDocuments(), 0);
  const warned = log.lines.filter((l) => l.level === 'warn').map((l) => l.message);
  assert.equal(warned.length, 1, 'once per probation');
  assert.match(warned[0], /^probation: v1\.1 scored 0\.21 against v1\.2 -4\.84 \(margin 0\.25\); neither v1\.1 nor v1\.0 passes the agent's ranges: no rollback is queued, the operator decides$/);
  const ev = (await getVersion(db, 'v1.2')).evidence.probation;
  assert.deepEqual([ev.pass, ev.noTarget], [false, true], 'the comparison is kept, and says why nothing was queued');

  // The agent's ranges allow v1.1 again (the operator widened LEARN_RANGE_EDGE_BPS and restarted it).
  await patchState(db, { learnRanges: learnRangesOf(await baselineRanges(db, config)) });
  const [a] = await checkTrials({ db, config, nowMs: T0 + 48 * HOUR + 120_000, log });
  assert.deepEqual([a.type, a.body.toId], ['strategy_rollback', 'v1.1']);
  assert.equal(log.lines.filter((l) => l.level === 'warn').length, 1);
});

// Final review of stage 2.1, item 5: a probation with no acceptable rollback target was compared
// again, and its evidence rewritten, on every check (once a minute). The comparison it kept for
// this probation stands; only whether the agent now accepts a target is looked at again.
test('a probation with no acceptable rollback target is not compared again: its evidence stands, and only the target is looked for again', async () => {
  const config = testConfig();
  await probation(config, { paper: [100n, 80n], shadow: [100n, 110n], second: true });
  await patchState(db, { learnRanges: { ...learnRangesOf(await baselineRanges(db, config)), edgeBps: [51, 55] } });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR }), []);
  const kept = (await getVersion(db, 'v1.2')).evidence.probation;
  assert.deepEqual([kept.pass, kept.noTarget, kept.points], [false, true, 49]);
  // The marks expire (snapshots live 7 days): compared again, the probation would pass unjudged.
  await db.collection('snapshots').deleteMany({});
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR + 60_000 }), [], 'not compared again');
  assert.deepEqual((await getVersion(db, 'v1.2')).evidence.probation, kept, 'its evidence is not rewritten');
  // The agent's ranges allow v1.1 again: the rollback the kept comparison called for is queued.
  await patchState(db, { learnRanges: learnRangesOf(await baselineRanges(db, config)) });
  const [a, ...rest] = await checkTrials({ db, config, nowMs: T0 + 48 * HOUR + 120_000 });
  assert.deepEqual(rest, []);
  assert.deepEqual([a.type, a.body], ['strategy_rollback', { toId: 'v1.1', reason: kept.reason }]);
  const ev = (await getVersion(db, 'v1.2')).evidence.probation;
  assert.deepEqual([ev.pass, ev.reason, ev.points, 'noTarget' in ev, 'note' in ev], [false, kept.reason, 49, false, false]);
});

test('at the end of probation the learner rolls back, to the previous version by name, when it beat the new one by more than the margin', async () => {
  const config = testConfig();
  await probation(config, { paper: [100n, 80n], shadow: [100n, 110n] });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 47 * HOUR }), [], 'probation still running');
  const [a, ...rest] = await checkTrials({ db, config, nowMs: T0 + 48 * HOUR });
  assert.deepEqual(rest, []);
  assert.equal(a.type, 'strategy_rollback');
  assert.deepEqual(a.body, { toId: 'v1.0', reason: 'probation: v1.0 scored 0.21 against v1.1 -4.84 (margin 0.25)' });
  assert.equal((await pendingCommands(db, { types: ['strategy_rollback'] }))[0].by, 'learner');
  const ev = (await getVersion(db, 'v1.1')).evidence.probation;
  assert.equal(ev.pass, false, 'the comparison is kept on the version on probation');
  assert.equal(ev.reason, a.body.reason);
  close(ev.shadow.score, 1 - (0.02 * (50 + 47 * 39.1089)) / 48); // v1.0: +1 %, its token share 0 then 10.9 % over 48 h
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR + 60_000 }), [], 'queued once');
});

test('a probation whose shadow row is not the previous version trial (another versionId, another startedAt) gets no comparison, and no pass or rollback is queued', async () => {
  const config = testConfig();
  await probation(config, { paper: [100n, 80n], shadow: [100n, 110n] });
  for (const other of [{ versionId: 'v1.5' }, { startedAt: new Date(T0 - HOUR) }]) {
    await db.collection('portfolio').updateOne({ _id: 'shadow' }, { $set: other });
    assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR }), [], JSON.stringify(other));
    assert.equal(await db.collection('commands').countDocuments(), 0);
    assert.equal(((await getVersion(db, 'v1.1')).evidence || {}).probation ?? null, null, 'no comparison kept');
    await db.collection('portfolio').updateOne({ _id: 'shadow' }, { $set: { versionId: 'v1.0', startedAt: new Date(T0) } });
  }
  assert.deepEqual((await checkTrials({ db, config, nowMs: T0 + 48 * HOUR })).map((x) => x.type), ['strategy_rollback'], 'the right row is judged');
});

test('a probation the new version held, or one with no trades, passes', async () => {
  let config = testConfig();
  await probation(config, { paper: [100n, 110n], shadow: [100n, 80n] });
  let actions = await checkTrials({ db, config, nowMs: T0 + 48 * HOUR });
  assert.deepEqual(actions.map((a) => [a.type, a.body]), [['strategy_probation_pass', { versionId: 'v1.1' }]]);
  assert.ok(actions[0].evidence.main.score > actions[0].evidence.shadow.score);
  assert.equal((await getVersion(db, 'v1.1')).evidence.probation.pass, true, 'a pass keeps its comparison too');
  assert.equal((await getVersion(db, 'v1.1')).evidence.probation.points, 49);

  await clear();
  config = testConfig();
  await probation(config);
  actions = await checkTrials({ db, config, nowMs: T0 + 48 * HOUR });
  assert.deepEqual(actions.map((a) => [a.type, a.body]), [['strategy_probation_pass', { versionId: 'v1.1' }]]);
  assert.equal(actions[0].evidence.noTrades, true);
});

test('a probation no snapshot marked passes unjudged, and says so in the command and on the version', async () => {
  const config = testConfig();
  await probation(config, { paper: [100n, 80n], shadow: [100n, 110n] });
  await db.collection('snapshots').deleteMany({});
  const [a, ...rest] = await checkTrials({ db, config, nowMs: T0 + 8 * 24 * HOUR });
  assert.deepEqual(rest, []);
  assert.deepEqual([a.type, a.body], ['strategy_probation_pass', { versionId: 'v1.1', note: 'unjudged: no marks in the window' }]);
  const ev = (await getVersion(db, 'v1.1')).evidence.probation;
  assert.deepEqual([ev.pass, ev.unjudged, ev.note, ev.points], [true, true, 'unjudged: no marks in the window', 0]);
});

test('no probation pass is queued while the agent\'s own rollback is due', async () => {
  const config = testConfig();
  await probation(config, { paper: [100n, 110n], shadow: [100n, 80n], rollbackDue: { reason: 'loss_limit: drawdown on the paper row', at: new Date(T0 + 40 * HOUR) } });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR }), []);
  assert.equal(await db.collection('commands').countDocuments(), 0);
});

test('a shadow trial whose hours no snapshot marked (they expired while the learner was away) is rejected, never passed unjudged', async () => {
  const config = testConfig();
  await shadowTrial(config);
  await db.collection('snapshots').deleteMany({});
  const [a, ...rest] = await checkTrials({ db, config, nowMs: T0 + 8 * 24 * HOUR });
  assert.deepEqual(rest, []);
  assert.equal(a.type, 'strategy_reject');
  assert.equal(a.body.reason, 'no snapshot marked the trial\'s hours: nothing to judge it on');
  assert.equal(a.evidence.points, 0);
});

// Hardening Task 4 (stage 1 parked M-3): the comparisons score with the stored limits; while one is
// corrupt (or the stored limits are not an object) the agent is paused and nothing is judged.
test('while a stored runtime limit is corrupt, checkTrials judges neither a shadow trial nor a probation; once the limits are valid it does', async () => {
  let config = testConfig();
  await shadowTrial(config);
  for (const corrupt of [{ 'limits.maxDrawdownPct': 'lots' }, { limits: 'garbage' }, { limits: null }]) {
    await patchState(db, corrupt);
    assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 24 * HOUR }), [], JSON.stringify(corrupt));
  }
  assert.equal(((await getVersion(db, 'v1.1')).evidence || {}).shadow ?? null, null, 'not judged: no evidence kept');
  assert.equal(await db.collection('commands').countDocuments(), 0);
  await patchState(db, { limits: { ...config.limits } });
  assert.deepEqual((await checkTrials({ db, config, nowMs: T0 + 24 * HOUR })).map((a) => [a.type, a.body]), [['strategy_propose', { versionId: 'v1.1' }]]);

  await clear();
  config = testConfig();
  await probation(config, { paper: [100n, 80n], shadow: [100n, 110n] });
  await patchState(db, { 'limits.maxTradesPerHour': 2.5 });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR }), []);
  assert.equal(((await getVersion(db, 'v1.1')).evidence || {}).probation ?? null, null);
  await patchState(db, { 'limits.maxTradesPerHour': 20 });
  assert.deepEqual((await checkTrials({ db, config, nowMs: T0 + 48 * HOUR })).map((a) => a.type), ['strategy_rollback']);
});

test('without a state document, or with nothing on trial, there is nothing to check', async () => {
  const config = testConfig();
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 }), []);
  await versions(config);
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 100 * HOUR }), []);
  assert.equal(await db.collection('commands').countDocuments(), 0);
});

// M9 (final review): with LEARN_AUTO_ALLOWED on in the learner and off in the agent, the agent
// refuses the activation (not_allowed_by_env) and the learner queued it again every minute. Once
// the agent running now has refused a version's activation, the learner leaves it to the operator;
// after the agent restarts (its environment may have changed) it is tried once more.
test('M9: an activation the running agent refused is not queued again; after the agent restarts it is, once', async () => {
  const { finishCommand } = require('../db/commands');
  const config = testConfig({ LEARN_AUTO_ALLOWED: 'true' });
  await versions(config);
  await setVersionStatus(db, 'v1.1', 'proposed');
  await patchState(db, { 'switches.learning': true, startedAt: new Date(Date.now() - HOUR) });
  const [first] = await checkTrials({ db, config, nowMs: T0 });
  assert.deepEqual([first.type, first.body], ['strategy_activate', { versionId: 'v1.1' }]);
  const [cmd] = await db.collection('commands').find().toArray();
  await finishCommand(db, cmd.id, { status: 'rejected', result: { code: 'not_allowed_by_env', message: 'auto activation needs LEARN_AUTO_ALLOWED=true' } });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 60_000 }), [], 'refused by the agent running now');
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 120_000 }), []);
  assert.equal(await db.collection('commands').countDocuments(), 1);
  await patchState(db, { startedAt: new Date(Date.now() + 1000) }); // the agent restarted since
  const again = await checkTrials({ db, config, nowMs: T0 + 180_000 });
  assert.deepEqual(again.map((a) => [a.type, a.body]), [['strategy_activate', { versionId: 'v1.1' }]]);
});

// M10 (final review): a probation whose previous version cannot run as the shadow (a narrowed
// LEARN_RANGE_*, say) has no shadow row, so no comparison, and waited for the operator in silence.
test('M10: a probation past its end with no shadow row warns once, and waits for the operator', async () => {
  const config = testConfig();
  await probation(config, { paper: [100n, 80n], shadow: [100n, 110n] });
  await db.collection('portfolio').deleteOne({ _id: 'shadow' });
  const log = quietLog();
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR - 60_000, log }), []);
  assert.equal(log.lines.filter((l) => l.level === 'warn').length, 0, 'not before its end');
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR, log }), []);
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 48 * HOUR + 60_000, log }), []);
  const warned = log.lines.filter((l) => l.level === 'warn').map((l) => l.message);
  assert.equal(warned.length, 1, 'once');
  assert.match(warned[0], /probation of v1\.1 ended .* no shadow row of v1\.0 .*the operator passes or rolls it back/);
  assert.equal(await db.collection('commands').countDocuments(), 0);
});

// Support mode (support spec 8): auto mode does not chase profit while support mode gives it up.
test('auto mode does not activate while support mode is on, and logs that it skipped, once', async () => {
  const config = testConfig({ LEARN_AUTO_ALLOWED: 'true' });
  await versions(config);
  await setVersionStatus(db, 'v1.1', 'proposed');
  await patchState(db, {
    'switches.learning': true,
    support: {
      on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
      by: 'ab12cd34', at: new Date(T0), offAt: null, offReason: null, fundingKeys: [],
    },
  });
  const log = quietLog();
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0, log }), []);
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 60_000, log }), []);
  assert.equal(log.lines.filter((l) => /^auto mode skipped: support mode is on/.test(l.message)).length, 1);
  assert.equal(await db.collection('commands').countDocuments(), 0);
  await patchState(db, { 'support.on': false, 'support.offReason': 'operator', 'support.offAt': new Date(T0 + 120_000) });
  assert.deepEqual((await checkTrials({ db, config, nowMs: T0 + 180_000, log })).map((a) => [a.type, a.body]), [['strategy_activate', { versionId: 'v1.1' }]], 'once it is off, auto mode goes on');
});

// M9-1 (fix pass 4): a support_on refusal is transient (support mode was switched on between the
// learner's read and the agent's), so it does not count as a permanent refusal: once support mode is
// off, auto mode queues the activation again.
test('an activation refused with support_on is queued again once support mode is off; another refusal still is not', async () => {
  const { finishCommand } = require('../db/commands');
  const config = testConfig({ LEARN_AUTO_ALLOWED: 'true' });
  await versions(config);
  await setVersionStatus(db, 'v1.1', 'proposed');
  await patchState(db, { 'switches.learning': true, startedAt: new Date(Date.now() - HOUR) });
  const [first] = await checkTrials({ db, config, nowMs: T0 });
  assert.equal(first.type, 'strategy_activate');
  const [cmd] = await db.collection('commands').find().toArray();
  await finishCommand(db, cmd.id, { status: 'rejected', result: { code: 'support_on', message: 'support mode is on' } });
  const again = await checkTrials({ db, config, nowMs: T0 + 60_000 });
  assert.deepEqual(again.map((a) => [a.type, a.body]), [['strategy_activate', { versionId: 'v1.1' }]], 'support_on is transient');
  const second = await db.collection('commands').find().sort({ id: -1 }).limit(1).next();
  await finishCommand(db, second.id, { status: 'rejected', result: { code: 'not_allowed_by_env', message: 'auto activation needs LEARN_AUTO_ALLOWED=true' } });
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 120_000 }), [], 'any other refusal still stands');
});
