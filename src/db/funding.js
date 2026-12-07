'use strict';

// Funding cycles (spec 6.2): { id, mode, at, status, claimedRaw, toTradingRaw, toOwnerRaw, steps, error },
// and in splitter mode collectRaw: what the collect was built to take, recorded before it is sent.
// In recipient mode ownerIsFee, recorded with the split: OWNER_ADDRESS was the fee wallet, so the
// owner's share had no transfer to make and stayed there, his.
// status: 'running' while a cycle is under way (or a send of it may still land), then 'done',
// 'empty' (nothing came in) or 'failed'.
const NO_ID = { projection: { _id: 0 } };
const pageSize = (limit) => Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50));

async function insertFunding(db, { id, mode, at = new Date() }) {
  const doc = { id, mode, at, status: 'running', claimedRaw: null, toTradingRaw: null, toOwnerRaw: null, steps: [], error: null };
  await db.collection('funding').insertOne({ ...doc });
  return doc;
}

// Returns the updated document.
async function updateFunding(db, id, patch) {
  return db.collection('funding').findOneAndUpdate({ id }, { $set: patch }, { returnDocument: 'after', ...NO_ID });
}

// Newest first; `before` is an id: only cycles with a smaller id.
async function fundingPage(db, { limit = 50, before = null } = {}) {
  const filter = before === null || before === undefined ? {} : { id: { $lt: Number(before) } };
  return db.collection('funding').find(filter, NO_ID).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

// Cycles still 'running', oldest first: recover() settles their sends and abandons them.
async function runningFunding(db) {
  return db.collection('funding').find({ status: 'running' }, NO_ID).sort({ id: 1 }).toArray();
}

module.exports = { insertFunding, updateFunding, fundingPage, runningFunding };
