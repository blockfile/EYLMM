'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitSegments, passes, pickWinner, evaluate, STRESS_KINDS } = require('./gates');
const { loadConfig } = require('../config');
const { baselineParams, withParam, strategyOf } = require('../strategy/params');

const learn = { ownWeight: 3, ownMinDays: 7, minGain: 0.1, minWinPct: 55, stressTolerance: 0.25 };
const config = { learn };
const withLearn = (over) => ({ learn: { ...learn, ...over } });

// ---------- splitSegments ----------

const seg = (poolId, day) => ({
  id: `${poolId}:2026-11-${String(day).padStart(2, '0')}`, day: `2026-11-${String(day).padStart(2, '0')}`,
  fromSec: day * 86400, toSec: (day + 1) * 86400, swapCount: 100,
});
const segs = (poolId, n) => Array.from({ length: n }, (_, i) => seg(poolId, i + 1));
const days = (list) => list.map((s) => Number(s.id.slice(-2)));

test('splitSegments: the most recent 30 % are validation, the rest training', () => {
  const { training, validation } = splitSegments(segs('T', 10));
  assert.deepEqual(days(training), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(days(validation), [8, 9, 10]);
});

test('splitSegments: input order does not matter and the input is not mutated', () => {
  const input = [seg('T', 5), seg('T', 1), seg('T', 4), seg('T', 2), seg('T', 3)];
  const copy = input.map((s) => s.id);
  const { training, validation } = splitSegments(input);
  assert.deepEqual(days(training), [1, 2, 3]);
  assert.deepEqual(days(validation), [4, 5]);
  assert.deepEqual(input.map((s) => s.id), copy);
});

test('splitSegments: two segments split 1 / 1, one segment is all training, none is empty', () => {
  assert.deepEqual(days(splitSegments(segs('T', 2)).validation), [2]);
  assert.deepEqual(days(splitSegments(segs('T', 2)).training), [1]);
  const one = splitSegments(segs('T', 1));
  assert.equal(one.training.length, 1);
  assert.equal(one.validation.length, 0);
  assert.deepEqual(splitSegments([]), { training: [], validation: [] });
});

test('splitSegments: validationPct is honoured and never takes every segment', () => {
  assert.equal(splitSegments(segs('T', 10), 50).validation.length, 5);
  assert.equal(splitSegments(segs('T', 4), 100).validation.length, 3);
});

// ---------- passes: one test per rule ----------

// A hand-built evaluate() result: validation scores per segment, stress scores default to the validation mean.
function mk({ scores, stress = {}, breached = {}, own = null }) {
  const segments = scores.map((s, i) => ({ id: `P:${i}`, poolId: 'P', weight: 1, score: s, breached: false }));
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const st = {};
  for (const k of STRESS_KINDS) st[k] = { n: scores.length, score: stress[k] ?? mean, breached: breached[k] ?? 0 };
  return {
    validation: { n: scores.length, score: mean, breached: 0, segments },
    stress: st,
    own: own === null ? null : { n: 2, score: own },
  };
}
const zeros = (n, v = 0) => Array.from({ length: n }, () => v);
const base = () => mk({ scores: zeros(4) });

test('passes: a candidate better everywhere passes with no reasons', () => {
  assert.deepEqual(passes(mk({ scores: zeros(4, 1) }), base(), config), { pass: true, reasons: [] });
});

test('passes min_gain: a mean gain below minGain fails, exactly minGain passes', () => {
  const small = mk({ scores: zeros(4, 0.05) });
  assert.deepEqual(passes(small, base(), config), { pass: false, reasons: ['min_gain'] });
  const exact = mk({ scores: zeros(4, 0.5) });
  assert.deepEqual(passes(exact, base(), withLearn({ minGain: 0.5 })), { pass: true, reasons: [] });
});

test('passes win_share: a big mean gain from one segment is not enough', () => {
  const lopsided = mk({ scores: [10, -1, -1, -1, -1], stress: { thin: 0, selloff: 0, abnormal: 0 } });
  assert.deepEqual(passes(lopsided, mk({ scores: zeros(5) }), config), { pass: false, reasons: ['win_share'] });
});

test('passes win_share: exactly minWinPct passes, one segment fewer fails, ties are not wins', () => {
  const baseline = mk({ scores: zeros(20) });
  const eleven = mk({ scores: [...zeros(11, 1), ...zeros(9, -0.05)] });
  assert.equal(passes(eleven, baseline, config).pass, true);
  const ten = mk({ scores: [...zeros(10, 1), ...zeros(10, -0.05)] });
  assert.deepEqual(passes(ten, baseline, config).reasons, ['win_share']);
  const ties = mk({ scores: [...zeros(10, 1), ...zeros(10, 0)] });
  assert.deepEqual(passes(ties, baseline, config).reasons, ['win_share']);
});

for (const kind of STRESS_KINDS) {
  test(`passes stress_${kind}_score: a ${kind} score more than the tolerance below the baseline's fails`, () => {
    const bad = mk({ scores: zeros(4, 1), stress: { [kind]: -0.3 } });
    assert.deepEqual(passes(bad, base(), config), { pass: false, reasons: [`stress_${kind}_score`] });
  });

  test(`passes stress_${kind}_score: exactly the tolerance below the baseline's passes`, () => {
    const edge = mk({ scores: zeros(4, 1), stress: { [kind]: -0.25 } });
    assert.deepEqual(passes(edge, base(), config), { pass: true, reasons: [] });
  });

  test(`passes stress_${kind}_breaches: more breached segments than the baseline fails, equal passes`, () => {
    const baseline = mk({ scores: zeros(4), breached: { [kind]: 1 } });
    const worse = mk({ scores: zeros(4, 1), breached: { [kind]: 2 } });
    assert.deepEqual(passes(worse, baseline, config), { pass: false, reasons: [`stress_${kind}_breaches`] });
    const same = mk({ scores: zeros(4, 1), breached: { [kind]: 1 } });
    assert.deepEqual(passes(same, baseline, config), { pass: true, reasons: [] });
  });
}

test('passes own_token: with the gate closed the own-token score is ignored', () => {
  const cand = mk({ scores: zeros(4, 1), own: -5 });
  const baseline = mk({ scores: zeros(4), own: 0 });
  assert.equal(passes(cand, baseline, config, { ownGateOpen: false }).pass, true);
});

test('passes own_token: with the gate open a lower own-token score fails, an equal one passes', () => {
  const baseline = mk({ scores: zeros(4), own: 0 });
  const lower = mk({ scores: zeros(4, 1), own: -0.01 });
  assert.deepEqual(passes(lower, baseline, config, { ownGateOpen: true }), { pass: false, reasons: ['own_token'] });
  const equal = mk({ scores: zeros(4, 1), own: 0 });
  assert.deepEqual(passes(equal, baseline, config, { ownGateOpen: true }), { pass: true, reasons: [] });
});

test('passes own_token: with the gate open, no own-token validation score fails closed', () => {
  const baseline = mk({ scores: zeros(4), own: 0 });
  const noOwn = mk({ scores: zeros(4, 1), own: null });
  assert.deepEqual(passes(noOwn, baseline, config, { ownGateOpen: true }), { pass: false, reasons: ['own_token'] });
});

test('passes model_error: a refused model error fails an otherwise perfect candidate', () => {
  assert.deepEqual(passes(mk({ scores: zeros(4, 1) }), base(), config, { modelErrorRefused: true }), { pass: false, reasons: ['model_error'] });
});

test('passes no_validation: a result with no validation run fails', () => {
  const none = { validation: null, stress: null, own: null };
  assert.deepEqual(passes(none, base(), config), { pass: false, reasons: ['no_validation'] });
  const empty = mk({ scores: [1] });
  empty.validation = { n: 0, score: null, breached: 0, segments: [] };
  assert.deepEqual(passes(empty, base(), config), { pass: false, reasons: ['no_validation'] });
});

test('passes: every failed rule is listed, in rule order', () => {
  const worse = mk({ scores: zeros(4, -1), stress: { thin: 0, selloff: 0, abnormal: 0 } });
  assert.deepEqual(passes(worse, base(), config).reasons, ['min_gain', 'win_share']);
});

// ---------- pickWinner ----------

const r = (id, pass, score) => ({ id, pass, validation: { score } });

test('pickWinner: none passing gives null', () => {
  assert.equal(pickWinner([]), null);
  assert.equal(pickWinner([r('a', false, 9)]), null);
});

test('pickWinner: the passing result with the best validation score wins; a failing higher score does not', () => {
  const winner = pickWinner([r('a', true, 1), r('b', false, 5), r('c', true, 2), r('d', true, 1.5)]);
  assert.equal(winner.id, 'c');
});

test('pickWinner: a tie goes to the earlier result', () => {
  assert.equal(pickWinner([r('a', true, 2), r('b', true, 2)]).id, 'a');
});

// ---------- evaluate ----------

const realConfig = loadConfig({ MONGODB_URI: 'mongodb://x', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5', MAX_TRADE_PCT: '3' });
const active = baselineParams(realConfig);
const baselineStrategy = strategyOf(active);

const cand = (id, edgeBps, source = 'search') => ({
  id, source, changes: { edgeBps }, params: withParam(active, 'edgeBps', edgeBps),
  applied: [{ param: 'edgeBps', from: active.edgeBps, to: edgeBps }], dropped: [],
});

// A scripted runSegment: scoreFn({ id, poolId, day, edgeBps, stress }) -> number | { score, breached }.
function fakeRun(scoreFn) {
  const calls = [];
  const runSegment = async (segment, strategy, stress) => {
    calls.push({ id: segment.id, edgeBps: strategy.edgeBps, stress });
    const out = scoreFn({ id: segment.id, poolId: segment.id.split(':')[0], day: Number(segment.id.slice(-2)), edgeBps: strategy.edgeBps, stress });
    return typeof out === 'number' ? { score: out, breached: false } : { breached: false, ...out };
  };
  return { runSegment, calls };
}

const ev = (over) => evaluate({
  candidates: [], baselineStrategy, segmentsByToken: { T: segs('T', 10) }, ownPoolId: null, config, seed: 'c1', ...over,
});

// Token T: training days 1-7, validation days 8-10.
test('evaluate: a candidate that is better on validation and stress passes and wins', async () => {
  const { runSegment } = fakeRun(({ edgeBps }) => (edgeBps === 80 ? 1 : 0));
  const out = await ev({ candidates: [cand('s1', 80)], runSegment });
  assert.equal(out.results.length, 1);
  const [res] = out.results;
  assert.deepEqual(res.reasons, []);
  assert.equal(res.pass, true);
  assert.equal(res.validation.n, 3);
  assert.equal(res.validation.score, 1);
  assert.equal(out.baseline.validation.score, 0);
  assert.equal(pickWinner(out.results).id, 's1');
});

test('evaluate: a candidate that wins on training but loses on validation fails and there is no winner', async () => {
  const { runSegment } = fakeRun(({ day, edgeBps, stress }) => {
    if (edgeBps === 50 || stress) return 0;
    return day <= 7 ? 2 : -1;
  });
  const out = await ev({ candidates: [cand('s1', 80)], runSegment });
  const [res] = out.results;
  assert.equal(res.training.score, 2);
  assert.equal(res.validation.score, -1);
  assert.equal(res.pass, false);
  assert.deepEqual(res.reasons, ['min_gain', 'win_share']);
  assert.equal(pickWinner(out.results), null);
});

test('evaluate: training replays candidates only on training days, validation and stress replay on validation days only', async () => {
  const { runSegment, calls } = fakeRun(() => 0);
  await ev({ candidates: [cand('s1', 80)], runSegment });
  const training = calls.filter((c) => c.stress === null && Number(c.id.slice(-2)) <= 7);
  assert.equal(training.length, 7);
  assert.ok(training.every((c) => c.edgeBps === 80), 'the baseline is not replayed on training');
  const late = calls.filter((c) => Number(c.id.slice(-2)) >= 8);
  for (const edgeBps of [50, 80]) {
    assert.equal(late.filter((c) => c.edgeBps === edgeBps && c.stress === null).length, 3);
    for (const k of STRESS_KINDS) assert.equal(late.filter((c) => c.edgeBps === edgeBps && c.stress === k).length, 3, `${edgeBps} ${k}`);
  }
  assert.ok(calls.filter((c) => c.stress !== null).every((c) => Number(c.id.slice(-2)) >= 8), 'no stress on training');
});

test('evaluate: only the best 3 search candidates by training score reach validation; a Claude candidate always does', async () => {
  const { runSegment, calls } = fakeRun(({ day, edgeBps }) => {
    if (edgeBps === 50) return 0;
    if (day <= 7) return edgeBps === 55 ? -9 : edgeBps / 10;
    return 1;
  });
  const out = await ev({
    candidates: [cand('s1', 60), cand('s2', 70), cand('s3', 80), cand('s4', 90), cand('s5', 100), cand('k1', 55, 'claude')],
    runSegment,
  });
  const byId = Object.fromEntries(out.results.map((x) => [x.id, x]));
  for (const id of ['s1', 's2']) {
    assert.equal(byId[id].validation, null);
    assert.equal(byId[id].pass, false);
    assert.deepEqual(byId[id].reasons, ['training_rank']);
    assert.ok(byId[id].training.score < byId.s3.training.score);
  }
  for (const id of ['s3', 's4', 's5', 'k1']) {
    assert.notEqual(byId[id].validation, null, id);
    assert.equal(byId[id].pass, true, id);
  }
  assert.equal(calls.filter((c) => c.edgeBps === 60 && Number(c.id.slice(-2)) >= 8).length, 0);
  assert.deepEqual(out.results.map((x) => x.id), ['s1', 's2', 's3', 's4', 's5', 'k1']);
});

test('evaluate: training ties are broken by the seed, reproducibly', async () => {
  const candidates = [cand('s1', 60), cand('s2', 70), cand('s3', 80), cand('s4', 90), cand('s5', 100)];
  const reached = async (seed) => {
    const { runSegment } = fakeRun(() => 0);
    const out = await ev({ candidates, runSegment, seed });
    return out.results.filter((x) => x.validation !== null).map((x) => x.id).join(',');
  };
  assert.equal(await reached('seed-a'), await reached('seed-a'));
  const sets = new Set();
  for (const s of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) sets.add(await reached(`seed-${s}`));
  assert.ok(sets.size > 1, 'the seed never changes which tied candidates go on');
  for (const set of sets) assert.equal(set.split(',').length, 3);
});

test('evaluate: the same inputs give identical results', async () => {
  const f = () => fakeRun(({ day, edgeBps, stress }) => (stress ? 0 : edgeBps === 80 ? day * 0.1 : 0));
  const a = await ev({ candidates: [cand('s1', 80), cand('s2', 90)], runSegment: f().runSegment });
  const b = await ev({ candidates: [cand('s1', 80), cand('s2', 90)], runSegment: f().runSegment });
  assert.deepEqual(a, b);
});

test('evaluate: the own token weighs ownWeight times a corpus segment in every mean', async () => {
  // O and C have 3 segments each: day 3 is validation. The candidate gains 1 on C and loses 0.5 on O.
  const scoreFn = ({ poolId, edgeBps, stress }) => {
    if (stress || edgeBps === 50) return 0;
    return poolId === 'C' ? 1 : -0.5;
  };
  const segmentsByToken = { O: segs('O', 3), C: segs('C', 3) };
  const common = { candidates: [cand('s1', 80)], segmentsByToken, ownPoolId: 'O' };
  const heavy = await ev({ ...common, runSegment: fakeRun(scoreFn).runSegment, config: withLearn({ ownWeight: 3, ownMinDays: 99, minWinPct: 50 }) });
  assert.equal(heavy.results[0].validation.score, (1 * 1 + 3 * -0.5) / 4);
  assert.deepEqual(heavy.results[0].reasons, ['min_gain']);
  const light = await ev({ ...common, runSegment: fakeRun(scoreFn).runSegment, config: withLearn({ ownWeight: 1, ownMinDays: 99, minWinPct: 50 }) });
  assert.equal(light.results[0].validation.score, 0.25);
  assert.equal(light.results[0].pass, true);
});

test('evaluate: the own-token gate opens at ownMinDays own segments and then holds the candidate to the own token', async () => {
  // Corpus C gains 2, the own token O loses 0.1. Weighted gain and win share (3 of 5) are fine.
  const scoreFn = ({ poolId, edgeBps, stress }) => {
    if (stress || edgeBps === 50) return 0;
    return poolId === 'C' ? 2 : -0.1;
  };
  const cfg = withLearn({ ownWeight: 1, ownMinDays: 7 });
  const open = await ev({
    candidates: [cand('s1', 80)], segmentsByToken: { C: segs('C', 10), O: segs('O', 7) }, ownPoolId: 'O',
    runSegment: fakeRun(scoreFn).runSegment, config: cfg,
  });
  assert.equal(open.ownGateOpen, true);
  assert.deepEqual(open.results[0].reasons, ['own_token']);
  assert.equal(open.results[0].own.n, 2);
  assert.equal(open.results[0].own.score, -0.1);
  assert.equal(pickWinner(open.results), null);

  const closed = await ev({
    candidates: [cand('s1', 80)], segmentsByToken: { C: segs('C', 10), O: segs('O', 6) }, ownPoolId: 'O',
    runSegment: fakeRun(scoreFn).runSegment, config: cfg,
  });
  assert.equal(closed.ownGateOpen, false);
  assert.equal(closed.results[0].pass, true);
  assert.equal(pickWinner(closed.results).id, 's1');
});

test('evaluate: a candidate that breaks a stress tolerance fails, one inside it passes', async () => {
  const stressed = (drop) => fakeRun(({ day, edgeBps, stress }) => {
    if (stress === 'selloff' && edgeBps === 80) return -drop;
    if (stress) return 0;
    return edgeBps === 80 && day >= 8 ? 1 : 0;
  }).runSegment;
  const inside = await ev({ candidates: [cand('s1', 80)], runSegment: stressed(0.2) });
  assert.equal(inside.results[0].pass, true);
  assert.ok(Math.abs(inside.results[0].stress.selloff.score + 0.2) < 1e-9);
  const outside = await ev({ candidates: [cand('s1', 80)], runSegment: stressed(0.3) });
  assert.deepEqual(outside.results[0].reasons, ['stress_selloff_score']);
  assert.equal(pickWinner(outside.results), null);
});

test('evaluate: a candidate that breaches more stress segments than the baseline fails', async () => {
  const runSegment = fakeRun(({ day, edgeBps, stress }) => {
    if (stress === 'abnormal' && edgeBps === 80) return { score: 0, breached: true };
    if (stress) return 0;
    return edgeBps === 80 && day >= 8 ? 1 : 0;
  }).runSegment;
  const out = await ev({ candidates: [cand('s1', 80)], runSegment });
  assert.equal(out.baseline.stress.abnormal.breached, 0);
  assert.equal(out.results[0].stress.abnormal.breached, 3);
  assert.deepEqual(out.results[0].reasons, ['stress_abnormal_breaches']);
});

test('evaluate: the result keeps the candidate fields and records per-segment validation scores', async () => {
  const { runSegment } = fakeRun(({ day, edgeBps }) => (edgeBps === 80 ? day / 10 : 0));
  const c = cand('s1', 80);
  const out = await ev({ candidates: [c], runSegment });
  const [res] = out.results;
  assert.equal(res.id, 's1');
  assert.equal(res.source, 'search');
  assert.deepEqual(res.changes, { edgeBps: 80 });
  assert.deepEqual(res.params, c.params);
  assert.deepEqual(res.validation.segments.map((s) => [s.id, s.poolId, s.weight, s.score]), [
    ['T:2026-11-08', 'T', 1, 0.8], ['T:2026-11-09', 'T', 1, 0.9], ['T:2026-11-10', 'T', 1, 1],
  ]);
  assert.equal(res.own, null);
});

test('evaluate: a non-finite score from runSegment is an error, not a silent pass', async () => {
  const { runSegment } = fakeRun(() => ({ score: NaN }));
  await assert.rejects(ev({ candidates: [cand('s1', 80)], runSegment }), /non-finite score/);
});

test('evaluate: a token with no validation segments cannot produce a winner', async () => {
  const { runSegment } = fakeRun(({ edgeBps }) => (edgeBps === 80 ? 5 : 0));
  const out = await ev({ candidates: [cand('s1', 80)], segmentsByToken: { T: segs('T', 1) }, runSegment });
  assert.deepEqual(out.results[0].reasons, ['no_validation']);
  assert.equal(pickWinner(out.results), null);
});

// Cleanup 9.7 (s2-56): Claude's candidates are not replayed on training (their score was never used).
test('evaluate: a Claude candidate triggers no training-segment run and has training null; a search candidate still does', async () => {
  const { runSegment, calls } = fakeRun(({ edgeBps }) => (edgeBps === 80 ? 1 : 0));
  const out = await ev({ candidates: [cand('s1', 70), cand('claude-1', 80, 'claude')], runSegment });
  const trainingDays = new Set([1, 2, 3, 4, 5, 6, 7].map((d) => `T:2026-11-${String(d).padStart(2, '0')}`));
  const trainingRunsOf = (edgeBps) => calls.filter((c) => c.edgeBps === edgeBps && !c.stress && trainingDays.has(c.id)).length;
  assert.equal(trainingRunsOf(80), 0, 'no training run for the Claude candidate');
  assert.equal(trainingRunsOf(70), 7, 'the search candidate is still ranked on training');
  const claude = out.results.find((r) => r.id === 'claude-1');
  assert.equal(claude.training, null);
  assert.equal(claude.pass, true, 'it still goes to validation and stress');
  assert.equal(out.results.find((r) => r.id === 's1').training.n, 7);
});

// Cleanup 9.8 (s2-58)
test('evaluate: with no candidates it returns the baseline, no results, and ownGateOpen from the own segments', async () => {
  const { runSegment } = fakeRun(() => 0.5);
  const segmentsByToken = { T: segs('T', 10), OWN: segs('OWN', 8) };
  const open = await ev({ segmentsByToken, ownPoolId: 'OWN', runSegment });
  assert.deepEqual(open.results, []);
  assert.equal(open.baseline.id, 'baseline');
  assert.equal(open.baseline.validation.score, 0.5);
  assert.equal(open.ownGateOpen, true, '8 own days >= ownMinDays 7');
  const closed = await ev({ segmentsByToken: { T: segs('T', 10), OWN: segs('OWN', 6) }, ownPoolId: 'OWN', runSegment });
  assert.deepEqual(closed.results, []);
  assert.equal(closed.ownGateOpen, false, '6 own days < 7');
});
