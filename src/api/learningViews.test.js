'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  safeError, safeDeep, statusView, tradeView, decisionView, eventView, versionView, strategyView, cycleView, performanceView, trackRecordView,
} = require('./serialize');
const { shortHash } = require('../market/price');
const { liveConfig } = require('../../test/helpers/liveWorld');
const { POOL, NOW, STRANGER } = require('../../test/helpers/apiSeed');

const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

const version = (id, over = {}) => ({
  _id: id, seq: Number(id.slice(3)) + 1, label: id, parentId: null, source: 'learned', params: { edgeBps: 80 }, changes: [{ param: 'edgeBps', from: 50, to: 80 }],
  cycleId: 'c2', status: 'active', statusAt: new Date(NOW), createdAt: new Date(NOW - HOUR), activatedAt: new Date(NOW), retiredAt: null,
  evidence: { replay: { gainPct: 18 }, stress: null, own: null, shadow: null }, explanation: null, reason: null, ...over,
});

test('safeError and safeDeep take an optional cap: 300 by default, as stage 1; longer for Claude\'s prose', () => {
  assert.equal(safeError('y'.repeat(400)).length, 303);
  assert.equal(safeError('y'.repeat(900), 1000), 'y'.repeat(900));
  assert.equal(safeError('y'.repeat(1200), 1000), `${'y'.repeat(1000)}...`);
  assert.deepEqual(safeDeep({ a: ['y'.repeat(400)] }, 1000), { a: ['y'.repeat(400)] });
  assert.equal(safeDeep({ a: 'y'.repeat(400) }).a.length, 303);
  assert.equal(safeError(null, 1000), null);
});

test('tradeView and decisionView carry versionId; a trade carries its markouts and cost once measured, else null', () => {
  const base = { id: 3, mode: 'paper', side: 'buy', status: 'filled', amountInRaw: '1', at: new Date(NOW) };
  const t = tradeView({ ...base, markouts: { m1: 1.5, m5: -2, m30: 4 }, costBps: 3.2, versionId: 'v1.1' }, POOL);
  assert.deepEqual(t.markouts, { m1: 1.5, m5: -2, m30: 4 });
  assert.equal(t.costBps, 3.2);
  assert.equal(t.versionId, 'v1.1');
  const n = tradeView(base, POOL);
  assert.deepEqual([n.markouts, n.costBps, n.versionId], [null, null, null]);
  assert.equal(tradeView({ ...base, costBps: null }, POOL).costBps, null, 'a cost the learner could never compute is stored as null');
  const d = decisionView({ id: 1, at: new Date(NOW), mode: 'shadow', outcome: 'wait', checks: [], versionId: 'v1.2' }, POOL);
  assert.equal(d.versionId, 'v1.2');
  assert.equal(decisionView({ id: 2, at: new Date(NOW), mode: 'paper', outcome: 'wait', checks: [] }, POOL).versionId, null);
});

test('statusView: the active, shadow and probation labels, with stage 1 defaults for a state that has none, and the learning switch', () => {
  const config = liveConfig({ LEARN_AUTO_ALLOWED: 'true' });
  const stage1 = { switches: { swaps: false, funding: false }, info: { version: '0.1.0', tradingAddress: null, pool: POOL }, lastTickAt: new Date(NOW) };
  const s = statusView({ config, state: stage1, nowMs: NOW });
  assert.deepEqual(s.strategy, { active: 'v1.0', shadow: null, probation: null });
  assert.deepEqual(s.switches.learning, { env: true, runtime: false, live: false });
  const on = statusView({
    config,
    state: {
      ...stage1,
      switches: { swaps: false, funding: false, learning: true },
      strategy: { activeId: 'v1.2', shadowId: 'v1.1', shadowStartedAt: new Date(NOW - 1000), probation: { previousId: 'v1.1', until: new Date(NOW + HOUR) } },
    },
    nowMs: NOW,
  });
  assert.deepEqual(on.strategy, { active: 'v1.2', shadow: 'v1.1', probation: { previousId: 'v1.1', until: iso(NOW + HOUR) } });
  assert.deepEqual(on.switches.learning, { env: true, runtime: true, live: true });
  assert.equal(on.mode, 'paper', 'the learning switch never changes the trading mode');
  assert.deepEqual(statusView({ config: liveConfig(), state: null, nowMs: NOW }).switches.learning, { env: false, runtime: false, live: false });
});

test('versionView: params, changes, times, and Claude\'s explanation and a reason cleaned (the explanation keeps up to 1000 characters)', () => {
  const long = `${'word '.repeat(140)}from ${STRANGER}`;
  const v = versionView(version('v1.2', { status: 'rejected', activatedAt: null, explanation: long, reason: 'lost at https://leak.example/k' }));
  assert.deepEqual(
    Object.keys(v),
    ['id', 'label', 'seq', 'parentId', 'source', 'status', 'statusAt', 'createdAt', 'activatedAt', 'retiredAt', 'cycleId', 'params', 'changes', 'explanation', 'reason', 'evidence'],
  );
  assert.deepEqual([v.id, v.status, v.activatedAt, v.params, v.changes], ['v1.2', 'rejected', null, { edgeBps: 80 }, [{ param: 'edgeBps', from: 50, to: 80 }]]);
  assert.equal(v.reason, 'lost at [url]');
  assert.ok(v.explanation.length > 300, 'not cut at stage 1\'s 300');
  assert.ok(v.explanation.endsWith(`from ${shortHash(STRANGER)}`));
  assert.ok(!v.explanation.includes(STRANGER.slice(2)));
  assert.equal(versionView(version('v1.3', { explanation: 'x'.repeat(1500) })).explanation, `${'x'.repeat(1000)}...`);
  assert.equal(versionView({ ...version('v1.4'), evidence: undefined, changes: undefined }).evidence, null);
});

test('versionView in a list leaves out the per-day replay rows (Task 14 keeps them in evidence.replay); one version keeps them', () => {
  const rows = [{ id: 'p:2026-11-20', poolId: 'p', weight: 1, score: 0.3, breached: false }];
  const evidence = {
    replay: { training: { n: 20, score: 0.4, breached: 0 }, validation: { n: 1, score: 0.3, breached: 0, winPct: 100, segments: rows }, baseline: { n: 1, score: 0.1, breached: 0, segments: rows }, ownGateOpen: false },
    stress: { candidate: { thin: { n: 1, score: 0.2, breached: 0 } }, baseline: null }, own: null, shadow: { pass: true, from: new Date(NOW - HOUR) }, probation: { pass: true, unjudged: true, note: 'unjudged: no marks in the window' },
  };
  const one = versionView(version('v1.1', { evidence }));
  assert.deepEqual(one.evidence.replay.validation.segments, rows);
  assert.equal(one.evidence.shadow.from, iso(NOW - HOUR));
  assert.deepEqual(one.evidence.probation, { pass: true, unjudged: true, note: 'unjudged: no marks in the window' });
  const listed = versionView(version('v1.1', { evidence }), { rows: false });
  assert.deepEqual(listed.evidence.replay.validation, { n: 1, score: 0.3, breached: 0, winPct: 100 });
  assert.deepEqual(listed.evidence.replay.baseline, { n: 1, score: 0.1, breached: 0 });
  assert.deepEqual(listed.evidence.stress, one.evidence.stress);
});

test('strategyView: a shadow trial counts its hours from the start, a probation to its end; the two auto keys; a due rollback', () => {
  const config = liveConfig({ LEARN_AUTO_ALLOWED: 'true' });
  const active = version('v1.1');
  const trial = strategyView({
    config,
    state: { switches: { learning: true }, strategy: { activeId: 'v1.1', shadowId: 'v1.2', shadowStartedAt: new Date(NOW - 6 * HOUR), probation: null } },
    active, shadow: version('v1.2', { status: 'shadow' }), proposed: null, nowMs: NOW,
  });
  assert.deepEqual(Object.keys(trial), ['baseline', 'active', 'shadow', 'probation', 'rollbackDue', 'proposed', 'auto']);
  assert.equal(trial.baseline, 'v1.0');
  assert.equal(trial.active.id, 'v1.1');
  assert.deepEqual(trial.shadow, {
    kind: 'trial', version: { id: 'v1.2', label: 'v1.2', status: 'shadow', statusAt: iso(NOW), changes: [{ param: 'edgeBps', from: 50, to: 80 }], explanation: null },
    startedAt: iso(NOW - 6 * HOUR), endsAt: iso(NOW + 18 * HOUR), hoursLeft: 18,
  });
  assert.equal(trial.probation, null);
  assert.equal(trial.rollbackDue, null);
  assert.equal(trial.proposed, null);
  assert.deepEqual(trial.auto, { env: true, runtime: true, live: true });

  const prob = strategyView({
    config,
    state: {
      strategy: {
        activeId: 'v1.2', shadowId: 'v1.1', shadowStartedAt: new Date(NOW - 18 * HOUR), probation: { previousId: 'v1.1', until: new Date(NOW + 30 * HOUR) },
        rollbackDue: { reason: `loss_limit: daily_loss on the paper row, see https://leak.example/k ${STRANGER}`, at: new Date(NOW - 60_000) },
      },
    },
    active: version('v1.2'), shadow: version('v1.1', { status: 'retired' }), proposed: version('v1.3', { status: 'proposed' }), nowMs: NOW,
  });
  assert.equal(prob.shadow.kind, 'probation');
  assert.equal(prob.shadow.hoursLeft, 30);
  assert.equal(prob.shadow.endsAt, iso(NOW + 30 * HOUR));
  assert.deepEqual(prob.probation, { previousId: 'v1.1', until: iso(NOW + 30 * HOUR), hoursLeft: 30 });
  assert.deepEqual(prob.rollbackDue, { reason: `loss_limit: daily_loss on the paper row, see [url] ${shortHash(STRANGER)}`, at: iso(NOW - 60_000) });
  assert.equal(prob.proposed.id, 'v1.3');
  assert.deepEqual(prob.auto, { env: true, runtime: false, live: false }, 'one key is not enough');

  const over = strategyView({
    config: liveConfig(),
    state: { strategy: { activeId: 'v1.2', shadowId: 'v1.1', shadowStartedAt: new Date(NOW - 50 * HOUR), probation: { previousId: 'v1.1', until: new Date(NOW - HOUR) } } },
    active: version('v1.2'), shadow: null, nowMs: NOW,
  });
  assert.equal(over.probation.hoursLeft, 0, 'never negative');
  assert.equal(over.shadow.version, null, 'a shadow whose document is gone shows no version');
});

// A cycle as Task 14 stores it (src/learn/cycle.js): candidates with applied changes and score summaries, Claude's research with
// its diagnosis sentences and hypotheses, the validate step's per-day rows.
test('cycleView: steps (null when not reached), candidates without their params, Claude\'s text cleaned, nothing missing', () => {
  const c = {
    _id: 'c2', seq: 2, trigger: 'schedule', status: 'finished', startedAt: new Date(NOW - 2 * HOUR), finishedAt: new Date(NOW - HOUR), baselineId: 'v1.0',
    steps: {
      collect: { status: 'done', at: new Date(NOW - 2 * HOUR), result: { corpusTokens: 8, gaps: [{ part: 'launches', error: `see https://leak.example/k ${STRANGER}` }] }, error: null },
      search: { status: 'failed', at: new Date(NOW), result: null, error: 'boom at https://rpc.example/key' },
      validate: { status: 'done', at: new Date(NOW), result: { evaluated: 1, winner: 'claude-1', validationRows: { baseline: [{ id: 'p:d', score: 1 }], 'claude-1': [] } }, error: null },
    },
    measurement: { paper: { fills: 14 } }, trackRecord: { byState: { calm: { n: 3 } }, from: NOW - HOUR, to: NOW },
    modelError: { n: 20, medianBps: 3.1, p90Bps: 9.8, refused: false },
    candidates: [{
      id: 'claude-1', source: 'claude', changes: [{ param: 'edgeBps', from: 50, to: 80, clamped: true, clampedFrom: 120 }], params: { edgeBps: 80 },
      dropped: [{ param: 'x', value: 1, reason: 'unknown_param' }], hypothesis: `adverse flow from ${STRANGER}`, expected: 'a lower cost',
      training: { n: 40, score: 0.4, breached: 0 }, validation: { n: 12, score: 0.3, breached: 0, winPct: 58 }, stress: { thin: { n: 12, score: 0.1, breached: 0 } }, own: null,
      pass: false, reasons: ['min_gain'],
    }],
    research: {
      diagnosis: [`a wallet ${STRANGER} sells into dips`, 'y'.repeat(500)],
      hypotheses: [{ id: 'claude-1', hypothesis: 'wider edge', expected: `see https://leak.example/k`, applied: [{ param: 'edgeBps', from: 50, to: 80 }], dropped: [] }],
      note: null, error: null, costUsd: 0.21,
    },
    winner: { versionId: 'v1.1', candidateId: 'claude-1' }, explanation: 'x'.repeat(1500), costUsd: 0.21, outcome: 'shadow_queued',
  };
  const v = cycleView(c);
  assert.deepEqual(Object.keys(v), [
    'id', 'seq', 'trigger', 'status', 'startedAt', 'finishedAt', 'baselineId', 'outcome', 'steps', 'measurement', 'trackRecord', 'modelError', 'candidates', 'research', 'winner', 'explanation', 'costUsd',
  ]);
  assert.deepEqual([v.id, v.seq, v.status, v.finishedAt, v.outcome], ['c2', 2, 'finished', iso(NOW - HOUR), 'shadow_queued']);
  assert.deepEqual(Object.keys(v.steps), ['collect', 'measure', 'search', 'research', 'validate', 'explain', 'shadow']);
  assert.deepEqual(v.steps.collect, { status: 'done', at: iso(NOW - 2 * HOUR), result: { corpusTokens: 8, gaps: [{ part: 'launches', error: `see [url] ${shortHash(STRANGER)}` }] }, error: null });
  assert.deepEqual([v.steps.search.result, v.steps.search.error], [null, 'boom at [url]']);
  assert.equal(v.steps.measure, null);
  assert.deepEqual(v.steps.validate.result, { evaluated: 1, winner: 'claude-1' }, 'the per-day rows are not served');
  assert.deepEqual(Object.keys(v.candidates[0]), ['id', 'source', 'changes', 'dropped', 'hypothesis', 'expected', 'training', 'validation', 'stress', 'own', 'pass', 'reasons']);
  assert.deepEqual(v.candidates[0].changes, [{ param: 'edgeBps', from: 50, to: 80, clamped: true, clampedFrom: 120 }]);
  assert.equal(v.candidates[0].hypothesis, `adverse flow from ${shortHash(STRANGER)}`);
  assert.deepEqual(v.candidates[0].dropped, [{ param: 'x', value: 1, reason: 'unknown_param' }]);
  assert.deepEqual(v.candidates[0].validation, { n: 12, score: 0.3, breached: 0, winPct: 58 });
  assert.deepEqual(v.research.diagnosis, [`a wallet ${shortHash(STRANGER)} sells into dips`, 'y'.repeat(500)], 'Claude\'s sentences keep up to 1000 characters');
  assert.deepEqual(v.research.hypotheses, [{ id: 'claude-1', hypothesis: 'wider edge', expected: 'see [url]', applied: [{ param: 'edgeBps', from: 50, to: 80 }], dropped: [] }]);
  assert.equal(v.explanation, `${'x'.repeat(1000)}...`);
  assert.deepEqual(v.winner, { versionId: 'v1.1', candidateId: 'claude-1' });
  assert.deepEqual(v.trackRecord, { byState: { calm: { n: 3 } }, from: iso(NOW - HOUR), to: iso(NOW) }, 'times are ISO strings, as everywhere');
  assert.deepEqual(v.modelError, { n: 20, medianBps: 3.1, p90Bps: 9.8, refused: false });

  const running = cycleView({ _id: 'c3', seq: 3, trigger: 'operator', status: 'running', startedAt: new Date(NOW), baselineId: 'v1.1', steps: { collect: { status: 'done', at: new Date(NOW), result: { corpusTokens: 8 } } } });
  assert.deepEqual([running.steps.collect.status, running.steps.search, running.finishedAt, running.candidates, running.research, running.winner, running.measurement, running.trackRecord, running.costUsd, running.outcome],
    ['done', null, null, [], null, null, null, null, null, null]);
});

test('performanceView: means and counts for one mode and window; nothing measured is zero fills and null means', () => {
  const m = {
    fills: 2, markouts: { m1: 3, m5: -1, m30: 4 }, adverse: { share: 0.5, meanM5: -1, byState: { calm: { n: 2, share: 0.5, meanM5: -1 } } }, costBps: 4,
    pnlByState: { calm: { buy: { n: 1, volumeQuote: 41.4, edgeQuote: -0.01, m30Quote: 0.02 } } }, outcomes: { paper_filled: 2, wait: 1 }, blockedBy: { price_impact: 1 },
  };
  const p = performanceView({ mode: 'paper', windowDays: 30, fromSec: NOW / 1000 - 30 * 86400, toSec: NOW / 1000, m });
  assert.deepEqual(p, {
    mode: 'paper', windowDays: 30, from: iso(NOW - 30 * 86_400_000), to: iso(NOW), fills: 2, markouts: { m1: 3, m5: -1, m30: 4 },
    adverse: { share: 0.5, meanM5: -1, byState: { calm: { n: 2, share: 0.5, meanM5: -1 } } }, costBps: 4,
    pnlByState: { calm: { buy: { n: 1, volumeQuote: 41.4, edgeQuote: -0.01, m30Quote: 0.02 } } },
    outcomes: { paper_filled: 2, wait: 1 }, blockedBy: { price_impact: 1 }, bands: null,
  });
  const none = performanceView({ mode: 'shadow', windowDays: 30, fromSec: 0, toSec: 1, m: {} });
  assert.deepEqual([none.fills, none.markouts, none.adverse, none.costBps, none.outcomes, none.blockedBy, none.pnlByState, none.bands],
    [0, { m1: null, m5: null, m30: null }, { share: null, meanM5: null, byState: {} }, null, {}, {}, {}, null]);
});

test('trackRecordView: the latest finished cycle\'s table, or an empty one', () => {
  const tr = { byState: { calm: { n: 31, confirmedPct: 80.6, meanVol: 0.0041, meanChangePct: -0.12, pnlQuote: 0.31 } }, from: NOW - 7 * 24 * HOUR, to: NOW - HOUR };
  assert.deepEqual(trackRecordView({ _id: 'c2', finishedAt: new Date(NOW), trackRecord: tr }), {
    cycleId: 'c2', at: iso(NOW), from: iso(NOW - 7 * 24 * HOUR), to: iso(NOW - HOUR), byState: tr.byState,
  });
  const empty = { cycleId: null, at: null, from: null, to: null, byState: {} };
  assert.deepEqual(trackRecordView(null), empty);
  assert.deepEqual(trackRecordView({ _id: 'c1', finishedAt: new Date(NOW), trackRecord: null }), empty);
});

test('eventView: a learning event is { reason, versionId, cycleId, detail } with detail cleaned', () => {
  const ctx = { config: liveConfig(), pool: POOL, nowMs: NOW };
  const ev = eventView(
    { seq: 4, type: 'learning', data: { reason: 'activated', versionId: 'v1.2', detail: { previousId: 'v1.1', probationUntil: new Date(NOW), by: 'operator', note: `see https://leak.example/k from ${STRANGER}` } } },
    ctx,
  );
  assert.deepEqual([ev.id, ev.type], [4, 'learning']);
  assert.deepEqual(ev.data, {
    reason: 'activated', versionId: 'v1.2', cycleId: null, detail: { previousId: 'v1.1', probationUntil: iso(NOW), by: 'operator', note: `see [url] from ${shortHash(STRANGER)}` },
  });
  // The learner's cycle_finished carries the outcome as its detail (src/learn/cycle.js finish()).
  assert.deepEqual(eventView({ seq: 5, type: 'learning', data: { reason: 'cycle_finished', cycleId: 'c2', detail: 'no_winner' } }, ctx).data,
    { reason: 'cycle_finished', versionId: null, cycleId: 'c2', detail: 'no_winner' });
  assert.deepEqual(eventView({ seq: 6, type: 'learning', data: { reason: 'shadow_started', versionId: 'v1.3' } }, ctx).data,
    { reason: 'shadow_started', versionId: 'v1.3', cycleId: null, detail: null });
});
