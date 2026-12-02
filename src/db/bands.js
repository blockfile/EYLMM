'use strict';
const { canMoveBand, BAND_STATUSES, POST_STATUSES, COUNTED, IN_POOL } = require('../bands/state');
const { pageSize } = require('./decisions');

// The band collections (stage 3 spec §A11): `bands` (one per band), `band_posts` (one per band
// transaction), `band_fills` (net conversions per band per tick) and `band_moves` (internal moves).
// The agent is their only writer. Kept forever.
const NO_ID = { projection: { _id: 0 } };
const bands = (db) => db.collection('bands');
const posts = (db) => db.collection('band_posts');
const MODES = ['paper', 'live'];

// A status or mode outside its set would be invisible to the reads that count bands (the guard, the
// capital checks), so every write names only known ones.
function check(what, list, value) {
  if (!list.includes(value)) throw new Error(`unknown ${what}: ${value}`);
}

async function insertBands(db, docs) {
  for (const d of docs) { check('band status', BAND_STATUSES, d.status); check('mode', MODES, d.mode); }
  if (docs.length) await bands(db).insertMany(docs.map((d) => ({ ...d })));
}
const getBand = (db, id) => bands(db).findOne({ id }, NO_ID);
const bandsOfMode = (db, mode, statuses) => bands(db).find({ mode, status: { $in: [...statuses] } }, NO_ID).sort({ id: 1 }).toArray();
const countedBands = (db, { modes }) => bands(db).find({ mode: { $in: [...modes] }, status: { $in: [...COUNTED] } }, NO_ID).sort({ id: 1 }).toArray();
const bandsByIds = (db, ids) => bands(db).find({ id: { $in: [...ids] } }, NO_ID).sort({ id: 1 }).toArray();

// A status change, only from one of `from`, only along a move canMoveBand allows, with `set` beside
// it. → true when it was written.
async function setBandStatus(db, id, { from, to, set = {} }) {
  check('band status', BAND_STATUSES, to);
  for (const f of from) check('band status', BAND_STATUSES, f);
  for (const f of from) if (!canMoveBand(f, to)) throw new Error(`setBandStatus: band #${id} cannot move from ${f} to ${to}`);
  const r = await bands(db).updateOne({ id, status: { $in: [...from] } }, { $set: { ...set, status: to } });
  return r.modifiedCount === 1;
}
// Fields beside the status: the mark mirrored from the paper row, convertedAt.
async function updateBand(db, id, set) {
  await bands(db).updateOne({ id }, { $set: set });
}

// The bands of `mode` live at a chain time (paper detection, spec §A5.8): liveAt ≤ t < removedAt.
function bandsLiveAt(db, { mode, atSec }) {
  const at = new Date(atSec * 1000);
  return bands(db).find({ mode, liveAt: { $ne: null, $lte: at }, $or: [{ removedAt: null }, { removedAt: { $gt: at } }] }, NO_ID).sort({ id: 1 }).toArray();
}
// Live-mode bands in the pool that contain `tick` (own active liquidity; none in Part A).
function liveBandsAtTick(db, tick) {
  return bands(db).find({ mode: 'live', status: { $in: [...IN_POOL] }, tickLower: { $lte: tick }, tickUpper: { $gt: tick } }, NO_ID).sort({ id: 1 }).toArray();
}

async function insertPost(db, post) {
  check('post status', POST_STATUSES, post.status);
  check('mode', MODES, post.mode);
  await posts(db).insertOne({ ...post });
}
const getPost = (db, id) => posts(db).findOne({ id }, NO_ID);
const pendingPost = (db, mode) => posts(db).findOne({ mode, status: 'pending' }, NO_ID);
// A post's resolution, only from one of `from`. → true when it was written.
async function setPostStatus(db, id, { from = ['pending'], set }) {
  for (const f of from) check('post status', POST_STATUSES, f);
  if (set && set.status !== undefined) check('post status', POST_STATUSES, set.status);
  const r = await posts(db).updateOne({ id, status: { $in: [...from] } }, { $set: set });
  return r.modifiedCount === 1;
}
// Newest first; `before` is the id of the last post already shown. A mode is required, or modes: 'all'.
async function postsPage(db, { mode = null, modes = null, limit = 50, before = null } = {}) {
  const filter = {};
  if (mode) check('mode', MODES, mode);
  else if (modes !== 'all') throw new Error("postsPage needs a mode or modes: 'all'");
  if (mode) filter.mode = mode;
  if (before !== null && before !== undefined) {
    if (!Number.isInteger(before) || before < 1) throw new Error(`postsPage: before must be a positive integer id, got ${before}`);
    filter.id = { $lt: before };
  }
  return posts(db).find(filter, NO_ID).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

async function insertBandFills(db, fills) {
  if (fills.length) await db.collection('band_fills').insertMany(fills.map((f) => ({ ...f })));
}
async function insertMove(db, move) {
  await db.collection('band_moves').insertOne({ ...move });
}

module.exports = {
  insertBands, getBand, bandsOfMode, countedBands, bandsByIds, setBandStatus, updateBand, bandsLiveAt, liveBandsAtTick,
  insertPost, getPost, pendingPost, setPostStatus, postsPage, insertBandFills, insertMove,
};
