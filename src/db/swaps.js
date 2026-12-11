'use strict';
const { addressSet } = require('../market/outside');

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

// The newest stored swap at or before a block (by block, then log index), or null.
async function lastSwapUpTo(db, blockNumber) {
  return db.collection('swaps').find({ blockNumber: { $lte: blockNumber } }, NO_ID).sort({ blockNumber: -1, logIndex: -1 }).limit(1).next();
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

// The swaps after one block time and up to another (unix seconds; one at `afterSec` is not after
// it), oldest first, with only what counting outside trades reads (src/market/outside.js): its
// transaction too, as one transaction is one trade however many swaps it made.
async function swapsBetween(db, afterSec, untilSec) {
  return db.collection('swaps').find(
    { blockTime: { $gt: afterSec, $lte: untilSec } },
    { projection: { _id: 0, txHash: 1, blockNumber: 1, logIndex: 1, blockTime: 1, trader: 1, side: 1, quote: 1, ours: 1 } },
  ).sort({ blockNumber: 1, logIndex: 1 }).toArray();
}

// The block time (unix seconds) of the newest stored swap of `side` whose trader is `trader` (as
// ingest stores it: tx.from, lowercased), or null when there is none: the trading wallet's own last
// buy or sell on the chain, whether or not a trade of it was ever written.
async function lastSwapTimeOf(db, { trader, side }) {
  const row = await db.collection('swaps').findOne(
    { trader: String(trader).toLowerCase(), side },
    { projection: { _id: 0, blockTime: 1 }, sort: { blockTime: -1 } },
  );
  return row ? row.blockTime : null;
}

// The pool's quote volume, and ours, since a block time (unix seconds). The `excluded` wallets (the
// owner's, EXCLUDED_WALLETS) are left out, whatever the case of the address, so the owner's own
// trading never raises the share of the pool the agent may trade (volume_share). A list that is not
// one gives NaN: an unknown volume, which blocks.
async function poolVolumeSince(db, sinceBlockTime, { excluded = [] } = {}) {
  const ex = addressSet(excluded);
  if (!ex) return { poolVolQuote: NaN, ourVolQuote: NaN };
  const match = { blockTime: { $gte: sinceBlockTime } };
  if (ex.size) match.$expr = { $not: [{ $in: [{ $toLower: '$trader' }, [...ex]] }] };
  const [row] = await db.collection('swaps').aggregate([
    { $match: match },
    { $group: { _id: null, pool: { $sum: '$quote' }, ours: { $sum: { $cond: ['$ours', '$quote', 0] } } } },
  ]).toArray();
  return { poolVolQuote: row ? row.pool : 0, ourVolQuote: row ? row.ours : 0 };
}

// Module A (Module A plan, Task 7): the swaps with fromSec <= block time < untilSec, in chain order,
// with what its measurements read, the price after each one too.
async function swapFlowsBetween(db, fromSec, untilSec) {
  return db.collection('swaps').find(
    { blockTime: { $gte: fromSec, $lt: untilSec } },
    { projection: { _id: 0, txHash: 1, blockNumber: 1, logIndex: 1, blockTime: 1, trader: 1, side: 1, quote: 1, ours: 1, priceAfter: 1 } },
  ).sort({ blockNumber: 1, logIndex: 1 }).toArray();
}

// The pool's price before second `sec`: the priceAfter of the last stored swap before it (the latest
// block time, then the last in chain order within it), or null. Two reads on the blockTime index.
async function priceBefore(db, sec) {
  const at = await db.collection('swaps').find({ blockTime: { $lt: sec } }, { projection: { _id: 0, blockTime: 1 } }).sort({ blockTime: -1 }).limit(1).next();
  if (!at) return null;
  const last = await db.collection('swaps').find({ blockTime: at.blockTime }, NO_ID).sort({ blockNumber: -1, logIndex: -1 }).limit(1).next();
  return last && typeof last.priceAfter === 'number' && Number.isFinite(last.priceAfter) && last.priceAfter > 0 ? last.priceAfter : null;
}

// The block time of the oldest stored swap, or null.
async function firstSwapTime(db) {
  const first = await db.collection('swaps').find({}, { projection: { _id: 0, blockTime: 1 } }).sort({ blockTime: 1 }).limit(1).next();
  return first ? first.blockTime : null;
}

module.exports = {
  insertSwaps, fillSwapLiquidity, swapsSince, lastSwapUpTo, swapsBetween, swapsPage, lastSwapTimeOf, poolVolumeSince, swapFlowsBetween, priceBefore, firstSwapTime,
};
