'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { dbOverriding } = require('../../test/helpers/dbProxy');
const { priceMoveBps } = require('../market/price');
const { insertTrade, insertTradeOnce, hasPendingTrade, tradesPage, tradeStats } = require('./trades');

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => { await db.collection('trades').deleteMany({}); });

const E18 = 10n ** 18n;
const NOW = 100000; // chain time of the latest read
const q = (n) => (BigInt(n) * E18).toString();
// Each trade its own decision by default: trades.decisionId is unique (one trade per decision).
let nextDecision = 1000;
const trade = (o) => ({ mode: 'paper', decisionId: (nextDecision += 1), side: 'buy', status: 'filled', blockNumber: 1, blockTime: NOW - 10, amountInRaw: q(1), amountOutRaw: '0', quoteRaw: q(1), tokenRaw: '0', price: 1, expectedOutRaw: '0', minOutRaw: '0', slippageBps: 0, impactBps: 0, feeRaw: '0', gasWei: '0', txHash: null, at: new Date(), ...o });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const stats = () => tradeStats(db, { mode: 'paper', blockTimeNow: NOW, quoteDecimals: 18 });

test('insertTrade assigns ids; tradesPage is newest first, by mode, with before', async () => {
  const a = await insertTrade(db, trade({ amountInRaw: 5n }));
  const b = await insertTrade(db, trade({ mode: 'live' }));
  const c = await insertTrade(db, trade({}));
  assert.ok(a.id < b.id && b.id < c.id);
  assert.equal((await db.collection('trades').findOne({ id: a.id })).amountInRaw, '5');
  assert.deepEqual((await tradesPage(db, { mode: 'paper' })).map((t) => t.id), [c.id, a.id]);
  assert.deepEqual((await tradesPage(db, { limit: 1, before: c.id })).map((t) => t.id), [b.id]);
});

test('tradeStats on the chain clock: windows, a pending buy landing now, reverts counted only as attempts', async () => {
  await insertTrade(db, trade({ blockTime: NOW - 4000, quoteRaw: q(10), impactBps: 30 }));
  await insertTrade(db, trade({ side: 'sell', blockTime: NOW - 1000, quoteRaw: q(4), impactBps: 20 }));
  await insertTrade(db, trade({ status: 'reverted', blockTime: NOW - 500, quoteRaw: '0', amountInRaw: q(5), impactBps: 50 }));
  await insertTrade(db, trade({ status: 'pending', blockTime: null, blockNumber: null, quoteRaw: '0', amountInRaw: q(2), impactBps: 10 }));
  await insertTrade(db, trade({ blockTime: NOW - 90000, quoteRaw: q(100) }));
  await insertTrade(db, trade({ mode: 'live', side: 'sell', blockTime: NOW - 10, quoteRaw: q(7) }));
  const s = await stats();
  assert.deepEqual(s, {
    lastBuyAt: new Date(NOW * 1000),
    lastSellAt: new Date((NOW - 1000) * 1000),
    lastTradeAt: new Date(NOW * 1000),
    tradesLastHour: 3,
    ourImpact60mBps: 30,
    ourVol60mQuote: 6,
    netBuy24hQuote: 8,
  });
});

test('without a pending trade, the last buy is the last filled buy and the last trade may be a revert', async () => {
  await insertTrade(db, trade({ blockTime: NOW - 4000 }));
  await insertTrade(db, trade({ status: 'reverted', blockTime: NOW - 500, quoteRaw: '0' }));
  const s = await stats();
  assert.deepEqual(s.lastBuyAt, new Date((NOW - 4000) * 1000));
  assert.deepEqual(s.lastTradeAt, new Date((NOW - 500) * 1000));
  assert.equal(s.lastSellAt, null);
});

test('a pending sell counts as a sell now but never lowers net buying', async () => {
  await insertTrade(db, trade({ blockTime: NOW - 2000, quoteRaw: q(10) }));
  await insertTrade(db, trade({ side: 'sell', status: 'pending', blockTime: null, quoteRaw: '0', amountInRaw: q(9000), expectedOutRaw: q(9) }));
  const s = await stats();
  assert.deepEqual(s.lastSellAt, new Date(NOW * 1000));
  assert.equal(s.netBuy24hQuote, 10);
  assert.equal(s.ourVol60mQuote, 19);
});

// Final review item 1: a filled trade booked with no block time (an operator settle that could not
// read it, before the settle always gave one) dropped out of every window and gap: the recent query
// never matches null, and the last-side sort puts null last. It counts by its own `at`, and as now
// when that is not a time either. A reverted one moved nothing: it counts only as an attempt
// (in the hour, and as the last trade), by its `at` too (hd-3b).
test('a filled trade with no block time counts by its at: the last buy, in the hour, in net buying; unknown at too, as now', async () => {
  const atSec = (sec) => new Date(sec * 1000);
  await insertTrade(db, trade({ blockTime: NOW - 4000, quoteRaw: q(10) }));
  await insertTrade(db, trade({ side: 'sell', blockTime: NOW - 2000, quoteRaw: q(4) }));
  await insertTrade(db, trade({ blockTime: null, blockNumber: null, at: atSec(NOW - 100), quoteRaw: q(3), impactBps: 7 }));
  await insertTrade(db, trade({ status: 'reverted', blockTime: null, at: atSec(NOW - 50), quoteRaw: '0', amountInRaw: q(5) }));
  let s = await stats();
  assert.deepEqual(s, {
    lastBuyAt: atSec(NOW - 100),
    lastSellAt: atSec(NOW - 2000),
    lastTradeAt: atSec(NOW - 50),
    tradesLastHour: 3,
    ourImpact60mBps: 7,
    ourVol60mQuote: 7,
    netBuy24hQuote: 9,
  });

  // Any blockTime that is not a finite number is unknown: a sell with NaN counts by its at; one
  // with no at that is a time counts as now.
  await insertTrade(db, trade({ side: 'sell', blockTime: Number.NaN, at: atSec(NOW - 30), quoteRaw: q(2) }));
  s = await stats();
  assert.deepEqual([s.lastSellAt, s.lastTradeAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW - 30), atSec(NOW - 30), 4, 7]);
  await insertTrade(db, trade({ side: 'sell', blockTime: 'soon', at: null, quoteRaw: q(1) }));
  s = await stats();
  assert.deepEqual([s.lastSellAt, s.lastTradeAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW), atSec(NOW), 5, 6]);
  // Nor is Infinity, a date, a boolean or an object.
  for (const [i, blockTime] of [Infinity, new Date(5), true, { n: 1 }].entries()) await insertTrade(db, trade({ blockTime, at: atSec(NOW - 40 - i), quoteRaw: q(1) }));
  s = await stats();
  assert.deepEqual([s.lastBuyAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW - 40), 9, 10]);

  // One older than the day by its at is still the last sell, and in no window.
  await db.collection('trades').deleteMany({});
  await insertTrade(db, trade({ side: 'sell', blockTime: null, at: atSec(NOW - 90000), quoteRaw: q(8) }));
  s = await stats();
  assert.deepEqual([s.lastSellAt, s.lastTradeAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW - 90000), atSec(NOW - 90000), 0, 0]);

  // A blockTime of 0 or less is no time either (a node's 0 is 1970): each counts by its at (hd-3a).
  await db.collection('trades').deleteMany({});
  for (const blockTime of [0, -5]) await insertTrade(db, trade({ blockTime, at: atSec(NOW - 120), quoteRaw: q(2) }));
  s = await stats();
  assert.deepEqual([s.lastBuyAt, s.lastTradeAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW - 120), atSec(NOW - 120), 2, 4]);
});

// hd-3b: a reverted trade with no block (a refused or dropped swap, booked from its ledger row) is
// still an attempt: it counts in the hour and as the last trade, by its own at, and nowhere else.
test('a reverted trade with no block time counts as an attempt by its at: in the hour and as the last trade, not in net buying or the last side', async () => {
  const atSec = (sec) => new Date(sec * 1000);
  await insertTrade(db, trade({ blockTime: NOW - 4000, quoteRaw: q(10) }));
  await insertTrade(db, trade({ side: 'sell', blockTime: NOW - 2000, quoteRaw: q(4) }));
  const before = await stats();
  await insertTrade(db, trade({ status: 'reverted', blockTime: null, blockNumber: null, at: atSec(NOW - 300), quoteRaw: '0', amountInRaw: q(5), impactBps: 9 }));
  assert.deepEqual(await stats(), { ...before, lastTradeAt: atSec(NOW - 300), tradesLastHour: before.tradesLastHour + 1 });
});

// s1b-8: the windows are open at their far end: a trade exactly 3,600 s (86,400 s) old is out of
// the hour (the day), and one a second younger is in.
test('a trade exactly an hour old is out of the hour, and one exactly a day old out of the day; a second younger, each is in', async () => {
  await insertTrade(db, trade({ blockTime: NOW - 3600, quoteRaw: q(1), impactBps: 1 }));
  await insertTrade(db, trade({ blockTime: NOW - 3599, quoteRaw: q(2), impactBps: 2 }));
  await insertTrade(db, trade({ blockTime: NOW - 86400, quoteRaw: q(4) }));
  await insertTrade(db, trade({ blockTime: NOW - 86399, quoteRaw: q(8) }));
  const s = await stats();
  assert.deepEqual([s.tradesLastHour, s.ourImpact60mBps, s.ourVol60mQuote, s.netBuy24hQuote], [1, 2, 2, 11]);
});

// hd-3c: the last-side lookups are served by an index in their own sort order, so each reads a
// handful of trades however many there are (the ledger measured 4,293 of 5,000 keys per lookup).
test('the last-buy, last-sell and last-trade lookups examine a handful of trades, not all of them', async () => {
  const col = db.collection('trades');
  await col.insertMany(Array.from({ length: 600 }, (_, i) => ({ ...trade({ side: i % 2 ? 'sell' : 'buy', blockTime: NOW - 600 + i }), id: 50000 + i })));
  for (const [side, settled] of [[{ side: 'buy' }, ['filled']], [{ side: 'sell' }, ['filled']], [{}, ['filled', 'reverted']]]) {
    const plan = await col.find({ mode: 'paper', ...side, status: { $in: settled }, blockTime: { $gt: 0, $lt: Infinity } })
      .sort({ blockTime: -1, id: -1 }).limit(1).explain('executionStats');
    const examined = plan.executionStats.totalDocsExamined;
    assert.ok(examined <= 5, `${JSON.stringify(side)}: ${examined} trades examined`);
  }
});

test('no trades yet gives nulls and zeros', async () => {
  assert.deepEqual(await stats(), { lastBuyAt: null, lastSellAt: null, lastTradeAt: null, tradesLastHour: 0, ourImpact60mBps: 0, ourVol60mQuote: 0, netBuy24hQuote: 0 });
});

test('insertTradeOnce keeps one trade per decision: a pending one is completed, a settled one is left as it is', async () => {
  const first = await insertTradeOnce(db, trade({ mode: 'live', decisionId: 7, status: 'pending', quoteRaw: null, txHash: '0xab' }));
  assert.equal(first.changed, true);
  const done = await insertTradeOnce(db, trade({ mode: 'live', decisionId: 7, status: 'filled', txHash: '0xab' }));
  assert.deepEqual([done.changed, done.trade.id, done.trade.status], [true, first.trade.id, 'filled']);
  // liveSwap answers a mined swap again with the same fill: nothing is added, nothing is booked twice.
  const again = await insertTradeOnce(db, trade({ mode: 'live', decisionId: 7, status: 'pending', txHash: '0xab' }));
  assert.deepEqual([again.changed, again.trade.id, again.trade.status], [false, first.trade.id, 'filled']);
  assert.equal(await db.collection('trades').countDocuments({ decisionId: 7 }), 1);
  // Without a decision there is nothing to match: each call inserts.
  await insertTradeOnce(db, trade({ decisionId: null }));
  await insertTradeOnce(db, trade({ decisionId: null }));
  assert.equal(await db.collection('trades').countDocuments({ decisionId: null }), 2);
});

// Two writers racing (check-then-insert): the first findOne sees nothing, then the unique index
// on decisionId rejects the insert. insertTradeOnce must still keep one trade per decision.
function racingDb() {
  let hide = 1;
  return dbOverriding(db, 'trades', 'findOne', (call, args) => (hide-- > 0 ? Promise.resolve(null) : call(...args)));
}

test('insertTradeOnce stays one trade per decision when the unique index rejects a racing insert', async () => {
  const first = await insertTradeOnce(db, trade({ mode: 'live', decisionId: 8, status: 'pending', quoteRaw: null, txHash: '0xcd' }));
  const done = await insertTradeOnce(racingDb(), trade({ mode: 'live', decisionId: 8, status: 'filled', txHash: '0xcd' }));
  assert.deepEqual([done.changed, done.trade.id, done.trade.status], [true, first.trade.id, 'filled']);
  const again = await insertTradeOnce(racingDb(), trade({ mode: 'live', decisionId: 8, status: 'filled', txHash: '0xcd' }));
  assert.deepEqual([again.changed, again.trade.id, again.trade.status], [false, first.trade.id, 'filled']);
  assert.equal(await db.collection('trades').countDocuments({ decisionId: 8 }), 1);
});

test('hasPendingTrade says whether a mode has a trade still pending', async () => {
  assert.equal(await hasPendingTrade(db, 'live'), false);
  await insertTrade(db, trade({ mode: 'paper', status: 'pending' }));
  await insertTrade(db, trade({ mode: 'live', status: 'filled' }));
  assert.equal(await hasPendingTrade(db, 'live'), false);
  await insertTrade(db, trade({ mode: 'live', status: 'pending' }));
  assert.equal(await hasPendingTrade(db, 'live'), true);
});

test('tradeStats counts only its own mode, and with a versionId only that version\'s trades', async () => {
  await insertTrade(db, trade({ mode: 'shadow', versionId: 'v1.1', side: 'sell', blockTime: NOW - 100, quoteRaw: q(3), impactBps: 5 }));
  await insertTrade(db, trade({ mode: 'shadow', versionId: 'v1.2', blockTime: NOW - 50, quoteRaw: q(9), impactBps: 7 }));
  await insertTrade(db, trade({ mode: 'paper', versionId: 'v1.0', blockTime: NOW - 200, quoteRaw: q(2), impactBps: 1 }));
  assert.deepEqual(await stats(), {
    lastBuyAt: new Date((NOW - 200) * 1000), lastSellAt: null, lastTradeAt: new Date((NOW - 200) * 1000),
    tradesLastHour: 1, ourImpact60mBps: 1, ourVol60mQuote: 2, netBuy24hQuote: 2,
  });
  const shadow = await tradeStats(db, { mode: 'shadow', versionId: 'v1.1', blockTimeNow: NOW, quoteDecimals: 18 });
  assert.deepEqual(shadow, {
    lastBuyAt: null, lastSellAt: new Date((NOW - 100) * 1000), lastTradeAt: new Date((NOW - 100) * 1000),
    tradesLastHour: 1, ourImpact60mBps: 5, ourVol60mQuote: 3, netBuy24hQuote: -3,
  });
});

test('tradesPage without a mode lists paper and live trades only, mode shadow lists the shadow\'s; a shadow trade is never a pending paper or live one', async () => {
  const p = await insertTrade(db, trade({ mode: 'paper' }));
  const s = await insertTrade(db, trade({ mode: 'shadow', versionId: 'v1.1' }));
  const l = await insertTrade(db, trade({ mode: 'live' }));
  assert.deepEqual((await tradesPage(db, {})).map((t) => t.id), [l.id, p.id]);
  assert.deepEqual((await tradesPage(db, { limit: 1, before: l.id })).map((t) => t.id), [p.id]);
  assert.deepEqual((await tradesPage(db, { mode: 'shadow' })).map((t) => t.id), [s.id]);
  await insertTrade(db, trade({ mode: 'shadow', versionId: 'v1.1', status: 'pending' }));
  assert.equal(await hasPendingTrade(db, 'paper'), false);
  assert.equal(await hasPendingTrade(db, 'live'), false);
});

test('tradesPage refuses a before that is empty or zero', async () => {
  for (const before of ['', 0, '0']) await assert.rejects(tradesPage(db, { before }), /before: not a trade cursor/, `before ${JSON.stringify(before)}`);
});

// Support mode's frontrun_guard (support spec 4.3): the same side's price move in the last hour.
test('tradeStats with impactSide: the same side\'s price move over 60 min, pending counted, reverts and older trades left out; an unknown impact is NaN', async () => {
  await insertTrade(db, trade({ blockTime: NOW - 600, impactBps: 30 }));
  await insertTrade(db, trade({ status: 'pending', blockTime: null, blockNumber: null, quoteRaw: '0', amountInRaw: q(2), impactBps: 12 }));
  await insertTrade(db, trade({ side: 'sell', blockTime: NOW - 300, impactBps: 40 }));
  await insertTrade(db, trade({ status: 'reverted', blockTime: NOW - 200, quoteRaw: '0', impactBps: 50 }));
  await insertTrade(db, trade({ blockTime: NOW - 4000, impactBps: 70 }));
  await insertTrade(db, trade({ mode: 'live', blockTime: NOW - 100, impactBps: 90 }));
  const side = (impactSide) => tradeStats(db, { mode: 'paper', blockTimeNow: NOW, quoteDecimals: 18, impactSide });
  const buys = await side('buy');
  // each trade's slippage becomes a move first, then they add: 30 -> 60.09, 12 -> 24.0144
  near(buys.sideMove60mBps, priceMoveBps(30) + priceMoveBps(12));
  near(buys.sideMove60mBps, 84.1044);
  assert.equal(buys.ourImpact60mBps, 82, 'window_move still sums both sides\' slippage');
  near((await side('sell')).sideMove60mBps, priceMoveBps(40));
  assert.equal(Object.hasOwn(await stats(), 'sideMove60mBps'), false, 'left out without impactSide');
  assert.equal(Object.hasOwn(await stats(), 'sideImpact60mBps'), false);
  await insertTrade(db, trade({ blockTime: NOW - 60, impactBps: null }));
  assert.ok(Number.isNaN((await side('buy')).sideMove60mBps));
  near((await side('sell')).sideMove60mBps, priceMoveBps(40));
});

test('tradeStats with impactSide: a reverted, or an older than 60 min, same-side trade with an unknown impact does not block (M2)', async () => {
  await insertTrade(db, trade({ blockTime: NOW - 600, impactBps: 10 }));
  await insertTrade(db, trade({ status: 'reverted', blockTime: NOW - 200, quoteRaw: '0', impactBps: null }));
  await insertTrade(db, trade({ blockTime: NOW - 4000, impactBps: null }));
  await insertTrade(db, trade({ blockTime: NOW - 5000, impactBps: 'x' }));
  const buys = await tradeStats(db, { mode: 'paper', blockTimeNow: NOW, quoteDecimals: 18, impactSide: 'buy' });
  near(buys.sideMove60mBps, priceMoveBps(10));
  assert.ok(Number.isFinite(buys.sideMove60mBps));
});
