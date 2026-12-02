'use strict';
const { strategyOf } = require('../strategy/params');
const { seededRandom } = require('./random');

const STRESS_KINDS = Object.freeze(['thin', 'selloff', 'abnormal']);
const EPS = 1e-9;
const TOP_TRAINING = 3; // spec 8.2: the best 3 search candidates on training go on to validation

// Spec 8.1, for one token's segments: the most recent validationPct % are validation, the rest training. With two or
// more segments there is at least one of each; a lone segment is training only.
function splitSegments(segments, validationPct = 30) {
  const sorted = [...segments].sort((a, b) => a.fromSec - b.fromSec || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const n = sorted.length;
  if (n === 0) return { training: [], validation: [] };
  if (n === 1) return { training: sorted, validation: [] };
  const nVal = Math.min(n - 1, Math.max(1, Math.round((n * validationPct) / 100)));
  return { training: sorted.slice(0, n - nVal), validation: sorted.slice(n - nVal) };
}

// Share of the candidate's validation segments (in percent) that it beats the baseline on, strictly.
function winPctOf(validation, baselineValidation) {
  const baseScore = new Map(baselineValidation.segments.map((s) => [s.id, s.score]));
  const total = validation.segments.length;
  if (total === 0) return 0;
  let wins = 0;
  for (const s of validation.segments) if (baseScore.has(s.id) && s.score > baseScore.get(s.id)) wins += 1;
  return (wins * 100) / total;
}

const hasScore = (x) => Boolean(x) && x.n > 0 && Number.isFinite(x.score);

// Spec 8.2, the pass rule. Reasons are listed in rule order; an empty list is a pass.
function passes(result, baselineResult, config, { ownGateOpen = false, modelErrorRefused = false } = {}) {
  const { minGain, minWinPct, stressTolerance } = config.learn;
  const reasons = [];
  if (modelErrorRefused) reasons.push('model_error');
  const v = result.validation;
  const b = baselineResult.validation;
  if (!hasScore(v) || !hasScore(b)) {
    reasons.push('no_validation');
    return { pass: false, reasons };
  }
  if (v.score - b.score < minGain - EPS) reasons.push('min_gain');
  if (winPctOf(v, b) < minWinPct - EPS) reasons.push('win_share');
  for (const kind of STRESS_KINDS) {
    const cs = result.stress && result.stress[kind];
    const bs = baselineResult.stress && baselineResult.stress[kind];
    if (!hasScore(cs) || !hasScore(bs) || cs.score < bs.score - stressTolerance - EPS) reasons.push(`stress_${kind}_score`);
    if (cs && bs && cs.breached > bs.breached) reasons.push(`stress_${kind}_breaches`);
  }
  if (ownGateOpen) {
    const co = result.own;
    const bo = baselineResult.own;
    if (!hasScore(co) || !hasScore(bo) || co.score < bo.score - EPS) reasons.push('own_token');
  }
  return { pass: reasons.length === 0, reasons };
}

// The passing result with the best weighted mean validation score; a tie goes to the earlier result.
function pickWinner(results) {
  let best = null;
  for (const r of results) {
    if (!r.pass) continue;
    if (best === null || r.validation.score > best.validation.score) best = r;
  }
  return best;
}

const weightedMean = (rows) => {
  const w = rows.reduce((a, r) => a + r.weight, 0);
  return w > 0 ? rows.reduce((a, r) => a + r.weight * r.score, 0) / w : null;
};

const summaryOf = (rows) => ({ n: rows.length, score: weightedMean(rows), breached: rows.filter((r) => r.breached).length });

// Replay one strategy over items [{ segment, poolId, weight }], one segment at a time, in order.
async function runRows(runSegment, items, strategy, stressKind) {
  const rows = [];
  for (const { segment, poolId, weight } of items) {
    const res = await runSegment(segment, strategy, stressKind);
    if (!res || !Number.isFinite(res.score)) throw new Error(`runSegment returned a non-finite score for ${segment.id}`);
    rows.push({ id: segment.id, poolId, weight, score: res.score, breached: Boolean(res.breached) });
  }
  return rows;
}

// Validation, the three stress scenarios and the own-token slice for one strategy.
async function validate(runSegment, items, strategy, ownPoolId) {
  const rows = await runRows(runSegment, items, strategy, null);
  const stress = {};
  for (const kind of STRESS_KINDS) stress[kind] = summaryOf(await runRows(runSegment, items, strategy, kind));
  const ownRows = rows.filter((r) => r.poolId === ownPoolId);
  return {
    validation: { ...summaryOf(rows), winPct: null, segments: rows },
    stress,
    own: ownRows.length ? { n: ownRows.length, score: weightedMean(ownRows) } : null,
  };
}

// Spec 8.1 and 8.2: split every token's segments, rank the search candidates on training (best 3 go on), replay the
// survivors, Claude's candidates and the baseline on validation and under stress, and apply the pass rule.
// segmentsByToken is { [poolId]: segment[] }; runSegment(segment, strategy, stressKind | null) -> { score, breached }.
async function evaluate({ candidates, baselineStrategy, segmentsByToken, ownPoolId, runSegment, config, seed }) {
  const { ownWeight, ownMinDays } = config.learn;
  const trainingItems = [];
  const validationItems = [];
  let ownTotal = 0;
  for (const poolId of Object.keys(segmentsByToken).sort()) {
    const weight = poolId === ownPoolId ? ownWeight : 1;
    if (poolId === ownPoolId) ownTotal = segmentsByToken[poolId].length;
    const { training, validation } = splitSegments(segmentsByToken[poolId]);
    for (const segment of training) trainingItems.push({ segment, poolId, weight });
    for (const segment of validation) validationItems.push({ segment, poolId, weight });
  }
  const ownGateOpen = ownTotal >= ownMinDays;

  const rand = seededRandom(`${seed}:rank`);
  const ranked = [];
  for (const c of candidates) {
    const tiebreak = rand();
    // Only the search's candidates are ranked on training; Claude's go straight to validation, and a
    // training score of theirs was never used.
    let training = null;
    if (c.source === 'search') {
      const rows = await runRows(runSegment, trainingItems, strategyOf(c.params), null);
      training = { n: rows.length, score: weightedMean(rows) };
    }
    ranked.push({ c, training, tiebreak });
  }
  const keep = new Set(
    ranked
      .filter((x) => x.c.source === 'search')
      .sort((a, b) => (b.training.score ?? -Infinity) - (a.training.score ?? -Infinity) || a.tiebreak - b.tiebreak)
      .slice(0, TOP_TRAINING)
      .map((x) => x.c.id),
  );

  const baselineRun = await validate(runSegment, validationItems, baselineStrategy, ownPoolId);
  const baseline = { id: 'baseline', source: 'baseline', training: null, ...baselineRun, pass: null, reasons: [] };

  const results = [];
  for (const { c, training } of ranked) {
    const head = { id: c.id, source: c.source, changes: c.changes, params: c.params, applied: c.applied, dropped: c.dropped, training };
    if (c.source === 'search' && !keep.has(c.id)) {
      results.push({ ...head, validation: null, stress: null, own: null, pass: false, reasons: ['training_rank'] });
      continue;
    }
    const run = await validate(runSegment, validationItems, strategyOf(c.params), ownPoolId);
    const result = { ...head, ...run };
    if (hasScore(result.validation) && hasScore(baseline.validation)) result.validation.winPct = winPctOf(result.validation, baseline.validation);
    Object.assign(result, passes(result, baseline, config, { ownGateOpen }));
    results.push(result);
  }
  return { baseline, ownGateOpen, results };
}

module.exports = { STRESS_KINDS, TOP_TRAINING, splitSegments, evaluate, passes, pickWinner };
