'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkProposal, fitProposal } = require('./checkContext');
const { bandCross } = require('../bands/selfCross');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig } = require('../../test/helpers/liveWorld');
const { poolInfoFixture, routerRpc } = require('../../test/helpers/poolFixture');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const E18 = 10n ** 18n;
const NOW = Date.UTC(2026, 11, 3, 12);
const config = liveConfig({ BANDS_MAX_PCT: '40' });
const poolInfo = poolInfoFixture();
const read = {
  blockNumber: 7, blockTime: NOW / 1000, tick: 105004, sqrtPriceX96: 15097897422453478032527489257885n, seedLiquidity: 205600513195795932137885n,
  lpFee: 0, activeLiquidity: 1n, totalFee: 10000, creatorFee: 6000, buyFee: 10000, earlyBuyFeeUntil: 0, mid: 0.0000275,
};
const proposal = { action: 'buy', reason: 't', d: -0.03, t: 0.01, amountInRaw: 12n * E18, amountInQuote: 12, expectedOutRaw: E18, minOutRaw: E18, impactBps: 10, blockNumber: 7, blockTime: NOW / 1000, state: 'calm', feePips: 10000 };
const effective = { state: 'calm', source: 'rules', reasons: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: null };
const GUARD = { known: true, why: null, bands: [{ id: 71, tickLower: 104400, tickUpper: 104600 }, { id: 74, tickLower: 105600, tickUpper: 105800 }] };
const run = (o = {}) => checkProposal({
  db, config, poolInfo, mode: 'paper', read, readAt: NOW, now: () => NOW, proposal, limits: config.limits, state: { pauses: {}, kill: null }, effective,
  capitalQuote: 1000, tradingCapitalQuote: 600, portfolio: { peakCapitalQuote: 1000, dayStartCapitalQuote: 1000 },
  balances: { quoteRaw: 500n * E18, tokenRaw: 0n, hypeRaw: 500n * E18 }, guard: GUARD, ...o,
});
const result = (r, code) => r.results.find((c) => c.code === code);

test('checkProposal builds band_in_range from the guard it is given (spec §A5.9)', async () => {
  const reaching = await run();
  assert.equal(result(reaching, 'band_in_range').ok, false);
  assert.equal(result(reaching, 'band_in_range').detail, 'post-trade tick 104785 reaches own band #71\'s guard at 104800');
  const clear = await run({ proposal: { ...proposal, amountInRaw: 5n * E18, amountInQuote: 5 } });
  assert.equal(result(clear, 'band_in_range').detail, 'clear of 2 own bands');
  assert.equal(result(await run({ guard: { known: true, bands: [] } }), 'band_in_range').detail, 'no own bands');
});

test('checkProposal without a guard fails closed', async () => {
  const r = await run({ guard: undefined });
  assert.equal(result(r, 'band_in_range').ok, false);
  assert.equal(result(r, 'band_in_range').detail, 'own band state unknown: no guard was read');
});

test('checkProposal: a guard that is not known, or has no band list, fails band_in_range closed', async () => {
  const unknown = result(await run({ guard: { known: false, why: 'own band #9 is unknown' } }), 'band_in_range');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.detail, 'own band state unknown: own band #9 is unknown');
  for (const guard of [{ known: true }, { known: true, bands: null }, { known: true, bands: {} }]) {
    const r = result(await run({ guard }), 'band_in_range');
    assert.equal(r.ok, false, JSON.stringify(guard));
    assert.match(r.detail, /^own band state unknown: /, JSON.stringify(guard));
  }
});

test('checkProposal sizes trade_size on the trading part it is given, not the total', async () => {
  assert.equal(result(await run(), 'trade_size').detail, '12 of max 30');
});

// Task 13 amendment (from Task 6): bandCross runs here, outside runChecks' per-check catch. A throw
// from it (here the proposal's amount cannot be read) fails band_in_range closed: no swap, and no
// error out of the tick's trade().
test('checkProposal: a self-cross check that throws fails band_in_range closed, and the other checks still run', async () => {
  const r = await run({ proposal: { ...proposal, amountInRaw: 'twelve' } });
  const band = result(r, 'band_in_range');
  assert.equal(band.ok, false);
  assert.match(band.detail, /^own band state unknown: the self-cross check failed: /);
  assert.equal(r.ok, false);
  assert.equal(result(r, 'trade_size').detail, '12 of max 30', 'every other check ran');
});

// Stage 3 spec §A5.6, re-review N11: the one fit tick.js and shadow.js both run, between
// buildProposal and checkProposal.
test('fitProposal: clear stays as it is, inside a band waits band_room, reaching is shrunk to the room and re-quoted at the read\'s block', async () => {
  const fit = (o) => fitProposal({ config, poolInfo, readRpc: null, read, proposal, guard: GUARD, ...o });
  const wait = { action: 'wait', reason: 'inside_band' };
  assert.equal(await fit({ proposal: wait, guard: undefined }), wait, 'a wait is not fitted');
  const small = { ...proposal, amountInRaw: 5n * E18, amountInQuote: 5 };
  assert.equal(await fit({ proposal: small }), small, 'clear: the proposal as it is');
  const unknown = { known: false, why: 'own band #9 is unknown' };
  assert.equal(await fit({ guard: unknown }), proposal, 'not known: as it is, for band_in_range to block');

  const inside = await fit({ guard: { known: true, why: null, bands: [{ id: 3, tickLower: 104800, tickUpper: 105200 }] } });
  assert.deepEqual([inside.action, inside.reason, inside.amountInRaw, inside.blockNumber], ['wait', 'band_room', 0n, read.blockNumber]);

  const { rpc, quotes } = routerRpc({ poolInfo, quote: (side, amountIn) => amountIn * 30000n });
  const fitted = await fit({ readRpc: rpc });
  assert.equal(fitted.reason, 't; fit to own bands');
  assert.ok(fitted.amountInRaw > 0n && fitted.amountInRaw < proposal.amountInRaw, String(fitted.amountInRaw));
  assert.deepEqual(quotes.map((q) => [q.side, q.amountIn, q.blockTag]), [['buy', fitted.amountInRaw, '0x7']]);
  const cross = bandCross({ proposal: fitted, read, poolInfo, guard: GUARD, settings: config.bands });
  assert.deepEqual([cross.known, cross.inside, cross.behind, cross.reaches], [true, false, false, false], 'the fitted buy is clear');
});
