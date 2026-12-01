'use strict';
const { nextSeq } = require('./counters');

const pageSize = (limit) => Math.min(Math.max(1, Math.floor(Number(limit)) || 50), 200);

async function insertIntel(db, doc) {
  const saved = { ...doc, id: await nextSeq(db, 'intel') };
  await db.collection('intel').insertOne(saved);
  return saved;
}

function latestIntel(db) {
  return db.collection('intel').findOne({}, { sort: { id: -1 } });
}

function intelPage(db, { limit = 50, before = null } = {}) {
  if (before !== null && before !== undefined && !Number.isInteger(Number(before))) {
    return Promise.reject(new Error('before: not an intel id'));
  }
  const filter = before !== null && before !== undefined ? { id: { $lt: Number(before) } } : {};
  return db.collection('intel').find(filter).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

// The public view of one read: what /api/intel and the intel SSE event show.
function intelView(doc) {
  const p = doc.parsed || {};
  return {
    id: doc.id,
    at: doc.at,
    model: doc.model,
    trigger: doc.trigger,
    state: p.state ?? null,
    confidence: p.confidence ?? null,
    reasons: p.reasons ?? [],
    risk_flags: p.risk_flags ?? [],
    suggest: p.suggest ?? null,
    error: doc.error ?? null,
    costUsd: doc.costUsd ?? 0,
    latencyMs: doc.latencyMs ?? null,
  };
}

module.exports = { insertIntel, latestIntel, intelPage, intelView };
