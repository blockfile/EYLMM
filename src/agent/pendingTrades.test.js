'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity } = require('ethers');
const { createPendingTrades } = require('./pendingTrades');
const { newPortfolio } = require('../exec/portfolio');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { failingOnce } = require('../../test/helpers/dbProxy');

// hd-15, s1b-41: a live trade that step 2 or a settle moved out of pending is booked onto the live
// row exactly once, even when its booking fails part way (a crash, an event that throws, the
// database): the trade is written `booked: false` with its final fields, step 2 books what is left
// so, and the row keeps the ids it booked (bookedTradeIds), so nothing is booked twice.

const E18 = 10n ** 18n;
const NOW_MS = Date.parse('2026-12-01T12:00:00Z');
const HASH = `0x${'5e'.repeat(32)}`;
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// The trading context these tests need: the send ledger answers `rows[cycleId]` (none: no row, so
// a pending trade is booked reverted), and the node answers the latest block at NOW_MS only (no
// receipt).
function tradingCtx(rows = {}) {
  return {
    repo: { findSend: async ({ cycleId }) => rows[cycleId] || null },
    read: {
      call: async (method) => {
        if (method === 'eth_getBlockByNumber') return { number: '0x10', timestamp: toQuantity(Math.floor(NOW_MS / 1000)), baseFeePerGas: '0x0' };
        throw new Error(`fake: ${method} unavailable`);
      },
    },
  };
}

function pendingTradesFor({ agentDb = db, rows = {} } = {}) {
  const log = quietLog();
  const p = createPendingTrades({ db: agentDb, config: liveConfig(), log, now: () => NOW_MS, ctxs: { trading: tradingCtx(rows) } });
  p.setPool(poolInfoFixture(), 0);
  return { ...p, log };
}

const decision = (id) => db.collection('decisions').insertOne({ id, at: new Date(NOW_MS), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: id, error: null });
// A live buy of 1 for 1000 tokens, filled and written, but not yet booked on the live row.
const unbookedBuy = (id) => db.collection('trades').insertOne({
  id, mode: 'live', decisionId: id, side: 'buy', status: 'filled', blockNumber: 7, blockTime: Math.floor(NOW_MS / 1000) - 60, at: new Date(NOW_MS - 60_000),
  amountInRaw: String(E18), amountOutRaw: String(1000n * E18), quoteRaw: String(E18), tokenRaw: String(1000n * E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
  impactBps: 1, feeRaw: '0', creatorPartRaw: '0', gasWei: '0', txHash: HASH, booked: false,
});
const tradeOf = (id) => db.collection('trades').findOne({ id });

test('a filled trade left unbooked is booked once at step 2, and a second pass changes nothing', async () => {
  await decision(1);
  await unbookedBuy(1);
  const p = pendingTradesFor();
  await p.finishPendingTrades();
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.tokenRaw, live.bookedTradeIds, live.today.trades], [String(1000n * E18), [1], 1]);
  assert.equal((await tradeOf(1)).booked, true);
  assert.equal((await db.collection('decisions').findOne({ id: 1 })).outcome, 'live_filled');
  const events = await db.collection('events').find().sort({ seq: 1 }).toArray();
  assert.deepEqual(events.map((e) => [e.type, e.data.id]), [['decision', 1], ['trade', 1]]);
  assert.equal(events[1].data.booked, true);

  await p.finishPendingTrades();
  assert.deepEqual(await getPortfolio(db, 'live'), live);
  assert.equal(await db.collection('events').countDocuments(), 2, 'nothing more was sent');
});

test('a trade already in bookedTradeIds is only marked booked', async () => {
  await decision(1);
  await unbookedBuy(1);
  // A crash after the row was saved and before the trade was marked: the row already holds it.
  await savePortfolio(db, 'live', {
    ...newPortfolio({ startQuoteRaw: 0n, day: '2026-12-01' }), quoteRaw: String(-E18), tokenRaw: String(1000n * E18), avgCost: 0.001, bookedTradeIds: [1],
  });
  const before = await getPortfolio(db, 'live');
  await pendingTradesFor().finishPendingTrades();
  assert.deepEqual(await getPortfolio(db, 'live'), before);
  assert.equal((await tradeOf(1)).booked, true);
  assert.equal((await db.collection('decisions').findOne({ id: 1 })).outcome, 'live_filled');
});

test('an event that fails does not stop the booking', async () => {
  for (const id of [1, 2]) {
    await decision(id);
    await unbookedBuy(id);
  }
  const p = pendingTradesFor({ agentDb: failingOnce(db, 'events', 'insertOne') });
  await p.finishPendingTrades();
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.bookedTradeIds, live.tokenRaw, live.today.trades], [[1, 2], String(2000n * E18), 2]);
  assert.deepEqual([(await tradeOf(1)).booked, (await tradeOf(2)).booked], [true, true]);
  const warns = p.log.lines.filter((l) => l.level === 'warn');
  assert.equal(warns.length, 1);
  assert.match(warns[0].message, /live trade #1 \(decision #1\) is booked, but its events were not sent: events\.insertOne failed/);
});

test('a settle whose booking throws is still applied and booked later', async () => {
  await decision(1);
  await db.collection('trades').insertOne({
    id: 1, mode: 'live', decisionId: 1, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: HASH, at: new Date(NOW_MS - 3_600_000), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  const p = pendingTradesFor({ agentDb: failingOnce(db, 'portfolio', 'replaceOne'), rows: { 'trade:1': { status: 'mined', hash: HASH } } });
  const out = await p.settleHook({ tradeId: 1, amountOutRaw: String(995n * E18), reason: 'read on the explorer' });
  assert.equal(out.reject, undefined);
  assert.deepEqual([out.result.tradeId, out.result.status, out.result.amountOutRaw], [1, 'filled', String(995n * E18)]);
  assert.match(out.result.note, /^settled by the operator; .*; its booking failed \(portfolio\.replaceOne failed\) and step 2 books it on a later tick$/);
  let t = await tradeOf(1);
  assert.deepEqual([t.status, t.settledBy, t.booked], ['filled', 'operator', false]);
  assert.equal(await getPortfolio(db, 'live'), null, 'nothing booked yet');
  assert.ok(p.log.lines.some((l) => l.level === 'error' && /live trade #1 \(decision #1\) .*its booking failed/.test(l.message)));

  await p.finishPendingTrades();
  t = await tradeOf(1);
  const live = await getPortfolio(db, 'live');
  assert.equal(t.booked, true);
  assert.deepEqual([live.tokenRaw, live.bookedTradeIds, live.today.trades], [String(995n * E18), [1], 1]);
  assert.equal((await db.collection('decisions').findOne({ id: 1 })).outcome, 'live_filled');
});

test('a trade that becomes stuck while its events fail never stops the other pending trades', async () => {
  const pending = (id, over) => db.collection('trades').insertOne({
    id, mode: 'live', decisionId: id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: HASH, at: new Date(NOW_MS), ...over,
  });
  // Trade 1's swap is mined, but its receipt cannot be read, on the read that makes it stuck.
  await pending(1, { resolveAttempts: 9, resolveError: 'rpc down' });
  // Trade 2's swap has no ledger row: it never went out, and is booked reverted.
  await decision(2);
  await pending(2, {});
  const p = pendingTradesFor({ agentDb: failingOnce(db, 'events', 'insertOne'), rows: { 'trade:1': { status: 'mined', hash: HASH } } });
  await p.finishPendingTrades();
  const one = await tradeOf(1);
  assert.deepEqual([one.status, one.resolveAttempts, one.stuck], ['pending', 10, true]);
  const two = await tradeOf(2);
  assert.deepEqual([two.status, two.booked], ['reverted', true]);
  assert.ok(p.log.lines.some((l) => l.level === 'error' && /trade #1 .*is stuck/.test(l.message)));
  const warns = p.log.lines.filter((l) => l.level === 'warn');
  assert.equal(warns.length, 1);
  assert.match(warns[0].message, /pending live trade #1 \(decision #1\) is stuck, but its events were not sent: events\.insertOne failed/);
});

// C1: step 12's paper fills go through the same booking. A paper trade a crash left `booked:
// false` (after its insert, before its row was saved) is booked once onto the paper row, never the
// live one; with no paper row yet it waits for step 9 to start one.
test('C1: a paper trade left unbooked is booked once onto the paper row, and waits while there is no paper row', async () => {
  await db.collection('decisions').insertOne({ id: 1, at: new Date(NOW_MS), mode: 'paper', outcome: 'paper_filled', proposal: null, checks: [], tradeId: null, error: null });
  await db.collection('trades').insertOne({
    id: 1, mode: 'paper', decisionId: 1, side: 'buy', status: 'filled', blockNumber: 7, blockTime: Math.floor(NOW_MS / 1000) - 60, at: new Date(NOW_MS - 60_000),
    amountInRaw: String(E18), amountOutRaw: String(1000n * E18), quoteRaw: String(E18), tokenRaw: String(1000n * E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, feeRaw: '0', creatorPartRaw: '0', gasWei: '0', txHash: null, booked: false, bookNote: null,
  });
  const p = pendingTradesFor();
  await p.finishUnbooked('paper');
  assert.equal(await getPortfolio(db, 'paper'), null, 'no paper row is started here');
  assert.equal((await tradeOf(1)).booked, false);

  await savePortfolio(db, 'paper', newPortfolio({ startQuoteRaw: 100n * E18, day: '2026-12-01' }));
  await p.finishUnbooked('paper');
  await p.finishUnbooked('paper');
  const paper = await getPortfolio(db, 'paper');
  assert.deepEqual([paper.quoteRaw, paper.tokenRaw, paper.bookedTradeIds, paper.today.trades], [String(99n * E18), String(1000n * E18), [1], 1]);
  assert.equal(await getPortfolio(db, 'live'), null, 'the live row is never touched');
  assert.equal((await tradeOf(1)).booked, true);
  const decision = await db.collection('decisions').findOne({ id: 1 });
  assert.deepEqual([decision.outcome, decision.tradeId, decision.error], ['paper_filled', 1, null]);
});

// L15: the note a booking gives its decision is stored on the trade with `booked: false`
// (bookNote), so a booking a later tick finishes writes it too, not only the outcome.
test('L15: a pending trade booked on a later tick still gives its decision the note', async () => {
  await decision(1);
  await db.collection('trades').insertOne({
    id: 1, mode: 'live', decisionId: 1, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: HASH, at: new Date(NOW_MS),
  });
  // No ledger row: the swap never went out, and it is booked reverted with a note saying so. The
  // decision's update fails on the first pass, before anything is booked.
  const p = pendingTradesFor({ agentDb: failingOnce(db, 'decisions', 'updateOne') });
  await assert.rejects(p.finishPendingTrades(), /decisions\.updateOne failed/);
  const t = await tradeOf(1);
  assert.deepEqual([t.status, t.booked, t.bookNote], ['reverted', false, 'no ledger row for the swap: it never went out']);
  await p.finishPendingTrades();
  assert.equal((await tradeOf(1)).booked, true);
  const d = await db.collection('decisions').findOne({ id: 1 });
  assert.deepEqual([d.outcome, d.error], ['live_reverted', 'no ledger row for the swap: it never went out']);
});

test('L15: a settle whose booking fails before its decision is written gives the decision its note on the later booking', async () => {
  await decision(1);
  await db.collection('trades').insertOne({
    id: 1, mode: 'live', decisionId: 1, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: HASH, at: new Date(NOW_MS - 3_600_000), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  const p = pendingTradesFor({ agentDb: failingOnce(db, 'decisions', 'updateOne'), rows: { 'trade:1': { status: 'mined', hash: HASH } } });
  const out = await p.settleHook({ tradeId: 1, amountOutRaw: String(995n * E18), reason: 'read on the explorer' });
  assert.match(out.result.note, /its booking failed/);
  assert.equal((await tradeOf(1)).booked, false);
  await p.finishPendingTrades();
  const d = await db.collection('decisions').findOne({ id: 1 });
  assert.equal(d.outcome, 'live_filled');
  assert.match(d.error, /^settled by the operator; its receipt could not be read, so gas is booked as 0/);
  assert.equal((await tradeOf(1)).bookNote, d.error);
});

// Stage 3 spec §A8.3 (Task 13, from the merge): a paper fill's cost basis is averaged over the whole
// inventory, the band book's tokens too (idle, each mark's holdings and uncollected token fees),
// from the row as stored.
test('a paper buy on a row with a band book averages its cost over every token the row holds', async () => {
  await db.collection('decisions').insertOne({ id: 1, at: new Date(NOW_MS), mode: 'paper', outcome: 'paper_filled', proposal: null, checks: [], tradeId: null, error: null });
  await db.collection('trades').insertOne({
    id: 1, mode: 'paper', decisionId: 1, side: 'buy', status: 'filled', blockNumber: 7, blockTime: Math.floor(NOW_MS / 1000) - 60, at: new Date(NOW_MS - 60_000),
    amountInRaw: String(2n * E18), amountOutRaw: String(1000n * E18), quoteRaw: String(2n * E18), tokenRaw: String(1000n * E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, feeRaw: '0', creatorPartRaw: '0', gasWei: '0', txHash: null, booked: false, bookNote: null,
  });
  // 1000 trading tokens, 500 idle in the book, a band holding 300 with 200 uncollected: 2000 at 0.001.
  await savePortfolio(db, 'paper', {
    ...newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: 1000n * E18, day: '2026-12-01', avgCost: 0.001 }),
    bands: { quoteRaw: '0', tokenRaw: String(500n * E18), marks: { 1: { sqrtPriceX96: '1', quoteRaw: '0', tokenRaw: String(300n * E18), feesQuoteRaw: '0', feesTokenRaw: String(200n * E18) } } },
  });
  await pendingTradesFor().finishUnbooked('paper');
  const paper = await getPortfolio(db, 'paper');
  assert.equal(paper.tokenRaw, String(2000n * E18));
  assert.ok(Math.abs(paper.avgCost - 4 / 3000) < 1e-15, `(0.001 × 2000 + 2) / 3000, not over the trading part alone: ${paper.avgCost}`);
});
