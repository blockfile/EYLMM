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

module.exports = { getPortfolio, savePortfolio, upsertDaily, dailyPage };
