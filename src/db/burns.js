'use strict';
const { nextSeq } = require('./counters');
const { plain, pageSize, cursorOf } = require('./decisions');

// The burn's records (src/burn). A filled trade carries what it owes (burnOwedRaw, burnBps: stamped
// once when it is booked); each burn is a row of `burns`:
//   { id, mode, status, amountRaw, burnedRaw, tradeId, cycleId, from, txHash, at, settledAt, error, reviewedAt?, costBooked? }
// status: 'sent' (live, its outcome not yet known: in flight), 'confirmed' (burnedRaw read from the
// receipt's Transfer to the zero address, or a paper burn), 'failed' (mined but reverted, or its
// logs missing or another amount; burnedRaw is what they show), 'refused' or 'dropped' (it never
// ran: nothing burned). A failed live burn stops every later one until an operator sets its
// reviewedAt. costBooked: a live burn's cost is on the live row's P&L. Raw amounts are decimal
// strings, as everywhere in the database.
const NO_ID = { projection: { _id: 0 } };
const DIGITS = /^\d+$/;
const burns = (db) => db.collection('burns');

// The owed of one trade, written once: a trade stamped before keeps its stamp (a later BURN_PCT
// changes nothing already owed). → the stamp the trade carries.
async function stampOwed(db, { tradeId, owedRaw, bps }) {
  await db.collection('trades').updateOne({ id: tradeId, burnOwedRaw: { $exists: false } }, { $set: { burnOwedRaw: String(owedRaw), burnBps: bps } });
  const t = await db.collection('trades').findOne({ id: tradeId }, { projection: { _id: 0, burnOwedRaw: 1, burnBps: 1 } });
  if (!t || t.burnOwedRaw === undefined) throw new Error(`stampOwed: trade #${tradeId} is not stored, so its owed cannot be written`);
  return { burnOwedRaw: t.burnOwedRaw, burnBps: t.burnBps };
}

const EMPTY = { tradeId: null, cycleId: null, from: null, txHash: null, burnedRaw: null, settledAt: null, error: null };

// A new burn row, numbered from the `burns` sequence unless `id` is given. → the row as stored.
async function insertBurn(db, fields) {
  const id = fields.id ?? await nextSeq(db, 'burns');
  const doc = { ...EMPTY, ...plain(fields), id };
  await burns(db).insertOne({ ...doc });
  return doc;
}

// A paper burn, confirmed at once (no transaction), one per trade: the unique { mode, tradeId }
// index keeps a booking that is retried from writing a second. → { burn, inserted }; the burn
// already stored when there is one.
async function paperBurnOnce(db, { tradeId, amountRaw, at }) {
  const amount = BigInt(amountRaw);
  if (amount <= 0n) throw new Error(`paperBurnOnce: trade #${tradeId}: the amount must be above 0, got ${amount}`);
  const prior = await burns(db).findOne({ mode: 'paper', tradeId }, NO_ID);
  if (prior) return { burn: prior, inserted: false };
  try {
    const burn = await insertBurn(db, { mode: 'paper', status: 'confirmed', tradeId, amountRaw: amount, burnedRaw: amount, at, settledAt: at });
    return { burn, inserted: true };
  } catch (err) {
    if (!err || err.code !== 11000) throw err;
    const stored = await burns(db).findOne({ mode: 'paper', tradeId }, NO_ID);
    if (!stored) throw err;
    return { burn: stored, inserted: false };
  }
}

// A sent burn's outcome, written only from 'sent': a burn settled once is never moved again.
// → the row after, or null when it was not sent (any more).
async function settleBurn(db, id, patch) {
  return burns(db).findOneAndUpdate({ id, status: 'sent' }, { $set: plain(patch) }, { returnDocument: 'after', ...NO_ID });
}

// Live burns whose outcome is not known yet, oldest first.
const openBurns = (db) => burns(db).find({ mode: 'live', status: 'sent' }, NO_ID).sort({ id: 1 }).toArray();

// The oldest live burn that stops the next one: still sent (it may yet land), or failed and not yet
// reviewed by an operator. null when there is none.
const blockingBurn = (db) => burns(db).findOne(
  { mode: 'live', $or: [{ status: 'sent' }, { status: 'failed', reviewedAt: null }] },
  { sort: { id: 1 }, ...NO_ID },
);

// The newest burn of the mode, whatever its status: a refused burn counts as a try for BURN_EVERY_SEC.
const lastBurn = (db, mode) => burns(db).findOne({ mode }, { sort: { id: -1 }, ...NO_ID });

// Live burns whose cost is not yet on the live row's P&L (src/burn/step.js): confirmed, or failed
// and reviewed by an operator (burnedRaw is then what the chain showed), oldest first.
const uncostedBurns = (db) => burns(db).find(
  { mode: 'live', costBooked: { $ne: true }, $or: [{ status: 'confirmed' }, { status: 'failed', reviewedAt: { $ne: null } }] },
  NO_ID,
).sort({ id: 1 }).toArray();

// The burn's cost is on the live row (costBooked): written once it is saved there.
const markCostBooked = (db, id) => burns(db).updateOne({ id, mode: 'live' }, { $set: { costBooked: true } });

// The exact sum of a raw-amount string field over the matched rows (Decimal128 holds 34 digits).
// Fails closed: a value that is not a string, or a sum or a value that is not a whole raw amount,
// throws rather than count as 0. → { total: BigInt, n }.
async function sumRaw(coll, match, field) {
  const [row] = await coll.aggregate([
    { $match: match },
    { $group: {
      _id: null,
      total: { $sum: { $toDecimal: `$${field}` } },
      low: { $min: { $toDecimal: `$${field}` } },
      n: { $sum: 1 },
      strings: { $sum: { $cond: [{ $eq: [{ $type: `$${field}` }, 'string'] }, 1, 0] } },
    } },
  ]).toArray();
  if (!row) return { total: 0n, n: 0 };
  if (row.strings !== row.n) throw new Error(`${coll.collectionName}.${field}: ${row.n - row.strings} stored amounts are not raw amount strings`);
  const [total, low] = [String(row.total), String(row.low)];
  if (!DIGITS.test(total) || !DIGITS.test(low)) throw new Error(`${coll.collectionName}.${field}: the stored amounts are not a whole raw amount (sum ${total}, lowest ${low})`);
  return { total: BigInt(total), n: row.n };
}

// What a mode owes and has burned: owedRaw from its stamped trades, burnedRaw from its confirmed and
// failed burns (what their receipts show), inFlightRaw from its sent ones; `confirmed` burns and
// `owing` trades are counts.
async function burnTotals(db, mode) {
  const [owed, burned, inFlight, confirmed] = await Promise.all([
    sumRaw(db.collection('trades'), { mode, burnOwedRaw: { $exists: true } }, 'burnOwedRaw'),
    sumRaw(burns(db), { mode, status: { $in: ['confirmed', 'failed'] } }, 'burnedRaw'),
    sumRaw(burns(db), { mode, status: 'sent' }, 'amountRaw'),
    burns(db).countDocuments({ mode, status: 'confirmed' }),
  ]);
  return { owedRaw: owed.total, burnedRaw: burned.total, inFlightRaw: inFlight.total, confirmed, owing: owed.n };
}

// Newest first; `before` is an id: only burns with a smaller id.
async function burnsPage(db, { mode, limit = 50, before = null }) {
  const filter = { mode };
  const cursor = cursorOf(before, 'burn');
  if (cursor !== null) filter.id = { $lt: cursor };
  return burns(db).find(filter, NO_ID).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

module.exports = { stampOwed, insertBurn, paperBurnOnce, settleBurn, openBurns, blockingBurn, lastBurn, uncostedBurns, markCostBooked, burnTotals, burnsPage, sumRaw };
