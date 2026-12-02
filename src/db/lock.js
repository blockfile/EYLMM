'use strict';

// The single-process leases (spec 1): `locks` holds { _id: <id>, owner, expiresAt }, one document
// per kind of process: 'agent' (the default) and, from stage 2, 'learner'. A lease of one id never
// touches another's. `nowMs` is injectable for tests; the processes pass their own now().
const LOCK_ID = 'agent';

// True when the lock was absent, expired, or already ours (then renewed); false while another
// live owner holds it. One atomic upsert: when the filter matches nothing because another owner
// holds a live lease, the insert collides on _id (11000) and we answer false.
async function acquireLock(db, owner, leaseMs = 60_000, { nowMs = Date.now(), id = LOCK_ID } = {}) {
  try {
    await db.collection('locks').findOneAndUpdate(
      { _id: id, $or: [{ owner }, { expiresAt: { $lt: new Date(nowMs) } }] },
      { $set: { owner, expiresAt: new Date(nowMs + leaseMs) } },
      { upsert: true },
    );
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

// Extends our lease. False when another owner has taken it: the process must stop at once. An expired
// lease is still renewed by its owner until another process takes it; the agent stops on its own once a
// renewal fails.
async function renewLock(db, owner, leaseMs = 60_000, { nowMs = Date.now(), id = LOCK_ID } = {}) {
  const r = await db.collection('locks').updateOne({ _id: id, owner }, { $set: { expiresAt: new Date(nowMs + leaseMs) } });
  return r.matchedCount === 1;
}

// Deletes the lock only if `owner` holds it.
async function releaseLock(db, owner, { id = LOCK_ID } = {}) {
  await db.collection('locks').deleteOne({ _id: id, owner });
}

module.exports = { acquireLock, renewLock, releaseLock, LOCK_ID };
