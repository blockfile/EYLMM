'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPendingTrades } = require('./pendingTrades');
const { newPortfolio } = require('../exec/portfolio');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { burnTotals } = require('../db/burns');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { failingOnce, dbOverriding } = require('../../test/helpers/dbProxy');

// The burn's half of the booking (src/burn/book.js): every filled trade, paper or live, carries what
// it owes (BURN_PCT of the tokens it traded) from the moment it is booked; a paper fill burns at
// once, from the paper row, with no transaction. Each exactly once, whatever fails part way.

const E18 = 10n ** 18n;
const NOW_MS = Date.parse('2026-12-01T12:00:00Z');
const HASH = `0x${'5e'.repeat(32)}`;
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

function bookingFor({ env = { BURN_PCT: '1' }, agentDb = db } = {}) {
  const log = quietLog();
  const p = createPendingTrades({ db: agentDb, config: liveConfig(env), log, now: () => NOW_MS, ctxs: { trading: { repo: { findSend: async () => null }, read: { call: async () => null } } } });
  p.setPool(poolInfoFixture(), 0);
  return { ...p, log };
}

const decisionOf = (id, mode) => db.collection('decisions').insertOne({ id, at: new Date(NOW_MS), mode, outcome: `${mode}_pending`, proposal: null, checks: [], tradeId: null, error: null });
// A filled trade, written `booked: false` as step 2 or step 12 leaves one. `side` buy: `quote` for
// `tokens`; sell: `tokens` for `quote` (both in whole units).
const filled = (id, mode, { side = 'buy', tokens = 1000n, quote = 1n, status = 'filled' } = {}) => db.collection('trades').insertOne({
  id, mode, decisionId: id, side, status, blockNumber: 7, blockTime: Math.floor(NOW_MS / 1000) - 60, at: new Date(NOW_MS - 60_000),
  amountInRaw: String((side === 'buy' ? quote : tokens) * E18), amountOutRaw: String((side === 'buy' ? tokens : quote) * E18),
  quoteRaw: status === 'filled' ? String(quote * E18) : '0', tokenRaw: status === 'filled' ? String(tokens * E18) : '0',
  expectedOutRaw: '1', minOutRaw: '1', impactBps: 1, feeRaw: '0', creatorPartRaw: '0', gasWei: '0', txHash: mode === 'live' ? HASH : null, booked: false, bookNote: null,
});
const tradeOf = (id) => db.collection('trades').findOne({ id });
const burnsOf = (mode) => db.collection('burns').find({ mode }, { projection: { _id: 0 } }).sort({ id: 1 }).toArray();
const paperRow = (tokens = 0n) => savePortfolio(db, 'paper', { ...newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: tokens * E18, day: '2026-12-01' }) });

test('a filled live trade is stamped with 1% of the tokens it traded, once; the live row is not burned from', async () => {
  await decisionOf(1, 'live');
  await filled(1, 'live', { side: 'buy', tokens: 1000n });
  const p = bookingFor();
  await p.finishPendingTrades();
  const t = await tradeOf(1);
  assert.deepEqual([t.burnOwedRaw, t.burnBps, t.booked], [String(10n * E18), 100, true]);
  assert.equal((await getPortfolio(db, 'live')).tokenRaw, String(1000n * E18), 'live burns are sent by the burn step, from the wallet');
  assert.deepEqual(await burnsOf('live'), []);
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: 10n * E18, burnedRaw: 0n, inFlightRaw: 0n, confirmed: 0, owing: 1 });
});

test('a live sell owes 1% of the tokens sold; a reverted trade owes nothing and is not stamped', async () => {
  await decisionOf(1, 'live');
  await filled(1, 'live', { side: 'sell', tokens: 333n, quote: 1n });
  await decisionOf(2, 'live');
  await filled(2, 'live', { side: 'buy', status: 'reverted' });
  await bookingFor().finishPendingTrades();
  assert.equal((await tradeOf(1)).burnOwedRaw, String((333n * E18) / 100n));
  const reverted = await tradeOf(2);
  assert.equal(reverted.booked, true);
  assert.equal('burnOwedRaw' in reverted, false);
});

test('with BURN_PCT=0 (the default) nothing is stamped and nothing is burned, paper or live', async () => {
  await decisionOf(1, 'live');
  await filled(1, 'live');
  await paperRow(0n);
  await decisionOf(2, 'paper');
  await filled(2, 'paper');
  const p = bookingFor({ env: {} });
  await p.finishPendingTrades();
  await p.finishUnbooked('paper');
  for (const id of [1, 2]) {
    const t = await tradeOf(id);
    assert.equal(t.booked, true);
    assert.equal('burnOwedRaw' in t || 'burnBps' in t, false);
  }
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, String(1000n * E18));
  assert.equal(await db.collection('burns').countDocuments(), 0);
});

test('a stamp is kept: a trade stamped at 1% keeps it when it is booked again at another BURN_PCT', async () => {
  await decisionOf(1, 'live');
  await filled(1, 'live', { tokens: 1000n });
  await db.collection('trades').updateOne({ id: 1 }, { $set: { burnOwedRaw: '123', burnBps: 100 } });
  await bookingFor({ env: { BURN_PCT: '5' } }).finishPendingTrades();
  const t = await tradeOf(1);
  assert.deepEqual([t.burnOwedRaw, t.burnBps], ['123', 100]);
});

test('a paper buy burns 1% of the tokens received at once: the paper row holds 99%, and one confirmed paper burn says so', async () => {
  await paperRow(0n);
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'buy', tokens: 1000n });
  const p = bookingFor();
  await p.finishUnbooked('paper');
  await p.finishUnbooked('paper');
  const paper = await getPortfolio(db, 'paper');
  assert.deepEqual([paper.tokenRaw, paper.bookedTradeIds], [String(990n * E18), [1]]);
  const burns = await burnsOf('paper');
  assert.equal(burns.length, 1);
  assert.deepEqual(
    [burns[0].status, burns[0].tradeId, burns[0].amountRaw, burns[0].burnedRaw, burns[0].txHash],
    ['confirmed', 1, String(10n * E18), String(10n * E18), null],
  );
  assert.deepEqual(await burnTotals(db, 'paper'), { owedRaw: 10n * E18, burnedRaw: 10n * E18, inFlightRaw: 0n, confirmed: 1, owing: 1 });
  const events = await db.collection('events').find({ type: 'burn_confirmed' }).toArray();
  assert.equal(events.length, 1, 'one burn_confirmed, for the one burn');
  assert.equal(events[0].data.id, burns[0].id);
});

test('a paper sell burns 1% of the tokens sold from what the row still holds', async () => {
  await paperRow(1000n);
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'sell', tokens: 500n, quote: 1n });
  await bookingFor().finishUnbooked('paper');
  const paper = await getPortfolio(db, 'paper');
  assert.equal(paper.tokenRaw, String(495n * E18), '1000 − 500 sold − 5 burned');
  assert.equal((await burnsOf('paper'))[0].amountRaw, String(5n * E18));
});

test('a paper sell of everything held owes its 1% to the next fill, which burns it with its own: never more than the row holds', async () => {
  await paperRow(1000n);
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'sell', tokens: 1000n, quote: 1n });
  const p = bookingFor();
  await p.finishUnbooked('paper');
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, '0');
  assert.deepEqual(await burnsOf('paper'), [], 'nothing held: nothing burned yet');
  assert.equal((await tradeOf(1)).burnOwedRaw, String(10n * E18));
  await decisionOf(2, 'paper');
  await filled(2, 'paper', { side: 'buy', tokens: 100n });
  await p.finishUnbooked('paper');
  // Owed: 10 (the sell) + 1 (the buy); held after the buy: 100. One burn of 11.
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, String(89n * E18));
  const burns = await burnsOf('paper');
  assert.deepEqual(burns.map((b) => [b.tradeId, b.amountRaw]), [[2, String(11n * E18)]]);
  assert.deepEqual(await burnTotals(db, 'paper'), { owedRaw: 11n * E18, burnedRaw: 11n * E18, inFlightRaw: 0n, confirmed: 1, owing: 2 });
});

test('a paper burn is capped by what the row holds after the fill, and the rest stays owed', async () => {
  await paperRow(0n);
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'buy', tokens: 1000n });
  // An earlier sell's owed that nothing could burn yet: 2000 tokens' worth (20).
  await db.collection('trades').insertOne({ id: 9, mode: 'paper', status: 'filled', side: 'sell', tokenRaw: String(2000n * E18), burnOwedRaw: String(2000n * E18), booked: true });
  await bookingFor().finishUnbooked('paper');
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, '0', 'all 1000 burned: the owed was 2010');
  const t = await burnTotals(db, 'paper');
  assert.deepEqual([t.owedRaw, t.burnedRaw], [2010n * E18, 1000n * E18]);
});

test('a paper booking that fails after its burn is written books the fill and the burn once, on the retry', async () => {
  await paperRow(0n);
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'buy', tokens: 1000n });
  const failing = bookingFor({ agentDb: failingOnce(db, 'portfolio', 'replaceOne') });
  await assert.rejects(failing.finishUnbooked('paper'), /portfolio\.replaceOne failed/);
  assert.equal((await burnsOf('paper')).length, 1, 'the burn row was written first');
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, '0', 'the row was not saved');
  assert.equal((await tradeOf(1)).booked, false);
  const p = bookingFor();
  await p.finishUnbooked('paper');
  await p.finishUnbooked('paper');
  const paper = await getPortfolio(db, 'paper');
  assert.deepEqual([paper.tokenRaw, paper.bookedTradeIds], [String(990n * E18), [1]]);
  const burns = await burnsOf('paper');
  assert.equal(burns.length, 1);
  assert.equal(burns[0].amountRaw, String(10n * E18));
  // Its event goes out with the booking that took it off the row, once.
  const events = await db.collection('events').find({ type: 'burn_confirmed' }).toArray();
  assert.deepEqual(events.map((e) => e.data.id), [burns[0].id]);
});

test('a paper burn written before a failed save comes off the row on the retry, whatever BURN_PCT is now', async () => {
  await paperRow(0n);
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'buy', tokens: 1000n });
  await assert.rejects(bookingFor({ agentDb: failingOnce(db, 'portfolio', 'replaceOne') }).finishUnbooked('paper'), /portfolio\.replaceOne failed/);
  // The restart comes up with BURN_PCT=0: no new burn, but the one written is the record.
  await bookingFor({ env: { BURN_PCT: '0' } }).finishUnbooked('paper');
  const paper = await getPortfolio(db, 'paper');
  assert.equal(BigInt(paper.tokenRaw), 1000n * E18 - (await burnTotals(db, 'paper')).burnedRaw);
  assert.deepEqual([paper.tokenRaw, paper.bookedTradeIds], [String(990n * E18), [1]]);
  assert.equal((await burnsOf('paper')).length, 1);
  assert.equal(await db.collection('events').countDocuments({ type: 'burn_confirmed' }), 1);
});

test('a paper booking saved with its burn whose trade was not marked booked sends the burn\'s event with the trade\'s, on the retry', async () => {
  await paperRow(0n);
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'buy', tokens: 1000n });
  // The save goes through; marking the trade booked fails, so no event of the booking was sent.
  let failed = false;
  const agentDb = dbOverriding(db, 'trades', 'updateOne', (call, args) => {
    if (!failed && args[1] && args[1].$set && args[1].$set.booked === true) {
      failed = true;
      return Promise.reject(new Error('trades.updateOne failed'));
    }
    return call(...args);
  });
  await assert.rejects(bookingFor({ agentDb }).finishUnbooked('paper'), /trades\.updateOne failed/);
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, String(990n * E18), 'saved with its burn');
  assert.equal(await db.collection('events').countDocuments(), 0);
  const p = bookingFor();
  await p.finishUnbooked('paper');
  await p.finishUnbooked('paper');
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, String(990n * E18), 'not burned twice');
  assert.equal((await tradeOf(1)).booked, true);
  const [burn] = await burnsOf('paper');
  const events = await db.collection('events').find({ type: { $in: ['trade', 'burn_confirmed'] } }).sort({ seq: 1 }).toArray();
  assert.deepEqual(events.map((e) => [e.type, e.data.id]), [['trade', 1], ['burn_confirmed', burn.id]]);
});

test('a paper burn is a cost in the P&L: its tokens leave at the average cost, so realized P&L falls by what the capital lost', async () => {
  const near = (actual, expected, what) => assert.ok(Math.abs(Number(actual) - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
  await paperRow(0n);
  // 100 quote for 100000 tokens (average cost 0.001), 1% of them burned: 1000 tokens, a cost of 1.
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'buy', tokens: 100_000n, quote: 100n });
  const p = bookingFor();
  await p.finishUnbooked('paper');
  let paper = await getPortfolio(db, 'paper');
  assert.equal(paper.tokenRaw, String(99_000n * E18));
  near(paper.avgCost, 0.001, 'the average cost is the one paid');
  near(paper.realizedQuote, -1, 'realized');
  near(paper.today.realizedQuote, -1, 'realized today');
  // The rest sold at the price paid: no gain or loss of its own, so the P&L is the burn, as the capital is.
  await decisionOf(2, 'paper');
  await filled(2, 'paper', { side: 'sell', tokens: 99_000n, quote: 99n });
  await p.finishUnbooked('paper');
  paper = await getPortfolio(db, 'paper');
  assert.deepEqual([paper.quoteRaw, paper.tokenRaw], [String(99n * E18), '0'], 'the capital lost 1');
  near(paper.realizedQuote, -1, 'realized');
  near(paper.today.realizedQuote, -1, 'realized today');
});

test('a paper burn event that fails is logged; the fill and the burn are booked all the same', async () => {
  await paperRow(0n);
  await decisionOf(1, 'paper');
  await filled(1, 'paper', { side: 'buy', tokens: 1000n });
  const p = bookingFor({ agentDb: failingOnce(db, 'events', 'insertOne') });
  await p.finishUnbooked('paper');
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, String(990n * E18));
  assert.equal((await tradeOf(1)).booked, true);
  assert.ok(p.log.lines.some((l) => l.level === 'warn' && /events were not sent/.test(l.message)));
});

test('paper and live are counted apart: a live trade\'s owed is never burned from the paper row', async () => {
  await paperRow(1000n);
  await decisionOf(1, 'live');
  await filled(1, 'live', { side: 'buy', tokens: 5000n });
  await decisionOf(2, 'paper');
  await filled(2, 'paper', { side: 'buy', tokens: 100n });
  const p = bookingFor();
  await p.finishPendingTrades();
  await p.finishUnbooked('paper');
  assert.equal((await getPortfolio(db, 'paper')).tokenRaw, String(1099n * E18), '1000 + 100 − 1: only the paper buy\'s own 1%');
  assert.deepEqual((await burnTotals(db, 'live')).owedRaw, 50n * E18);
  assert.deepEqual((await burnTotals(db, 'paper')).owedRaw, 1n * E18);
});
