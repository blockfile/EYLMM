'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBandStep } = require('./step');
const { createBandRuntime } = require('./runtime');
const repo = require('../db/bands');
const { insertSwaps } = require('../db/swaps');
const { insertTrade } = require('../db/trades');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { sqrtAtTick } = require('../market/v4math');
const { newPortfolio, bandsOf, tradingOf } = require('../exec/portfolio');
const { holdings } = require('./book');
const { COUNTED } = require('./state');
const { STATE_TABLE } = require('../engine/states');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { poolInfoFixture, routerRpc } = require('../../test/helpers/poolFixture');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const E18 = 10n ** 18n;
const SEED = 205600513195795932137885n;
const T = 1_800_000_000;
const NOW = T * 1000;
const config = liveConfig({ BANDS_MAX_PCT: '40' });
const pool = poolInfoFixture();
const s = (tick) => sqrtAtTick(tick);
// The fake router sells tokens at 32,768 a HYPE: rho is 2^-15, exact.
const RATE = 32768n;
const { rpc } = routerRpc({ quote: (side, amountIn) => (side === 'sell' ? amountIn / RATE : amountIn * RATE) });
const RHO = 1 / 32768;
const read = (o = {}) => ({ blockNumber: 100, blockTime: T, tick: 105004, sqrtPriceX96: s(105004), seedLiquidity: SEED, lpFee: 0, stage: 0, seedTickLower: -887200, seedTickUpper: 169800, liquiditySealed: false, liquidityPolicy: '0x0000000000000000000000000000000000000000', ...o });
const calm = { state: 'calm', source: 'rules', reasons: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: null };
// A paper row of 60 HYPE and 1,310,720 tokens (40 HYPE at rho): capital 100, token share 0.4.
const paperRow = () => ({ ...newPortfolio({ startQuoteRaw: 60n * E18, startTokenRaw: 1310720n * E18, day: '2026-12-03', avgCost: RHO }), dayStartCapitalQuote: 100, peakCapitalQuote: 100 });
const m = (o = {}) => ({
  read: read(), effective: calm, portfolio: paperRow(), tradingLiquidationQuoteRaw: 40n * E18,
  val: { capitalQuote: 100, tokenValueShare: 0.4, rho: RHO, bandBookQuote: 0, tradingCapitalQuote: 100 }, ...o,
});
const stepper = () => {
  const st = createBandStep({ config, db, readRpc: rpc, now: () => NOW, log: quietLog() });
  st.setPool(pool, STATE_TABLE);
  return st;
};
const lockOrStop = async () => {};
const run = async (o = {}) => stepper().step({ state: await getState(db, config), swapMode: 'paper', m: m(), nowMs: NOW, blocked: false, lockOrStop, ...o });
const live = (id, o = {}) => ({ id, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000', status: 'live', liveAt: new Date(NOW - 1000), removedAt: null, ...o });
const events = async (type) => (await db.collection('events').find({ type }).toArray()).map((e) => e.data);

test('place: 40% of capital moves in, six bands are decided pending_mint in one post, and the trading baselines shift by the move', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const out = await run();
  assert.deepEqual([out.moved, out.action, out.reason], [true, 'place', 'no_bands']);
  const p = await getPortfolio(db, 'paper');
  const b = bandsOf(p);
  assert.equal(b.movedInQuoteRaw, (24n * E18).toString(), 'bids: 40 × 0.6');
  assert.equal(b.movedInTokenRaw, (16n * 32768n * E18).toString(), 'asks: 40 × 0.4 at rho');
  assert.equal(p.quoteRaw, (36n * E18).toString());
  // The measure fell by the quote moved and by the trading tokens' liquidation change: 24 + (40 − 24).
  assert.deepEqual(tradingOf(p), { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 60 });
  const pending = await repo.pendingPost(db, 'paper');
  assert.deepEqual([pending.purpose, pending.bandsIn.length, pending.landsAt, pending.decidedBlock, pending.centreTick], ['place', 6, T + 3, 100, 105000]);
  const bands = await repo.bandsOfMode(db, 'paper', ['pending_mint']);
  assert.equal(bands.length, 6);
  const st = await getState(db, config);
  assert.equal(st.bands.ladder.centreTick, 105000);
  assert.equal(st.bands.lastPostAt.getTime(), NOW);
  assert.equal(await db.collection('band_moves').countDocuments(), 2);
  assert.deepEqual(st.bands.summary.count, 0, 'the summary is written before this tick\'s post');
  const again = await run({ m: m({ portfolio: await getPortfolio(db, 'paper') }) });
  assert.deepEqual([again.moved, again.action, again.reason], [false, 'none', 'in_flight']);
});

test('a hold keeps the bands and moves nothing: a live trade pending (review I1)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  await insertTrade(db, { mode: 'live', status: 'pending', side: 'buy', decisionId: 1 });
  const out = await run();
  assert.deepEqual([out.moved, out.action, out.reason], [false, 'none', 'hold:trade_pending']);
  assert.equal(await repo.pendingPost(db, 'paper'), null);
});

test('a removal posts at once, even with no read, burning every live band', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1), live(2, { side: 'ask', holds: 'currency1', tickLower: 104400, tickUpper: 104600 })]);
  await patchState(db, { kill: { reason: 'drawdown', at: new Date(NOW), by: 'agent' } });
  const out = await run({ m: null });
  assert.deepEqual([out.action, out.reason], ['remove_all', 'kill']);
  const post = await repo.pendingPost(db, 'paper');
  assert.deepEqual([post.purpose, post.bandsOut, post.decidedSqrtPriceX96], ['remove', [1, 2], null]);
  assert.deepEqual((await repo.bandsOfMode(db, 'paper', ['pending_burn'])).map((b) => b.id), [1, 2]);
});

test('a removal behind a post in flight waits in removeDue, with band_post_failed at once and again after 5 min', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1)]);
  await repo.insertPost(db, { id: 9, mode: 'paper', purpose: 'place', status: 'pending', bandsIn: [], bandsOut: [], landsAt: T + 3 });
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  await run({ m: null });
  await stepper().step({ state: await getState(db, config), swapMode: 'paper', m: null, nowMs: NOW + 60_000, lockOrStop });
  await stepper().step({ state: await getState(db, config), swapMode: 'paper', m: null, nowMs: NOW + 300_000, lockOrStop });
  const due = (await getState(db, config)).bands.removeDue;
  assert.equal(due.reason, 'kill');
  const failed = await events('band_post_failed');
  assert.equal(failed.length, 2);
  assert.deepEqual(failed[0], { mode: 'paper', postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true });
});

test('a removal already in flight is not alerted on', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1, { status: 'pending_burn' })]);
  await repo.insertPost(db, { id: 9, mode: 'paper', purpose: 'remove', status: 'pending', bandsIn: [], bandsOut: [1], landsAt: T + 3 });
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  const out = await run({ m: null });
  assert.deepEqual([out.action, out.reason], ['none', 'removal_in_flight']);
  assert.equal((await events('band_post_failed')).length, 0);
});

test('bands_off with nothing left counted returns every idle unit; under a kill it waits', async () => {
  await getState(db, config);
  const withIdle = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (10n * E18).toString(), tokenRaw: (32768n * E18).toString() } };
  await savePortfolio(db, 'paper', withIdle);
  await patchState(db, { 'switches.bands': false, kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  const held = await run({ m: m({ portfolio: withIdle }) });
  assert.equal(held.moved, false);
  await patchState(db, { kill: null });
  const out = await run({ m: m({ portfolio: withIdle }) });
  assert.deepEqual([out.moved, out.reason], [true, 'nothing_to_remove']);
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual([bandsOf(p).quoteRaw, bandsOf(p).tokenRaw], ['0', '0']);
  assert.equal(p.quoteRaw, (70n * E18).toString());
});

test('removeNow answers posted, due or nothing_to_remove (spec §A10.4)', async () => {
  await getState(db, config);
  assert.equal(await stepper().removeNow({ reason: 'bands_remove_all', nowMs: NOW }), 'nothing_to_remove');
  await repo.insertBands(db, [live(1)]);
  assert.equal(await stepper().removeNow({ reason: 'bands_remove_all', nowMs: NOW }), 'posted');
  await repo.insertBands(db, [live(2)]);
  assert.equal(await stepper().removeNow({ reason: 'bands_remove_all', nowMs: NOW }), 'due', 'the first removal is in flight');
});

test('when swaps go live the paper book closes at the read: bands removed, capital into the paper row\'s trading part', async () => {
  await getState(db, config);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: E18.toString(), feesTokenRaw: '0' };
  const withBook = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (2n * E18).toString(), marks: { 1: mark } }, trading: { day: '2026-12-03', dayStartCapitalQuote: 50, peakCapitalQuote: 50 } };
  await savePortfolio(db, 'paper', withBook);
  await repo.insertBands(db, [live(1), live(2, { status: 'pending_mint' })]);
  await repo.insertPost(db, { id: 9, mode: 'paper', purpose: 'place', status: 'pending', bandsIn: [2], bandsOut: [], landsAt: T + 3 });
  const out = await stepper().step({ state: await getState(db, config), swapMode: 'live', m: m(), nowMs: NOW, lockOrStop });
  assert.deepEqual([out.moved, out.action], [false, 'closed']);
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual([bandsOf(p).quoteRaw, bandsOf(p).tokenRaw, Object.keys(bandsOf(p).marks).length], ['0', '0', 0]);
  assert.equal(p.quoteRaw, (60n * E18 + 2n * E18 + 6666599999999999999n + E18).toString());
  assert.equal(p.trading, undefined, 'Plan ruling 26');
  assert.equal((await repo.getBand(db, 1)).status, 'removed');
  assert.equal((await repo.getBand(db, 2)).status, 'failed');
  assert.equal((await repo.getPost(db, 9)).status, 'dropped');
  assert.deepEqual((await events('band_removed')).map((e) => e.reason), ['live_swaps']);
});

// --- Task 11 amendments and the paths the brief's tests leave open ---

test('decided while a placement is in flight, a removal waits in removeDue, and once the placement lands its bands are removed (Task 11 amendment)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const rt = createBandRuntime({ config, db, readRpc: rpc, now: () => NOW, log: quietLog() });
  await rt.init(pool, { v1Table: STATE_TABLE });
  const tick = async (nowMs, o = {}) => rt.step({ state: await getState(db, config), swapMode: 'paper', m: m({ portfolio: await getPortfolio(db, 'paper'), ...o }), nowMs, blocked: false, lockOrStop });
  assert.equal((await tick(NOW)).action, 'place');
  const placed = (await repo.bandsOfMode(db, 'paper', COUNTED)).map((b) => b.id);
  assert.equal(placed.length, 6, 'a placement\'s bands are counted (pending_mint) while its post is in flight');
  // pause with removeBands: the command persists removeDue, then asks for the removal at once.
  await patchState(db, {
    'pauses.operator': { reason: 'x', at: new Date(NOW), until: null, by: 'operator' },
    'bands.removeDue': { reason: 'operator_pause', at: new Date(NOW), alertedAt: null, returnCapital: false },
  });
  assert.equal(await rt.removeNow({ reason: 'operator_pause', nowMs: NOW + 1000 }), 'due');
  const waiting = await tick(NOW + 2000);
  assert.deepEqual([waiting.action, waiting.reason], ['none', 'removal_waits_for_post']);
  assert.equal((await getState(db, config)).bands.removeDue.reason, 'operator_pause');
  // Step 9 lands the placement: its bands are live.
  const landed = await rt.valueBook({
    mode: 'paper', read: read({ blockNumber: 105, blockTime: T + 5, baseFeePerGas: 10n ** 9n }), portfolio: await getPortfolio(db, 'paper'),
    state: await getState(db, config), nowMs: NOW + 5000, ingestCursor: 105,
  });
  await savePortfolio(db, 'paper', landed.portfolio);
  await landed.commit();
  assert.deepEqual((await repo.bandsOfMode(db, 'paper', ['live'])).map((b) => b.id), placed);
  const out = await tick(NOW + 6000, { read: read({ blockNumber: 106, blockTime: T + 6 }) });
  assert.deepEqual([out.action, out.reason], ['remove_all', 'operator_pause']);
  const post = await repo.pendingPost(db, 'paper');
  assert.deepEqual([post.purpose, post.bandsOut], ['remove', placed]);
  assert.equal((await getState(db, config)).bands.removeDue, null, 'posted: nothing is left due');
});

test('a one-shot removal is kept in removeDue while a post is in flight even when none of its bands is counted (Task 11 amendment)', async () => {
  await getState(db, config);
  // A post whose bands are not counted: one inserted just before its bands, or a revert whose bands
  // failed before its own status was written.
  await repo.insertPost(db, { id: 9, mode: 'paper', purpose: 'place', status: 'pending', bandsIn: [5], bandsOut: [], landsAt: T + 3 });
  await patchState(db, { 'bands.removeDue': { reason: 'operator_pause', at: new Date(NOW), alertedAt: null, returnCapital: false } });
  assert.equal(await stepper().removeNow({ reason: 'operator_pause', nowMs: NOW }), 'due');
  assert.equal((await getState(db, config)).bands.removeDue.reason, 'operator_pause');
  const out = await run({ m: null });
  assert.deepEqual([out.action, out.reason], ['none', 'removal_waits_for_post']);
  assert.equal((await getState(db, config)).bands.removeDue.reason, 'operator_pause');
  // Its band lands after all: it is removed.
  await repo.insertBands(db, [live(5)]);
  await repo.setPostStatus(db, 9, { set: { status: 'landed' } });
  const after = await run({ m: null });
  assert.deepEqual([after.action, after.reason], ['remove_all', 'operator_pause']);
  assert.deepEqual((await repo.pendingPost(db, 'paper')).bandsOut, [5]);
});

test('a read planLadder refuses (a seed tick still a bigint, as ethers decodes it) never stands in front of a due removal; with none due the step throws before anything moves (Task 11 amendment)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const bad = read({ seedTickUpper: 169800n });
  await assert.rejects(run({ m: m({ read: bad }) }), /planLadder/);
  assert.equal(await db.collection('band_moves').countDocuments(), 0);
  assert.equal((await getPortfolio(db, 'paper')).quoteRaw, (60n * E18).toString());
  await repo.insertBands(db, [live(1)]);
  await patchState(db, { kill: { reason: 'drawdown', at: new Date(NOW), by: 'agent' } });
  const out = await run({ m: m({ read: bad }) });
  assert.deepEqual([out.action, out.reason], ['remove_all', 'kill']);
  assert.deepEqual((await repo.pendingPost(db, 'paper')).bandsOut, [1]);
});

test('a move scales the trading baselines by the measure after over the measure before, and quotes the trading tokens itself when step 9 gave no figure (Task 11 amendment: unitised)', async () => {
  await getState(db, config);
  // A down day: it started at 125 and peaked at 200; the measure is 60 + 40 = 100, and 36 + 24 = 60 after.
  const row = { ...paperRow(), dayStartCapitalQuote: 125, peakCapitalQuote: 200 };
  await savePortfolio(db, 'paper', row);
  const out = await run({ m: m({ portfolio: row, tradingLiquidationQuoteRaw: null }) });
  assert.equal(out.moved, true);
  assert.deepEqual(tradingOf(await getPortfolio(db, 'paper')), { day: '2026-12-03', dayStartCapitalQuote: 75, peakCapitalQuote: 120 });
});

test('re-centre: every band in the pool is burned and the new ladder minted in one post; the budget counts the burned bands\' holdings and fees as available (spec §A4.1)', async () => {
  await getState(db, config);
  // Ids above the band counter's: the new ladder's bands take 1 to 6.
  const ask = live(72, { side: 'ask', holds: 'currency1', tickLower: 104400, tickUpper: 104600, liquidity: '130283448870217649883609' });
  const askHeld = holdings(ask, s(105404), pool).tokenRaw;
  const marks = {
    71: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '1000', feesTokenRaw: '0' },
    72: { sqrtPriceX96: s(105004).toString(), quoteRaw: '0', tokenRaw: askHeld.toString(), feesQuoteRaw: '0', feesTokenRaw: '7' },
  };
  const row = { ...paperRow(), bands: { ...bandsOf({}), marks } };
  await savePortfolio(db, 'paper', row);
  await repo.insertBands(db, [live(71), ask]);
  await patchState(db, { 'bands.ladder': { id: 3, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW - 900_000), landedAt: new Date(NOW - 897_000), returnPending: false } });
  const out = await run({ m: m({ read: read({ tick: 105404, sqrtPriceX96: s(105404) }), portfolio: row }) });
  assert.deepEqual([out.moved, out.action, out.reason], [true, 'recentre', 'moved']);
  const post = await repo.pendingPost(db, 'paper');
  assert.deepEqual([post.id, post.purpose, post.bandsOut, post.bandsIn, post.centreTick, post.prevLadder.id], [out.postId, 'recentre', [71, 72], [1, 2, 3, 4, 5, 6], 105400, 3]);
  assert.deepEqual((await repo.bandsOfMode(db, 'paper', ['pending_burn'])).map((b) => [b.id, b.burnPostId]), [[71, post.id], [72, post.id]]);
  assert.equal((await repo.bandsOfMode(db, 'paper', ['pending_mint'])).length, 6);
  const b = bandsOf(await getPortfolio(db, 'paper'));
  assert.equal(b.movedInQuoteRaw, (24n * E18 - 6666599999999999999n - 1000n).toString(), 'the bid target less the burned bid and its fees');
  assert.equal(b.movedInTokenRaw, (16n * 32768n * E18 - askHeld - 7n).toString(), 'the ask target less the burned ask and its fees');
  const st = await getState(db, config);
  assert.deepEqual([st.bands.ladder.centreTick, st.bands.ladder.id], [105400, post.ladderId]);
});

test('Claude\'s pause_minutes holds a placement, and a placement waits BAND_MIN_RECENTER_SEC after a removal landed', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const paused = { ...calm, suggest: { ...calm.suggest, pause_minutes: 5 } };
  assert.equal((await run({ m: m({ effective: paused }) })).reason, 'hold:claude_pause');
  await patchState(db, { 'bands.removedAt': new Date(NOW - 299_000) });
  assert.equal((await run()).reason, 'interval');
  assert.equal(await repo.pendingPost(db, 'paper'), null);
});

test('after a re-centre lands, the book\'s holdings above 1.1 × each target go back from idle, once nothing holds the book (Plan ruling 28)', async () => {
  await getState(db, config);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' };
  const row = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (30n * E18).toString(), marks: { 1: mark } } };
  await savePortfolio(db, 'paper', row);
  await repo.insertBands(db, [live(1)]);
  await patchState(db, {
    'bands.ladder': { id: 4, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW - 10_000), landedAt: new Date(NOW - 7000), returnPending: true },
    'bands.lastPostAt': new Date(NOW - 10_000),
    'pauses.operator': { reason: 'x', at: new Date(NOW), until: null, by: 'operator' },
  });
  const held = await run({ m: m({ portfolio: row }) });
  assert.deepEqual([held.moved, held.reason], [false, 'hold:pause_operator']);
  assert.equal((await getState(db, config)).bands.ladder.returnPending, true, 'a hold keeps the return waiting');
  await patchState(db, { 'pauses.operator': null });
  const out = await run({ m: m({ portfolio: row }) });
  assert.deepEqual([out.moved, out.action, out.reason], [true, 'return', 'recentre']);
  // Quote held: 30 idle + 6.6665999… in the bid; its target is 24, so 26.4 stays and the rest goes.
  const back = 30n * E18 + 6666599999999999999n - 264n * E18 / 10n;
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual([bandsOf(p).movedOutQuoteRaw, bandsOf(p).movedOutTokenRaw], [back.toString(), '0']);
  assert.equal(bandsOf(p).quoteRaw, (30n * E18 - back).toString());
  assert.equal(p.quoteRaw, (60n * E18 + back).toString());
  assert.equal((await getState(db, config)).bands.ladder.returnPending, false);
  const moves = await db.collection('band_moves').find().toArray();
  assert.deepEqual(moves.map((x) => [x.currency, x.direction, x.reason, x.amountRaw]), [['quote', 'out', 'recentre', back.toString()]]);
  assert.equal((await run({ m: m({ portfolio: p }) })).action !== 'return', true, 'returned once');
});

test('nothing moves in for a post that would mint nothing: a placeable target the capital at hand cannot fill', async () => {
  await getState(db, config);
  // The trading part holds 0.06 HYPE (0.01 above its gas reserve) and no tokens: at the targets a bid
  // is placeable, but 0.0098 HYPE split three ways is under BAND_MIN_QUOTE.
  const row = { ...newPortfolio({ startQuoteRaw: 6n * E18 / 100n, day: '2026-12-03' }), dayStartCapitalQuote: 100, peakCapitalQuote: 100 };
  await savePortfolio(db, 'paper', row);
  const out = await run({ m: m({ portfolio: row, tradingLiquidationQuoteRaw: 0n }) });
  assert.deepEqual([out.moved, out.action, out.reason], [false, 'none', 'nothing_to_place']);
  assert.equal(await db.collection('band_moves').countDocuments(), 0);
  assert.equal((await getPortfolio(db, 'paper')).quoteRaw, row.quoteRaw);
  assert.equal(await repo.pendingPost(db, 'paper'), null);
});

test('a move in leaves the trading part its gas reserve (spec §A4.1)', async () => {
  await getState(db, config);
  const row = { ...paperRow(), quoteRaw: (1005n * E18 / 100n).toString() };
  await savePortfolio(db, 'paper', row);
  const out = await run({ m: m({ portfolio: row }) });
  assert.equal(out.action, 'place');
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual([bandsOf(p).movedInQuoteRaw, p.quoteRaw], [(10n * E18).toString(), config.gas.reserveHype.toString()], 'the bid is 14 short of 24, and 10.05 − 0.05 is all that moves');
});

test('a re-centre that only burns (every side switched off) moves nothing in', async () => {
  await getState(db, config);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' };
  const row = { ...paperRow(), bands: { ...bandsOf({}), marks: { 74: mark } } };
  await savePortfolio(db, 'paper', row);
  await repo.insertBands(db, [live(74)]);
  await patchState(db, { 'bands.ladder': { id: 3, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW - 900_000), landedAt: new Date(NOW - 897_000), returnPending: false } });
  const off = { ...calm, suggest: { ...calm.suggest, allow_buys: false, allow_sells: false } };
  const out = await run({ m: m({ portfolio: row, effective: off }) });
  assert.deepEqual([out.moved, out.action, out.reason], [false, 'recentre', 'sides']);
  const post = await repo.pendingPost(db, 'paper');
  assert.deepEqual([post.bandsIn, post.bandsOut], [[], [74]]);
  assert.equal(await db.collection('band_moves').countDocuments(), 0, 'the bid is short of its target, but nothing is minted');
});

test('under a kill, the return after bands_off waits even when its removal is the one due in removeDue (spec §A4.1)', async () => {
  await getState(db, config);
  const withIdle = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (10n * E18).toString() } };
  await savePortfolio(db, 'paper', withIdle);
  await patchState(db, {
    'switches.bands': false, kill: { reason: 'x', at: new Date(NOW), by: 'operator' },
    'bands.removeDue': { reason: 'bands_off', at: new Date(NOW), alertedAt: null, returnCapital: true },
  });
  const out = await run({ m: m({ portfolio: withIdle }) });
  assert.deepEqual([out.moved, out.reason], [false, 'nothing_to_remove']);
  assert.equal(bandsOf(await getPortfolio(db, 'paper')).quoteRaw, (10n * E18).toString());
  await patchState(db, { kill: null });
  assert.equal((await run({ m: m({ portfolio: withIdle }) })).moved, true, 'once the kill clears, bands_off still returns it');
});

test('a removal on a read with no block time is decided at the clock\'s time', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1)]);
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  const out = await run({ m: m({ read: read({ blockTime: undefined, blockNumber: undefined }) }) });
  assert.equal(out.action, 'remove_all');
  const post = await repo.pendingPost(db, 'paper');
  assert.deepEqual([post.decidedSec, post.landsAt, post.decidedBlock], [T, T + 3, null]);
});

test('a risk removal with nothing counted keeps the capital in the book and clears removeDue (spec §A4.1, Plan ruling 11)', async () => {
  await getState(db, config);
  const withIdle = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (10n * E18).toString() } };
  await savePortfolio(db, 'paper', withIdle);
  const due = { reason: 'operator_pause', at: new Date(NOW), alertedAt: null, returnCapital: false };
  await patchState(db, { 'bands.removeDue': due });
  assert.equal(await stepper().removeNow({ reason: 'operator_pause', nowMs: NOW }), 'nothing_to_remove');
  assert.equal((await getState(db, config)).bands.removeDue, null);
  await patchState(db, { 'bands.removeDue': due });
  const out = await run({ m: m({ portfolio: withIdle }) });
  assert.deepEqual([out.moved, out.reason], [false, 'nothing_to_remove']);
  assert.equal((await getState(db, config)).bands.removeDue, null);
  assert.equal(bandsOf(await getPortfolio(db, 'paper')).quoteRaw, (10n * E18).toString(), 'the capital stays in the book');
  assert.equal(await db.collection('band_moves').countDocuments(), 0);
});

test('a return after a re-centre takes at most all of idle, never the positions (Plan ruling 28)', async () => {
  await getState(db, config);
  // A bid five times the size: 33.33 HYPE in the pool, 2 idle; 26.4 stays, so all 2 of idle goes back.
  const big5 = live(1, { liquidity: (131539408499387493098646n * 5n).toString() });
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: holdings(big5, s(105004), pool).quoteRaw.toString(), tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' };
  const cursor = { blockNumber: 90, logIndex: 2 };
  const row = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (2n * E18).toString(), marks: { 1: mark }, feeCursor: cursor } };
  await savePortfolio(db, 'paper', row);
  await repo.insertBands(db, [big5]);
  await patchState(db, { 'bands.ladder': { id: 4, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW - 10_000), landedAt: new Date(NOW - 7000), returnPending: true } });
  const out = await run({ m: m({ portfolio: row }) });
  assert.deepEqual([out.moved, out.action], [true, 'return']);
  const b = bandsOf(await getPortfolio(db, 'paper'));
  assert.deepEqual([b.movedOutQuoteRaw, b.quoteRaw, Object.keys(b.marks)], [(2n * E18).toString(), '0', ['1']]);
  assert.deepEqual(b.feeCursor, cursor, 'a book with a band in it is not closed');
});

test('a send not settled, or step 2 blocked, holds the bands too (Plan ruling 30)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  assert.equal((await run({ blocked: true })).reason, 'hold:trade_pending');
  await db.collection('sends').insertOne({ cycle_id: 'trade:1', leg: 'swap', step: 'swap', status: 'sent', dry_run: 0, raw: '0x01', at: new Date(NOW) });
  assert.equal((await run()).reason, 'hold:trade_pending');
  assert.equal(await repo.pendingPost(db, 'paper'), null);
});

test('a removal burns every band it can prove: an unknown band is left for the operator (Plan ruling 23)', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1), live(2, { status: 'unknown' })]);
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  await run({ m: null });
  assert.deepEqual((await repo.pendingPost(db, 'paper')).bandsOut, [1]);
  assert.equal((await repo.getBand(db, 2)).status, 'unknown');
});

test('a lost lock stops the band step before it reads or writes anything (review M12)', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1)]);
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  await assert.rejects(run({ m: null, lockOrStop: async () => { throw new Error('lock lost'); } }), /lock lost/);
  assert.equal(await repo.pendingPost(db, 'paper'), null);
  assert.equal((await getState(db, config)).bands.summary, null);
});

test('closing the paper book fills each removed band\'s returned (its holdings at the read, its mark\'s fees) and resets the fee cursor (Task 11 amendments)', async () => {
  await getState(db, config);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: E18.toString(), feesTokenRaw: '5' };
  const withBook = { ...paperRow(), bands: { ...bandsOf({}), marks: { 1: mark }, feeCursor: { blockNumber: 90, logIndex: 2 } } };
  await savePortfolio(db, 'paper', withBook);
  await repo.insertBands(db, [live(1)]);
  await patchState(db, { 'bands.removeDue': { reason: 'kill', at: new Date(NOW), alertedAt: null, returnCapital: false } });
  assert.equal(await stepper().closePaperBook({ read: read(), nowMs: NOW, reason: 'live_swaps' }), true);
  assert.deepEqual((await repo.getBand(db, 1)).returned, { quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: E18.toString(), feesTokenRaw: '5' });
  const p = await getPortfolio(db, 'paper');
  assert.equal(bandsOf(p).feeCursor, null);
  assert.equal(p.tokenRaw, (1310720n * E18 + 5n).toString());
  const st = await getState(db, config);
  assert.deepEqual([st.bands.ladder, st.bands.removeDue], [null, null]);
  assert.equal(await stepper().closePaperBook({ read: read(), nowMs: NOW, reason: 'live_swaps' }), false, 'nothing is left to close');
  const out = await stepper().step({ state: await getState(db, config), swapMode: 'live', m: m(), nowMs: NOW, lockOrStop });
  assert.deepEqual([out.moved, out.action, out.reason], [false, 'none', 'live_swaps']);
  // A post in flight alone (its bands not written) is still dropped: it would hold the one slot.
  await repo.insertPost(db, { id: 10, mode: 'paper', purpose: 'place', status: 'pending', bandsIn: [9], bandsOut: [], landsAt: T + 3 });
  assert.equal(await stepper().closePaperBook({ read: read(), nowMs: NOW, reason: 'live_swaps' }), true);
  assert.equal((await repo.getPost(db, 10)).status, 'dropped');
});

test('bands_off\'s return of everything closes the book: its fee cursor resets too', async () => {
  await getState(db, config);
  const withIdle = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (10n * E18).toString(), feeCursor: { blockNumber: 90, logIndex: 2 } } };
  await savePortfolio(db, 'paper', withIdle);
  await patchState(db, { 'switches.bands': false });
  const out = await run({ m: m({ portfolio: withIdle }) });
  assert.deepEqual([out.moved, out.reason], [true, 'nothing_to_remove']);
  assert.equal(bandsOf(await getPortfolio(db, 'paper')).feeCursor, null);
});
