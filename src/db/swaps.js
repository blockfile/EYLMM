'use strict';

// The pool's swaps, one document per PoolManager Swap log, unique on { txHash, logIndex }.
const NO_ID = { projection: { _id: 0 } };
const clampLimit = (n) => Math.min(200, Math.max(1, Number.isInteger(n) ? n : 50));

// Idempotent: a swap already stored is left as it is. Returns how many were new.
async function insertSwaps(db, swaps) {
  if (!swaps.length) return 0;
  const r = await db.collection('swaps').bulkWrite(
    swaps.map((s) => ({ updateOne: { filter: { txHash: s.txHash, logIndex: s.logIndex }, update: { $setOnInsert: { ...s } }, upsert: true } })),
    { ordered: false },
  );
  return r.upsertedCount;
}

// Swaps at or after a block time (unix seconds), oldest first.
async function swapsSince(db, sinceBlockTime) {
  return db.collection('swaps').find({ blockTime: { $gte: sinceBlockTime } }, NO_ID).sort({ blockNumber: 1, logIndex: 1 }).toArray();
}

// `before` is '<blockNumber>:<logIndex>' of the last swap already shown.
function parseBefore(before) {
  const m = /^(\d+):(\d+)$/.exec(String(before));
  if (!m) throw new Error(`swapsPage: before must be <blockNumber>:<logIndex>, got "${before}"`);
  return { blockNumber: Number(m[1]), logIndex: Number(m[2]) };
}

// Newest first. limit 1..200, default 50.
async function swapsPage(db, { limit = 50, before = null } = {}) {
  let filter = {};
  if (before !== null && before !== undefined && before !== '') {
    const b = parseBefore(before);
    filter = { $or: [{ blockNumber: { $lt: b.blockNumber } }, { blockNumber: b.blockNumber, logIndex: { $lt: b.logIndex } }] };
  }
  return db.collection('swaps').find(filter, NO_ID).sort({ blockNumber: -1, logIndex: -1 }).limit(clampLimit(limit)).toArray();
}

// The pool's quote volume, and ours, since a block time (unix seconds).
async function poolVolumeSince(db, sinceBlockTime) {
  const [row] = await db.collection('swaps').aggregate([
    { $match: { blockTime: { $gte: sinceBlockTime } } },
    { $group: { _id: null, pool: { $sum: '$quote' }, ours: { $sum: { $cond: ['$ours', '$quote', 0] } } } },
  ]).toArray();
  return { poolVolQuote: row ? row.pool : 0, ourVolQuote: row ? row.ours : 0 };
}

module.exports = { insertSwaps, swapsSince, swapsPage, poolVolumeSince };
