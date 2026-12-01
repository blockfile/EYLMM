'use strict';
const { nextSeq } = require('./counters');

// Operator commands (spec 1, 8): the server inserts them; the agent applies each on its next tick
// and finishes it applied or rejected.
const COMMAND_TYPES = ['pause', 'resume', 'kill', 'live', 'limits', 'intel_run', 'funding_run'];
const FINAL = ['applied', 'rejected'];
const NO_ID = { projection: { _id: 0 } };
const clampLimit = (n) => Math.min(200, Math.max(1, Number.isInteger(n) ? n : 50));

async function insertCommand(db, { type, body = {}, by }) {
  if (!COMMAND_TYPES.includes(type)) throw new Error(`insertCommand: unknown command type "${type}"`);
  const command = { id: await nextSeq(db, 'commands'), type, body: body ?? {}, by: by ?? null, at: new Date(), status: 'pending', result: null, appliedAt: null };
  await db.collection('commands').insertOne({ ...command });
  return command;
}

// Pending commands, oldest first: the agent applies them in the order they were made.
const pendingCommands = (db) => db.collection('commands').find({ status: 'pending' }, NO_ID).sort({ id: 1 }).toArray();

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

module.exports = { insertCommand, pendingCommands, finishCommand, noteCommand, listCommands, COMMAND_TYPES };
