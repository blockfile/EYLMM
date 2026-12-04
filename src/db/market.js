'use strict';
const { ObjectId } = require('mongodb');

const pageSize = (limit) => Math.min(Math.max(1, Math.floor(Number(limit)) || 50), 200);

async function insertSnapshot(db, snapshot) {
  const doc = { ...snapshot };
  const r = await db.collection('snapshots').insertOne(doc);
  return { ...doc, _id: r.insertedId };
}

function latestSnapshot(db) {
  return db.collection('snapshots').findOne({}, { sort: { at: -1, _id: -1 } });
}

// The newest snapshot that holds a depth probe: { at, depth, probeQuote } (probeQuote is stored with
// SIZE_TO_DEPTH on only, so an older one may lack it), or null. Depth sizing reads it at a restart.
function latestProbe(db) {
  return db.collection('snapshots').findOne({ depth: { $ne: null } }, { sort: { at: -1, _id: -1 }, projection: { _id: 0, at: 1, depth: 1, probeQuote: 1 } });
}

function snapshotsSince(db, sinceDate, { projection } = {}) {
  return db.collection('snapshots')
    .find({ at: { $gte: sinceDate } }, projection ? { projection } : {})
    .sort({ at: 1, _id: 1 })
    .toArray();
}

// One upsert per anomaly: $setOnInsert never touches a stored key, so a repeat is a no-op.
async function insertAnomalies(db, list) {
  const inserted = [];
  for (const a of list) {
    const { key, ...rest } = a;
    try {
      const r = await db.collection('anomalies').updateOne({ key }, { $setOnInsert: rest }, { upsert: true });
      if (r.upsertedCount === 1) inserted.push({ ...a, _id: r.upsertedId });
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
  }
  return inserted;
}

function liveAnomalies(db, nowDate) {
  return db.collection('anomalies').find({ expiresAt: { $gt: nowDate } }).sort({ at: -1, _id: -1 }).toArray();
}

function anomaliesPage(db, { limit = 50, before = null } = {}) {
  if (before !== null && before !== undefined && !ObjectId.isValid(before)) {
    return Promise.reject(new Error('before: not an anomaly id'));
  }
  const filter = before ? { _id: { $lt: new ObjectId(before) } } : {};
  return db.collection('anomalies').find(filter).sort({ _id: -1 }).limit(pageSize(limit)).toArray();
}

module.exports = { insertSnapshot, latestSnapshot, latestProbe, snapshotsSince, insertAnomalies, liveAnomalies, anomaliesPage };
