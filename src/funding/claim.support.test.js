'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bookFunding } = require('./claim');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig } = require('../../test/helpers/liveWorld');

// Support mode and the funding booking (support spec 6.1, 6.3): its own file, because
// claim.test.js keeps the state document between tests.
const E18 = 10n ** 18n;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const config = liveConfig({ SUPPORT_MODE_ALLOWED: 'true' });
const poolInfo = poolInfoFixture();
const ON = {
  on: true, since: new Date(NOW - 60_000), startQuote: 1000, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: 1000, mode: 'live',
  by: 'ab12cd34', at: new Date(NOW - 120_000), offAt: null, offReason: null, fundingKeys: [],
};
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const liveRow = () => savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1000 });
const live = async () => {
  const p = await getPortfolio(db, 'live');
  return [p.fundingQuote, p.dayStartCapitalQuote, p.peakCapitalQuote];
};

test('while support mode is on, fees in raise feesInQuote and the day start but not the peak; a sweep out raises outQuote and lowers both', async () => {
  await getState(db, config);
  await patchState(db, { support: ON });
  await liveRow();
  await bookFunding(db, poolInfo, 2n * E18, NOW, '7:collect');
  assert.deepEqual(await live(), [2, 1002, 1000]);
  await bookFunding(db, poolInfo, -E18, NOW, '7:to-owner');
  assert.deepEqual(await live(), [1, 1001, 1000], 'the sweep is within the fees: the peak keeps its place');
  const s = (await getState(db, config)).support;
  assert.deepEqual([s.feesInQuote, s.outQuote, s.fundingKeys], [2, 1, ['7:collect', '7:to-owner']]);
});

test('each step is counted once by its key, even when the count was written and the portfolio save was not', async () => {
  await getState(db, config);
  await patchState(db, { support: { ...ON, feesInQuote: 2, fundingKeys: ['8:collect'] } }); // the count of a booking cut short
  await liveRow();
  await bookFunding(db, poolInfo, 2n * E18, NOW, '8:collect'); // recovery books it again
  await bookFunding(db, poolInfo, 2n * E18, NOW, '8:collect');
  assert.deepEqual(await live(), [2, 1002, 1000]);
  const s = (await getState(db, config)).support;
  assert.deepEqual([s.feesInQuote, s.fundingKeys], [2, ['8:collect']]);
});

test('without support mode, before its start is fixed, or once it is off, the fees raise the peak as before and nothing is counted', async () => {
  const pending = { ...ON, since: null, startQuote: null, mode: null, capitalQuote: null };
  const off = { ...ON, on: false, offAt: new Date(NOW), offReason: 'operator' };
  for (const support of [undefined, pending, off]) {
    await clearDatabase(db);
    await getState(db, config);
    if (support) await patchState(db, { support });
    await liveRow();
    await bookFunding(db, poolInfo, 2n * E18, NOW, '9:collect');
    assert.deepEqual(await live(), [2, 1002, 1002], JSON.stringify(support && support.on));
    const s = (await getState(db, config)).support;
    if (support) assert.deepEqual([s.feesInQuote, s.fundingKeys], [0, []]);
  }
});

const withSupport = async (support, peak = 1000) => {
  await getState(db, config);
  await patchState(db, { support: { ...ON, ...support } });
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: peak });
};
const peak = async () => (await getPortfolio(db, 'live')).peakCapitalQuote;

test('a fee that passes straight through (collect 300, sweep 300) after a loss leaves the peak at 1000, so the kill stays at 850', async () => {
  await withSupport({ capitalQuote: 920 }); // support has lost 80: the peak stays 1000
  await bookFunding(db, poolInfo, 300n * E18, NOW, '10:collect');
  assert.equal(await peak(), 1000);
  await bookFunding(db, poolInfo, -300n * E18, NOW, '10:to-owner');
  assert.equal(await peak(), 1000);
  const { peakBasisQuote } = require('../engine/support');
  const s = (await getState(db, config)).support;
  assert.equal(peakBasisQuote({ support: require('../engine/support').readSupport(s), mode: 'live', capitalQuote: 920 }), 920);
});

test('a partial sweep within the fees leaves the peak; a sweep beyond them lowers it by the excess only', async () => {
  await withSupport({});
  await bookFunding(db, poolInfo, 100n * E18, NOW, '11:collect');
  await bookFunding(db, poolInfo, -60n * E18, NOW, '11:to-owner');
  assert.equal(await peak(), 1000);
  await bookFunding(db, poolInfo, -90n * E18, NOW, '12:to-owner'); // out 150, fees 100: 50 beyond
  assert.equal(await peak(), 950);
});

test('money in that refills an earlier sweep beyond the fees raises the peak back by that amount', async () => {
  await withSupport({}, 1000);
  await bookFunding(db, poolInfo, -100n * E18, NOW, '13:to-owner'); // base sweep: the peak 900
  assert.equal(await peak(), 900);
  await bookFunding(db, poolInfo, 50n * E18, NOW, '14:collect'); // refills 50 of it
  assert.equal(await peak(), 950);
  await bookFunding(db, poolInfo, 80n * E18, NOW, '15:collect'); // refills the last 50; 30 are fees
  assert.equal(await peak(), 1000);
});

test('fees kept (collected, not swept) leave the peak where it was', async () => {
  await withSupport({});
  await bookFunding(db, poolInfo, 40n * E18, NOW, '16:collect');
  assert.equal(await peak(), 1000);
});

test('a booking counted twice by its key moves the peak and the counts once', async () => {
  await withSupport({}, 1000);
  await bookFunding(db, poolInfo, -100n * E18, NOW, '17:to-owner');
  await bookFunding(db, poolInfo, -100n * E18, NOW, '17:to-owner');
  assert.equal(await peak(), 900);
  const s = (await getState(db, config)).support;
  assert.deepEqual([s.outQuote, s.fundingKeys], [100, ['17:to-owner']]);
});

test('a paper start: the booking is counted, but the live peak moves as it does with support mode off', async () => {
  await withSupport({ mode: 'paper' });
  await bookFunding(db, poolInfo, 100n * E18, NOW, '18:collect');
  assert.equal(await peak(), 1100, 'fees raise the live peak: nothing restores it in paper mode');
  await bookFunding(db, poolInfo, -30n * E18, NOW, '18:to-owner');
  assert.equal(await peak(), 1070);
  const s = (await getState(db, config)).support;
  assert.deepEqual([s.feesInQuote, s.outQuote], [100, 30]);
});

test('the count is written before the portfolio save: a save that fails once is retried and neither double counts nor loses the movement', async () => {
  await withSupport({}, 1000);
  let failed = false;
  // A db whose first portfolio write throws (a crash between the count and the save).
  const flaky = { collection: (name) => {
    const c = db.collection(name);
    if (name !== 'portfolio') return c;
    return { findOne: (...a) => c.findOne(...a), replaceOne: async (...a) => { if (!failed) { failed = true; throw new Error('crash'); } return c.replaceOne(...a); } };
  } };
  await assert.rejects(bookFunding(flaky, poolInfo, -100n * E18, NOW, '19:to-owner'), /crash/);
  const mid = (await getState(db, config)).support;
  assert.deepEqual([mid.outQuote, mid.fundingKeys], [100, ['19:to-owner']], 'counted although the save did not land');
  assert.equal(await peak(), 1000);
  await bookFunding(db, poolInfo, -100n * E18, NOW, '19:to-owner'); // recovery books it again
  assert.equal(await peak(), 900, 'the peak follows the sweep once, though the retry did not count it again');
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, -100);
  assert.deepEqual([(await getState(db, config)).support.outQuote], [100], 'not counted twice');
});

// A db whose first portfolio write throws: a crash between the count and the save.
const crashOnce = () => {
  let failed = false;
  return { collection: (name) => {
    const c = db.collection(name);
    if (name !== 'portfolio') return c;
    return { findOne: (...a) => c.findOne(...a), replaceOne: async (...a) => { if (!failed) { failed = true; throw new Error('crash'); } return c.replaceOne(...a); } };
  } };
};

test('a retry after a crash rebuilds the counts from before the booking: fees kept (in 100, then a sweep of 100) leave the peak at 1000', async () => {
  await withSupport({ feesInQuote: 100 }, 1000);
  await assert.rejects(bookFunding(crashOnce(), poolInfo, -100n * E18, NOW, '21:to-owner'), /crash/);
  assert.equal(await peak(), 1000);
  await bookFunding(db, poolInfo, -100n * E18, NOW, '21:to-owner');
  assert.equal(await peak(), 1000, 'the sweep is within the fees kept: the peak does not move');
  assert.deepEqual([(await getState(db, config)).support.outQuote], [100]);
});

test('a retry after a crash rebuilds the counts from before the booking: a sweep of 100 on 50 of fees lowers the peak by the 50 beyond them', async () => {
  await withSupport({ feesInQuote: 50 }, 1000);
  await assert.rejects(bookFunding(crashOnce(), poolInfo, -100n * E18, NOW, '22:to-owner'), /crash/);
  await bookFunding(db, poolInfo, -100n * E18, NOW, '22:to-owner');
  assert.equal(await peak(), 950);
});

test('a retry after a crash rebuilds the counts from before the booking: out 100, a collect of 150 raises the peak by 100', async () => {
  await withSupport({ outQuote: 100 }, 900);
  await assert.rejects(bookFunding(crashOnce(), poolInfo, 150n * E18, NOW, '23:collect'), /crash/);
  assert.equal(await peak(), 900);
  await bookFunding(db, poolInfo, 150n * E18, NOW, '23:collect');
  assert.equal(await peak(), 1000, 'the 100 beyond the fees is refilled; the other 50 are fees kept');
  assert.deepEqual([(await getState(db, config)).support.feesInQuote], [150]);
});

test('support turned off between the count and the retry: the portfolio books as for support off', async () => {
  await withSupport({ outQuote: 100, fundingKeys: ['20:to-owner'] }, 1000);
  await patchState(db, { 'support.on': false, 'support.offAt': new Date(NOW), 'support.offReason': 'operator' });
  await bookFunding(db, poolInfo, -100n * E18, NOW, '20:to-owner');
  assert.equal(await peak(), 900);
});
