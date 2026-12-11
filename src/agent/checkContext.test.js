'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { dbOverriding } = require('../../test/helpers/dbProxy');
const { riskCtx, NOW_MS, BLOCK_TIME, E18 } = require('../../test/helpers/riskCtx');
const { insertTrade } = require('../db/trades');
const { insertSwaps } = require('../db/swaps');
const { priceMoveBps } = require('../market/price');
const { checkProposal } = require('./checkContext');

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => {
  await db.collection('trades').deleteMany({});
  await db.collection('swaps').deleteMany({});
});

const SUPPORT = Object.freeze({ bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });
let nextDecision = 1;
const trade = (o) => ({ mode: 'paper', decisionId: (nextDecision += 1), side: 'buy', status: 'filled', blockNumber: 1, blockTime: BLOCK_TIME - 600, amountInRaw: String(E18), amountOutRaw: '0', quoteRaw: String(E18), tokenRaw: '0', price: 1, expectedOutRaw: '0', minOutRaw: '0', slippageBps: 0, impactBps: 0, feeRaw: '0', gasWei: '0', txHash: null, at: new Date(), ...o });

// checkProposal on the riskCtx's proposal, with `action` and `impactBps` overridden; the guard's result.
async function guard(action, impactBps) {
  const c = riskCtx({ proposal: { action, impactBps } });
  const results = await checkProposal({
    db, config: { gas: { reserveHype: c.gasReserveHype } }, poolInfo: { quoteDecimals: 18, quoteIsNative: true }, mode: 'paper',
    read: c.poolRead, readAt: NOW_MS, now: () => NOW_MS, proposal: c.proposal, limits: c.limits, state: c.state, effective: c.effective,
    capitalQuote: c.capitalQuote, portfolio: { peakCapitalQuote: 100, dayStartCapitalQuote: 100 }, balances: c.balances, stateTable: undefined, support: SUPPORT,
  });
  return results.results.find((r) => r.code === 'frontrun_guard');
}

test('checkProposal measures the proposal\'s own side for frontrun_guard (M1)', async () => {
  // buys in the hour: 70 bps of slippage = 140.49 bps of move; a 10 bps buy adds 20.01 -> 160.50 > 160
  await insertTrade(db, trade({ side: 'buy', impactBps: 70 }));
  const buy = await guard('buy', 10);
  assert.equal(buy.ok, false, 'buy history at the limit blocks a buy');
  assert.match(buy.detail, /price move over 60 min would be 160\.50 bps > 160\.00/);
  assert.equal((await guard('sell', 10)).ok, true, 'a sell does not see the buys');
});

test('checkProposal: a buy proposal with only sell history passes', async () => {
  await insertTrade(db, trade({ side: 'sell', impactBps: 70 }));
  const r = await guard('buy', 10);
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, new RegExp(`^${priceMoveBps(10).toFixed(2)} of 160\.00`));
  assert.equal((await guard('sell', 10)).ok, false, 'a sell sees the sell history');
});

// The integrity guards (2026-12-08): only outside trading counts, never ours or the owner's.
const US = '0x00000000000000000000000000000000000000aa';
const BOB = '0x0000000000000000000000000000000000000b0b';
const EVE = '0x0000000000000000000000000000000000000e5e';
const OWNER = '0x0000000000000000000000000000000000000c0c';
const GUARDS = Object.freeze({ gas: { reserveHype: 5n * 10n ** 16n }, excludedWallets: [OWNER], outsideTradesBetween: 1, outsideSwapMinQuote: 0.015 });
let nextSwap = 0;
const swapAt = (blockTime, trader, quote = 1, o = {}) => {
  nextSwap += 1;
  return { txHash: `0x${nextSwap.toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber: nextSwap, blockTime, trader, side: 'buy', quote, ours: false, ...o };
};
// Every check on the riskCtx's proposal (a buy of 1, or a sell), by code: on paper unless `mode`
// says otherwise, against `on` (the test's database unless a wrapped one is given).
async function checksFor(action, { config = GUARDS, ourAddress = US, counters = null, mode = 'paper', on = db, now = () => NOW_MS } = {}) {
  const c = riskCtx({ proposal: { action } });
  const r = await checkProposal({
    db: on, config, poolInfo: { quoteDecimals: 18, quoteIsNative: true }, mode, read: c.poolRead, readAt: NOW_MS, now,
    proposal: c.proposal, limits: c.limits, state: c.state, effective: c.effective, capitalQuote: c.capitalQuote,
    portfolio: { peakCapitalQuote: 100, dayStartCapitalQuote: 100 }, balances: c.balances, stateTable: undefined, ourAddress, counters,
  });
  return Object.fromEntries(r.results.map((x) => [x.code, x]));
}

test('checkProposal counts the outside swaps since our last trade of the other side, from the stored swaps', async () => {
  await insertTrade(db, trade({ side: 'buy', blockTime: BLOCK_TIME - 600 }));
  // Since our buy: one in the buy's own second, ours by address and by flag, the owner's, dust, and Eve's.
  await insertSwaps(db, [
    swapAt(BLOCK_TIME - 600, BOB), swapAt(BLOCK_TIME - 500, US), swapAt(BLOCK_TIME - 450, BOB, 2, { ours: true }),
    swapAt(BLOCK_TIME - 400, OWNER, 50), swapAt(BLOCK_TIME - 300, BOB, 0.0149), swapAt(BLOCK_TIME - 200, EVE, 3),
  ]);
  const blocked = (await checksFor('sell', { counters: new Set([EVE]) })).opposite_side_gap;
  assert.deepEqual([blocked.ok, blocked.detail], [false, '0 outside trades since the last buy, 1 needed']);
  const known = (await checksFor('sell')).opposite_side_gap;
  assert.deepEqual([known.ok, known.detail], [true, 'last buy 600 s ago, 1 outside trade since'], 'counter-traders not known (band, shadow): Eve counts');
  assert.equal((await checksFor('buy', { counters: new Set([EVE]) })).opposite_side_gap.detail, 'no last sell yet', 'a buy after our buy: the time alone');
  await insertSwaps(db, [swapAt(BLOCK_TIME - 100, BOB, 0.015)]);
  const open = (await checksFor('sell', { counters: new Set([EVE]) })).opposite_side_gap;
  assert.deepEqual([open.ok, open.detail], [true, 'last buy 600 s ago, 1 outside trade since']);
  const unknown = (await checksFor('sell', { config: { ...GUARDS, outsideSwapMinQuote: undefined } })).opposite_side_gap;
  assert.deepEqual([unknown.ok, unknown.detail], [false, 'outside trades since the last buy unknown'], 'no minimum known: fail closed');
});

test('checkProposal leaves the excluded wallets out of the pool volume that volume_share compares ours with', async () => {
  // A buy of 1 against 2 of outside volume is 33% of the hour; the owner's 90 must not make it 1%.
  await insertSwaps(db, [swapAt(BLOCK_TIME - 100, BOB, 2), swapAt(BLOCK_TIME - 50, OWNER, 90)]);
  const share = (await checksFor('buy')).volume_share;
  assert.deepEqual([share.ok, share.detail], [false, 'our share of 60 min volume would be 33.33% > 20%']);
  assert.equal((await checksFor('buy', { config: { ...GUARDS, excludedWallets: [] } })).volume_share.ok, true, 'not excluded, the owner\'s volume counts');
});

// Review 2026-12-08 (integrity-2, failclosed-2): live, our last trade of the other side is also the
// trading wallet's own newest swap of that side on the chain. A swap whose trade a crash (or a
// failed write) never stored, or one made with the key outside the agent, still holds the other
// side back: the time gap and the outside trades are counted from it.
test('checkProposal, live: the trading wallet\'s own newest swap of the other side anchors opposite_side_gap, trade or not', async () => {
  await insertTrade(db, trade({ mode: 'live', side: 'buy', blockTime: BLOCK_TIME - 1000 }));
  await insertSwaps(db, [swapAt(BLOCK_TIME - 900, BOB, 2), swapAt(BLOCK_TIME - 100, US, 1, { ours: true })]);
  const gap = (await checksFor('sell', { mode: 'live' })).opposite_side_gap;
  assert.deepEqual([gap.ok, gap.detail], [false, 'last buy 100 s ago < 600 s'], 'the buy swap with no trade is the last buy');
  // With no trade stored at all: the swap still is the last buy, not "no last buy yet".
  await db.collection('trades').deleteMany({});
  const alone = (await checksFor('sell', { mode: 'live' })).opposite_side_gap;
  assert.deepEqual([alone.ok, alone.detail], [false, 'last buy 100 s ago < 600 s']);
  // On paper the wallet's chain swaps are not the paper trades.
  assert.equal((await checksFor('sell')).opposite_side_gap.detail, 'no last buy yet');
  // Our own sell swap is no last buy, and holds back no sell.
  await db.collection('swaps').deleteMany({});
  await insertSwaps(db, [swapAt(BLOCK_TIME - 100, US, 1, { side: 'sell', ours: true })]);
  assert.equal((await checksFor('sell', { mode: 'live' })).opposite_side_gap.detail, 'no last buy yet');
});

test('checkProposal, live: past the gap, the outside trades are those after our own last swap of the other side, even one stored before it was known as ours', async () => {
  await insertTrade(db, trade({ mode: 'live', side: 'buy', blockTime: BLOCK_TIME - 2000 }));
  // Bob after the stored buy, but before the wallet's own later buy (stored by its address only).
  await insertSwaps(db, [swapAt(BLOCK_TIME - 1500, BOB, 2), swapAt(BLOCK_TIME - 700, US, 1)]);
  const gap = (await checksFor('sell', { mode: 'live' })).opposite_side_gap;
  assert.deepEqual([gap.ok, gap.detail], [false, '0 outside trades since the last buy, 1 needed']);
  await insertSwaps(db, [swapAt(BLOCK_TIME - 600, BOB, 2)]);
  const open = (await checksFor('sell', { mode: 'live' })).opposite_side_gap;
  assert.deepEqual([open.ok, open.detail], [true, 'last buy 700 s ago, 1 outside trade since']);
  // No trading address known while live: the wallet's own swaps cannot be told, which blocks.
  const unknown = (await checksFor('sell', { mode: 'live', ourAddress: null })).opposite_side_gap;
  assert.deepEqual([unknown.ok, unknown.detail], [false, 'last buy time unknown']);
});

// Review 2026-12-08 (integrity-3, behavior-2): stale_data measures from the pool read to the moment
// the checks run (final review item 14). The read of the swaps since our last opposite trade comes
// before that moment, so a slow one counts in the snapshot's age.
test('checkProposal reads the clock after the outside-swap read: a slow read counts in stale_data', async () => {
  await insertTrade(db, trade({ side: 'buy', blockTime: BLOCK_TIME - 600 }));
  let clock = NOW_MS;
  const slow = dbOverriding(db, 'swaps', 'find', (call, args) => {
    const cursor = call(...args);
    if (args[0] && args[0].blockTime && args[0].blockTime.$gt !== undefined) {
      const toArray = cursor.toArray.bind(cursor);
      cursor.toArray = async () => { clock += 40_000; return toArray(); };
    }
    return cursor;
  });
  const stale = (await checksFor('sell', { on: slow, now: () => clock })).stale_data;
  assert.deepEqual([stale.ok, stale.detail], [false, 'latest snapshot is 40 s old']);
});

// Review 2026-12-08 (failclosed-5): one outside transaction that swaps the pool twice (an arbitrage
// buying and selling at once) is one outside trade, never two, as OUTSIDE_TRADES_BETWEEN reads.
test('checkProposal counts outside transactions, not Swap logs: with OUTSIDE_TRADES_BETWEEN 2, one transaction of two swaps is not enough', async () => {
  await insertTrade(db, trade({ side: 'buy', blockTime: BLOCK_TIME - 600 }));
  const tx = `0x${'aa'.repeat(32)}`;
  await insertSwaps(db, [swapAt(BLOCK_TIME - 300, BOB, 0.02, { txHash: tx, logIndex: 3 }), swapAt(BLOCK_TIME - 300, BOB, 0.02, { txHash: tx, logIndex: 7, side: 'sell' })]);
  const two = { ...GUARDS, outsideTradesBetween: 2 };
  const one = (await checksFor('sell', { config: two })).opposite_side_gap;
  assert.deepEqual([one.ok, one.detail], [false, '1 outside trade since the last buy, 2 needed']);
  await insertSwaps(db, [swapAt(BLOCK_TIME - 200, EVE, 0.02)]);
  const open = (await checksFor('sell', { config: two })).opposite_side_gap;
  assert.deepEqual([open.ok, open.detail], [true, 'last buy 600 s ago, 2 outside trades since']);
});

test('checkProposal hands Module B\'s actions to the state check; without them it checks as before (Module B plan, Task 6)', async () => {
  const c = riskCtx({ proposal: { action: 'buy' } });
  const stateCheck = async (extra) => (await checkProposal({
    db, config: GUARDS, poolInfo: { quoteDecimals: 18, quoteIsNative: true }, mode: 'paper', read: c.poolRead, readAt: NOW_MS, now: () => NOW_MS,
    proposal: c.proposal, limits: c.limits, state: c.state, effective: c.effective, capitalQuote: c.capitalQuote,
    portfolio: { peakCapitalQuote: 100, dayStartCapitalQuote: 100 }, balances: c.balances, stateTable: undefined, ourAddress: US, ...extra,
  })).results.find((r) => r.code === 'state');
  const low = await stateCheck({ moduleB: { mode: 'low', group: null, causes: [], buyFactor: 0, sellFactor: 0, tradeFromSec: null } });
  assert.deepEqual([low.ok, low.detail], [false, 'buys are off (module B low)']);
  const off = await stateCheck({});
  assert.deepEqual([off.ok, off.detail], [true, 'calm']);
  assert.deepEqual(await stateCheck({ moduleB: null }), off);
});

test('decisionSig adds Module B\'s mode only when the decision has one: a new mode writes a new decision (Module B plan, Task 8)', () => {
  const { decisionSig } = require('./checkContext');
  const wait = { versionId: 'v1.0', outcome: 'wait', proposal: { action: 'wait', reason: 'no_move' } };
  assert.equal(decisionSig(wait), 'v1.0:wait:wait:no_move::');
  assert.equal(decisionSig({ ...wait, moduleB: null }), 'v1.0:wait:wait:no_move::');
  assert.equal(decisionSig({ ...wait, moduleB: { mode: 'warmup', group: null, causes: [] } }), 'v1.0:wait:wait:no_move:::warmup');
  assert.notEqual(decisionSig({ ...wait, moduleB: { mode: 'risk', group: 'stop', causes: ['restart'] } }), decisionSig({ ...wait, moduleB: { mode: 'warmup', group: null, causes: [] } }));
});
