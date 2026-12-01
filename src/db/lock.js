'use strict';

// The single-agent lease (spec 1): `locks` holds { _id: 'agent', owner, expiresAt }.
// `nowMs` is injectable for tests; the agent passes its own now().
const LOCK_ID = 'agent';

// True when the lock was absent, expired, or already ours (then renewed); false while another
// live owner holds it. One atomic upsert: when the filter matches nothing because another owner
// holds a live lease, the insert collides on _id (11000) and we answer false.
async function acquireLock(db, owner, leaseMs = 60_000, { nowMs = Date.now() } = {}) {
  try {
    await db.collection('locks').findOneAndUpdate(
      { _id: LOCK_ID, $or: [{ owner }, { expiresAt: { $lt: new Date(nowMs) } }] },
      { $set: { owner, expiresAt: new Date(nowMs + leaseMs) } },
      { upsert: true },
    );
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

// Extends our lease. False when another owner has taken it: the agent must stop at once.
async function renewLock(db, owner, leaseMs = 60_000, { nowMs = Date.now() } = {}) {
  const r = await db.collection('locks').updateOne({ _id: LOCK_ID, owner }, { $set: { expiresAt: new Date(nowMs + leaseMs) } });
  return r.matchedCount === 1;
}

// Deletes the lock only if `owner` holds it.
async function releaseLock(db, owner) {
  await db.collection('locks').deleteOne({ _id: LOCK_ID, owner });
}

module.exports = { acquireLock, renewLock, releaseLock, LOCK_ID };
