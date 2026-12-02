'use strict';
const { nextSeq } = require('../db/counters');
const { pageSize } = require('../db/decisions');
const { PARAMS, baselineParams, rangesFor, validateParams } = require('./params');

// The `strategies` collection (stage 2 spec 3.2): one document per version, immutable except for
// `status`, its timestamps, `evidence`, `explanation` and `reason`. `_id` is the label ('v1.3').
const BASELINE_ID = 'v1.0';
const STATUSES = ['candidate', 'shadow', 'proposed', 'active', 'retired', 'rejected', 'rolled_back'];
// The statuses a version has a `reason` in (docs/API.md: why it was rejected or rolled back).
const REASON_STATUSES = ['rejected', 'rolled_back'];
const NUMBER_PARAMS = PARAMS.filter((p) => p.kind === 'number').map((p) => p.name);
const EVIDENCE_KEYS = ['replay', 'stress', 'own', 'shadow'];
const EXTRA_KEYS = ['evidence', 'explanation', 'reason', 'at'];
const DUPLICATE_KEY = 11000;

const emptyEvidence = () => ({ replay: null, stress: null, own: null, shadow: null });
const coll = (db) => db.collection('strategies');

async function getVersion(db, id) {
  return coll(db).findOne({ _id: id });
}

async function getVersions(db, ids) {
  const out = new Map();
  if (!ids || ids.length === 0) return out;
  for (const v of await coll(db).find({ _id: { $in: ids } }).toArray()) out.set(v._id, v);
  return out;
}

// v1.0, built from the environment's stage 1 values, written once. Concurrent callers race on the
// unique _id: the loser reads the winner's document. An existing baseline is never rewritten.
async function ensureBaseline(db, config) {
  const existing = await getVersion(db, BASELINE_ID);
  if (existing) return existing;
  // Written versions are validated (global constraints). rangesFor widens each range to the baseline's
  // own value, so this fails only for a malformed value (not a number, a missing key), never a range.
  const params = baselineParams(config);
  const check = validateParams(params, rangesFor(config, params));
  if (!check.ok) throw new Error(`ensureBaseline: invalid baseline params: ${check.errors.join('; ')}`);
  // The counter starts at 1 for the baseline, so the first candidate is seq 2 (label v1.1). $max
  // makes this safe to repeat and to race.
  await db.collection('counters').updateOne({ _id: 'strategy' }, { $max: { seq: 1 } }, { upsert: true });
  const now = new Date();
  const doc = {
    _id: BASELINE_ID, seq: 1, label: BASELINE_ID, parentId: null, source: 'baseline',
    params, changes: [], cycleId: null,
    status: 'active', statusAt: now, createdAt: now, activatedAt: now, retiredAt: null,
    evidence: emptyEvidence(), explanation: null, reason: null,
  };
  try {
    await coll(db).insertOne({ ...doc });
  } catch (err) {
    if (!err || err.code !== DUPLICATE_KEY) throw err;
  }
  return getVersion(db, BASELINE_ID);
}

// The ranges every version is validated against (spec 3.1): the environment's, built around the
// stored v1.0's params. v1.0 is seeded once and never rewritten, so it stays valid as it stands
// under any later environment. Before v1.0 exists, around this environment's baseline.
// rangesAround is the pure part, given the stored v1.0 (or null).
const rangesAround = (config, v1) => rangesFor(config, v1 ? v1.params : baselineParams(config));
async function baselineRanges(db, config) {
  return rangesAround(config, await getVersion(db, BASELINE_ID));
}

// The agent's ranges as it writes them to state.learnRanges at every start, for the learner (stage
// 2 parked item 4): plain JSON-safe data, an infinite bound stored as null (JSON has no Infinity).
function learnRangesOf(ranges) {
  // Only the open end of a range is unbounded: -Infinity as a low bound, +Infinity as a high one.
  // NaN, or an infinity on the wrong end, is a bug upstream and must not read back as "unbounded".
  const bound = (name, x, open) => {
    if (Number.isFinite(x)) return x;
    if (x === open) return null;
    throw new Error(`learnRangesOf: ${name} has a bound that is not a number`);
  };
  return Object.fromEntries(Object.entries(ranges).map(([name, [lo, hi]]) => [name, [bound(name, lo, -Infinity), bound(name, hi, Infinity)]]));
}

// state.learnRanges read back: a range for every number param, each [lo, hi] of numbers (null for
// an infinite bound) with lo <= hi. → the ranges, or null when it is absent or malformed.
function rangesFromState(stored) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const out = {};
  for (const name of NUMBER_PARAMS) {
    const r = stored[name];
    if (!Array.isArray(r) || r.length !== 2) return null;
    const lo = r[0] === null ? -Infinity : r[0];
    const hi = r[1] === null ? Infinity : r[1];
    if (typeof lo !== 'number' || typeof hi !== 'number' || Number.isNaN(lo) || Number.isNaN(hi) || lo > hi) return null;
    out[name] = [lo, hi];
  }
  return out;
}

// The ranges the agent validates against, as another process predicts its refusals with them: the
// ones the agent wrote to state.learnRanges, else baselineRanges under this process's config. Each
// process reads its own LEARN_RANGE_*, which may differ (stage 2 parked item 4).
async function agentRanges(db, config, state) {
  return rangesFromState(state && state.learnRanges) || baselineRanges(db, config);
}

// The ranges a learned candidate must fit to be inserted (baselineRanges, this process's) and to be
// run (agentRanges, the agent's): per number param, the overlap. Both are built around the stored
// v1.0, so v1.0's value is in both and the overlap is never empty.
async function learnerRanges(db, config, state) {
  const mine = await baselineRanges(db, config);
  const agent = await agentRanges(db, config, state);
  return Object.fromEntries(Object.entries(mine).map(([name, [lo, hi]]) => {
    const [alo, ahi] = agent[name] || [lo, hi];
    return [name, [Math.max(lo, alo), Math.min(hi, ahi)]];
  }));
}

// A stored version checked as the agent checks one when it reads it (spec 3.1, 10): validateParams
// against `ranges`, a malformed document (one that makes it throw, or has no params) failing too.
// → { ok, errors }.
function checkVersionParams(version, ranges) {
  if (!version || !version.params || typeof version.params !== 'object') return { ok: false, errors: ['no such version, or it has no params'] };
  try {
    return validateParams(version.params, ranges);
  } catch (err) {
    return { ok: false, errors: [`validation failed: ${err.message}`] };
  }
}

// The one rule for "the agent accepts this rollback target" (strategy_rollback's planner and the
// probation-end check): it exists, is not the active version, was active before, and passes the
// agent's ranges (checkVersionParams). `id` only names a missing target in the message.
// → null, or { code, message } with the code unknown_version, already_active, never_active or
// invalid_params.
function rollbackRefusal(target, activeId, ranges, id = null) {
  if (!target) return { code: 'unknown_version', message: `there is no version ${id}` };
  if (target._id === activeId) return { code: 'already_active', message: `${target._id} is the active version` };
  if (!target.activatedAt) return { code: 'never_active', message: `${target._id} was never active: a rollback only returns to settings that were active before` };
  const check = checkVersionParams(target, ranges);
  return check.ok ? null : { code: 'invalid_params', message: `${target._id} fails the agent's ranges: ${check.errors.join('; ')}` };
}

// A cycle's winner, as a `candidate` with the next label. The params must pass validateParams
// against baselineRanges; nothing is written (and no number used) otherwise.
async function insertCandidate(db, { config, params, parentId, cycleId = null, changes = [], evidence = {}, explanation = null } = {}) {
  if (!config) throw new Error('insertCandidate: config is required');
  const v1 = await getVersion(db, BASELINE_ID);
  if (!v1) throw new Error('insertCandidate: no stored v1.0 (ensureBaseline first)');
  const check = validateParams(params, rangesAround(config, v1));
  if (!check.ok) throw new Error(`insertCandidate: invalid params: ${check.errors.join('; ')}`);
  for (const k of Object.keys(evidence ?? {})) {
    if (!EVIDENCE_KEYS.includes(k)) throw new Error(`insertCandidate: unknown evidence field "${k}"`);
  }
  const seq = await nextSeq(db, 'strategy');
  const label = `v1.${seq - 1}`;
  const now = new Date();
  const doc = {
    _id: label, seq, label, parentId: parentId ?? null, source: 'learned',
    params, changes, cycleId,
    status: 'candidate', statusAt: now, createdAt: now, activatedAt: null, retiredAt: null,
    evidence: { ...emptyEvidence(), ...evidence }, explanation, reason: null,
  };
  await coll(db).insertOne({ ...doc });
  return doc;
}

// Moves a version to `status`. Stamps statusAt; `active` sets activatedAt (and clears retiredAt: a
// rollback target is active again), `retired` sets retiredAt. `extra` may carry `evidence`
// ({ replay | stress | own | shadow }, each replacing that one field), `explanation`, `reason`, and
// `at` (a Date, default now). It never touches params or changes. A `reason` says why a version
// was rejected or rolled back (docs/API.md): it is given only with those two statuses, and every
// other status clears it.
async function setVersionStatus(db, id, status, extra = {}) {
  if (!STATUSES.includes(status)) throw new Error(`setVersionStatus: unknown status "${status}"`);
  for (const k of Object.keys(extra)) {
    if (!EXTRA_KEYS.includes(k)) throw new Error(`setVersionStatus: unknown field "${k}"`);
  }
  const keepsReason = REASON_STATUSES.includes(status);
  if (!keepsReason && extra.reason !== undefined && extra.reason !== null) throw new Error(`setVersionStatus: a ${status} version has no reason`);
  if (extra.at !== undefined && !(extra.at instanceof Date && Number.isFinite(extra.at.getTime()))) throw new Error('setVersionStatus: at must be a valid Date');
  const at = extra.at ?? new Date();
  const $set = { status, statusAt: at };
  if (status === 'active') { $set.activatedAt = at; $set.retiredAt = null; }
  if (status === 'retired') $set.retiredAt = at;
  if (extra.explanation !== undefined) $set.explanation = extra.explanation;
  if (!keepsReason) $set.reason = null;
  else if (extra.reason !== undefined) $set.reason = extra.reason;
  for (const [k, v] of Object.entries(extra.evidence ?? {})) {
    if (!EVIDENCE_KEYS.includes(k)) throw new Error(`setVersionStatus: unknown evidence field "${k}"`);
    $set[`evidence.${k}`] = v;
  }
  const out = await coll(db).findOneAndUpdate({ _id: id }, { $set }, { returnDocument: 'after' });
  if (!out) throw new Error(`setVersionStatus: no version "${id}"`);
  return out;
}

// Newest first. `before` is a seq: only versions with a smaller one. limit 1..200, default 50.
// `projection` leaves out what a reader never uses (the API's list: the per-day replay rows).
async function versionsPage(db, { limit, before = null, projection = null } = {}) {
  const filter = {};
  if (before !== null && before !== undefined) {
    if (!Number.isInteger(Number(before))) throw new Error('before: not a version seq');
    filter.seq = { $lt: Number(before) };
  }
  return coll(db).find(filter, projection ? { projection } : {}).sort({ seq: -1 }).limit(pageSize(limit)).toArray();
}

async function versionsWithStatus(db, statuses) {
  if (!statuses || statuses.length === 0) return [];
  return coll(db).find({ status: { $in: statuses } }).sort({ seq: -1 }).toArray();
}

// The version retired last (the latest retiredAt, then the highest seq), leaving out `excludeId`
// (the active version). → the document, or null.
async function latestRetired(db, excludeId) {
  const [v] = await coll(db).find({ status: 'retired', _id: { $ne: excludeId } }).sort({ retiredAt: -1, seq: -1 }).limit(1).toArray();
  return v || null;
}

// The agent's strategy pointers. Stage 1 state documents lack them: every reader goes through here.
function strategyStateOf(state) {
  const s = (state && state.strategy) || {};
  return {
    activeId: s.activeId ?? BASELINE_ID,
    shadowId: s.shadowId ?? null,
    shadowStartedAt: s.shadowStartedAt ?? null,
    probation: s.probation ? { ...s.probation } : null,
  };
}

module.exports = {
  ensureBaseline, baselineRanges, rangesAround, agentRanges, learnerRanges, learnRangesOf, checkVersionParams, rollbackRefusal, latestRetired, getVersion, getVersions, insertCandidate,
  setVersionStatus, versionsPage, versionsWithStatus, strategyStateOf, BASELINE_ID, STATUSES,
};
