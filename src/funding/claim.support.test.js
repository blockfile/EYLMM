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
  assert.deepEqual(await live(), [1, 1001, 999]);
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
