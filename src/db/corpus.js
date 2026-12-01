'use strict';

// The learner's history of other Montra tokens (spec 5.2, 12). Addresses and pool ids lowercase.
// - corpus_launches: one document per TokenLaunched, { _id: token, token, poolId, quote,
//   quoteIsCurrency0, block }, and two job documents with no poolId: SCAN_ID ({ cursor }: the
//   last block the launch scan has read) and OWN_ID ({ token, from, until, cursor }: the own
//   token's backfill of the blocks before the agent's first swap, spec 5.3).
// - corpus_tokens: the chosen tokens, { _id: token, token, poolId, hook, quote, quoteIsCurrency0,
//   quoteDecimals, tokenDecimals, launchBlock, reason: 'chosen' | 'listed', swaps24h, rank,
//   chosenAt, active, cursor }. A token dropped from the corpus stays, inactive, with its cursor.
// - corpus_swaps: their swaps (stage 1's swap documents plus poolId), written by ingestSwaps.
const SCAN_ID = 'scan';
const OWN_ID = 'own_backfill';
const IS_LAUNCH = { poolId: { $exists: true } };

const launchesOf = (db) => db.collection('corpus_launches');
const tokensOf = (db) => db.collection('corpus_tokens');

// Idempotent: a launch already stored is left as it is. Returns how many were new.
async function insertLaunches(db, launches) {
  if (!launches.length) return 0;
  const r = await launchesOf(db).bulkWrite(
    launches.map(({ _id, ...doc }) => ({ updateOne: { filter: { _id }, update: { $setOnInsert: doc }, upsert: true } })),
    { ordered: false },
  );
  return r.upsertedCount;
}

// The last block the launch scan has read, or null before the first scan.
async function launchScanCursor(db) {
  const doc = await launchesOf(db).findOne({ _id: SCAN_ID });
  return doc ? doc.cursor : null;
}

async function setLaunchScanCursor(db, cursor) {
  await launchesOf(db).updateOne({ _id: SCAN_ID }, { $set: { cursor } }, { upsert: true });
}

// Every launch, oldest first.
async function allLaunches(db) {
  return launchesOf(db).find(IS_LAUNCH).sort({ block: 1, _id: 1 }).toArray();
}

async function getLaunch(db, token) {
  return launchesOf(db).findOne({ _id: String(token).toLowerCase(), ...IS_LAUNCH });
}

// The corpus, in rank order.
async function activeCorpus(db) {
  return tokensOf(db).find({ active: true }).sort({ rank: 1 }).toArray();
}

// Makes `tokens` (documents without a cursor) the corpus: each is written active, a new one with
// cursor null and one chosen before keeping its cursor; every other active token is marked
// inactive, its swaps and cursor kept. Returns the corpus in rank order.
async function writeCorpus(db, tokens, chosenAt) {
  if (tokens.length) {
    await tokensOf(db).bulkWrite(tokens.map(({ _id, ...fields }) => ({
      updateOne: { filter: { _id }, update: { $set: { ...fields, chosenAt, active: true }, $setOnInsert: { cursor: null } }, upsert: true },
    })), { ordered: true });
  }
  await tokensOf(db).updateMany({ _id: { $nin: tokens.map((t) => t._id) }, active: true }, { $set: { active: false } });
  return activeCorpus(db);
}

// The last block whose swaps of this token are all in corpus_swaps.
async function setCorpusCursor(db, token, cursor) {
  await tokensOf(db).updateOne({ _id: token }, { $set: { cursor } });
}

async function ownBackfill(db) {
  return launchesOf(db).findOne({ _id: OWN_ID });
}

// `$set` of the fields given; creates the job document on its first call.
async function setOwnBackfill(db, fields) {
  return launchesOf(db).findOneAndUpdate({ _id: OWN_ID }, { $set: fields }, { upsert: true, returnDocument: 'after' });
}

// Corpus swaps whose block time is before beforeSec. Returns how many were deleted.
async function deleteCorpusSwapsBefore(db, beforeSec) {
  const r = await db.collection('corpus_swaps').deleteMany({ blockTime: { $lt: beforeSec } });
  return r.deletedCount;
}

module.exports = {
  insertLaunches, launchScanCursor, setLaunchScanCursor, allLaunches, getLaunch, activeCorpus, writeCorpus, setCorpusCursor,
  ownBackfill, setOwnBackfill, deleteCorpusSwapsBefore, SCAN_ID, OWN_ID,
};
