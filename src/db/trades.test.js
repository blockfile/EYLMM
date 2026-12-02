'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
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
const stats = () => tradeStats(db, { mode: 'paper', nowMs: NOW * 1000, blockTimeNow: NOW, quoteDecimals: 18 });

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
// when that is not a time either. A reverted one moved nothing, and stays uncounted as before.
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
    lastTradeAt: atSec(NOW - 100),
    tradesLastHour: 2,
    ourImpact60mBps: 7,
    ourVol60mQuote: 7,
    netBuy24hQuote: 9,
  });

  // Any blockTime that is not a finite number is unknown: a sell with NaN counts by its at; one
  // with no at that is a time counts as now.
  await insertTrade(db, trade({ side: 'sell', blockTime: Number.NaN, at: atSec(NOW - 30), quoteRaw: q(2) }));
  s = await stats();
  assert.deepEqual([s.lastSellAt, s.lastTradeAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW - 30), atSec(NOW - 30), 3, 7]);
  await insertTrade(db, trade({ side: 'sell', blockTime: 'soon', at: null, quoteRaw: q(1) }));
  s = await stats();
  assert.deepEqual([s.lastSellAt, s.lastTradeAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW), atSec(NOW), 4, 6]);
  // Nor is Infinity, a date, a boolean or an object.
  for (const [i, blockTime] of [Infinity, new Date(5), true, { n: 1 }].entries()) await insertTrade(db, trade({ blockTime, at: atSec(NOW - 40 - i), quoteRaw: q(1) }));
  s = await stats();
  assert.deepEqual([s.lastBuyAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW - 40), 8, 10]);

  // One older than the day by its at is still the last sell, and in no window.
  await db.collection('trades').deleteMany({});
  await insertTrade(db, trade({ side: 'sell', blockTime: null, at: atSec(NOW - 90000), quoteRaw: q(8) }));
  s = await stats();
  assert.deepEqual([s.lastSellAt, s.lastTradeAt, s.tradesLastHour, s.netBuy24hQuote], [atSec(NOW - 90000), atSec(NOW - 90000), 0, 0]);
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
  const col = db.collection('trades');
  const trades = new Proxy(col, {
    get(target, key) {
      if (key === 'findOne') return (...args) => (hide-- > 0 ? Promise.resolve(null) : target.findOne(...args));
      const v = target[key];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { collection: (name) => (name === 'trades' ? trades : db.collection(name)) };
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
  const shadow = await tradeStats(db, { mode: 'shadow', versionId: 'v1.1', nowMs: NOW * 1000, blockTimeNow: NOW, quoteDecimals: 18 });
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
