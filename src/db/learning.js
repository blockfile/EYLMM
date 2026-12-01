'use strict';
const { nextSeq } = require('./counters');
const { pageSize } = require('./decisions');
const { STATE_ID } = require('./state');

// The learner's documents (stage 2 spec 10, 12). `learning_cycles` holds one document per cycle,
// written only by the learner:
//   { _id: 'c<seq>', seq, trigger, startedAt, finishedAt, status, baselineId, steps, measurement,
//     trackRecord, modelError, candidates, research, winner, explanation, costUsd, outcome }
// Below the cycles are the learner's reads of other collections. None of them writes, except
// noteVersionEvidence (one `evidence.<key>` of a version).
const CYCLES = 'learning_cycles';
const CYCLE_STEPS = Object.freeze(['collect', 'measure', 'search', 'research', 'validate', 'explain', 'shadow']);
const STEP_STATUSES = ['done', 'failed', 'skipped'];
const TRIGGERS = ['schedule', 'operator'];
const NO_ID = { _id: 0 };

async function insertCycle(db, { trigger, baselineId, startedAt = new Date() }) {
  if (!TRIGGERS.includes(trigger)) throw new Error(`insertCycle: trigger must be schedule or operator, got "${trigger}"`);
  const seq = await nextSeq(db, CYCLES);
  const cycle = {
    _id: `c${seq}`, seq, trigger, startedAt, finishedAt: null, status: 'running', baselineId,
    steps: {}, measurement: null, trackRecord: null, modelError: null, candidates: [], research: null,
    winner: null, explanation: null, costUsd: 0, outcome: null,
  };
  await db.collection(CYCLES).insertOne({ ...cycle });
  return cycle;
}

const getCycle = (db, id) => db.collection(CYCLES).findOne({ _id: id });

async function patchCycle(db, id, patch) {
  const doc = await db.collection(CYCLES).findOneAndUpdate({ _id: id }, { $set: patch }, { returnDocument: 'after' });
  if (!doc) throw new Error(`patchCycle: no cycle ${id}`);
  return doc;
}

// A step's record and the fields it produced, in one write: a step is never marked finished
// without its data, so a learner that dies in between simply runs the step again.
async function setCycleStep(db, id, step, { status, result = null, error = null, at = new Date() }, patch = {}) {
  if (!CYCLE_STEPS.includes(step)) throw new Error(`setCycleStep: unknown step "${step}"`);
  if (!STEP_STATUSES.includes(status)) throw new Error(`setCycleStep: status must be done, failed or skipped, got "${status}"`);
  const doc = await db.collection(CYCLES).findOneAndUpdate(
    { _id: id },
    { $set: { ...patch, [`steps.${step}`]: { status, at, result, error } } },
    { returnDocument: 'after' },
  );
  if (!doc) throw new Error(`setCycleStep: no cycle ${id}`);
  return doc;
}

// Claude's cost, added as soon as a call returns: a step run again after a crash pays again, and
// the day's learning budget (learnSpentToday) must see both calls.
async function addCycleCost(db, id, usd) {
  if (!(Number(usd) > 0)) return;
  await db.collection(CYCLES).updateOne({ _id: id }, { $inc: { costUsd: Number(usd) } });
}

// A `projection` leaves out what a reader never uses (the API: the per-day validation rows, the
// candidates' full params); without one the whole cycle is read.
const withProjection = (projection) => (projection ? { projection } : {});
const unfinishedCycle = (db, { projection = null } = {}) => db.collection(CYCLES).findOne({ status: 'running' }, { sort: { seq: -1 }, ...withProjection(projection) });
const latestCycle = (db) => db.collection(CYCLES).findOne({}, { sort: { seq: -1 } });
const latestFinishedCycle = (db, { projection = null } = {}) => db.collection(CYCLES).findOne({ status: 'finished' }, { sort: { seq: -1 }, ...withProjection(projection) });

// Newest first; `before` is a cycle's seq. limit 1..200, default 50 (stage 1's paging).
async function cyclesPage(db, { limit = 50, before = null, projection = null } = {}) {
  const filter = {};
  if (before !== null && before !== undefined && before !== '') {
    if (!Number.isInteger(Number(before))) throw new Error('before: not a cycle seq');
    filter.seq = { $lt: Number(before) };
  }
  return db.collection(CYCLES).find(filter, withProjection(projection)).sort({ seq: -1 }).limit(pageSize(limit)).toArray();
}

// The last n finished cycles, newest first: the researcher's notebook (spec 8.3).
async function lastCycles(db, n) {
  if (!(n > 0)) return [];
  return db.collection(CYCLES).find({ status: 'finished' }).sort({ seq: -1 }).limit(n).toArray();
}

// The agent's state document, read only. getState would insert a default one, and the learner
// never writes `state`.
const stateForLearner = (db) => db.collection('state').findOne({ _id: STATE_ID });

// The version a cycle wrote, and a command naming a version (any status): what makes the cycle's
// shadow step safe to run twice.
const versionOfCycle = (db, cycleId) => db.collection('strategies').findOne({ cycleId });
const commandFor = (db, type, versionId) => db.collection('commands').findOne({ type, 'body.versionId': versionId }, { projection: NO_ID });

// Sets one key of a version's evidence (a shadow trial's result). Never params or status.
async function noteVersionEvidence(db, versionId, key, value) {
  const coll = db.collection('strategies');
  const r = await coll.updateOne({ _id: versionId, evidence: { $type: 'object' } }, { $set: { [`evidence.${key}`]: value } });
  if (r.matchedCount === 0) await coll.updateOne({ _id: versionId }, { $set: { evidence: { [key]: value } } });
}

const poolFilter = (poolId, blockTime) => (poolId === null ? { blockTime } : { poolId, blockTime });
const projectionOf = (fields) => (fields ? Object.fromEntries([['_id', 0], ...fields.map((f) => [f, 1])]) : NO_ID);

// One market's recorded swaps over [fromSec, toSec] (block time), in chain order. The own token's
// rows are in `swaps` (no poolId); a corpus token's in `corpus_swaps` under its poolId. `fields`
// keeps only those fields (the segments need only blockTime).
function marketSwaps(db, { collection, poolId = null, fromSec, toSec, fields = null }) {
  return db.collection(collection)
    .find(poolFilter(poolId, { $gte: fromSec, $lte: toSec }), { projection: projectionOf(fields) })
    .sort({ blockTime: 1, blockNumber: 1, logIndex: 1 })
    .toArray();
}

// The last swap of a market before beforeSec and not before notBeforeSec (block time), in chain
// order, or null: the pool as a segment's warm-up finds it.
function swapBefore(db, { collection, poolId = null, beforeSec, notBeforeSec = null }) {
  const blockTime = notBeforeSec === null ? { $lt: beforeSec } : { $gte: notBeforeSec, $lt: beforeSec };
  return db.collection(collection).findOne(poolFilter(poolId, blockTime), { sort: { blockTime: -1, blockNumber: -1, logIndex: -1 }, projection: NO_ID });
}

const between = (fromMs, toMs) => ({ $gte: new Date(fromMs), $lte: new Date(toMs) });

// A row's settled trades from `fromSec` on (block time), oldest first; `versionId` narrows them to
// one version's (a shadow's).
function trialFills(db, { mode, versionId = null, fromSec }) {
  const filter = { mode, status: { $in: ['filled', 'reverted'] }, blockTime: { $gte: fromSec } };
  if (versionId !== null) filter.versionId = versionId;
  return db.collection('trades').find(filter, { projection: NO_ID }).sort({ blockTime: 1, id: 1 }).toArray();
}

// The snapshots' mids over a wall-clock window, oldest first: the marks of a trial.
function midPoints(db, fromMs, toMs) {
  return db.collection('snapshots')
    .find({ at: between(fromMs, toMs), mid: { $gt: 0 } }, { projection: { _id: 0, at: 1, blockTime: 1, mid: 1 } })
    .sort({ at: 1 })
    .toArray();
}

// Whether a shadow's own daily-loss or drawdown check blocked it in the window.
async function lossLimitBlocked(db, { versionId, fromMs, toMs }) {
  const hit = await db.collection('decisions').findOne(
    { mode: 'shadow', versionId, at: between(fromMs, toMs), checks: { $elemMatch: { code: { $in: ['daily_loss', 'drawdown'] }, ok: false } } },
    { projection: { _id: 1 } },
  );
  return Boolean(hit);
}

// Whether the agent made a live decision in the window (then the active version traded live).
async function liveInWindow(db, fromMs, toMs) {
  return Boolean(await db.collection('decisions').findOne({ mode: 'live', at: between(fromMs, toMs) }, { projection: { _id: 1 } }));
}

module.exports = {
  CYCLE_STEPS, insertCycle, getCycle, patchCycle, setCycleStep, addCycleCost,
  unfinishedCycle, latestCycle, latestFinishedCycle, cyclesPage, lastCycles,
  stateForLearner, versionOfCycle, commandFor, noteVersionEvidence, marketSwaps, swapBefore,
  trialFills, midPoints, lossLimitBlocked, liveInWindow,
};
