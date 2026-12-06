'use strict';
const { nextSeq } = require('./counters');
const { plain, pageFilter, pageSize } = require('./decisions');
const { big, toNum, priceMoveBps } = require('../market/price');


async function insertTrade(db, trade) {
  const saved = { ...plain(trade), id: await nextSeq(db, 'trades') };
  await db.collection('trades').insertOne(saved);
  return saved;
}

// At most one trade per decision. liveSwap answers a swap that is already mined with its fill
// again, so a second insert for a decisionId adds no row: a stored pending trade takes the new
// fields, a settled one stays as it is. → { trade, changed }; `changed` is false when nothing was
// written, and the caller then books nothing. The unique index on decisionId backs the check: an
// insert it rejects (another writer got there first) falls through to the stored row.
async function insertTradeOnce(db, trade) {
  if (trade.decisionId === null || trade.decisionId === undefined) return { trade: await insertTrade(db, trade), changed: true };
  const col = db.collection('trades');
  let prior = await col.findOne({ decisionId: trade.decisionId });
  if (!prior) {
    try {
      return { trade: await insertTrade(db, trade), changed: true };
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
      prior = await col.findOne({ decisionId: trade.decisionId });
      if (!prior) throw err; // a duplicate on another key: not ours to resolve
    }
  }
  const { id, _id, ...fields } = plain(trade);
  const updated = prior.status === 'pending'
    ? await col.findOneAndUpdate({ id: prior.id, status: 'pending' }, { $set: fields }, { returnDocument: 'after' })
    : null;
  return updated ? { trade: updated, changed: true } : { trade: await col.findOne({ id: prior.id }), changed: false };
}

// One trade by its id, or null.
function getTrade(db, id) {
  return db.collection('trades').findOne({ id }, { projection: { _id: 0 } });
}

// Whether a trade of this mode is still pending (sent, its fill not yet booked).
async function hasPendingTrade(db, mode) {
  return Boolean(await db.collection('trades').findOne({ mode, status: 'pending' }, { projection: { _id: 1 } }));
}

// Trades of this mode moved out of pending (by resolvePendingTrades or a settle) and written with
// their final fields and `booked: false`, but not yet booked onto the portfolio row: a crash or a
// booking that threw came between. Oldest first. Only such a trade has `booked: false`.
function unbookedTrades(db, mode) {
  return db.collection('trades').find({ mode, booked: false }, { projection: { _id: 0 } }).sort({ id: 1 }).toArray();
}

// The trade is booked onto its row: written once, only from `booked: false`.
async function markBooked(db, id) {
  await db.collection('trades').updateOne({ id, booked: false }, { $set: { booked: true } });
}

// Whether a trade of this mode is written but not yet booked onto its row (unbookedTrades).
async function hasUnbookedTrade(db, mode) {
  return Boolean(await db.collection('trades').findOne({ mode, booked: false }, { projection: { _id: 1 } }));
}

async function tradesPage(db, { mode = null, limit = 50, before = null } = {}) {
  return db.collection('trades').find(pageFilter({ mode, before }, 'trade')).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

// A block time that is a time: seconds, finite and over 0 (a node's 0 is 1970: no time), as live.js
// knownTime reads it; and the same as a range MongoDB can query (no null, NaN, ±Infinity, text or
// Date, and nothing at or under 0).
const known = (sec) => Number.isFinite(sec) && sec > 0;
const TIMED = { $gt: 0, $lt: Infinity };
// A block time that is not one, as clauses the { mode, blockTime } index bounds (a $nor of TIMED
// would read every trade of the mode on each tick): null or missing, 0 or less, the doubles that
// are not finite, and the other kinds a document could hold instead (booleans, text, dates, objects).
const UNTIMED = [
  { blockTime: { $in: [null, NaN, Infinity, -Infinity, true, false] } },
  { blockTime: { $lte: 0 } },
  { blockTime: { $gte: '' } },
  { blockTime: { $gte: new Date(-8.64e15) } },
  { blockTime: { $gte: {} } },
];

// The inputs of the integrity checks, on the chain's clock (blockTimeNow). A pending trade may
// land at any moment, so it counts as landing now. A reverted trade moved nothing: it counts only
// as an attempt (tradesLastHour, lastTradeAt).
// Only trades of `mode` count, so the paper and live checks never see a shadow trade (stage 2 spec
// 4.2); the shadow passes its `versionId` as well, and counts only that version's trades.
// A filled or reverted trade whose blockTime is not a time (not a finite number over 0: one an
// operator settle booked before it always gave one a time, final review item 1; a refused or
// dropped swap; a legacy 0) counts by its own `at`, and as landing now when that is not a time
// either: unknown means now, as for a pending trade. It would otherwise drop out of every window
// (no range matches null, and 0 is 1970) and of the last-side lookups (null sorts last).
// With `impactSide` ('buy' or 'sell': support mode's frontrun_guard) the answer also has
// sideMove60mBps: the summed price move (priceMoveBps of each impact, at least 0) of that side's trades in the last hour,
// pending ones counted, reverts left out. One whose impact is not a number makes it NaN, which
// blocks. Without it, the answer is exactly as before.
async function tradeStats(db, { mode, versionId = null, blockTimeNow, quoteDecimals, impactSide = null }) {
  const col = db.collection('trades');
  const scope = versionId === null || versionId === undefined ? { mode } : { mode, versionId };
  const at = (sec) => new Date(sec * 1000);
  const timeOf = (t) => {
    if (t.status === 'pending') return blockTimeNow;
    if (known(t.blockTime)) return t.blockTime;
    const ms = t.at instanceof Date ? t.at.getTime() : NaN;
    return Number.isFinite(ms) ? ms / 1000 : blockTimeNow;
  };
  const quoteOf = (t) => {
    const q = big(t.quoteRaw);
    if (q > 0n) return toNum(q, quoteDecimals);
    return toNum(t.side === 'buy' ? big(t.amountInRaw) : big(t.expectedOutRaw), quoteDecimals);
  };

  // Every untimed filled or reverted trade comes too, whatever its `at`: it may still be the last
  // of its side, or the last trade.
  const recent = await col.find({
    ...scope,
    $or: [
      { status: 'pending' },
      { blockTime: { $gt: blockTimeNow - 86400, $lt: Infinity } },
      ...UNTIMED.map((c) => ({ status: { $in: ['filled', 'reverted'] }, ...c })),
    ],
  }).toArray();
  const untimed = recent.filter((t) => t.status !== 'pending' && !known(t.blockTime));
  async function lastOf(filter, settled) {
    if (await col.findOne({ ...scope, ...filter, status: 'pending' })) return at(blockTimeNow);
    const t = await col.findOne({ ...scope, ...filter, status: { $in: settled }, blockTime: TIMED }, { sort: { blockTime: -1, id: -1 } });
    const times = untimed.filter((u) => settled.includes(u.status) && (filter.side === undefined || u.side === filter.side)).map(timeOf);
    if (t) times.push(t.blockTime);
    return times.length ? at(Math.max(...times)) : null;
  }

  let tradesLastHour = 0;
  let ourImpact60mBps = 0;
  let ourVol60mQuote = 0;
  let netBuy24hQuote = 0;
  let sideMove60mBps = 0;
  for (const t of recent) {
    const time = timeOf(t);
    if (!(time > blockTimeNow - 86400)) continue; // untimed, and older than the day by its `at`
    const inHour = time > blockTimeNow - 3600;
    if (inHour) tradesLastHour += 1;
    if (t.status === 'reverted') continue;
    const quote = quoteOf(t);
    if (inHour) {
      ourImpact60mBps += Math.max(0, Number(t.impactBps) || 0);
      ourVol60mQuote += quote;
      if (t.side === impactSide) sideMove60mBps += priceMoveBps(t.impactBps); // NaN when unknown
    }
    if (t.side === 'buy') netBuy24hQuote += quote;
    else if (t.status === 'filled') netBuy24hQuote -= quote; // a pending sell never lowers net buying
  }
  const stats = {
    lastBuyAt: await lastOf({ side: 'buy' }, ['filled']),
    lastSellAt: await lastOf({ side: 'sell' }, ['filled']),
    lastTradeAt: await lastOf({}, ['filled', 'reverted']),
    tradesLastHour,
    ourImpact60mBps,
    ourVol60mQuote,
    netBuy24hQuote,
  };
  return impactSide === null ? stats : { ...stats, sideMove60mBps };
}

// The filled trades of `mode` since `sinceSec` (chain seconds), for the candle strategy: each as
// { decisionId, side, status, blockTime, at, price, quote }, with `quote` in quote units as tradeStats counts
// it. A filled trade with no block time comes too, whatever its age (its `at` places it).
async function filledTradesSince(db, { mode, sinceSec, quoteDecimals }) {
  const rows = await db.collection('trades').find({
    mode, status: 'filled',
    $or: [{ blockTime: { $gte: sinceSec, $lt: Infinity } }, ...UNTIMED],
  }, { projection: { _id: 0, decisionId: 1, side: 1, status: 1, blockTime: 1, at: 1, price: 1, quoteRaw: 1, amountInRaw: 1, expectedOutRaw: 1 } }).toArray();
  return rows.map((t) => {
    const q = big(t.quoteRaw);
    const quote = q > 0n ? toNum(q, quoteDecimals) : toNum(t.side === 'buy' ? big(t.amountInRaw) : big(t.expectedOutRaw), quoteDecimals);
    return { decisionId: t.decisionId, side: t.side, status: t.status, blockTime: t.blockTime, at: t.at, price: t.price, quote };
  });
}

module.exports = { filledTradesSince, insertTrade, insertTradeOnce, getTrade, hasPendingTrade, unbookedTrades, markBooked, hasUnbookedTrade, tradesPage, tradeStats };
