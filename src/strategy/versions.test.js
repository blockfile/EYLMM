'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { loadConfig } = require('../config');
const { baselineParams, withParam, rangesFor, validateParams } = require('./params');
const { getState, patchState } = require('../db/state');
const {
  ensureBaseline, getVersion, getVersions, insertCandidate, setVersionStatus,
  versionsPage, versionsWithStatus, strategyStateOf, baselineRanges, agentRanges, learnerRanges, learnRangesOf, rollbackRefusal, latestRetired, BASELINE_ID, STATUSES,
} = require('./versions');

const config = loadConfig({ MONGODB_URI: 'mongodb://x', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5', TOKEN: '0x7a11000000000000000000000000000000007a11', EDGE_BPS: '60' });
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => {
  await db.collection('strategies').deleteMany({});
  await db.collection('counters').deleteMany({ _id: 'strategy' });
});

const base = () => baselineParams(config);
const candidate = async (over = {}) => insertCandidate(db, {
  config, params: withParam(base(), 'edgeBps', 80), parentId: 'v1.0', cycleId: 'c1',
  changes: [{ param: 'edgeBps', from: 60, to: 80 }], ...over,
});

test('ensureBaseline writes v1.0 once, active, from the environment values', async () => {
  const v = await ensureBaseline(db, config);
  assert.equal(v._id, 'v1.0');
  assert.equal(BASELINE_ID, 'v1.0');
  assert.equal(v.seq, 1);
  assert.equal(v.label, 'v1.0');
  assert.equal(v.parentId, null);
  assert.equal(v.source, 'baseline');
  assert.equal(v.status, 'active');
  assert.ok(v.activatedAt instanceof Date);
  assert.equal(v.retiredAt, null);
  assert.equal(v.cycleId, null);
  assert.deepEqual(v.changes, []);
  assert.deepEqual(v.params, base());
  assert.equal(v.params.edgeBps, 60, 'the stage 1 value the operator tuned becomes the baseline');
  assert.deepEqual(v.evidence, { replay: null, stress: null, own: null, shadow: null });
  assert.equal(v.explanation, null);
  assert.equal(v.reason, null);

  const again = await ensureBaseline(db, config);
  assert.deepEqual(again, v);
  assert.equal(await db.collection('strategies').countDocuments({}), 1);
});

test('ensureBaseline is idempotent under concurrent calls and keeps the first baseline', async () => {
  const out = await Promise.all([1, 2, 3, 4, 5].map(() => ensureBaseline(db, config)));
  assert.equal(await db.collection('strategies').countDocuments({}), 1);
  assert.ok(out.every((v) => v._id === 'v1.0' && v.seq === 1));
  const other = loadConfig({ MONGODB_URI: 'mongodb://x', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5', TOKEN: '0x7a11000000000000000000000000000000007a11', EDGE_BPS: '90' });
  const kept = await ensureBaseline(db, other);
  assert.equal(kept.params.edgeBps, 60, 'a later environment change does not rewrite v1.0');
});

test('candidates take v1.<seq - 1> after the baseline, and a gap stays a gap', async () => {
  await ensureBaseline(db, config);
  const a = await candidate();
  const b = await candidate({ params: withParam(base(), 'edgeBps', 70) });
  assert.deepEqual([a._id, a.seq, a.label], ['v1.1', 2, 'v1.1']);
  assert.deepEqual([b._id, b.seq, b.label], ['v1.2', 3, 'v1.2']);
  await setVersionStatus(db, 'v1.1', 'rejected', { reason: 'validation' });
  const c = await candidate();
  assert.equal(c._id, 'v1.3', 'a rejected candidate leaves its number used');
});

test('a candidate is stored with its parent, cycle, changes, defaults and learned source', async () => {
  await ensureBaseline(db, config);
  const params = withParam(base(), 'edgeBps', 80);
  const v = await candidate({ evidence: { replay: { gain: 0.2 } }, explanation: 'wider edge' });
  assert.equal(v.status, 'candidate');
  assert.equal(v.source, 'learned');
  assert.equal(v.parentId, 'v1.0');
  assert.equal(v.cycleId, 'c1');
  assert.deepEqual(v.params, params);
  assert.deepEqual(v.changes, [{ param: 'edgeBps', from: 60, to: 80 }]);
  assert.deepEqual(v.evidence, { replay: { gain: 0.2 }, stress: null, own: null, shadow: null });
  assert.equal(v.explanation, 'wider edge');
  assert.equal(v.reason, null);
  assert.equal(v.activatedAt, null);
  assert.equal(v.retiredAt, null);
  assert.ok(v.createdAt instanceof Date);
  assert.equal(v.statusAt.getTime(), v.createdAt.getTime());
  assert.deepEqual(await getVersion(db, 'v1.1'), v);
});

test('insertCandidate refuses params that fail validation, and writes nothing', async () => {
  await ensureBaseline(db, config);
  const bad = [
    withParam(base(), 'edgeBps', 5), // below the 10 floor
    withParam(base(), 'sizeScale', 1.5), // above 1
    { ...base(), states: { ...base().states, calm: { ...base().states.calm, thresholdMult: 2 } } }, // fixed at 1
    { ...base(), surprise: 1 }, // an extra key
  ];
  for (const params of bad) {
    await assert.rejects(candidate({ params }), /insertCandidate: invalid params/);
  }
  assert.equal(await db.collection('strategies').countDocuments({}), 1);
  const ok = await candidate();
  assert.equal(ok._id, 'v1.1', 'a refusal does not use a number');
  await assert.rejects(insertCandidate(db, { params: base(), parentId: 'v1.0', cycleId: null }), /insertCandidate: config is required/);
});

test('getVersion returns null for an unknown id; getVersions returns a Map of the ones found', async () => {
  await ensureBaseline(db, config);
  await candidate();
  assert.equal(await getVersion(db, 'v1.9'), null);
  const m = await getVersions(db, ['v1.0', 'v1.1', 'v1.9']);
  assert.ok(m instanceof Map);
  assert.deepEqual([...m.keys()].sort(), ['v1.0', 'v1.1']);
  assert.equal(m.get('v1.1').status, 'candidate');
  assert.equal((await getVersions(db, [])).size, 0);
});

test('setVersionStatus stamps statusAt and the status-specific time, and never touches params', async () => {
  await ensureBaseline(db, config);
  const v = await candidate();
  const t1 = new Date('2026-12-02T10:00:00Z');
  const shadow = await setVersionStatus(db, v._id, 'shadow', { at: t1 });
  assert.equal(shadow.status, 'shadow');
  assert.equal(shadow.statusAt.getTime(), t1.getTime());
  assert.equal(shadow.activatedAt, null);
  assert.equal(shadow.retiredAt, null);

  const t2 = new Date('2026-12-03T10:00:00Z');
  const active = await setVersionStatus(db, v._id, 'active', { at: t2 });
  assert.equal(active.activatedAt.getTime(), t2.getTime());
  assert.equal(active.retiredAt, null);

  const t3 = new Date('2026-12-05T10:00:00Z');
  const retired = await setVersionStatus(db, v._id, 'retired', { at: t3 });
  assert.equal(retired.retiredAt.getTime(), t3.getTime());
  assert.equal(retired.activatedAt.getTime(), t2.getTime(), 'activatedAt is kept: the version was active once');

  const t4 = new Date('2026-12-06T10:00:00Z');
  const again = await setVersionStatus(db, v._id, 'active', { at: t4 });
  assert.equal(again.activatedAt.getTime(), t4.getTime());
  assert.equal(again.retiredAt, null, 'a rollback target is no longer retired');

  const rb = await setVersionStatus(db, v._id, 'rolled_back', { at: t4, reason: 'loss_limit' });
  assert.equal(rb.reason, 'loss_limit');
  assert.equal(rb.retiredAt, null);
  assert.deepEqual(rb.params, v.params);
  assert.deepEqual(rb.changes, v.changes);
});

test('setVersionStatus defaults the time to now', async () => {
  await ensureBaseline(db, config);
  const v = await candidate();
  const before = Date.now();
  const out = await setVersionStatus(db, v._id, 'proposed');
  assert.ok(out.statusAt.getTime() >= before && out.statusAt.getTime() <= Date.now());
});

test('setVersionStatus sets one evidence field at a time, explanation and reason', async () => {
  await ensureBaseline(db, config);
  const v = await candidate({ evidence: { replay: { gain: 0.2 }, stress: { ok: true } } });
  const out = await setVersionStatus(db, v._id, 'rejected', {
    evidence: { shadow: { gain: 0.15 }, replay: { gain: 0.25 } },
    explanation: 'Wider edge helped.',
    reason: 'shadow lost to paper',
  });
  assert.deepEqual(out.evidence, { replay: { gain: 0.25 }, stress: { ok: true }, own: null, shadow: { gain: 0.15 } });
  assert.equal(out.explanation, 'Wider edge helped.');
  assert.equal(out.reason, 'shadow lost to paper');
  const kept = await setVersionStatus(db, v._id, 'rejected', { at: new Date('2026-12-02T10:00:00Z') });
  assert.equal(kept.explanation, 'Wider edge helped.', 'fields not named in extra are left alone');
  assert.equal(kept.reason, 'shadow lost to paper');
  assert.deepEqual(kept.evidence, out.evidence);
});

// docs/API.md: `reason` is why a version was rejected or rolled back, null otherwise (stage 2
// parked item 3: reconcile's reason lingered on a version a replayed plan moved on).
test('setVersionStatus clears a stale reason on a move to any status but rejected and rolled_back, and refuses a reason for one', async () => {
  await ensureBaseline(db, config);
  const v = await candidate();
  assert.equal((await setVersionStatus(db, v._id, 'rolled_back', { reason: 'loss_limit' })).reason, 'loss_limit');
  assert.equal((await setVersionStatus(db, v._id, 'active')).reason, null, 'active again: the rollback\'s reason is gone');
  assert.equal((await setVersionStatus(db, v._id, 'rejected', { reason: 'superseded' })).reason, 'superseded');
  assert.equal((await setVersionStatus(db, v._id, 'retired')).reason, null);
  for (const status of ['candidate', 'shadow', 'proposed', 'active', 'retired']) {
    await assert.rejects(setVersionStatus(db, v._id, status, { reason: 'why' }), new RegExp(`setVersionStatus: a ${status} version has no reason`));
  }
  assert.equal((await getVersion(db, v._id)).status, 'retired', 'a refusal changes nothing');
});

test('setVersionStatus refuses an unknown version, status, or extra key', async () => {
  await ensureBaseline(db, config);
  const v = await candidate();
  await assert.rejects(setVersionStatus(db, 'v1.9', 'active'), /setVersionStatus: no version "v1.9"/);
  await assert.rejects(setVersionStatus(db, v._id, 'frozen'), /setVersionStatus: unknown status "frozen"/);
  await assert.rejects(setVersionStatus(db, v._id, 'active', { params: {} }), /setVersionStatus: unknown field "params"/);
  await assert.rejects(setVersionStatus(db, v._id, 'active', { evidence: { luck: 1 } }), /setVersionStatus: unknown evidence field "luck"/);
  assert.equal((await getVersion(db, v._id)).status, 'candidate', 'a refusal changes nothing');
  assert.deepEqual([...STATUSES], ['candidate', 'shadow', 'proposed', 'active', 'retired', 'rejected', 'rolled_back']);
});

test('versionsPage is newest first, limited 1..200, and pages with before (a seq)', async () => {
  await ensureBaseline(db, config);
  for (let i = 0; i < 5; i += 1) await candidate({ params: withParam(base(), 'edgeBps', 70 + i) });
  assert.deepEqual((await versionsPage(db, {})).map((v) => v._id), ['v1.5', 'v1.4', 'v1.3', 'v1.2', 'v1.1', 'v1.0']);
  assert.deepEqual((await versionsPage(db, { limit: 2 })).map((v) => v._id), ['v1.5', 'v1.4']);
  assert.deepEqual((await versionsPage(db, { limit: 2, before: 4 })).map((v) => v._id), ['v1.2', 'v1.1'], 'before is a seq: seq 4 is v1.3');
  assert.deepEqual((await versionsPage(db, { before: 2 })).map((v) => v._id), ['v1.0']);
  assert.equal((await versionsPage(db, { limit: 0 })).length, 6, 'limit 0 is not a valid limit: the default applies');
  assert.equal((await versionsPage(db, { limit: 1000 })).length, 6);
  assert.deepEqual(await versionsPage(db), (await versionsPage(db, {})), 'called without options');
  await assert.rejects(versionsPage(db, { before: 'abc' }), /before: not a version cursor/);
});

test('versionsPage takes a projection: the API\'s list leaves the per-day replay rows in MongoDB', async () => {
  await ensureBaseline(db, config);
  const rows = [{ id: 'p:2026-11-20', poolId: 'p', weight: 1, score: 0.3, breached: false }];
  await candidate({ evidence: { replay: { validation: { n: 1, score: 0.3, breached: 0, segments: rows }, baseline: { n: 1, score: 0.1, breached: 0, segments: rows } } } });
  const leaveOut = { 'evidence.replay.validation.segments': 0, 'evidence.replay.baseline.segments': 0 };
  const [v11, v10] = await versionsPage(db, { projection: leaveOut });
  assert.deepEqual(v11.evidence.replay, { validation: { n: 1, score: 0.3, breached: 0 }, baseline: { n: 1, score: 0.1, breached: 0 } });
  assert.deepEqual(v10.evidence, { replay: null, stress: null, own: null, shadow: null }, 'a version without the rows is untouched');
  assert.deepEqual(v11.params, withParam(base(), 'edgeBps', 80));
  assert.deepEqual((await versionsPage(db))[0].evidence.replay.validation.segments, rows);
});

test('versionsWithStatus returns the versions in any of the statuses, newest first', async () => {
  await ensureBaseline(db, config);
  const a = await candidate();
  const b = await candidate({ params: withParam(base(), 'edgeBps', 70) });
  await candidate({ params: withParam(base(), 'edgeBps', 75) });
  await setVersionStatus(db, a._id, 'proposed');
  await setVersionStatus(db, b._id, 'shadow');
  assert.deepEqual((await versionsWithStatus(db, ['proposed', 'shadow'])).map((v) => v._id), ['v1.2', 'v1.1']);
  assert.deepEqual((await versionsWithStatus(db, ['candidate'])).map((v) => v._id), ['v1.3']);
  assert.deepEqual((await versionsWithStatus(db, ['active'])).map((v) => v._id), ['v1.0']);
  assert.deepEqual(await versionsWithStatus(db, ['rejected']), []);
  assert.deepEqual(await versionsWithStatus(db, []), []);
});

test('strategyStateOf supplies the defaults for a stage 1 state document', () => {
  const stage1 = { _id: 'agent', switches: { swaps: true, funding: false }, limits: {}, kill: null };
  assert.deepEqual(strategyStateOf(stage1), { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null });
  assert.deepEqual(strategyStateOf(null), { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null });
  assert.deepEqual(strategyStateOf({ strategy: null }), { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null });
});

test('strategyStateOf returns what the state holds and fills the fields it lacks', () => {
  const until = new Date('2026-12-05T00:00:00Z');
  const started = new Date('2026-12-03T00:00:00Z');
  const full = { strategy: { activeId: 'v1.3', shadowId: 'v1.2', shadowStartedAt: started, probation: { previousId: 'v1.2', until } } };
  assert.deepEqual(strategyStateOf(full), { activeId: 'v1.3', shadowId: 'v1.2', shadowStartedAt: started, probation: { previousId: 'v1.2', until } });
  assert.deepEqual(strategyStateOf({ strategy: { activeId: 'v1.1' } }), { activeId: 'v1.1', shadowId: null, shadowStartedAt: null, probation: null });
  const view = strategyStateOf(full);
  view.probation.previousId = 'x';
  assert.equal(full.strategy.probation.previousId, 'v1.2', 'the result does not alias the state');
});

test('ensureBaseline accepts a stage 1 env value outside the built-in range: the range widens to it', async () => {
  const low = loadConfig({ MONGODB_URI: 'mongodb://x', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5', TOKEN: '0x7a11000000000000000000000000000000007a11', EDGE_BPS: '5' });
  const v = await ensureBaseline(db, low);
  assert.equal(v.params.edgeBps, 5);
  assert.equal(validateParams(v.params, rangesFor(low, baselineParams(low))).ok, true);
});

test('ensureBaseline throws and inserts nothing when the baseline fails validation', async () => {
  // Not reachable through loadConfig (it checks its values), so a stub config carries a malformed one.
  const bad = { ...config, engine: { ...config.engine, edgeBps: 'sixty' } };
  await assert.rejects(ensureBaseline(db, bad), /ensureBaseline: invalid baseline params: .*edgeBps/);
  assert.equal(await db.collection('strategies').countDocuments({}), 0);
});

// Ruling added during Task 3: v1.0 is seeded once and never rewritten, so the ranges are built
// around the stored v1.0, whatever the environment says now.
const withEnv = (env) => loadConfig({ MONGODB_URI: 'mongodb://x', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5', TOKEN: '0x7a11000000000000000000000000000000007a11', ...env });

test('baselineRanges: around this environment\'s baseline before v1.0 exists, then around the stored v1.0', async () => {
  const low = withEnv({ EDGE_BPS: '5' });
  assert.deepEqual(await baselineRanges(db, low), rangesFor(low, baselineParams(low)), 'no v1.0 yet');
  assert.deepEqual((await baselineRanges(db, low)).edgeBps, [5, 300]);
  await ensureBaseline(db, config); // seeded at EDGE_BPS 60
  assert.deepEqual(await baselineRanges(db, low), rangesFor(low, baselineParams(config)));
  assert.deepEqual((await baselineRanges(db, low)).edgeBps, [10, 300], 'the environment\'s 5 no longer widens it');
});

test('baselineRanges: a v1.0 seeded outside the built-in range keeps that range widened under a later environment', async () => {
  await ensureBaseline(db, withEnv({ EDGE_BPS: '5' }));
  assert.deepEqual((await baselineRanges(db, config)).edgeBps, [5, 300]);
  assert.equal(validateParams((await getVersion(db, 'v1.0')).params, await baselineRanges(db, config)).ok, true, 'v1.0 is valid as it stands');
});

test('insertCandidate validates against the stored v1.0\'s ranges, not the current environment\'s', async () => {
  // v1.0 seeded at 5 bps, the environment now at 60: 7 bps is inside v1.0's widened range.
  await ensureBaseline(db, withEnv({ EDGE_BPS: '5' }));
  assert.equal((await candidate({ params: withParam(base(), 'edgeBps', 7) })).params.edgeBps, 7);
  // v1.0 seeded at 60, the environment now at 5: 7 bps is under the 10 floor.
  await db.collection('strategies').deleteMany({});
  await db.collection('counters').deleteMany({ _id: 'strategy' });
  await ensureBaseline(db, config);
  await assert.rejects(
    insertCandidate(db, { config: withEnv({ EDGE_BPS: '5' }), params: withParam(base(), 'edgeBps', 7), parentId: 'v1.0' }),
    /insertCandidate: invalid params: edgeBps: 7 is outside 10 to 300/,
  );
});

// Stage 2 parked item 4: the learner predicts the agent's refusals with the agent's own ranges,
// which the agent writes to state.learnRanges at every start: the two processes' LEARN_RANGE_*
// can differ.
test('agentRanges prefers the ranges the agent wrote to state.learnRanges, and falls back to baselineRanges when they are absent or malformed', async () => {
  await ensureBaseline(db, config);
  const own = await baselineRanges(db, config);
  const agents = await baselineRanges(db, withEnv({ EDGE_BPS: '60', LEARN_RANGE_EDGE_BPS: '20,70' }));
  assert.deepEqual([own.edgeBps, agents.edgeBps], [[10, 300], [20, 70]]);
  assert.deepEqual(await agentRanges(db, config, { learnRanges: learnRangesOf(agents) }), agents);

  const stored = learnRangesOf(agents);
  const { edgeBps, ...missing } = stored;
  assert.deepEqual(edgeBps, [20, 70]);
  const malformed = [
    undefined, null, 'wide', [], {}, missing,
    { ...stored, edgeBps: [20] }, { ...stored, edgeBps: ['20', 70] }, { ...stored, edgeBps: [70, 20] }, { ...stored, edgeBps: [Number.NaN, 70] },
    { ...stored, edgeBps: { 0: 20, 1: 70 } },
  ];
  for (const learnRanges of malformed) {
    assert.deepEqual(await agentRanges(db, config, { learnRanges }), own, `falls back for ${JSON.stringify(learnRanges)}`);
  }
  assert.deepEqual(await agentRanges(db, config, null), own, 'no state document');
});

test('state.learnRanges is plain JSON-safe data, and an infinite bound survives the round trip through MongoDB', async () => {
  await db.collection('state').deleteMany({});
  await ensureBaseline(db, config);
  const ranges = { ...(await baselineRanges(db, config)), edgeBps: [-Infinity, Infinity], trendPct: [3, Infinity] };
  const stored = learnRangesOf(ranges);
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), stored, 'JSON keeps every bound');
  await getState(db, config);
  await patchState(db, { learnRanges: stored });
  const back = await agentRanges(db, config, await getState(db, config));
  assert.deepEqual(back, ranges);
  assert.deepEqual([back.edgeBps[0], back.edgeBps[1], back.trendPct[1]], [-Infinity, Infinity, Infinity]);
});

// Cleanup 9.2 (hd-12): a learned candidate must fit the learner's ranges to be inserted and the
// agent's to be run: the overlap, per number param.
test('learnerRanges is the per-param overlap of the learner and the agent ranges, with null (infinite) bounds read back', async () => {
  await ensureBaseline(db, config);
  const own = await baselineRanges(db, config);
  assert.deepEqual(own.edgeBps, [10, 300]);
  // No agent ranges stored: the learner's own.
  assert.deepEqual(await learnerRanges(db, config, {}), own);
  // Narrower on one side, wider on the other, infinite on a third.
  const agent = { ...own, edgeBps: [40, 400], trendPct: [-Infinity, Infinity], volHigh: [0.02, 0.05] };
  const stored = learnRangesOf(agent);
  assert.deepEqual(stored.trendPct, [null, null]);
  const out = await learnerRanges(db, config, { learnRanges: stored });
  assert.deepEqual(out.edgeBps, [40, 300]);
  assert.deepEqual(out.trendPct, own.trendPct, 'an infinite agent bound leaves the learner range');
  assert.deepEqual(out.volHigh, [Math.max(own.volHigh[0], 0.02), Math.min(own.volHigh[1], 0.05)]);
  assert.deepEqual(Object.keys(out), Object.keys(own));
  for (const [name, [lo, hi]] of Object.entries(out)) assert.ok(lo <= hi, `${name} is never empty`);
});

test('learnRangesOf: only -Infinity (low) and +Infinity (high) mean unbounded; any other non-finite bound throws', () => {
  assert.deepEqual(learnRangesOf({ edgeBps: [-Infinity, Infinity] }), { edgeBps: [null, null] });
  assert.deepEqual(learnRangesOf({ edgeBps: [1, 5] }), { edgeBps: [1, 5] });
  const msg = /learnRangesOf: edgeBps has a bound that is not a number/;
  assert.throws(() => learnRangesOf({ edgeBps: [NaN, 5] }), msg);
  assert.throws(() => learnRangesOf({ edgeBps: [1, NaN] }), msg);
  assert.throws(() => learnRangesOf({ edgeBps: [Infinity, 5] }), msg);
  assert.throws(() => learnRangesOf({ edgeBps: [1, -Infinity] }), msg);
});

test('insertCandidate before ensureBaseline throws and uses no number; after it the first candidate is v1.1', async () => {
  await assert.rejects(candidate(), /insertCandidate: no stored v1.0 \(ensureBaseline first\)/);
  assert.equal(await db.collection('counters').countDocuments({ _id: 'strategy' }), 0, 'the strategy counter is untouched');
  assert.equal(await db.collection('strategies').countDocuments(), 0);
  await ensureBaseline(db, config);
  assert.equal((await candidate())._id, 'v1.1');
});

test('insertCandidate refuses an unknown evidence key and writes nothing', async () => {
  await ensureBaseline(db, config);
  await assert.rejects(candidate({ evidence: { bogus: 1 } }), /insertCandidate: unknown evidence field "bogus"/);
  assert.equal(await db.collection('strategies').countDocuments({ source: 'learned' }), 0);
  assert.equal((await candidate({ evidence: { replay: { a: 1 } } }))._id, 'v1.1', 'no number was used by the refusal');
});

test('setVersionStatus: extra.at must be a valid Date', async () => {
  await ensureBaseline(db, config);
  const v = await candidate();
  await assert.rejects(setVersionStatus(db, v._id, 'shadow', { at: 'x' }), /setVersionStatus: at must be a valid Date/);
  await assert.rejects(setVersionStatus(db, v._id, 'shadow', { at: new Date(NaN) }), /setVersionStatus: at must be a valid Date/);
  const at = new Date('2026-12-01T00:00:00Z');
  assert.deepEqual((await setVersionStatus(db, v._id, 'shadow', { at })).statusAt, at);
});

test('rollbackRefusal: null for a target the agent accepts, else one code per rule', async () => {
  await ensureBaseline(db, config);
  const ranges = await baselineRanges(db, config);
  const old = await candidate();
  await setVersionStatus(db, old._id, 'active');
  await setVersionStatus(db, old._id, 'retired'); // was active before
  const accepted = await getVersion(db, old._id);
  assert.equal(rollbackRefusal(accepted, 'v1.0', ranges), null);
  assert.equal(rollbackRefusal(null, 'v1.0', ranges).code, 'unknown_version');
  assert.match(rollbackRefusal(undefined, 'v1.0', ranges, 'v1.7').message, /there is no version v1\.7/);
  assert.equal(rollbackRefusal(accepted, accepted._id, ranges).code, 'already_active');
  const never = await candidate();
  assert.equal(rollbackRefusal(never, 'v1.0', ranges).code, 'never_active');
  const bad = { ...accepted, params: { ...accepted.params, edgeBps: 5 } }; // under the 10 bps floor
  const refusal = rollbackRefusal(bad, 'v1.0', ranges);
  assert.equal(refusal.code, 'invalid_params');
  assert.match(refusal.message, /^v1\.\d+ fails the agent's ranges: .*edgeBps/);
  assert.equal(rollbackRefusal({ ...accepted, params: null }, 'v1.0', ranges).code, 'invalid_params');
});

test('latestRetired: the latest by retiredAt, then seq, leaving out excludeId; null when there is none', async () => {
  await ensureBaseline(db, config);
  assert.equal(await latestRetired(db, 'v1.0'), null);
  const a = await candidate();
  const b = await candidate();
  const c = await candidate();
  await setVersionStatus(db, a._id, 'retired', { at: new Date('2026-12-01T10:00:00Z') });
  await setVersionStatus(db, b._id, 'retired', { at: new Date('2026-12-01T11:00:00Z') });
  await setVersionStatus(db, c._id, 'retired', { at: new Date('2026-12-01T11:00:00Z') });
  assert.equal((await latestRetired(db, 'v1.0'))._id, c._id, 'same retiredAt: the higher seq');
  assert.equal((await latestRetired(db, c._id))._id, b._id);
  assert.equal((await latestRetired(db, null))._id, c._id);
});

test('versionsPage refuses a before that is empty, zero or not a whole seq', async () => {
  for (const before of ['', 0, '0', -1, 1.5, 'abc']) {
    await assert.rejects(versionsPage(db, { before }), /before: not a version cursor/, `before ${JSON.stringify(before)}`);
  }
});
