'use strict';
const { nextSeq } = require('./counters');

const pageSize = (limit) => Math.min(Math.max(1, Math.floor(Number(limit)) || 50), 200);

// MongoDB cannot store bigint: amounts go in as decimal strings. Dates and other objects stay.
function plain(v) {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = plain(x);
    return out;
  }
  return v;
}

// A `before` cursor: null/undefined mean none; else a whole number from 1 (a string of 1-15 digits
// or a safe integer), which `Number('')` = 0 and 1.5 are not.
function cursorOf(before, what) {
  if (before === null || before === undefined) return null;
  const n = Number(before);
  if (!Number.isSafeInteger(n) || n < 1 || (typeof before === 'string' && !/^\d{1,15}$/.test(before))) throw new Error(`before: not a ${what} cursor`);
  return n;
}

// A page lists the paper and live rows; shadow rows (stage 2 spec 4.2) only when `mode` asks for
// them, so nothing that pages without a mode (the API, Claude's input) ever shows or counts the shadow.
function pageFilter({ mode, before }, what) {
  const filter = { mode: mode || { $ne: 'shadow' } };
  const cursor = cursorOf(before, what);
  if (cursor !== null) filter.id = { $lt: cursor };
  return filter;
}

async function insertDecision(db, decision) {
  const saved = { ...plain(decision), id: await nextSeq(db, 'decisions') };
  await db.collection('decisions').insertOne(saved);
  return saved;
}

async function updateDecision(db, id, patch) {
  await db.collection('decisions').updateOne({ id }, { $set: plain(patch) });
  return db.collection('decisions').findOne({ id });
}

async function decisionsPage(db, { mode = null, limit = 50, before = null } = {}) {
  return db.collection('decisions').find(pageFilter({ mode, before }, 'decision')).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

module.exports = { insertDecision, updateDecision, decisionsPage, plain, pageFilter, pageSize, cursorOf };
