'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { getPortfolio, savePortfolio, upsertDaily, dailyPage } = require('./portfolio');
const { newPortfolio } = require('../exec/portfolio');

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => {
  await db.collection('portfolio').deleteMany({});
  await db.collection('pnl_daily').deleteMany({});
});

const row = (day, o = {}) => ({ day, startCapitalQuote: 100, endCapitalQuote: 101, realizedQuote: 1, feesQuote: 0.1, gasWei: '1000', trades: 2, ...o });

test('one portfolio per mode: none at first, then what was saved', async () => {
  assert.equal(await getPortfolio(db, 'paper'), null);
  const p = newPortfolio({ startQuoteRaw: 10n ** 20n, day: '2026-12-01' });
  await savePortfolio(db, 'paper', p);
  await savePortfolio(db, 'paper', { ...p, realizedQuote: 3 });
  const got = await getPortfolio(db, 'paper');
  assert.equal(got._id, 'paper');
  assert.equal(got.realizedQuote, 3);
  assert.equal(got.quoteRaw, '100000000000000000000');
  assert.ok(got.updatedAt instanceof Date);
  assert.equal(await getPortfolio(db, 'live'), null);
  assert.equal(await db.collection('portfolio').countDocuments(), 1);
});

test('upsertDaily keeps one row per mode and day', async () => {
  await upsertDaily(db, 'paper', row('2026-12-01'));
  const r = await upsertDaily(db, 'paper', row('2026-12-01', { endCapitalQuote: 99 }));
  await upsertDaily(db, 'live', row('2026-12-01'));
  assert.equal(r.endCapitalQuote, 99);
  assert.equal(r.mode, 'paper');
  assert.equal(await db.collection('pnl_daily').countDocuments({ mode: 'paper' }), 1);
});

test('dailyPage is newest day first, by mode, with before as a day', async () => {
  for (const d of ['2026-11-29', '2026-11-30', '2026-12-01']) await upsertDaily(db, 'paper', row(d));
  await upsertDaily(db, 'live', row('2026-12-02'));
  assert.deepEqual((await dailyPage(db, { mode: 'paper', limit: 2 })).map((x) => x.day), ['2026-12-01', '2026-11-30']);
  assert.deepEqual((await dailyPage(db, { mode: 'paper', before: '2026-11-30' })).map((x) => x.day), ['2026-11-29']);
});

test('dailyPage needs a paper or live mode: none, or shadow, is refused', async () => {
  await assert.rejects(() => dailyPage(db, {}), /dailyPage: mode must be paper or live/);
  await assert.rejects(() => dailyPage(db, { mode: 'shadow' }), /dailyPage: mode must be paper or live/);
  await assert.rejects(() => dailyPage(db), /dailyPage: mode must be paper or live/);
  assert.deepEqual(await dailyPage(db, { mode: 'live' }), []);
});
