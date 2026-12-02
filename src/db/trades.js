'use strict';
const { nextSeq } = require('./counters');
const { plain, pageFilter, pageSize } = require('./decisions');
const { toNum } = require('../market/price');

const big = (x) => BigInt(x ?? 0);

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

async function tradesPage(db, { mode = null, limit = 50, before = null } = {}) {
  return db.collection('trades').find(pageFilter({ mode, before }, 'trade')).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

// The inputs of the integrity checks, on the chain's clock (blockTimeNow). A pending trade may
// land at any moment, so it counts as landing now. A reverted trade moved nothing: it counts only
// as an attempt (tradesLastHour, lastTradeAt). nowMs is accepted for the skeleton's signature.
// Only trades of `mode` count, so the paper and live checks never see a shadow trade (stage 2 spec
// 4.2); the shadow passes its `versionId` as well, and counts only that version's trades.
async function tradeStats(db, { mode, versionId = null, nowMs, blockTimeNow, quoteDecimals }) {
  const col = db.collection('trades');
  const scope = versionId === null || versionId === undefined ? { mode } : { mode, versionId };
  const at = (sec) => new Date(sec * 1000);
  async function lastOf(filter, settled) {
    if (await col.findOne({ ...scope, ...filter, status: 'pending' })) return at(blockTimeNow);
    const t = await col.findOne({ ...scope, ...filter, status: { $in: settled } }, { sort: { blockTime: -1, id: -1 } });
    return t ? at(t.blockTime) : null;
  }
  const quoteOf = (t) => {
    const q = big(t.quoteRaw);
    if (q > 0n) return toNum(q, quoteDecimals);
    return toNum(t.side === 'buy' ? big(t.amountInRaw) : big(t.expectedOutRaw), quoteDecimals);
  };

  const recent = await col.find({ ...scope, $or: [{ status: 'pending' }, { blockTime: { $gt: blockTimeNow - 86400 } }] }).toArray();
  let tradesLastHour = 0;
  let ourImpact60mBps = 0;
  let ourVol60mQuote = 0;
  let netBuy24hQuote = 0;
  for (const t of recent) {
    const time = t.status === 'pending' || !Number.isFinite(t.blockTime) ? blockTimeNow : t.blockTime;
    const inHour = time > blockTimeNow - 3600;
    if (inHour) tradesLastHour += 1;
    if (t.status === 'reverted') continue;
    const quote = quoteOf(t);
    if (inHour) {
      ourImpact60mBps += Math.max(0, Number(t.impactBps) || 0);
      ourVol60mQuote += quote;
    }
    if (t.side === 'buy') netBuy24hQuote += quote;
    else if (t.status === 'filled') netBuy24hQuote -= quote; // a pending sell never lowers net buying
  }
  return {
    lastBuyAt: await lastOf({ side: 'buy' }, ['filled']),
    lastSellAt: await lastOf({ side: 'sell' }, ['filled']),
    lastTradeAt: await lastOf({}, ['filled', 'reverted']),
    tradesLastHour,
    ourImpact60mBps,
    ourVol60mQuote,
    netBuy24hQuote,
  };
}

module.exports = { insertTrade, insertTradeOnce, getTrade, hasPendingTrade, tradesPage, tradeStats };
