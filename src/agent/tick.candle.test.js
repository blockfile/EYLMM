'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity } = require('ethers');
const { traderA, traderB, fee, agentFor, lock, setupDb } = require('../../test/helpers/agentHarness');
const { dbWithMethods } = require('../../test/helpers/dbProxy');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { RpcError } = require('../rpc/client');

// The candle strategy end to end on the fake chain, on paper (candle strategy spec 8).
let db;
setupDb((d) => { db = d; });

const CANDLE = { STRATEGY_MODE: 'candle', CANDLE_DELAY_MAX_SEC: '0', CANDLE_SIZE_JITTER_PCT: '0' };
// Ticks 5 s apart until `sec` seconds have passed.
async function run(a, sec) {
  for (let t = 0; t < sec; t += 5) {
    await a.agent.tick();
    a.clock.advance(5000);
  }
}
const trades = () => db.collection('trades').find().sort({ id: 1 }).toArray();
const lastDecision = () => db.collection('decisions').find().sort({ id: -1 }).limit(1).next();

test('candle mode: a red candle others sold is bought once it has closed, then a rise on others\' buying is clipped', async () => {
  const a = await agentFor({ env: CANDLE });
  assert.equal(a.config.limits.oppositeSideGapSec, 300);
  await lock(a);
  await run(a, 10);
  // Minute 0: others sell 400, and the price falls 1%.
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 45);
  assert.equal((await trades()).length, 0, 'the candle is still open: nothing yet');
  const waiting = await lastDecision();
  assert.equal(waiting.outcome, 'wait');

  await run(a, 15); // into minute 1
  let rows = await trades();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].mode, rows[0].side, rows[0].status], ['paper', 'buy', 'filled']);
  const bought = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(bought.proposal.reason, /^1 red candle fell 1\.00% on outside selling: buying 50% of it$/);
  assert.equal(bought.proposal.amountInQuote, 50, 'half of the 400 sold is 200: capped at MAX_TRADE_PCT of the 1000');
  assert.ok(bought.checks.every((c) => c.ok));

  // The fall is still the last candle for the rest of minute 1, but one trade a candle, and the
  // candle after it is flat: no second buy.
  await run(a, 120);
  assert.equal((await trades()).length, 1);

  // Minutes 5 and 6: others buy, and the price rises above what we paid.
  await run(a, 115); // to 5 min 05 s
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 120 });
  a.world.setMid(0.00101);
  await run(a, 60);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 160 });
  a.world.setMid(0.00103);
  await run(a, 70);
  rows = await trades();
  assert.equal(rows.length, 2, JSON.stringify(await lastDecision()));
  assert.deepEqual([rows[1].side, rows[1].status], ['sell', 'filled']);
  const sold = await db.collection('decisions').findOne({ id: rows[1].decisionId });
  assert.match(sold.proposal.reason, /^2 green candles rose .*% on outside buying: selling 25% of the last candle's$/);
  assert.ok(Math.abs(sold.proposal.amountInQuote - 40) < 0.5, `a quarter of the 160 bought in the last candle, got ${sold.proposal.amountInQuote}`);
  assert.ok(BigInt((await db.collection('portfolio').findOne({ mode: 'paper' }) || { tokenRaw: '1' }).tokenRaw) > 0n, 'a clip, not the whole position');
  assert.equal(a.sends.length, 0, 'paper: nothing was sent');
});

test('candle mode: a fall with no outside selling behind it is not bought', async () => {
  const a = await agentFor({ env: CANDLE });
  await lock(a);
  await run(a, 10);
  a.world.setMid(0.00099);
  await run(a, 70);
  assert.equal((await trades()).length, 0);
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'no_outside_selling']);
});

test('candle mode: QUIET_BUYS buys once the pool has been quiet, never sells, and stops at its daily budget', async () => {
  const a = await agentFor({ env: { ...CANDLE, QUIET_BUYS: 'true', QUIET_MIN_SEC: '60', QUIET_MAX_SEC: '120', QUIET_SIZE_MIN_QUOTE: '6', QUIET_SIZE_MAX_QUOTE: '6', QUIET_DAILY_BUDGET_QUOTE: '13' } });
  await lock(a);
  await run(a, 900);
  const rows = await trades();
  assert.deepEqual(rows.length, 3, 'two buys of 6, then the 1 left of the 13');
  const spent = (await db.collection('decisions').find({ outcome: 'paper_filled' }).toArray()).reduce((s, x) => s + x.proposal.amountInQuote, 0);
  assert.ok(Math.abs(spent - 13) < 1e-9, `the budget, never more: ${spent}`);
  for (const t of rows) assert.deepEqual([t.mode, t.side, t.status], ['paper', 'buy', 'filled']);
  const first = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(first.proposal.reason, /^quiet buy: no trade for \d+ min$/);
  assert.equal(first.proposal.amountInQuote, 6);
  assert.ok(first.checks.every((c) => c.ok));
  assert.match(first.checks.find((c) => c.code === 'volume_share').detail, /quiet-period buy/);
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'quiet_budget_spent']);
});

test('candle mode: without QUIET_BUYS a quiet pool is left alone', async () => {
  const a = await agentFor({ env: CANDLE });
  await lock(a);
  await run(a, 600);
  assert.equal((await trades()).length, 0);
});

test('candle mode: UNWIND sells a pile bit by bit in a quiet pool, never buys, and stops at its floor', async () => {
  // 1000 of quote and 1,000,000 tokens at 0.001: half the wallet in token.
  const a = await agentFor({ env: { ...CANDLE, UNWIND: 'true', UNWIND_MIN_SEC: '60', UNWIND_MAX_SEC: '60', UNWIND_SLICE_MIN_PCT: '10', UNWIND_SLICE_MAX_PCT: '10', UNWIND_STOP_TOKEN_PCT: '30', PAPER_START_TOKEN: '1000000' } });
  await lock(a);
  await run(a, 1200);
  const rows = await trades();
  assert.ok(rows.length >= 2, `sold in slices, got ${rows.length}`);
  for (const t of rows) assert.deepEqual([t.mode, t.side, t.status], ['paper', 'sell', 'filled']);
  const sold = await db.collection('decisions').find({ outcome: 'paper_filled' }).sort({ id: 1 }).toArray();
  for (const d of sold) assert.match(d.proposal.reason, /^inventory unwind: 10\.0% of the token held, no recent buy$/);
  for (const d of sold) assert.match(d.checks.find((c) => c.code === 'volume_share').detail, /inventory unwind/);
  assert.ok(sold[0].proposal.amountInQuote > sold[1].proposal.amountInQuote, 'each slice is a share of what is left');
  const row = await db.collection('portfolio').findOne({ _id: 'paper' });
  const tokenValue = (Number(BigInt(row.tokenRaw) / 10n ** 12n) / 1e6) * 0.001;
  const quote = Number(BigInt(row.quoteRaw) / 10n ** 12n) / 1e6;
  assert.ok(tokenValue / (tokenValue + quote) >= 0.3 - 0.005, `stopped at the floor: ${tokenValue / (tokenValue + quote)}`);
  const last = await lastDecision();
  assert.deepEqual([last.outcome, last.proposal.reason], ['wait', 'no_move'], 'done: quiet, not a wait for a trade too small');
  assert.equal(a.sends.length, 0);
});

// The integrity guards (2026-12-08): only outside trading is answered. The owner's own buying
// (EXCLUDED_WALLETS) is no outside buying, and a sell waits for OUTSIDE_TRADES_BETWEEN trades by
// others after our buy.
const OWNER_WALLET = '0x0000000000000000000000000000000000000c0c';
const traderC = '0xc0ffee0000000000000000000000000000c0ffee';
// Minute 0: others sell 400 and the price falls 1%; the dip is bought at the start of minute 1.
async function dipBought(a) {
  await lock(a);
  await run(a, 10);
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 60); // to 1 min 10 s
  assert.deepEqual((await trades()).map((t) => [t.side, t.status]), [['buy', 'filled']]);
}

test('candle mode: a rise an EXCLUDED_WALLETS wallet bought into is never sold into, even with outside buying after it; one only others bought is', async () => {
  const a = await agentFor({ env: { ...CANDLE, EXCLUDED_WALLETS: OWNER_WALLET } });
  await dipBought(a);
  // Minutes 5 and 6: only the owner buys, and the price rises well above what we paid.
  await run(a, 235); // to 5 min 05 s
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'buy', quote: 120 });
  a.world.setMid(0.00101);
  await run(a, 60);
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'buy', quote: 160 });
  a.world.setMid(0.00103);
  await run(a, 70); // to 7 min 15 s: both green candles have closed
  assert.equal((await trades()).length, 1, 'the owner\'s buying is not outside buying: no sell');
  assert.equal(await db.collection('decisions').countDocuments({ 'proposal.action': 'sell' }), 0, 'not even proposed');
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'no_outside_buying']);

  // Minute 7: someone else buys too. The last two green candles still hold the owner's buying of
  // minute 6, so ELYMM would be the other side of it: no sell (review 2026-12-08, F4).
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 160 });
  a.world.setMid(0.00104);
  await run(a, 60); // to 8 min 15 s
  assert.equal((await trades()).length, 1, 'never a sell into the owner\'s own buying');
  assert.equal(await db.collection('decisions').countDocuments({ 'proposal.action': 'sell' }), 0, 'not even proposed');
  const waited = await lastDecision();
  assert.deepEqual([waited.outcome, waited.proposal.reason], ['wait', 'owner_move']);

  // Minute 8: another outside buy. The last two green candles are others' alone: the sell goes,
  // after our buy and long past the gap, sized on that buying alone.
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 160 });
  a.world.setMid(0.00105);
  await run(a, 60); // to 9 min 15 s
  const rows = await trades();
  assert.deepEqual(rows.map((t) => [t.side, t.status]), [['buy', 'filled'], ['sell', 'filled']], JSON.stringify(await lastDecision()));
  const sold = await db.collection('decisions').findOne({ id: rows[1].decisionId });
  assert.match(sold.proposal.reason, /^2 green candles rose .*% on outside buying: selling 25% of the last candle's$/);
  assert.ok(Math.abs(sold.proposal.amountInQuote - 40) < 0.5, `a quarter of the 160 bought outside, got ${sold.proposal.amountInQuote}`);
  assert.match(sold.checks.find((c) => c.code === 'opposite_side_gap').detail, /^last buy \d+ s ago, 2 outside trades since$/);
  assert.equal(a.sends.length, 0, 'paper: nothing was sent');
});

// Review 2026-12-08 (integrity-1, failclosed-3): the wallets the agent already knows are the owner's
// (OWNER_ADDRESS) or its own (the fee wallet) are left out without being listed in EXCLUDED_WALLETS.
test('candle mode: a rise only OWNER_ADDRESS bought is not sold into, with EXCLUDED_WALLETS blank', async () => {
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET } });
  await dipBought(a);
  await run(a, 235); // to 5 min 05 s
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'buy', quote: 120 });
  a.world.setMid(0.00101);
  await run(a, 60);
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'buy', quote: 160 });
  a.world.setMid(0.00103);
  await run(a, 70); // to 7 min 15 s: both green candles have closed
  assert.equal((await trades()).length, 1, 'the owner\'s buying is not outside buying: no sell');
  assert.equal(await db.collection('decisions').countDocuments({ 'proposal.action': 'sell' }), 0, 'not even proposed');
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'no_outside_buying']);
});

// The fee wallet sells here: a buy of its in the green run would stop the sell before it is
// proposed (owner_move, the next test).
test('candle mode: the fee wallet\'s swaps are no outside flow, and never an outside trade for OUTSIDE_TRADES_BETWEEN', async () => {
  const a = await agentFor({ env: { ...CANDLE, OUTSIDE_TRADES_BETWEEN: '3' }, withFee: true });
  await dipBought(a);
  await run(a, 235); // to 5 min 05 s
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 120 });
  a.world.externalSwap({ trader: fee.address, side: 'sell', quote: 50 });
  a.world.setMid(0.00101);
  await run(a, 60);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 160 });
  a.world.externalSwap({ trader: fee.address, side: 'sell', quote: 50 });
  a.world.setMid(0.00103);
  await run(a, 70); // to 7 min 15 s
  assert.equal((await trades()).length, 1, 'two outside trades of the three needed: no sell');
  const blocked = await db.collection('decisions').findOne({ outcome: 'blocked', 'proposal.action': 'sell' });
  assert.ok(blocked, JSON.stringify(await lastDecision()));
  assert.deepEqual(blocked.checks.filter((c) => !c.ok).map((c) => [c.code, c.detail]), [['opposite_side_gap', '2 outside trades since the last buy, 3 needed']]);
  assert.ok(Math.abs(blocked.proposal.amountInQuote - 40) < 0.5, `a quarter of the 160 bought outside, not less the fee wallet's 50 sold: got ${blocked.proposal.amountInQuote}`);
});

// Review 2026-12-08 (F4, integrity-owner-steer): the owner's own trade never sets off ELYMM's opposite
// one. A stranger's small trade beside it is outside flow, but the move is the owner's: a fall he sold
// into is not bought, nor a rise he bought into sold. At this launch the fee wallet is the owner's
// own wallet, which he also trades from by hand.
test('candle mode: a fall the owner sold into is never bought, even with a stranger\'s sale beside it', async () => {
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET } });
  await lock(a);
  await run(a, 10);
  // Minute 0: others trade both ways and the price stays put (pool volume for volume_share).
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await run(a, 110); // to 2 min 00 s
  // Minute 2: the owner sells 300 by hand and the price falls 1.5%; a stranger sells 6 beside it.
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderC, side: 'sell', quote: 6 });
  a.world.setMid(0.000985);
  await run(a, 75); // to 3 min 15 s: the red candle has closed
  assert.equal((await trades()).length, 0, 'never the other side of the owner\'s own sale');
  assert.equal(await db.collection('decisions').countDocuments({ 'proposal.action': 'buy' }), 0, 'not even proposed');
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

test('candle mode: a fall the owner sells into while the candle after it is still open is not bought either', async () => {
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET } });
  await lock(a);
  await run(a, 10);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await run(a, 50); // to 1 min 00 s
  // Minute 1: others sell 400 and the price falls 1%. The buy would go at the first tick of minute 2,
  // but the owner sells at that very second, before it.
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 60); // to 2 min 00 s
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 5 });
  await run(a, 15); // to 2 min 15 s
  assert.equal((await trades()).length, 0, 'never right after the owner\'s own sale');
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

// The owner's trades are read from the stored swaps. While a swap up to the pool read's block is not
// stored (the node did not return its transaction, the lookups ran out, or the ingest failed), it may
// be one of his: no candle trade until the swaps are whole again.
// Minute 1: others sell 400 and the price falls 1%; on to 2 min 00 s, the second the buy would go.
async function fallToMinute2(a) {
  await lock(a);
  await run(a, 10);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await run(a, 50); // to 1 min 00 s
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 60); // to 2 min 00 s
}
// Whether a.log holds the warning a tick that waits with swaps_behind writes, with a cause matching `re`.
const behindWarned = (a, re) => a.log.lines.some((l) => l.level === 'warn' && /^swaps behind the pool read at block \d+: /.test(l.message) && re.test(l.message));
// fallToMinute2, then `who` sells 5 and the node does not return that transaction yet. → its hash
// and the transaction.
async function fallThenUnreadSale(a, who) {
  await fallToMinute2(a);
  const hash = a.world.externalSwap({ trader: who, side: 'sell', quote: 5 });
  const tx = a.world.state.external.get(hash);
  a.world.state.external.delete(hash);
  return { hash, tx };
}

test('candle mode: while a swap up to the read\'s block is not stored, no trade goes: it may be the owner\'s', async () => {
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET } });
  const { hash, tx } = await fallThenUnreadSale(a, OWNER_WALLET);
  await run(a, 15); // to 2 min 15 s
  assert.equal((await trades()).length, 0, 'never on swaps that may be missing the owner\'s');
  let d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'swaps_behind']);
  // The node returns it now: his sale is stored, and the fall he sold into is not bought.
  a.world.state.external.set(hash, tx);
  await run(a, 10);
  assert.equal((await trades()).length, 0);
  d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

test('candle mode: once the swaps are whole again, a stranger\'s sale that was missing holds nothing back', async () => {
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET } });
  const { hash, tx } = await fallThenUnreadSale(a, traderC);
  await run(a, 15); // to 2 min 15 s
  assert.equal((await trades()).length, 0);
  assert.equal((await lastDecision()).proposal.reason, 'swaps_behind');
  a.world.state.external.set(hash, tx);
  await run(a, 10);
  assert.deepEqual((await trades()).map((t) => [t.side, t.status]), [['buy', 'filled']]);
});

// Review 2026-12-08 (F3): each tick that waits with swaps_behind says why in the log, from its first.
test('candle mode: a swap whose transaction the node has not returned yet holds the trade, and the log says why at once', async () => {
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET } });
  const { hash } = await fallThenUnreadSale(a, traderC);
  await run(a, 5); // 2:00
  assert.equal((await lastDecision()).proposal.reason, 'swaps_behind');
  assert.ok(behindWarned(a, new RegExp(`block \\d+ has swaps whose trader could not be looked up: the node returned no transaction for ${hash}$`)), JSON.stringify(a.log.lines));
});

test('candle mode: while the trader lookups run out, the trade waits a tick, and the log says why', async () => {
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET } });
  await fallToMinute2(a);
  // 2:00 and 2:01: 30 small buys a second, each its own transaction: 60, over the 50 a tick looks up.
  for (let i = 0; i < 30; i += 1) a.world.externalSwap({ trader: traderC, side: 'buy', quote: 1 });
  a.clock.advance(1000);
  for (let i = 0; i < 30; i += 1) a.world.externalSwap({ trader: traderC, side: 'buy', quote: 1 });
  a.clock.advance(4000);
  await run(a, 5); // 2:05
  assert.equal((await trades()).length, 0);
  assert.equal((await lastDecision()).proposal.reason, 'swaps_behind');
  assert.ok(behindWarned(a, /the trader lookups ran out at block \d+; the rest are read next tick$/), JSON.stringify(a.log.lines));
  await run(a, 5); // 2:10: the rest are looked up
  assert.notEqual((await lastDecision()).proposal.reason, 'swaps_behind');
});

test('candle mode: an ingest that fails holds the trade too: the swap it could not store may be the owner\'s', async () => {
  let failing = false;
  const agentDb = dbWithMethods(db, 'swaps', (prop) => (prop === 'bulkWrite' && failing ? async () => { throw new Error('swaps write failed'); } : null));
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET }, agentDb });
  await fallToMinute2(a);
  failing = true;
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 5 });
  await run(a, 15); // to 2 min 15 s
  assert.equal((await trades()).length, 0, 'never on swaps that may be missing the owner\'s');
  assert.equal((await lastDecision()).proposal.reason, 'swaps_behind');
  failing = false;
  await run(a, 10);
  assert.equal((await trades()).length, 0);
  assert.equal((await lastDecision()).proposal.reason, 'owner_move');
});

// Review 2026-12-08 (F1): a log node behind the pool read's answers a range up to its own head with
// no error (M12). The read's price then shows swaps the stored ones do not: they may be the owner's.
// `node.lag`: how many blocks behind the head the log node answers.
function laggingLogs() {
  const node = { lag: 0, world: null };
  node.readRpc = (rpc) => overlayRpc(rpc, { eth_getLogs: async (p, next) => (await next()).filter((l) => Number(BigInt(l.blockNumber)) <= node.world.head() - node.lag) });
  return node;
}

test('candle mode: an owner\'s sale in the read\'s block that the log node does not have yet stops the trade', async () => {
  const node = laggingLogs();
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET }, readRpc: node.readRpc });
  node.world = a.world;
  await fallToMinute2(a);
  // 2:00: the owner sells by hand and the price falls; the log node is a block behind.
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 5 });
  a.world.setMid(0.000985);
  node.lag = 1;
  await run(a, 5);
  assert.equal((await trades()).length, 0, 'never right after the owner\'s own sale');
  let d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'swaps_behind']);
  assert.ok(behindWarned(a, /its price is not the one the newest stored swap \(block \d+\) left: the swaps after it are read again$/), JSON.stringify(a.log.lines));
  // The node has the block now: his sale is stored, and the fall he sold into is not bought.
  node.lag = 0;
  await run(a, 10);
  assert.equal((await trades()).length, 0);
  d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

test('candle mode: an owner\'s sale blocks before the read, left out by a log node further behind, is read again and stops the trade', async () => {
  const node = laggingLogs();
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET }, readRpc: node.readRpc });
  node.world = a.world;
  await fallToMinute2(a);
  // 2:00: the owner sells by hand and the price falls. At 2:02 the log node is 3 blocks behind.
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 5 });
  a.world.setMid(0.000985);
  a.clock.advance(2000);
  node.lag = 3;
  await a.agent.tick();
  assert.equal((await trades()).length, 0, 'never right after the owner\'s own sale');
  assert.equal((await lastDecision()).proposal.reason, 'swaps_behind');
  // 2:05: a stranger sells too, and the node is whole again: the blocks it left out are read again.
  a.clock.advance(3000);
  a.world.externalSwap({ trader: traderC, side: 'sell', quote: 2 });
  a.world.setMid(0.00098);
  node.lag = 0;
  await run(a, 10);
  assert.equal(await db.collection('swaps').countDocuments({ trader: OWNER_WALLET }), 1, 'the owner\'s sale is stored');
  assert.equal((await trades()).length, 0);
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

// The read node can be behind too: a read older than a block an earlier tick read cannot confirm
// what came after it, however well its own price fits the stored swaps.
test('candle mode: a pool read older than one already made waits too: a sale after it may be the owner\'s', async () => {
  const node = laggingLogs();
  let stale = null; // the block a read node behind answers 'latest' with
  const a = await agentFor({
    env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET },
    readRpc: (rpc) => overlayRpc(node.readRpc(rpc), { eth_getBlockByNumber: ([tag, full], next) => (stale !== null && tag === 'latest' ? rpc.call('eth_getBlockByNumber', [toQuantity(stale), full]) : next()) }),
  });
  node.world = a.world;
  await fallToMinute2(a);
  const t0 = a.world.head(); // 2:00
  // 2:00: a stranger sells 1, and the log node is a block behind: the tick waits.
  a.world.externalSwap({ trader: traderC, side: 'sell', quote: 1 });
  a.world.setMid(0.000989);
  node.lag = 1;
  await a.agent.tick();
  // 2:02: the owner sells by hand. At 2:04 the log node is 3 blocks behind and leaves his sale out.
  a.clock.advance(2000);
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 5 });
  a.world.setMid(0.000985);
  a.clock.advance(2000);
  node.lag = 3;
  await a.agent.tick();
  // 2:06: the log node is whole, but the read node answers with 2:01's block and its price, from
  // before his sale. The swaps fit that price; the read is still older than 2:04's.
  a.clock.advance(2000);
  node.lag = 0;
  stale = t0 + 1;
  a.world.setMid(0.000989);
  await a.agent.tick();
  assert.equal((await trades()).length, 0, 'never right after the owner\'s own sale');
  assert.equal((await lastDecision()).proposal.reason, 'swaps_behind');
  assert.ok(behindWarned(a, new RegExp(`the read is older than block ${t0 + 4}, already read: a node behind$`)), JSON.stringify(a.log.lines));
  // 2:08: the read node is back: his sale is stored, and the fall he sold into is not bought.
  a.clock.advance(2000);
  stale = null;
  a.world.setMid(0.000985);
  await a.agent.tick();
  assert.equal((await trades()).length, 0);
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

// A read older than one already made has no price check, so it must not move the cursor either: a
// log node behind it would let the cursor pass the blocks it left out.
test('candle mode: a pool read older than one already made does not move the cursor past an owner\'s sale a log node left out', async () => {
  const node = laggingLogs();
  let stale = null; // the block a read node behind answers 'latest' with
  const a = await agentFor({
    env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET },
    readRpc: (rpc) => overlayRpc(node.readRpc(rpc), { eth_getBlockByNumber: ([tag, full], next) => (stale !== null && tag === 'latest' ? rpc.call('eth_getBlockByNumber', [toQuantity(stale), full]) : next()) }),
  });
  node.world = a.world;
  await fallToMinute2(a);
  const t0 = a.world.head(); // 2:00
  // 2:00: the owner sells by hand and the price falls. At 2:02 the log node is 3 blocks behind.
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 5 });
  a.world.setMid(0.000985);
  a.clock.advance(2000);
  node.lag = 3;
  await a.agent.tick();
  assert.equal((await lastDecision()).proposal.reason, 'swaps_behind');
  // 2:05: the read node answers with 2:01's block, and the log node is further behind still.
  a.clock.advance(3000);
  stale = t0 + 1;
  node.lag = 6;
  await a.agent.tick();
  assert.equal((await lastDecision()).proposal.reason, 'swaps_behind');
  // 2:07: a stranger sells; at 2:10 both nodes are whole again.
  stale = null;
  node.lag = 0;
  a.clock.advance(2000);
  a.world.externalSwap({ trader: traderC, side: 'sell', quote: 2 });
  a.world.setMid(0.00098);
  a.clock.advance(3000);
  await run(a, 10);
  assert.equal(await db.collection('swaps').countDocuments({ trader: OWNER_WALLET }), 1, 'the owner\'s sale is stored');
  assert.equal((await trades()).length, 0, 'never right after the owner\'s own sale');
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

// Review 2026-12-08 (F2): a fresh database starts at its first read's block. When that first
// ingest fails, the next tick must still read from there: an owner's sale in the blocks between is
// stored, and stops the trade.
test('candle mode: a fresh database\'s first ingest that fails skips no block: the owner\'s sale after it still stops the trade', async () => {
  let failing = true;
  const busy = () => Promise.reject(new RpcError({ code: -32005, message: 'this RPC is busy; try again in a second' }));
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET }, readRpc: (rpc) => overlayRpc(rpc, { eth_getLogs: (p, next) => (failing ? busy() : next()) }) });
  await lock(a);
  await a.agent.tick(); // 0:00, the first tick: its ingest fails
  failing = false;
  // 0:02, between two ticks: the owner sells by hand, and the price falls.
  a.clock.advance(2000);
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 5 });
  a.world.setMid(0.000995);
  a.clock.advance(3000);
  await run(a, 5); // the 0:05 tick
  // 0:10: others sell 400, and the price is down 1% in all.
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 60); // to 1 min 10 s: minute 0 has closed red
  assert.equal(await db.collection('swaps').countDocuments({ trader: OWNER_WALLET }), 1, 'the owner\'s sale is stored');
  assert.equal((await trades()).length, 0, 'never the other side of the owner\'s own sale');
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

// With no swap stored yet there is no swap's price to check a read against: the pool's first swaps
// after a fresh start, left out by a log node behind, may be the owner's.
test('candle mode: on a fresh database, an owner\'s sale a log node behind leaves out before any swap is stored is read again and stops the trade', async () => {
  const node = laggingLogs();
  const a = await agentFor({ env: { ...CANDLE, OWNER_ADDRESS: OWNER_WALLET }, readRpc: node.readRpc });
  node.world = a.world;
  await lock(a);
  await a.agent.tick(); // 0:00, the first tick
  // 0:01: the owner sells by hand, and the price falls. At 0:05 the log node is 5 blocks behind.
  a.clock.advance(1000);
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'sell', quote: 5 });
  a.world.setMid(0.000995);
  a.clock.advance(4000);
  node.lag = 5;
  await a.agent.tick();
  assert.ok(behindWarned(a, /its price moved, and no swap that moved it is stored yet: the swaps from block \d+ on are read again$/), JSON.stringify(a.log.lines));
  // 0:10: the log node is whole; others sell 400, and the price is down 1% in all.
  node.lag = 0;
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 60); // to 1 min 10 s: minute 0 has closed red
  assert.equal(await db.collection('swaps').countDocuments({ trader: OWNER_WALLET }), 1, 'the owner\'s sale is stored');
  assert.equal((await trades()).length, 0, 'never the other side of the owner\'s own sale');
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
});

test('candle mode: a rise the fee wallet bought into is never sold into, even with a stranger\'s buy beside it', async () => {
  const a = await agentFor({ env: CANDLE, withFee: true });
  await dipBought(a);
  await run(a, 235); // to 5 min 05 s
  // Minutes 5 and 6: the fee wallet (the owner's own, at this launch) buys 120 by hand, a stranger
  // buys 8 beside it, then another stranger buys 160, and the price rises 3%.
  a.world.externalSwap({ trader: fee.address, side: 'buy', quote: 120 });
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 8 });
  a.world.setMid(0.00101);
  await run(a, 60);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 160 });
  a.world.setMid(0.00103);
  await run(a, 70); // to 7 min 15 s: both green candles have closed
  assert.equal((await trades()).length, 1, 'only the dip-buy: never a sell into the owner\'s own buying');
  assert.equal(await db.collection('decisions').countDocuments({ 'proposal.action': 'sell' }), 0, 'not even proposed');
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'owner_move']);
  assert.equal(a.sends.length, 0);
});

test('candle mode: a counter-trader\'s trades after our buy are not outside trades for OUTSIDE_TRADES_BETWEEN', async () => {
  // One hit makes a counter-trader; a sell needs 3 outside trades since our buy.
  const a = await agentFor({ env: { ...CANDLE, CANDLE_COUNTER_MIN_HITS: '1', OUTSIDE_TRADES_BETWEEN: '3' } });
  await dipBought(a);
  // traderC sells right after our buy: it trades against us.
  a.world.externalSwap({ trader: traderC, side: 'sell', quote: 5 });
  // Minutes 5 and 6: two others buy, and the price rises.
  await run(a, 235); // to 5 min 05 s
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 120 });
  a.world.setMid(0.00101);
  await run(a, 60);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 160 });
  a.world.setMid(0.00103);
  await run(a, 70); // to 7 min 15 s
  assert.equal((await trades()).length, 1, 'two outside trades of the three needed: no sell');
  const blocked = await db.collection('decisions').findOne({ outcome: 'blocked', 'proposal.action': 'sell' });
  assert.ok(blocked, JSON.stringify(await lastDecision()));
  assert.deepEqual(blocked.checks.filter((c) => !c.ok).map((c) => [c.code, c.detail]), [['opposite_side_gap', '2 outside trades since the last buy, 3 needed']]);

  // Minute 7: a third outside trade, and the sell goes.
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 80 });
  a.world.setMid(0.00104);
  await run(a, 60); // to 8 min 15 s
  const rows = await trades();
  assert.deepEqual(rows.map((t) => [t.side, t.status]), [['buy', 'filled'], ['sell', 'filled']], JSON.stringify(await lastDecision()));
  const sold = await db.collection('decisions').findOne({ id: rows[1].decisionId });
  assert.match(sold.checks.find((c) => c.code === 'opposite_side_gap').detail, /^last buy \d+ s ago, 3 outside trades since$/);
});
