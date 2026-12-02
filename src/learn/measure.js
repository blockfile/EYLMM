'use strict';
const { toNum, midFromSqrt } = require('../market/price');

// Spec 6 "Measuring results". Pure reads of the agent's finished trades and decisions, plus a
// field-level $set of `markouts` and `costBps` on trades that are already filled. Nothing else is
// written, and never `state`.
const HORIZONS = [['m1', 60], ['m5', 300], ['m30', 1800]];
const DUE_GRACE_SEC = 120; // the agent's swap ingest may lag the chain by a little
const NO_ID = { projection: { _id: 0 } };

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
// A stored amount as a BigInt: a malformed or missing one is 0n (it adds no volume), never a throw.
const safeBig = (x) => (typeof x === 'string' && /^\d+$/.test(x) ? BigInt(x) : typeof x === 'bigint' ? x : 0n);
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

// The mid after a swap: from its sqrtPriceX96 when stored (Task 6 rows), else its stage 1 priceAfter.
function midOf(swap, poolInfo) {
  if (swap.sqrtPriceX96 !== undefined && swap.sqrtPriceX96 !== null && poolInfo) {
    const mid = midFromSqrt(swap.sqrtPriceX96, poolInfo);
    if (finite(mid)) return mid;
  }
  return finite(swap.priceAfter) ? swap.priceAfter : null;
}

// The mid after the last swap at or before tSec. `swapsSorted` ascending by (blockTime, blockNumber, logIndex).
function midAt(swapsSorted, tSec, poolInfo) {
  let lo = 0;
  let hi = swapsSorted.length - 1;
  let found = -1;
  while (lo <= hi) {
    const k = (lo + hi) >> 1;
    if (swapsSorted[k].blockTime <= tSec) { found = k; lo = k + 1; } else hi = k - 1;
  }
  return found < 0 ? null : midOf(swapsSorted[found], poolInfo);
}

const sign = (side) => (side === 'buy' ? 1 : -1);
// A trade the operator settled without its block's time is booked at the latest time it can have
// been mined (blockTimeFrom 'settle'; final review item 1), not when it was: it gets no markouts.
const timeEstimated = (t) => t.blockTimeFrom === 'settle';

function markoutsFor(trade, swapsSorted, poolInfo) {
  if (!trade || trade.status !== 'filled' || !(trade.price > 0) || !finite(trade.blockTime) || timeEstimated(trade)) return null;
  const out = {};
  for (const [key, secs] of HORIZONS) {
    const later = midAt(swapsSorted, trade.blockTime + secs, poolInfo);
    if (!finite(later)) return null;
    out[key] = sign(trade.side) * ((later - trade.price) / trade.price) * 1e4;
  }
  return out;
}

function costBpsFor(trade, decision) {
  if (!trade || !decision || !(trade.price > 0) || !(decision.mid > 0)) return null;
  return sign(trade.side) * ((trade.price - decision.mid) / decision.mid) * 1e4;
}

// The decisions with these ids, by id; `projection` keeps only some fields (it must keep `id`).
async function decisionsById(db, ids, projection = NO_ID.projection) {
  const unique = [...new Set(ids)].filter((id) => id !== null && id !== undefined);
  const map = new Map();
  if (!unique.length) return map;
  for (const d of await db.collection('decisions').find({ id: { $in: unique } }, { projection }).toArray()) map.set(d.id, d);
  return map;
}

const isDue = (t, nowSec) => finite(t.blockTime) && nowSec >= t.blockTime + 1800 + DUE_GRACE_SEC;
const GIVE_UP_EXTRA_SEC = 86400; // markouts still missing a day past the window are never computed

// Sets `markouts` / `costBps` on filled trades of every mode that lack them. costBps goes in at
// once (null when it can never be computed, so it is not retried); markouts when all three
// horizons are due. Markouts still missing once the trade is older than the window plus a day
// (no swap at or before a horizon, say) are set to null and never tried again (final review item
// 11): the measurement reads only the window, and each try made the swap query reach back to the
// oldest such trade, without bound. A trade booked at a settle's time (timeEstimated) is given up
// on at once. Returns the number of trades updated.
async function writeTradeMeasures({ db, poolInfo, nowSec, windowDays }) {
  if (!(Number.isFinite(windowDays) && windowDays > 0)) throw new Error(`writeTradeMeasures: windowDays must be above 0, got ${windowDays}`);
  const giveUpBefore = nowSec - windowDays * 86400 - GIVE_UP_EXTRA_SEC;
  const givenUp = (t) => timeEstimated(t) || (finite(t.blockTime) && t.blockTime < giveUpBefore);
  const col = db.collection('trades');
  const trades = await col.find({ status: 'filled', $or: [{ markouts: { $exists: false } }, { costBps: { $exists: false } }] }).toArray();
  if (!trades.length) return 0;
  const decisions = await decisionsById(db, trades.map((t) => t.decisionId));

  const dueTimes = trades.filter((t) => !('markouts' in t) && isDue(t, nowSec) && !givenUp(t)).map((t) => t.blockTime);
  let swaps = [];
  if (dueTimes.length) {
    const from = Math.min(...dueTimes) - 86400;
    const to = Math.max(...dueTimes) + 1800;
    swaps = await db.collection('swaps').find({ blockTime: { $gte: from, $lte: to } }, NO_ID).sort({ blockTime: 1, blockNumber: 1, logIndex: 1 }).toArray();
  }

  let updated = 0;
  for (const t of trades) {
    const set = {};
    if (!('costBps' in t)) set.costBps = costBpsFor(t, decisions.get(t.decisionId));
    if (!('markouts' in t) && givenUp(t)) {
      set.markouts = null;
    } else if (!('markouts' in t) && isDue(t, nowSec)) {
      const m = markoutsFor(t, swaps, poolInfo);
      if (m) set.markouts = m;
    }
    if (!Object.keys(set).length) continue;
    // Each field is set only where it is still absent, so a value another pass wrote since the read stays.
    let wrote = false;
    for (const field of ['costBps', 'markouts']) {
      if (!(field in set)) continue;
      const res = await col.updateOne({ id: t.id, [field]: { $exists: false } }, { $set: { [field]: set[field] } });
      if (res.modifiedCount) wrote = true;
    }
    if (wrote) updated += 1;
  }
  return updated;
}

// A mode's decisions in the window, counted by outcome, and the failing checks of its blocked ones counted by code (a check
// counts when its `ok` is false). Counted in MongoDB: the window may hold tens of thousands of decisions (a blocked run
// writes one per tick), and GET /api/performance runs this for anyone.
async function decisionCounts(db, { mode, fromSec, toSec }) {
  const match = { mode, at: { $gte: new Date(fromSec * 1000), $lte: new Date(toSec * 1000) } };
  const col = db.collection('decisions');
  const [byOutcome, byCheck] = await Promise.all([
    col.aggregate([{ $match: match }, { $group: { _id: '$outcome', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
    col.aggregate([
      { $match: { ...match, outcome: 'blocked' } },
      { $project: { _id: 0, checks: 1 } },
      { $unwind: '$checks' },
      { $match: { 'checks.ok': false } },
      { $group: { _id: '$checks.code', n: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]).toArray(),
  ]);
  const counts = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.n]));
  return { outcomes: counts(byOutcome), blockedBy: counts(byCheck) };
}

// The fields of a filled trade and of its decision that the measurement reads.
const TRADE_FIELDS = { _id: 0, id: 1, decisionId: 1, side: 1, quoteRaw: 1, markouts: 1, costBps: 1 };
const DECISION_FIELDS = { _id: 0, id: 1, 'effective.state': 1 };

async function measureMode({ db, mode, fromSec, toSec, quoteDecimals = 18 }) {
  const trades = await db.collection('trades')
    .find({ mode, status: 'filled', blockTime: { $gte: fromSec, $lte: toSec } }, { projection: TRADE_FIELDS }).sort({ id: 1 }).toArray();
  const decisions = await decisionsById(db, trades.map((t) => t.decisionId), DECISION_FIELDS);
  const stateOf = (t) => {
    const d = decisions.get(t.decisionId);
    return (d && d.effective && d.effective.state) || 'unknown';
  };

  const withMarkouts = trades.filter((t) => t.markouts && finite(t.markouts.m5));
  const markouts = {};
  for (const [key] of HORIZONS) markouts[key] = mean(withMarkouts.map((t) => t.markouts[key]).filter(finite));
  const m5 = withMarkouts.map((t) => t.markouts.m5);

  const byState = {};
  const groups = {};
  for (const t of withMarkouts) (groups[stateOf(t)] = groups[stateOf(t)] || []).push(t.markouts.m5);
  for (const [state, xs] of Object.entries(groups)) byState[state] = { n: xs.length, share: xs.filter((x) => x < 0).length / xs.length, meanM5: mean(xs) };

  const pnlByState = {};
  for (const t of trades) {
    const state = stateOf(t);
    const volume = toNum(safeBig(t.quoteRaw), quoteDecimals);
    const sides = (pnlByState[state] = pnlByState[state] || {});
    const row = (sides[t.side] = sides[t.side] || { n: 0, volumeQuote: 0, edgeQuote: 0, m30Quote: 0 });
    row.n += 1;
    row.volumeQuote += volume;
    if (finite(t.costBps)) row.edgeQuote += (-t.costBps / 1e4) * volume;
    if (t.markouts && finite(t.markouts.m30)) row.m30Quote += (t.markouts.m30 / 1e4) * volume;
  }

  const { outcomes, blockedBy } = await decisionCounts(db, { mode, fromSec, toSec });

  return {
    fills: trades.length,
    markouts,
    adverse: { share: m5.length ? m5.filter((x) => x < 0).length / m5.length : null, meanM5: mean(m5), byState },
    costBps: mean(trades.map((t) => t.costBps).filter(finite)),
    pnlByState,
    outcomes,
    blockedBy,
  };
}

async function measureAll({ db, poolInfo, nowSec, windowDays }) {
  await writeTradeMeasures({ db, poolInfo, nowSec, windowDays });
  const fromSec = nowSec - windowDays * 86400;
  const out = {};
  for (const mode of ['paper', 'live', 'shadow']) out[mode] = await measureMode({ db, mode, fromSec, toSec: nowSec, quoteDecimals: poolInfo.quoteDecimals });
  return out;
}

module.exports = { midAt, markoutsFor, costBpsFor, writeTradeMeasures, measureMode, measureAll, DUE_GRACE_SEC };
