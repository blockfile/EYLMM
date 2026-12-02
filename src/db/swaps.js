'use strict';
const { OURS_BY } = require('../market/metrics');

// The pool's swaps, one document per PoolManager Swap log, unique on { txHash, logIndex }.
const NO_ID = { projection: { _id: 0 } };
const clampLimit = (n) => Math.min(200, Math.max(1, Number.isInteger(n) ? n : 50));

// Idempotent: a swap already stored is left as it is. Returns how many were new. `collection` is
// 'swaps' (the own token) or 'corpus_swaps' (other tokens, whose rows carry a poolId: one row per
// pool, transaction and log index).
async function insertSwaps(db, swaps, { collection = 'swaps' } = {}) {
  if (!swaps.length) return 0;
  const r = await db.collection(collection).bulkWrite(
    swaps.map((s) => {
      const filter = { txHash: s.txHash, logIndex: s.logIndex };
      if (s.poolId !== undefined) filter.poolId = s.poolId;
      return { updateOne: { filter, update: { $setOnInsert: { ...s } }, upsert: true } };
    }),
    { ordered: false },
  );
  return r.upsertedCount;
}

// Fills `liquidity`, `sqrtPriceX96` (decimal strings), `tick` and, when a row carries it,
// `lpFeePips` (the Swap event's fee in pips, 0 to 999,999: v4 refuses 1,000,000) on rows stored
// without a liquidity or without an LP fee (stage 1 rows). A row that has both is left alone, a row
// that has a liquidity only gets the same values back from the same log, and a row that does not
// exist is not created. A row names its pool when it has one (the corpus's rows, one per pool).
// Returns how many rows changed.
async function fillSwapLiquidity(db, rows, { collection = 'swaps' } = {}) {
  for (const r of rows) {
    if (typeof r.liquidity !== 'string' || !/^\d+$/.test(r.liquidity)) throw new Error('fillSwapLiquidity: liquidity must be a decimal string');
    if (typeof r.sqrtPriceX96 !== 'string' || !/^\d+$/.test(r.sqrtPriceX96)) throw new Error('fillSwapLiquidity: sqrtPriceX96 must be a decimal string');
    if (!Number.isInteger(r.tick)) throw new Error('fillSwapLiquidity: tick must be an integer');
    if (r.lpFeePips !== undefined && !(Number.isInteger(r.lpFeePips) && r.lpFeePips >= 0 && r.lpFeePips < 1_000_000)) {
      throw new Error(`fillSwapLiquidity: lpFeePips must be a whole number from 0 to 999999, got ${r.lpFeePips}`);
    }
  }
  if (!rows.length) return 0;
  const res = await db.collection(collection).bulkWrite(
    rows.map((r) => ({
      updateOne: {
        filter: {
          txHash: r.txHash, logIndex: r.logIndex, ...(r.poolId === undefined ? {} : { poolId: r.poolId }),
          $or: [{ liquidity: { $exists: false } }, { lpFeePips: { $exists: false } }],
        },
        update: { $set: { liquidity: r.liquidity, tick: r.tick, sqrtPriceX96: r.sqrtPriceX96, ...(r.lpFeePips === undefined ? {} : { lpFeePips: r.lpFeePips }) } },
      },
    })),
    { ordered: false },
  );
  return res.modifiedCount;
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

// The pool's quote volume, and ours, since a block time (unix seconds). Ours is the trading address's
// own swaps only, not an OURS_ADDRESS mark (Plan ruling 18; src/market/metrics.js ownTrade).
async function poolVolumeSince(db, sinceBlockTime) {
  const own = { $and: [{ $eq: ['$ours', true] }, { $ne: ['$oursBy', OURS_BY.oursAddress] }] };
  const [row] = await db.collection('swaps').aggregate([
    { $match: { blockTime: { $gte: sinceBlockTime } } },
    { $group: { _id: null, pool: { $sum: '$quote' }, ours: { $sum: { $cond: [own, '$quote', 0] } } } },
  ]).toArray();
  return { poolVolQuote: row ? row.pool : 0, ourVolQuote: row ? row.ours : 0 };
}

// The swaps after a position `pos` ({ blockNumber, logIndex }) up to `toBlock`, oldest first: the
// band book's fee cursor walks them (stage 3 spec §A7.4).
function swapsAfter(db, pos, toBlock) {
  if (!pos || !Number.isInteger(pos.blockNumber) || !Number.isInteger(pos.logIndex)) throw new Error('swapsAfter: position needs integer blockNumber and logIndex');
  return db.collection('swaps').find({
    $or: [{ blockNumber: { $gt: pos.blockNumber, $lte: toBlock } }, { blockNumber: pos.blockNumber, $expr: { $lte: ['$blockNumber', toBlock] }, logIndex: { $gt: pos.logIndex } }],
  }, NO_ID).sort({ blockNumber: 1, logIndex: 1 }).toArray();
}

// The last swap at or before a position, or null: a swap's predecessor, and a landing price.
function swapAtOrBefore(db, pos) {
  return db.collection('swaps').find({
    $or: [{ blockNumber: { $lt: pos.blockNumber } }, { blockNumber: pos.blockNumber, logIndex: { $lte: pos.logIndex } }],
  }, NO_ID).sort({ blockNumber: -1, logIndex: -1 }).limit(1).next();
}

module.exports = { swapsAfter, swapAtOrBefore, insertSwaps, fillSwapLiquidity, swapsSince, swapsPage, poolVolumeSince };
