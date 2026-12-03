'use strict';
const { nextSeq } = require('./counters');

// Commands (spec 1, 8; stage 2 spec 4.1): the server and the learner insert them; the agent applies
// each on its next tick and finishes it applied or rejected. learning_run is the learner's own: the
// agent leaves it pending, and the learner finishes it. trade_settle settles a stuck live trade
// (hardening Task 3). bands_on, bands_off and bands_remove_all are the operator's band commands
// (stage 3 spec §A10.4).
const COMMAND_TYPES = [
  'pause', 'resume', 'kill', 'live', 'limits', 'intel_run', 'funding_run',
  'strategy_shadow', 'strategy_propose', 'strategy_activate', 'strategy_reject', 'strategy_probation_pass', 'strategy_rollback',
  'learning_run',
  'trade_settle',
  'bands_on', 'bands_off', 'bands_remove_all',
];
const FINAL = ['applied', 'rejected'];
const NO_ID = { projection: { _id: 0 } };
const clampLimit = (n) => Math.min(200, Math.max(1, Number.isInteger(n) ? n : 50));

async function insertCommand(db, { type, body = {}, by }) {
  if (!COMMAND_TYPES.includes(type)) throw new Error(`insertCommand: unknown command type "${type}"`);
  const command = { id: await nextSeq(db, 'commands'), type, body: body ?? {}, by: by ?? null, at: new Date(), status: 'pending', result: null, appliedAt: null };
  await db.collection('commands').insertOne({ ...command });
  return command;
}

// Pending commands, oldest first: they are applied in the order they were made. `types` keeps only
// those types (the learner reads its learning_run this way); `excludeTypes` leaves some to another
// process (the agent leaves learning_run to the learner).
// An id comes from a counter and the insert follows, so two posts a few ms apart can show id N+1
// before N. With `holdGapMs` > 0 the list is cut at the first command whose id - 1 does not exist
// (in any status) and whose `at` is under `holdGapMs` before `nowMs`: the one before it may still
// be on its way. A gap older than that is an insert that never happened, and is passed over.
async function pendingCommands(db, { types = null, excludeTypes = [], holdGapMs = 0, nowMs = Date.now() } = {}) {
  const filter = { status: 'pending' };
  if (types) filter.type = { $in: types };
  if (excludeTypes.length) filter.type = { ...filter.type, $nin: excludeTypes };
  const pending = await db.collection('commands').find(filter, NO_ID).sort({ id: 1 }).toArray();
  if (!(holdGapMs > 0) || !pending.length) return pending;
  const lo = Math.max(1, pending[0].id - 1);
  const have = new Set((await db.collection('commands').find({ id: { $gte: lo, $lte: pending[pending.length - 1].id } }, { projection: { _id: 0, id: 1 } }).toArray()).map((c) => c.id));
  const cut = pending.findIndex((c) => c.id - 1 >= 1 && !have.has(c.id - 1) && nowMs - new Date(c.at).getTime() < holdGapMs);
  return cut === -1 ? pending : pending.slice(0, cut);
}

// Saves on a pending command what the agent is about to write for it, before it writes anything: a
// strategy command writes the state and several versions, with no transaction to hold them
// together, so a crash between them leaves the command pending with its plan, and the agent's next
// pass does the same writes again (applyCommands). → true when the command was still pending.
async function setCommandPlan(db, id, plan) {
  const r = await db.collection('commands').updateOne({ id, status: 'pending' }, { $set: { plan } });
  return r.matchedCount === 1;
}

// Finishes a pending command. Returns the finished command, or null if it was not pending.
async function finishCommand(db, id, { status, result = null }) {
  if (!FINAL.includes(status)) throw new Error(`finishCommand: status must be applied or rejected, got "${status}"`);
  return db.collection('commands').findOneAndUpdate(
    { id, status: 'pending' },
    { $set: { status, result, appliedAt: new Date() } },
    { returnDocument: 'after', projection: { _id: 0 } },
  );
}

// Adds fields to a finished command's result: what the agent did later on its account (the
// re-baseline after a resume). Returns the command, or null when there is no such command.
async function noteCommand(db, id, fields) {
  const $set = {};
  for (const [k, v] of Object.entries(fields)) $set[`result.${k}`] = v;
  return db.collection('commands').findOneAndUpdate({ id }, { $set }, { returnDocument: 'after', projection: { _id: 0 } });
}

// Newest first; `before` is an id: only commands with a smaller id. limit 1..200, default 50.
async function listCommands(db, { limit = 50, before = null } = {}) {
  const filter = before === null || before === undefined ? {} : { id: { $lt: Number(before) } };
  return db.collection('commands').find(filter, NO_ID).sort({ id: -1 }).limit(clampLimit(limit)).toArray();
}

module.exports = { insertCommand, pendingCommands, setCommandPlan, finishCommand, noteCommand, listCommands, COMMAND_TYPES };
