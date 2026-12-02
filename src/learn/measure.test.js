'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { insertDecision } = require('../db/decisions');
const { insertTrade } = require('../db/trades');
const { insertSwaps } = require('../db/swaps');
const { midAt, markoutsFor, costBpsFor, writeTradeMeasures, measureMode, measureAll, DUE_GRACE_SEC } = require('./measure');
const { spyDb } = require('../../test/helpers/dbProxy');

let mongo;
let db;
before(async () => { mongo = await startMongo(); db = mongo.db; });
after(async () => { await mongo.stop(); });
beforeEach(async () => {
  for (const c of ['trades', 'decisions', 'swaps']) await db.collection(c).deleteMany({});
});

const E18 = 10n ** 18n;
const raw = (n) => (BigInt(n) * E18).toString();
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} !== ${b}`);
const poolInfo = { tokenDecimals: 18, quoteDecimals: 18, quoteIsCurrency0: true };
const sw = (blockTime, priceAfter, n = blockTime) => ({ txHash: `0x${String(n).padStart(64, '0')}`, logIndex: 0, blockNumber: n, blockTime, priceAfter });

// A filled trade with its decision, written the way the agent writes them.
let seq = 0;
async function seedFill({ mode = 'paper', side = 'buy', state = 'calm', quote = 10, price = 1, mid = 1, blockTime, markouts, costBps, status = 'filled' }) {
  seq += 1;
  const decision = await insertDecision(db, {
    mode, at: new Date(blockTime * 1000), mid, effective: { state }, outcome: `${mode}_${status}`, checks: [], proposal: { action: side },
  });
  const t = { mode, decisionId: decision.id, side, status, blockNumber: seq, blockTime, quoteRaw: raw(quote), tokenRaw: raw(quote), price, at: new Date(blockTime * 1000) };
  if (markouts !== undefined) t.markouts = markouts;
  if (costBps !== undefined) t.costBps = costBps;
  return insertTrade(db, t);
}
const seedDecision = (mode, outcome, at, checks = []) => insertDecision(db, { mode, at: new Date(at * 1000), mid: 1, effective: { state: 'calm' }, outcome, checks });

test('midAt: the mid after the last swap at or before the time', () => {
  const swaps = [sw(100, 1), sw(200, 1.5), sw(300, 2)];
  assert.equal(midAt(swaps, 99, poolInfo), null);
  assert.equal(midAt(swaps, 100, poolInfo), 1);
  assert.equal(midAt(swaps, 150, poolInfo), 1);
  assert.equal(midAt(swaps, 200, poolInfo), 1.5);
  assert.equal(midAt(swaps, 99999, poolInfo), 2);
  assert.equal(midAt([], 100, poolInfo), null);
});

test('midAt: a swap without priceAfter is priced from its sqrtPriceX96', () => {
  // sqrtPriceX96 = 2^96 is a raw price of 1; equal decimals leave the scale at 1.
  const swaps = [{ blockTime: 100, blockNumber: 1, logIndex: 0, sqrtPriceX96: (2n ** 96n).toString() }];
  near(midAt(swaps, 100, { tokenDecimals: 18, quoteDecimals: 18, quoteIsCurrency0: false }), 1);
});

test('midAt: with the quote as currency0 the sqrt price is inverted (sqrtPriceX96 of 2 is a raw price of 4, a mid of 0.25)', () => {
  const swaps = [{ blockTime: 100, blockNumber: 1, logIndex: 0, sqrtPriceX96: (2n * 2n ** 96n).toString() }];
  near(midAt(swaps, 100, { tokenDecimals: 18, quoteDecimals: 18, quoteIsCurrency0: true }), 0.25);
});

test('midAt: sqrtPriceX96 wins over priceAfter when both are stored', () => {
  const swaps = [{ blockTime: 100, blockNumber: 1, logIndex: 0, priceAfter: 7, sqrtPriceX96: (2n ** 96n).toString() }];
  near(midAt(swaps, 100, { tokenDecimals: 18, quoteDecimals: 18, quoteIsCurrency0: false }), 1);
  // no poolInfo to price it with: fall back to priceAfter
  assert.equal(midAt(swaps, 100, null), 7);
});

test('markoutsFor: a buy at 1 with later mids 1.25 (+1 min), 1.5 (+5 min), 0.75 (+30 min)', () => {
  const swaps = [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75), sw(2900, 4)];
  const m = markoutsFor({ side: 'buy', status: 'filled', price: 1, blockTime: 1000 }, swaps, poolInfo);
  // +60 s = 1060 -> last swap at or before is 1030 (1.25); +300 s = 1300 -> 1250 (1.5); +1800 s = 2800 -> 2000 (0.75)
  near(m.m1, 2500);
  near(m.m5, 5000);
  near(m.m30, -2500);
});

test('markoutsFor: a sell has the opposite sign; the reference is the fill price, not the mid', () => {
  const swaps = [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75)];
  const m = markoutsFor({ side: 'sell', status: 'filled', price: 2, blockTime: 1000 }, swaps, poolInfo);
  // (mid_later - 2) / 2 = -0.375, -0.25, -0.625; a sell negates them
  near(m.m1, 3750);
  near(m.m5, 2500);
  near(m.m30, 6250);
});

test('markoutsFor: null when a horizon has no swap yet, or the trade is not a priced fill', () => {
  const trade = { side: 'buy', status: 'filled', price: 1, blockTime: 1000 };
  assert.equal(markoutsFor(trade, [sw(1500, 1)], poolInfo), null); // nothing at or before 1060
  assert.equal(markoutsFor({ ...trade, status: 'reverted' }, [sw(990, 1)], poolInfo), null);
  assert.equal(markoutsFor({ ...trade, price: null }, [sw(990, 1)], poolInfo), null);
  assert.equal(markoutsFor({ ...trade, blockTime: null }, [sw(990, 1)], poolInfo), null);
});

test('costBpsFor: a buy above the decision mid costs, a sell below it costs, a better price is negative', () => {
  near(costBpsFor({ side: 'buy', price: 2.5 }, { mid: 2 }), 2500); // (2.5 - 2) / 2
  near(costBpsFor({ side: 'sell', price: 1.5 }, { mid: 2 }), 2500); // -(1.5 - 2) / 2
  near(costBpsFor({ side: 'sell', price: 2.5 }, { mid: 2 }), -2500);
  near(costBpsFor({ side: 'buy', price: 1.5 }, { mid: 2 }), -2500);
  assert.equal(costBpsFor({ side: 'buy', price: null }, { mid: 2 }), null);
  assert.equal(costBpsFor({ side: 'buy', price: 2 }, { mid: null }), null);
  assert.equal(costBpsFor({ side: 'buy', price: 2 }, null), null);
  assert.equal(costBpsFor({ side: 'buy', price: 2 }, { mid: 0 }), null);
});

test('writeTradeMeasures: every mode, only filled trades, only what is missing, only when due', async () => {
  await insertSwaps(db, [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75)]);
  const paper = await seedFill({ mode: 'paper', side: 'buy', price: 1, mid: 0.8, blockTime: 1000 });
  const live = await seedFill({ mode: 'live', side: 'sell', price: 1, mid: 2, blockTime: 1000 });
  const shadow = await seedFill({ mode: 'shadow', side: 'buy', price: 1, mid: 0.8, blockTime: 1000 });
  const reverted = await seedFill({ mode: 'paper', status: 'reverted', price: null, blockTime: 1000 });
  const nowSec = 1000 + 1800 + DUE_GRACE_SEC;

  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec, windowDays: 30 }), 3);
  const get = (t) => db.collection('trades').findOne({ id: t.id });
  const p = await get(paper);
  near(p.markouts.m1, 2500); near(p.markouts.m5, 5000); near(p.markouts.m30, -2500);
  near(p.costBps, 2500); // (1 - 0.8) / 0.8
  const l = await get(live);
  near(l.markouts.m1, -2500); near(l.markouts.m30, 2500);
  near(l.costBps, 5000); // -(1 - 2) / 2 is -(-0.5): the sell got half the mid
  const s = await get(shadow);
  near(s.markouts.m5, 5000);
  const r = await get(reverted);
  assert.equal('markouts' in r, false);
  assert.equal('costBps' in r, false);

  // nothing left to do, and an existing value is never overwritten
  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec, windowDays: 30 }), 0);
  await db.collection('trades').updateOne({ id: paper.id }, { $set: { costBps: 7 } });
  await writeTradeMeasures({ db, poolInfo, nowSec, windowDays: 30 });
  assert.equal((await get(paper)).costBps, 7);
});

test('writeTradeMeasures: changes only markouts and costBps of a trade', async () => {
  await insertSwaps(db, [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75)]);
  const t = await seedFill({ price: 1, mid: 0.8, blockTime: 1000 });
  const before = await db.collection('trades').findOne({ id: t.id });
  await writeTradeMeasures({ db, poolInfo, nowSec: 100000, windowDays: 30 });
  const after = await db.collection('trades').findOne({ id: t.id });
  const { markouts, costBps, ...rest } = after;
  assert.ok(markouts && costBps !== undefined);
  assert.deepEqual(rest, before);
});

test('writeTradeMeasures: a trade that gains markouts or a cost between the read and the write keeps the ones it has', async () => {
  await insertSwaps(db, [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75)]);
  const a = await seedFill({ price: 1, mid: 0.8, blockTime: 1000 });
  const b = await seedFill({ price: 1, mid: 0.8, blockTime: 1000 });
  const theirs = { m1: 1, m5: 2, m30: 3 };
  const trades = db.collection('trades');
  // another writer lands its values just after this one has read the trades
  const racing = {
    collection: (name) => (name !== 'trades' ? db.collection(name) : new Proxy(trades, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        if (prop !== 'find') return v.bind(target);
        return (...args) => {
          const cursor = target.find(...args);
          return {
            toArray: async () => {
              const rows = await cursor.toArray();
              await target.updateOne({ id: a.id }, { $set: { markouts: theirs } });
              await target.updateOne({ id: b.id }, { $set: { costBps: 7 } });
              return rows;
            },
          };
        };
      },
    })),
  };
  await writeTradeMeasures({ db: racing, poolInfo, nowSec: 100000, windowDays: 30 });
  const ra = await trades.findOne({ id: a.id });
  assert.deepEqual(ra.markouts, theirs, 'the markouts it already had');
  near(ra.costBps, 2500, 'its cost, which it lacked');
  const rb = await trades.findOne({ id: b.id });
  assert.equal(rb.costBps, 7, 'the cost it already had');
  near(rb.markouts.m5, 5000, 'its markouts, which it lacked');
});

test('writeTradeMeasures: a trade not yet due gets its cost now and its markouts once due', async () => {
  await insertSwaps(db, [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75)]);
  const t = await seedFill({ price: 1, mid: 0.8, blockTime: 1000 });
  const get = () => db.collection('trades').findOne({ id: t.id });

  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec: 1000 + 1800 + DUE_GRACE_SEC - 1, windowDays: 30 }), 1);
  let doc = await get();
  near(doc.costBps, 2500);
  assert.equal('markouts' in doc, false);

  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec: 1000 + 1800 + DUE_GRACE_SEC, windowDays: 30 }), 1);
  doc = await get();
  near(doc.markouts.m30, -2500);
  near(doc.costBps, 2500);
});

test('writeTradeMeasures: a trade with no swap before it keeps no markouts; a missing decision stores costBps null', async () => {
  await insertSwaps(db, [sw(5000, 1)]); // everything after the fill
  const t = await seedFill({ price: 1, mid: 1, blockTime: 1000 });
  await db.collection('decisions').deleteMany({});
  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec: 100000, windowDays: 30 }), 1);
  const doc = await db.collection('trades').findOne({ id: t.id });
  assert.equal(doc.costBps, null);
  assert.equal('markouts' in doc, false);
  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec: 100000, windowDays: 30 }), 0); // costBps null is not retried; markouts stay absent
});

// Final review item 1: a trade the operator settled without its block's time is booked at the latest
// time it can have been mined (blockTimeFrom 'settle'), not when it was: markouts from that moment
// would measure the wrong prices. It gets none, at once, and is never read for again.
test('writeTradeMeasures: a trade booked at the settle\'s time (blockTimeFrom settle) gets markouts null at once, and still its cost', async () => {
  await insertSwaps(db, [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75)]);
  const t = await seedFill({ mode: 'live', price: 1, mid: 0.8, blockTime: 1000 });
  await db.collection('trades').updateOne({ id: t.id }, { $set: { blockTimeFrom: 'settle', settledBy: 'operator' } });
  const doc = await db.collection('trades').findOne({ id: t.id });
  assert.equal(markoutsFor(doc, [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75)], poolInfo), null);
  const spy = spyDb(db);
  assert.equal(await writeTradeMeasures({ db: spy.db, poolInfo, nowSec: 1000 + 1800 + DUE_GRACE_SEC, windowDays: 30 }), 1);
  const after = await db.collection('trades').findOne({ id: t.id });
  assert.equal(after.markouts, null);
  near(after.costBps, 2500);
  assert.deepEqual(spy.readsOf('swaps'), [], 'no swap is read for it');
  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec: 1000 + 1800 + DUE_GRACE_SEC, windowDays: 30 }), 0, 'done with it');
});

// Final-review item 11: a trade whose markouts can never be computed (no swap at or before its
// horizons) stayed unmeasured, so every cycle's swap query reached back to it, without bound.
test('writeTradeMeasures: markouts that can never be computed are stored as null once the trade is older than the window plus a day, and never read for again', async () => {
  await insertSwaps(db, [sw(5000, 1)]); // everything after the fill: no mid at or before its horizons
  const t = await seedFill({ price: 1, mid: 1, blockTime: 1000 });
  const get = () => db.collection('trades').findOne({ id: t.id });
  const stale = 1000 + 2 * 86400; // windowDays 1, plus one day
  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec: stale, windowDays: 1 }), 1, 'its costBps; markouts not yet given up on');
  assert.equal('markouts' in (await get()), false);
  const spy = spyDb(db);
  assert.equal(await writeTradeMeasures({ db: spy.db, poolInfo, nowSec: stale + 1, windowDays: 1 }), 1);
  assert.equal((await get()).markouts, null);
  assert.deepEqual(spy.readsOf('swaps'), [], 'a stale trade is never what the swap query reaches back for');
  assert.equal(await writeTradeMeasures({ db, poolInfo, nowSec: stale + 86400, windowDays: 1 }), 0, 'done with it');
  await assert.rejects(writeTradeMeasures({ db, poolInfo, nowSec: stale }), /windowDays/);
});

test('writeTradeMeasures: the swap query reaches back no further than the window plus two days, whatever old trade is unmeasured', async () => {
  await insertSwaps(db, [sw(990, 1), sw(1030, 1.25), sw(1250, 1.5), sw(2000, 0.75)]);
  await seedFill({ price: 1, mid: 1, blockTime: 1000 }); // long stale by now
  const recent = 1000 + 40 * 86400;
  await insertSwaps(db, [sw(recent - 10, 1, 1_000_001), sw(recent + 2000, 1.1, 1_000_002)]);
  const fresh = await seedFill({ price: 1, mid: 1, blockTime: recent });
  const spy = spyDb(db);
  const nowSec = recent + 1800 + DUE_GRACE_SEC;
  await writeTradeMeasures({ db: spy.db, poolInfo, nowSec, windowDays: 30 });
  const [read] = spy.readsOf('swaps');
  assert.ok(read.args[0].blockTime.$gte >= nowSec - 32 * 86400, `the query starts at ${read.args[0].blockTime.$gte}`);
  assert.ok((await db.collection('trades').findOne({ id: fresh.id })).markouts, 'the recent trade is measured');
});

async function seedPaperWindow() {
  // in the window [1000, 5000]
  await seedFill({ side: 'buy', state: 'calm', quote: 10, blockTime: 1100, markouts: { m1: 10, m5: 20, m30: 40 }, costBps: 30 });
  await seedFill({ side: 'sell', state: 'calm', quote: 20, blockTime: 1200, markouts: { m1: -10, m5: -40, m30: -20 }, costBps: 10 });
  await seedFill({ side: 'buy', state: 'volatile', quote: 40, blockTime: 1300, markouts: { m1: 0, m5: -20, m30: -100 }, costBps: 50 });
  await seedFill({ side: 'buy', state: 'calm', quote: 10, blockTime: 4990, costBps: 20 }); // not due: no markouts yet
  // not counted
  await seedFill({ status: 'reverted', blockTime: 1400, price: null });
  await seedFill({ side: 'buy', blockTime: 500, markouts: { m1: 999, m5: 999, m30: 999 }, costBps: 999 }); // before the window
  await seedFill({ mode: 'live', side: 'buy', blockTime: 1500, markouts: { m1: 999, m5: 999, m30: 999 }, costBps: 999 });
}

test('measureMode: fills, mean markouts, adverse selection and cost, by hand', async () => {
  await seedPaperWindow();
  const m = await measureMode({ db, mode: 'paper', fromSec: 1000, toSec: 5000 });
  assert.equal(m.fills, 4);
  // markouts over the three fills that have them: m1 (10 - 10 + 0) / 3, m5 (20 - 40 - 20) / 3, m30 (40 - 20 - 100) / 3
  near(m.markouts.m1, 0);
  near(m.markouts.m5, -40 / 3);
  near(m.markouts.m30, -80 / 3);
  // m5 < 0 on the sell and the volatile buy: 2 of 3
  near(m.adverse.share, 2 / 3);
  near(m.adverse.meanM5, -40 / 3);
  assert.deepEqual(Object.keys(m.adverse.byState).sort(), ['calm', 'volatile']);
  assert.equal(m.adverse.byState.calm.n, 2);
  near(m.adverse.byState.calm.share, 1 / 2);
  near(m.adverse.byState.calm.meanM5, -10);
  assert.equal(m.adverse.byState.volatile.n, 1);
  near(m.adverse.byState.volatile.share, 1);
  near(m.adverse.byState.volatile.meanM5, -20);
  // cost over all four fills: (30 + 10 + 50 + 20) / 4
  near(m.costBps, 27.5);
});

test('measureMode: a trade with a malformed quoteRaw adds no volume and does not abort the measurement', async () => {
  await seedFill({ quote: 10, blockTime: 1000, markouts: { m1: 0, m5: 0, m30: 0 }, costBps: 0 });
  const bad = await seedFill({ quote: 10, blockTime: 1100, markouts: { m1: 0, m5: 0, m30: 0 }, costBps: 0 });
  await seedFill({ side: 'sell', quote: 5, blockTime: 1200, markouts: { m1: 0, m5: 0, m30: 0 }, costBps: 0 });
  await db.collection('trades').updateOne({ id: bad.id }, { $set: { quoteRaw: 'abc' } });
  const m = await measureMode({ db, mode: 'paper', fromSec: 1000, toSec: 5000 });
  assert.equal(m.fills, 3);
  assert.equal(m.pnlByState.calm.buy.n, 2);
  near(m.pnlByState.calm.buy.volumeQuote, 10, 'the bad one adds nothing');
  near(m.pnlByState.calm.sell.volumeQuote, 5);
});

test('measureMode: P&L booked to the decision\'s effective state, per side', async () => {
  await seedPaperWindow();
  const { pnlByState } = await measureMode({ db, mode: 'paper', fromSec: 1000, toSec: 5000 });
  assert.deepEqual(Object.keys(pnlByState).sort(), ['calm', 'volatile']);
  // calm buys: 10 (cost 30, m30 +40) and 10 (cost 20, no markouts): edge -(30 + 20) * 10 / 1e4 = -0.05, m30 only from the first: 10 * 40 / 1e4
  assert.equal(pnlByState.calm.buy.n, 2);
  near(pnlByState.calm.buy.volumeQuote, 20);
  near(pnlByState.calm.buy.edgeQuote, -0.05);
  near(pnlByState.calm.buy.m30Quote, 0.04);
  // calm sell: 20 quote, cost 10, m30 -20
  assert.equal(pnlByState.calm.sell.n, 1);
  near(pnlByState.calm.sell.volumeQuote, 20);
  near(pnlByState.calm.sell.edgeQuote, -0.02);
  near(pnlByState.calm.sell.m30Quote, -0.04);
  // volatile buy: 40 quote, cost 50, m30 -100
  near(pnlByState.volatile.buy.volumeQuote, 40);
  near(pnlByState.volatile.buy.edgeQuote, -0.2);
  near(pnlByState.volatile.buy.m30Quote, -0.4);
  assert.equal('sell' in pnlByState.volatile, false);
});

test('measureMode: outcome and blocked-by-check counts match the seeded decisions of the mode and window', async () => {
  const t = 2000;
  for (let i = 0; i < 4; i += 1) await seedDecision('paper', 'paper_filled', t + i);
  await seedDecision('paper', 'paper_reverted', t);
  await seedDecision('paper', 'wait', t);
  await seedDecision('paper', 'wait', t);
  await seedDecision('paper', 'blocked', t, [{ code: 'cooldown', ok: false }, { code: 'min_size', ok: true }]);
  await seedDecision('paper', 'blocked', t, [{ code: 'cooldown', ok: false }, { code: 'impact', ok: false }]);
  await seedDecision('paper', 'error', t);
  await seedDecision('paper', 'wait', 100); // before the window
  await seedDecision('paper', 'wait', 9000); // after the window
  await seedDecision('live', 'blocked', t, [{ code: 'cooldown', ok: false }]); // another mode
  const m = await measureMode({ db, mode: 'paper', fromSec: 1000, toSec: 5000 });
  assert.deepEqual(m.outcomes, { paper_filled: 4, paper_reverted: 1, wait: 2, blocked: 2, error: 1 });
  assert.deepEqual(m.blockedBy, { cooldown: 2, impact: 1 });
});

test('measureMode: only a blocked decision\'s failing checks count in blockedBy; every decision counts once in outcomes', async () => {
  const t = 2000;
  await seedDecision('paper', 'paper_filled', t, [{ code: 'cooldown', ok: false }]); // not blocked: its checks are not counted
  await seedDecision('paper', 'blocked', t, [{ code: 'impact', ok: false }, { code: 'impact', ok: false }, { code: 'gap', ok: true }]);
  await seedDecision('paper', 'blocked', t, [{ code: 'gap', ok: 0 }, null, { code: 'impact', ok: false }]); // only ok === false counts
  await seedDecision('paper', 'blocked', t, []);
  const m = await measureMode({ db, mode: 'paper', fromSec: 1000, toSec: 5000 });
  assert.deepEqual(m.outcomes, { paper_filled: 1, blocked: 3 });
  assert.deepEqual(m.blockedBy, { impact: 3 });
});

// GET /api/performance runs measureMode for anyone (spec 11): the decisions of a 30-day window may be tens of thousands
// (a blocked run writes one per tick), so they are counted in MongoDB, and the fills' rows are read for their fields only.
test('measureMode: counts the decisions in MongoDB and reads only the fields it needs', async () => {
  await seedFill({ blockTime: 2000, markouts: { m1: 1, m5: -1, m30: 2 }, costBps: 3 });
  await seedDecision('paper', 'blocked', 2000, [{ code: 'impact', ok: false }]);
  const spy = spyDb(db);
  const m = await measureMode({ db: spy.db, mode: 'paper', fromSec: 1000, toSec: 5000 });
  assert.deepEqual([m.fills, m.outcomes, m.blockedBy, m.pnlByState.calm.buy.n], [1, { paper_filled: 1, blocked: 1 }, { impact: 1 }, 1]);
  const finds = spy.calls.filter((c) => c.op === 'find' || c.op === 'findOne');
  assert.ok(finds.length > 0);
  const fieldsOnly = (opts) => Boolean(opts && opts.projection && Object.values(opts.projection).includes(1));
  for (const c of finds) assert.ok(fieldsOnly(c.args[1]), `${c.collection}.${c.op} reads whole documents`);
  assert.ok(!finds.some((c) => c.collection === 'decisions' && !('id' in (c.args[0] || {}))), 'the window\'s decisions are never loaded one by one');
  assert.ok(spy.readsOf('decisions').some((c) => c.op === 'aggregate'), 'outcomes and blocked checks are counted in MongoDB');
});

test('measureMode: a mode with nothing in the window has zero fills and null means', async () => {
  const m = await measureMode({ db, mode: 'shadow', fromSec: 1000, toSec: 5000 });
  assert.deepEqual(m, {
    fills: 0,
    markouts: { m1: null, m5: null, m30: null },
    adverse: { share: null, meanM5: null, byState: {} },
    costBps: null,
    pnlByState: {},
    outcomes: {},
    blockedBy: {},
  });
});

test('measureMode: quoteDecimals scales the quote leg', async () => {
  const d = await insertDecision(db, { mode: 'paper', at: new Date(1100 * 1000), mid: 1, effective: { state: 'calm' }, outcome: 'paper_filled', checks: [] });
  await insertTrade(db, { mode: 'paper', decisionId: d.id, side: 'buy', status: 'filled', blockTime: 1100, quoteRaw: '25000000', price: 1, markouts: { m1: 0, m5: 0, m30: 100 }, costBps: 40 }); // 25 USDC (6 decimals)
  const m = await measureMode({ db, mode: 'paper', fromSec: 1000, toSec: 5000, quoteDecimals: 6 });
  near(m.pnlByState.calm.buy.volumeQuote, 25);
  near(m.pnlByState.calm.buy.edgeQuote, -0.1); // -40 * 25 / 1e4
  near(m.pnlByState.calm.buy.m30Quote, 0.25); // 100 * 25 / 1e4
});

test('measureAll: measures paper, live and shadow separately over the window, writing what is due first', async () => {
  const T = 1_000_000;
  await insertSwaps(db, [sw(T - 10, 1), sw(T + 30, 1.25), sw(T + 250, 1.5), sw(T + 1000, 0.75)]);
  await seedFill({ mode: 'paper', side: 'buy', price: 1, mid: 0.8, quote: 10, blockTime: T });
  await seedFill({ mode: 'live', side: 'buy', price: 1, mid: 0.8, quote: 5, blockTime: T });
  await seedFill({ mode: 'shadow', side: 'sell', price: 1, mid: 2, quote: 20, blockTime: T });
  await seedFill({ mode: 'paper', side: 'buy', price: 1, mid: 1, quote: 10, blockTime: T - 40 * 86400 }); // older than the window
  const nowSec = T + 100_000;
  const all = await measureAll({ db, poolInfo, nowSec, windowDays: 30 });
  assert.deepEqual(Object.keys(all).sort(), ['live', 'paper', 'shadow']);
  assert.equal(all.paper.fills, 1);
  assert.equal(all.live.fills, 1);
  assert.equal(all.shadow.fills, 1);
  near(all.paper.markouts.m1, 2500);
  near(all.paper.markouts.m5, 5000);
  near(all.paper.markouts.m30, -2500);
  near(all.paper.costBps, 2500);
  near(all.paper.pnlByState.calm.buy.volumeQuote, 10);
  near(all.live.pnlByState.calm.buy.volumeQuote, 5);
  // the shadow sold at 1 against a decision mid of 2, and the price then rose: a sell loses
  near(all.shadow.markouts.m1, -2500);
  near(all.shadow.markouts.m30, 2500);
  near(all.shadow.costBps, 5000);
  near(all.shadow.pnlByState.calm.sell.volumeQuote, 20);
});
