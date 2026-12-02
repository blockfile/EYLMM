'use strict';
const { pageSize } = require('./decisions');

function getPortfolio(db, mode) {
  return db.collection('portfolio').findOne({ _id: mode });
}

async function savePortfolio(db, mode, portfolio) {
  const doc = { ...portfolio, _id: mode, updatedAt: new Date() };
  await db.collection('portfolio').replaceOne({ _id: mode }, doc, { upsert: true });
  return doc;
}

// The trading part's trips in force (stage 3 spec §A8.5), written alone so an older copy of the row
// never overwrites what is stored. → false when there is no row of `mode` to write them on.
async function setTradingTrips(db, mode, tripped) {
  const r = await db.collection('portfolio').updateOne({ _id: mode }, { $set: { 'trading.tripped': tripped } });
  return r.matchedCount === 1;
}

async function upsertDaily(db, mode, row) {
  await db.collection('pnl_daily').updateOne({ mode, day: row.day }, { $set: { ...row, mode } }, { upsert: true });
  return db.collection('pnl_daily').findOne({ mode, day: row.day });
}

async function dailyPage(db, { mode, limit = 50, before = null } = {}) {
  if (mode !== 'paper' && mode !== 'live') throw new Error('dailyPage: mode must be paper or live');
  const filter = { mode };
  if (before) filter.day = { $lt: String(before) };
  return db.collection('pnl_daily').find(filter).sort({ day: -1 }).limit(pageSize(limit)).toArray();
}

module.exports = { getPortfolio, savePortfolio, setTradingTrips, upsertDaily, dailyPage };
