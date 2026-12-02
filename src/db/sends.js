'use strict';

// The send ledger, moontra's src/db/repository.js send functions with `db` injected. One row per
// { cycle_id, leg, step }: cycle_id is `trade:<decisionId>` or `funding:<fundingId>`. runStep
// (src/send/steps.js) is the only writer. `at` is a Date (ELYMM keeps times as Dates).
const NO_ID = { projection: { _id: 0 } };

// The key of a trade's send: a live trade's approval and swap are steps of its decision's swap leg
// (src/exec/live.js). The agent and the server (a settle's check) read a trade's swap row by it.
const tradeSendKey = (decisionId, step) => ({ cycleId: `trade:${decisionId}`, leg: 'swap', step });

function createSendsRepo(db) {
  const sends = () => db.collection('sends');

  // Upserts the row. `raw` (the signed bytes) is written only when given, so a later 'mined'
  // write keeps the bytes a resume needs; `error` and `note` likewise.
  async function recordSend({ cycleId, leg, step, status, raw, hash, nonce, dryRun, from, error, note }) {
    const $set = {
      status,
      hash: hash ?? null,
      nonce: nonce ?? null,
      from: from ? String(from).toLowerCase() : null,
      dry_run: dryRun ? 1 : 0,
      at: new Date(),
    };
    if (raw !== undefined && raw !== null) $set.raw = raw;
    if (error !== undefined && error !== null) $set.error = error;
    if (note !== undefined && note !== null) $set.note = note;
    await sends().updateOne({ cycle_id: cycleId, leg, step }, { $set }, { upsert: true });
  }

  const findSend = ({ cycleId, leg, step }) => sends().findOne({ cycle_id: cycleId, leg, step }, NO_ID);

  // Every row of one cycle's leg (all its steps).
  const getSends = ({ cycleId, leg }) => sends().find({ cycle_id: cycleId, leg }, NO_ID).toArray();

  // The first phase of a drop: { at, count, hash } marks held bytes whose nonce looks used while no
  // node knows them; null clears it. The status is left alone.
  async function markDropSuspect({ cycleId, leg, step }, suspect) {
    const update = suspect ? { $set: { drop_suspect: suspect } } : { $unset: { drop_suspect: '' } };
    await sends().updateOne({ cycle_id: cycleId, leg, step }, update);
  }

  // A held send the node returns in a block while it returns no receipt for it (final review M2):
  // { blockNumber, count, at, reported? }. Such bytes can never be dropped or replaced; `count` says
  // how many settles have seen this so far. null clears it. The status is left alone.
  async function markIncluded({ cycleId, leg, step }, included) {
    const update = included ? { $set: { included } } : { $unset: { included: '' } };
    await sends().updateOne({ cycle_id: cycleId, leg, step }, update);
  }

  // Live sends signed or sent but never settled, oldest first. A dropped or refused row moved
  // nothing and is not listed; a dry-run row never is.
  const getUnsettledSends = () => sends()
    .find({ status: { $in: ['signed', 'sent'] }, dry_run: 0, raw: { $exists: true, $ne: null } }, NO_ID)
    .sort({ at: 1, _id: 1 })
    .toArray();

  // Unsettled sends whose cycle is not running any more (`runningCycleIds`: array or Set).
  async function getOrphanedSends(runningCycleIds = []) {
    const running = new Set(runningCycleIds);
    return (await getUnsettledSends()).filter((s) => !running.has(s.cycle_id));
  }

  return { recordSend, findSend, getSends, markDropSuspect, markIncluded, getUnsettledSends, getOrphanedSends };
}

module.exports = { createSendsRepo, tradeSendKey };
