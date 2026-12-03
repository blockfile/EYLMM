'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBandStep } = require('./step');
const { createBandRuntime } = require('./runtime');
const repo = require('../db/bands');
const { insertTrade } = require('../db/trades');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { sqrtAtTick } = require('../market/v4math');
const { toNum } = require('../market/price');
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
const stepper = (o = {}) => {
  const st = createBandStep({ config, db: o.db || db, readRpc: o.rpc || rpc, now: () => NOW, log: o.log || quietLog() });
  st.setPool(pool, STATE_TABLE);
  return st;
};
const lockOrStop = async () => {};
const run = async (o = {}) => stepper().step({ state: await getState(db, config), swapMode: 'paper', m: m(), nowMs: NOW, blocked: false, lockOrStop, ...o });
const live = (id, o = {}) => ({ id, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000', status: 'live', liveAt: new Date(NOW - 1000), removedAt: null, ...o });
const events = async (type) => (await db.collection('events').find({ type }).toArray()).map((e) => e.data);
// What the decided (pending_mint) bands of a side mint, raw, and how many there are.
const decided = async (side) => (await repo.bandsOfMode(db, 'paper', ['pending_mint'])).filter((b) => b.side === side);
const minted = async (side) => (await decided(side)).reduce((sum, b) => sum + BigInt(b.amountRaw), 0n);
// What a side's mints need the book to hold, with the 2% sizing margin: ceil(mints × 100 / 98).
const ceil98 = (x) => (x * 100n + 97n) / 98n;
// The trading measure of a stored row at the fake router's rate: its quote plus its tokens' sale.
const measureOf = (p) => toNum(BigInt(p.quoteRaw), 18) + toNum(BigInt(p.tokenRaw) / RATE, 18);
// A db whose `name` collection's `method` throws when `when(...args)` holds.
function failing(name, method, when = () => true) {
  return new Proxy(db, { get(t, prop) {
    if (prop === 'collection') {
      return (n) => {
        const c = t.collection(n);
        if (n !== name) return c;
        return new Proxy(c, { get(ct, p) {
          const v = Reflect.get(ct, p, ct);
          if (p === method) return async (...args) => { if (when(...args)) throw new Error(`${name}.${method} failed`); return v.apply(ct, args); };
          return typeof v === 'function' ? v.bind(ct) : v;
        } });
      };
    }
    const v = Reflect.get(t, prop, t);
    return typeof v === 'function' ? v.bind(t) : v;
  } });
}

test('place: 40% of capital moves in, six bands are decided pending_mint in one post, and the trading baselines shift by the move', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const out = await run();
  assert.deepEqual([out.moved, out.action, out.reason], [true, 'place', 'no_bands']);
  const p = await getPortfolio(db, 'paper');
  const b = bandsOf(p);
  // Fix rounds 1 and 2 (Important 2): what the placed bands mint, with the 2% sizing margin, moves
  // in: each side is sized at 98% of its target (bids 40 × 0.6, asks 40 × 0.4 at rho), so a full
  // ladder moves in its targets, less a few raw units of rounding.
  const bids = await minted('bid');
  const asks = await minted('ask');
  assert.ok(bids <= 24n * E18 * 98n / 100n && bids > 24n * E18 * 97n / 100n, `bids mint ${bids}`);
  assert.ok(asks <= 16n * 32768n * E18 * 98n / 100n && asks > 16n * 32768n * E18 * 97n / 100n, `asks mint ${asks}`);
  assert.deepEqual([b.movedInQuoteRaw, b.movedInTokenRaw], [ceil98(bids).toString(), ceil98(asks).toString()]);
  assert.equal(b.movedInQuoteRaw, (24n * E18).toString(), 'bids: 40 × 0.6');
  assert.ok(16n * 32768n * E18 - ceil98(asks) < 10n, 'asks: 40 × 0.4 at rho, to a few raw units');
  assert.equal(p.quoteRaw, (60n * E18 - ceil98(bids)).toString());
  // The measure, 60 + 40 before the move, scales the baselines (100) by its ratio after it.
  const ratio = measureOf(p) / 100;
  assert.deepEqual(tradingOf(p), { day: '2026-12-03', dayStartCapitalQuote: 100 * ratio, peakCapitalQuote: 100 * ratio });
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

test('a read planLadder refuses (a seed tick still a bigint, as ethers decodes it) never stands in front of a due removal; with none due the step answers none, logged, before anything moves (Task 11 amendment, fix round 1 Minor 3)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const bad = read({ seedTickUpper: 169800n });
  const log = quietLog();
  const refused = await stepper({ log }).step({ state: await getState(db, config), swapMode: 'paper', m: m({ read: bad }), nowMs: NOW, blocked: false, lockOrStop });
  assert.deepEqual([refused.moved, refused.action, refused.reason], [false, 'none', 'cannot_plan']);
  assert.ok(log.lines.some((l) => l.level === 'warn' && /planLadder/.test(l.message)), 'the refusal is logged');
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
  // A down day: it started at 125 and peaked at 200; the measure is 60 + 40 = 100 before the move.
  const row = { ...paperRow(), dayStartCapitalQuote: 125, peakCapitalQuote: 200 };
  await savePortfolio(db, 'paper', row);
  const out = await run({ m: m({ portfolio: row, tradingLiquidationQuoteRaw: null }) });
  assert.equal(out.moved, true);
  const p = await getPortfolio(db, 'paper');
  const ratio = measureOf(p) / 100;
  assert.ok(Math.abs(ratio - 0.6) < 1e-9, `40% moved in: ${ratio}`);
  assert.deepEqual(tradingOf(p), { day: '2026-12-03', dayStartCapitalQuote: 125 * ratio, peakCapitalQuote: 200 * ratio }, 'scaled, not shifted by the measure\'s fall');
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
  // A full ladder: what its mints need with the 2% margin is the target (to a few raw units of the
  // asks' rounding), less the burned band and its fees, as the budget's move has it.
  assert.equal(b.movedInQuoteRaw, (24n * E18 - 6666599999999999999n - 1000n).toString(), 'the bid target less the burned bid and its fees');
  assert.equal(b.movedInQuoteRaw, (ceil98(await minted('bid')) - 6666599999999999999n - 1000n).toString());
  assert.equal(b.movedInTokenRaw, (ceil98(await minted('ask')) - askHeld - 7n).toString(), 'the asks\' need less the burned ask and its fees');
  assert.ok(16n * 32768n * E18 - askHeld - 7n - BigInt(b.movedInTokenRaw) < 10n, 'the ask target less the burned ask and its fees, to a few raw units');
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
  // Only 10.05 − 0.05 can move in: the bids are sized at 98% of that, and their need with the 2%
  // margin, the 10 to a few raw units, moves.
  const bids = await minted('bid');
  assert.ok(bids <= 98n * E18 / 10n && bids > 979n * E18 / 100n, `bids mint ${bids}`);
  assert.deepEqual([bandsOf(p).movedInQuoteRaw, p.quoteRaw], [ceil98(bids).toString(), (1005n * E18 / 100n - ceil98(bids)).toString()]);
  assert.ok(ceil98(bids) <= 10n * E18 && 10n * E18 - ceil98(bids) < 10n, 'never into the reserve');
});

test('a side with no placed band moves nothing in: bids switched off, its quote stays in the trading wallet (fix round 1, Important 2, S1)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const noBuys = { ...calm, suggest: { ...calm.suggest, allow_buys: false } };
  const out = await run({ m: m({ effective: noBuys }) });
  assert.deepEqual([out.moved, out.action], [true, 'place']);
  assert.deepEqual([(await decided('bid')).length, (await decided('ask')).length], [0, 3]);
  const p = await getPortfolio(db, 'paper');
  const b = bandsOf(p);
  assert.deepEqual([b.movedInQuoteRaw, b.quoteRaw, p.quoteRaw], ['0', '0', (60n * E18).toString()], 'nothing parked for the bids');
  assert.equal(b.movedInTokenRaw, ceil98(await minted('ask')).toString());
  assert.deepEqual((await db.collection('band_moves').find().toArray()).map((x) => x.currency), ['token']);
});

test('every bid past the opening (a fresh launch): no quote moves in; one bid past it: only the two placed bids\' need moves (fix rounds 1 and 2, Important 2, S7)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const out = await run({ m: m({ read: read({ seedTickUpper: 105400 }) }) });
  assert.equal(out.action, 'place');
  assert.equal((await decided('bid')).length, 0);
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual([bandsOf(p).movedInQuoteRaw, bandsOf(p).quoteRaw, p.quoteRaw], ['0', '0', (60n * E18).toString()]);

  await clearDatabase(db);
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  // The opening at 106,000 cuts the third bid ([106,000, 106,200]) to nothing; the first two stand.
  assert.equal((await run({ m: m({ read: read({ seedTickUpper: 106000 }) }) })).action, 'place');
  const bids = await decided('bid');
  assert.deepEqual(bids.map((x) => x.index), [0, 1]);
  const two = await minted('bid');
  assert.ok(two <= 24n * E18 * 98n / 100n * 2n / 3n && two > 24n * E18 * 97n / 100n * 2n / 3n, `two bids mint ${two}`);
  const p2 = await getPortfolio(db, 'paper');
  // The two bids' mint with its 2% margin: 16 of the 24 the bid side's target names.
  const need = ceil98(two);
  assert.ok(need <= 16n * E18 && 16n * E18 - need < 10n, `the two bids need ${need}`);
  assert.deepEqual([bandsOf(p2).movedInQuoteRaw, bandsOf(p2).quoteRaw, p2.quoteRaw], [need.toString(), need.toString(), (60n * E18 - need).toString()]);
});

test('a fresh placement keeps the 2% sizing margin idle on each side (fix round 2, X2)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  assert.equal((await run()).action, 'place');
  const b = bandsOf(await getPortfolio(db, 'paper'));
  for (const [side, idle] of [['bid', BigInt(b.quoteRaw)], ['ask', BigInt(b.tokenRaw)]]) {
    const mint = await minted(side);
    const margin = idle - mint;
    // At least 2/98 of the mint, and no more than that plus a raw unit of rounding.
    assert.ok(margin * 98n >= mint * 2n && (margin - 1n) * 98n < mint * 2n, `${side}: idle ${idle}, mint ${mint}`);
  }
  assert.equal(BigInt(b.quoteRaw) - (await minted('bid')), 48n * E18 / 100n, 'bids: 24 held, 23.52 minted');
});

test('a re-centre whose burns already hold what its smaller ladder mints moves nothing in for that side (fix round 2, X3)', async () => {
  await getState(db, config);
  // A 20 HYPE bid (three times the usual liquidity), and an opening at 106,400 that cuts the new
  // ladder's third bid: the two new bids mint 15.68, which the burned 20 already pays.
  const bid = live(71, { liquidity: (131539408499387493098646n * 3n).toString(), amountRaw: '19999800000000000000' });
  const held = holdings(bid, s(105404), pool).quoteRaw;
  const marks = { 71: { sqrtPriceX96: s(105004).toString(), quoteRaw: held.toString(), tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' } };
  const row = { ...paperRow(), bands: { ...bandsOf({}), marks } };
  await savePortfolio(db, 'paper', row);
  await repo.insertBands(db, [bid]);
  await patchState(db, { 'bands.ladder': { id: 3, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW - 900_000), landedAt: new Date(NOW - 897_000), returnPending: false } });
  const out = await run({ m: m({ read: read({ tick: 105404, sqrtPriceX96: s(105404), seedTickUpper: 106400 }), portfolio: row }) });
  assert.deepEqual([out.action, out.reason], ['recentre', 'moved']);
  assert.deepEqual((await decided('bid')).map((x) => x.index), [0, 1]);
  assert.ok(held > ceil98(await minted('bid')), `the burned bid's ${held} covers the new bids' need`);
  const p = await getPortfolio(db, 'paper');
  assert.equal(bandsOf(p).movedInQuoteRaw, '0', 'no trading quote is moved in to sit idle');
  assert.equal(p.quoteRaw, (60n * E18).toString());
  assert.deepEqual((await db.collection('band_moves').find().toArray()).map((x) => x.currency), ['token'], 'the asks, with nothing burned, still move in');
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

// --- Fix round 1 ---

test('a thrown step says whether capital moved: err.bandMoved is true once a move is saved, false before (fix round 1, Minor 3, S4)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const postsDown = failing('band_posts', 'insertOne');
  const step = async (d, o = {}) => stepper({ db: d }).step({ state: await getState(db, config), swapMode: 'paper', m: m({ portfolio: await getPortfolio(db, 'paper') }), nowMs: NOW, blocked: false, lockOrStop, ...o });
  const after = await step(postsDown).then(() => null, (e) => e);
  assert.match(after.message, /band_posts\.insertOne failed/);
  assert.equal(after.bandMoved, true, 'the move in was saved before the post failed');
  assert.notEqual(bandsOf(await getPortfolio(db, 'paper')).movedInQuoteRaw, '0');
  // A removal moves nothing: its throw says so, as does a lost lock.
  await repo.insertBands(db, [live(71)]);
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  const before = await step(postsDown).then(() => null, (e) => e);
  assert.deepEqual([before.message, before.bandMoved], ['band_posts.insertOne failed', false]);
  const lost = await step(db, { lockOrStop: async () => { throw new Error('lock lost'); } }).then(() => null, (e) => e);
  assert.deepEqual([lost.message, lost.bandMoved], ['lock lost', false]);
});

test('an unknown paper band left while swaps are live is not closed again on every tick (fix round 1, Minor 1, S6)', async () => {
  await getState(db, config);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' };
  await savePortfolio(db, 'paper', { ...paperRow(), bands: { ...bandsOf({}), marks: { 5: mark } } });
  await repo.insertBands(db, [live(5, { status: 'unknown' })]);
  const outs = [];
  for (let i = 0; i < 3; i += 1) outs.push((await stepper().step({ state: await getState(db, config), swapMode: 'live', m: m(), nowMs: NOW + i * 1000, lockOrStop })).action);
  assert.deepEqual(outs, ['none', 'none', 'none']);
  assert.equal((await events('band_removed')).length, 0);
  assert.equal((await getState(db, config)).bands.removedAt, null);
  assert.equal((await repo.getBand(db, 5)).status, 'unknown', 'Plan ruling 23: left for the operator');
});

test('the close still runs for idle alone, for a minting band with no post, and for a band with no mark (which returns nothing) (fix round 1, Minor 1)', async () => {
  await getState(db, config);
  const live5 = async () => stepper().step({ state: await getState(db, config), swapMode: 'live', m: m(), nowMs: NOW, lockOrStop });
  await savePortfolio(db, 'paper', { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: E18.toString() } });
  assert.equal((await live5()).action, 'closed');
  assert.equal((await getPortfolio(db, 'paper')).quoteRaw, (61n * E18).toString());
  assert.equal((await live5()).action, 'none');
  await repo.insertBands(db, [live(6, { status: 'pending_mint' })]);
  assert.equal((await live5()).action, 'closed');
  assert.equal((await repo.getBand(db, 6)).status, 'failed');
  await repo.insertBands(db, [live(7)]);
  assert.equal((await live5()).action, 'closed');
  const b7 = await repo.getBand(db, 7);
  assert.deepEqual([b7.status, b7.returned], ['removed', { quoteRaw: '0', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' }]);
});

test('the close writes each band\'s returned before the row is saved: a crash before the status writes keeps it, and the redo does not zero it (fix round 1, Minor 5)', async () => {
  await getState(db, config);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: E18.toString(), feesTokenRaw: '0' };
  await savePortfolio(db, 'paper', { ...paperRow(), bands: { ...bandsOf({}), marks: { 1: mark } } });
  await repo.insertBands(db, [live(1)]);
  const want = { quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: E18.toString(), feesTokenRaw: '0' };
  // The status writes fail: the row is saved, the band is still live.
  const statusDown = failing('bands', 'updateOne', (filter, update) => Boolean(update && update.$set && update.$set.status !== undefined));
  await assert.rejects(stepper({ db: statusDown }).closePaperBook({ read: read(), nowMs: NOW, reason: 'live_swaps' }), /bands\.updateOne failed/);
  const kept = await repo.getBand(db, 1);
  assert.deepEqual([kept.status, kept.returned], ['live', want]);
  assert.deepEqual(bandsOf(await getPortfolio(db, 'paper')).marks, {}, 'the row was saved');
  assert.equal(await stepper().closePaperBook({ read: read(), nowMs: NOW, reason: 'live_swaps' }), true);
  const done = await repo.getBand(db, 1);
  assert.deepEqual([done.status, done.returned], ['removed', want]);
});

test('a removal that can prove no band (only unknown ones) says so in a warning (fix round 1, Minor 6)', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(2, { status: 'unknown' })]);
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  const log = quietLog();
  const out = await stepper({ log }).step({ state: await getState(db, config), swapMode: 'paper', m: null, nowMs: NOW, lockOrStop });
  assert.deepEqual([out.action, out.reason], ['none', 'nothing_provable']);
  assert.ok(log.lines.some((l) => l.level === 'warn' && /#2/.test(l.message) && /unknown/.test(l.message)), JSON.stringify(log.lines));
  assert.equal(await repo.pendingPost(db, 'paper'), null);
});

// --- Fix round 2 ---

test('a move whose row write lands but whose reply is lost counts as moved; a throw before the write does not (fix round 2, Minor A, X1b)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  // The write is applied, then its reply fails.
  const replyLost = new Proxy(db, { get(t, prop) {
    if (prop === 'collection') {
      return (n) => {
        const c = t.collection(n);
        if (n !== 'portfolio') return c;
        return new Proxy(c, { get(ct, p) {
          const v = Reflect.get(ct, p, ct);
          if (p === 'replaceOne') return async (...args) => { await v.apply(ct, args); throw new Error('reply lost'); };
          return typeof v === 'function' ? v.bind(ct) : v;
        } });
      };
    }
    const v = Reflect.get(t, prop, t);
    return typeof v === 'function' ? v.bind(t) : v;
  } });
  const step = async (o) => stepper(o).step({ state: await getState(db, config), swapMode: 'paper', m: m({ portfolio: await getPortfolio(db, 'paper'), ...(o.m || {}) }), nowMs: NOW, blocked: false, lockOrStop });
  const lost = await step({ db: replyLost }).then(() => null, (e) => e);
  assert.deepEqual([lost && lost.message, lost && lost.bandMoved], ['reply lost', true]);
  assert.notEqual(bandsOf(await getPortfolio(db, 'paper')).movedInQuoteRaw, '0', 'the move is on the row');
  // A quote that fails before the write moves nothing, and says so.
  await clearDatabase(db);
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const { rpc: down } = routerRpc({ quote: () => { throw new Error('quote failed'); } });
  const early = await step({ rpc: down, m: { tradingLiquidationQuoteRaw: null } }).then(() => null, (e) => e);
  assert.equal(early.bandMoved, false, early.message);
  assert.equal(bandsOf(await getPortfolio(db, 'paper')).movedInQuoteRaw, '0');
});

test('cannot_plan and nothing_provable warn once, then at most every 5 min; a new episode warns at once (fix round 2, Minor B)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const log = quietLog();
  const st = stepper({ log });
  const warns = (re) => log.lines.filter((l) => l.level === 'warn' && re.test(l.message)).length;
  const at = async (nowMs, o = {}) => st.step({ state: await getState(db, config), swapMode: 'paper', m: m({ portfolio: await getPortfolio(db, 'paper'), ...o }), nowMs, blocked: false, lockOrStop });
  const bad = read({ seedTickUpper: 169800n });
  for (const t of [0, 60_000, 299_999]) assert.equal((await at(NOW + t, { read: bad })).reason, 'cannot_plan');
  assert.equal(warns(/cannot be planned/), 1);
  await at(NOW + 300_000, { read: bad });
  assert.equal(warns(/cannot be planned/), 2, 'again 5 min after the last');
  assert.equal((await at(NOW + 301_000)).action, 'place', 'a read it can plan on ends the episode');
  await at(NOW + 302_000, { read: bad });
  assert.equal(warns(/cannot be planned/), 3, 'a new episode warns at once');

  await clearDatabase(db);
  await getState(db, config);
  await repo.insertBands(db, [live(2, { status: 'unknown' })]);
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  for (const t of [0, 60_000, 299_999]) assert.equal((await at(NOW + t, { read: read() })).reason, 'nothing_provable');
  assert.equal(warns(/cannot be proven/), 1);
  await at(NOW + 300_000, { read: read() });
  assert.equal(warns(/cannot be proven/), 2);
  // A band it can prove is removed (the episode ends); once it is gone, the unknown band warns at once.
  await repo.insertBands(db, [live(3)]);
  assert.equal(await st.removeNow({ reason: 'kill', nowMs: NOW + 301_000 }), 'posted');
  const post = await repo.pendingPost(db, 'paper');
  await repo.setBandStatus(db, 3, { from: ['pending_burn'], to: 'removed', set: { removedAt: new Date(NOW + 301_000) } });
  await repo.setPostStatus(db, post.id, { set: { status: 'landed' } });
  assert.equal((await at(NOW + 302_000, { read: read() })).reason, 'nothing_provable');
  assert.equal(warns(/cannot be proven/), 3);
});

// --- Task 14 fix round 1 (Minor 1): a liftable removal never hides a stronger one ---

{
  const { applyCommands } = require('../agent/commands');
  const { insertCommand } = require('../db/commands');
  const OP = 'ab12cd34';

  // The review's mask.js, end to end: bands_off is due behind the placement in flight; the market
  // goes unknown in that window; a bands_on follows; the market recovers before the placement lands.
  test('a market-state removal behind a due bands_off is kept in removeDue in its place, so a bands_on cannot drop it: the ladder is removed once it lands (Task 14 fix round 1, Minor 1)', async () => {
    await getState(db, config);
    await savePortfolio(db, 'paper', paperRow());
    const rt = createBandRuntime({ config, db, readRpc: rpc, now: () => NOW, log: quietLog() });
    await rt.init(pool, { v1Table: STATE_TABLE });
    const tick = async (nowMs, o = {}) => rt.step({ state: await getState(db, config), swapMode: 'paper', m: m({ portfolio: await getPortfolio(db, 'paper'), ...o }), nowMs, blocked: false, lockOrStop });
    const command = async (nowMs, type, body) => {
      await insertCommand(db, { type, body, by: OP });
      const [c] = await applyCommands({ db, config, nowMs, bandRemoval: (reason) => rt.removeNow({ reason, nowMs }) });
      return c.result;
    };
    assert.equal((await tick(NOW)).action, 'place');
    const placed = (await repo.bandsOfMode(db, 'paper', COUNTED)).map((b) => b.id);
    assert.deepEqual(await command(NOW + 1000, 'bands_off', { reason: 'thin' }), { removal: 'due' });
    const waiting = await tick(NOW + 2000, { effective: { ...calm, state: 'unknown' } });
    assert.deepEqual([waiting.action, waiting.reason], ['none', 'removal_waits_for_post']);
    const due = (await getState(db, config)).bands.removeDue;
    assert.deepEqual([due.reason, due.returnCapital, due.alertedAt.getTime()], ['state_unknown', false, NOW + 2000], 'the stronger removal is kept, and alerted');
    assert.deepEqual(await command(NOW + 3000, 'bands_on', {}), { cleared: ['bands_off'] });
    assert.equal((await getState(db, config)).bands.removeDue.reason, 'state_unknown', 'bands_on does not lift a market-state removal');
    // Step 9 lands the placement; the market is calm again.
    const landed = await rt.valueBook({
      mode: 'paper', read: read({ blockNumber: 105, blockTime: T + 5, baseFeePerGas: 10n ** 9n }), portfolio: await getPortfolio(db, 'paper'),
      state: await getState(db, config), nowMs: NOW + 5000, ingestCursor: 105,
    });
    await savePortfolio(db, 'paper', landed.portfolio);
    await landed.commit();
    const out = await tick(NOW + 6000, { read: read({ blockNumber: 106, blockTime: T + 6 }) });
    assert.deepEqual([out.action, out.reason], ['remove_all', 'state_unknown']);
    assert.deepEqual((await repo.pendingPost(db, 'paper')).bandsOut, placed);
  });

  test('a stronger removal behind a liftable one is kept even while a removal post is in flight, with no alert (Plan ruling 29)', async () => {
    await getState(db, config);
    await repo.insertPost(db, { id: 9, mode: 'paper', purpose: 'remove', status: 'pending', bandsIn: [], bandsOut: [5], landsAt: T + 3 });
    await patchState(db, { 'bands.hold': { reason: 'bands_remove_all', at: new Date(NOW), by: 'operator' }, 'bands.removeDue': { reason: 'bands_remove_all', at: new Date(NOW), alertedAt: null, returnCapital: false } });
    const out = await run({ m: m({ effective: { ...calm, state: 'manipulated' } }) });
    assert.deepEqual([out.action, out.reason], ['none', 'removal_in_flight']);
    assert.deepEqual((await getState(db, config)).bands.removeDue, { reason: 'state_manipulated', at: new Date(NOW), alertedAt: null, returnCapital: false });
    assert.deepEqual(await events('band_post_failed'), []);
    const again = await run({ m: m({ effective: { ...calm, state: 'manipulated' } }) });
    assert.equal(again.reason, 'removal_in_flight');
    assert.equal((await getState(db, config)).bands.removeDue.reason, 'state_manipulated');
  });
}

// --- Final review fix wave ---

test('a side placeable at its target but not at what the book can fund is not wanted: no "sides" re-centre every interval (final review M1)', async () => {
  // Bid target 24 (40% of 100 × 0.6): 8 a band, just above BAND_MIN_QUOTE 7.7. The book holds 22.8 idle
  // (95%: no move in), so each funded bid is 7.45 and is dropped. The asks are funded by the ask band.
  const cfg = liveConfig({ BANDS_MAX_PCT: '40', BAND_MIN_QUOTE: '7.7' });
  await getState(db, cfg);
  const ask = { id: 1, mode: 'paper', ladderId: 1, side: 'ask', index: 0, holds: 'currency1', tickLower: 104400, tickUpper: 104600, liquidity: '130290000000000000000000', amountRaw: '1', status: 'live', liveAt: new Date(NOW - 1000_000), removedAt: null };
  const h = holdings(ask, s(105004), pool);
  await repo.insertBands(db, [ask]);
  const row = { ...newPortfolio({ startQuoteRaw: 37n * E18, startTokenRaw: 1000n * E18, day: '2026-12-03', avgCost: RHO }), dayStartCapitalQuote: 100, peakCapitalQuote: 100,
    bands: { quoteRaw: (228n * E18 / 10n).toString(), tokenRaw: '0', marks: { 1: { sqrtPriceX96: s(105004).toString(), quoteRaw: h.quoteRaw.toString(), tokenRaw: h.tokenRaw.toString(), feesQuoteRaw: '0', feesTokenRaw: '0' } } } };
  await savePortfolio(db, 'paper', row);
  await patchState(db, { 'bands.ladder': { id: 1, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW - 1000_000), landedAt: new Date(NOW - 1000_000), returnPending: false }, 'bands.lastPostAt': new Date(NOW - 1000_000) });
  const st = createBandStep({ config: cfg, db, readRpc: rpc, now: () => NOW, log: quietLog() });
  st.setPool(pool, STATE_TABLE);
  const mm = m({ portfolio: row, tradingLiquidationQuoteRaw: 0n, val: { capitalQuote: 100, tokenValueShare: 0.4, rho: RHO, bandBookQuote: 38, tradingCapitalQuote: 62 } });
  const out = await st.step({ state: await getState(db, cfg), swapMode: 'paper', m: mm, nowMs: NOW, blocked: false, lockOrStop });
  assert.deepEqual([out.action, out.reason], ['none', 'steady']);
  assert.equal(await repo.pendingPost(db, 'paper'), null, 'no post: the asks are not burned and minted again for nothing');
});

test('a place post booked on the row but not yet written is closed as landed when swaps go live: no mark is orphaned, every mint is removed, the capital is conserved (final review M2)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const rt = createBandRuntime({ config, db, readRpc: rpc, now: () => NOW, log: quietLog() });
  await rt.init(pool, { v1Table: STATE_TABLE });
  assert.equal((await rt.step({ state: await getState(db, config), swapMode: 'paper', m: m(), nowMs: NOW, blocked: false, lockOrStop })).action, 'place');
  const post = await repo.pendingPost(db, 'paper');
  // Step 9 lands the post on the row and saves it; its commit (the documents) never runs: a crash.
  const landed = await rt.valueBook({
    mode: 'paper', read: read({ blockNumber: 105, blockTime: T + 5, baseFeePerGas: 10n ** 9n }), portfolio: await getPortfolio(db, 'paper'),
    state: await getState(db, config), nowMs: NOW + 5000, ingestCursor: 105,
  });
  await savePortfolio(db, 'paper', landed.portfolio);
  const row = await getPortfolio(db, 'paper');
  const mints = await repo.bandsOfMode(db, 'paper', ['pending_mint']);
  assert.equal(mints.length, 6);
  assert.equal(Object.keys(bandsOf(row).marks).length, 6, 'the row holds the landed mints');
  const want = { quoteRaw: BigInt(row.quoteRaw) + BigInt(bandsOf(row).quoteRaw), tokenRaw: BigInt(row.tokenRaw) + BigInt(bandsOf(row).tokenRaw) };
  for (const b of mints) {
    const h = holdings(b, s(105004), pool);
    want.quoteRaw += h.quoteRaw;
    want.tokenRaw += h.tokenRaw;
  }
  const out = await rt.step({ state: await getState(db, config), swapMode: 'live', m: m({ read: read({ blockNumber: 106, blockTime: T + 6 }) }), nowMs: NOW + 6000, lockOrStop });
  assert.equal(out.action, 'closed');
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual(bandsOf(p).marks, {}, 'no orphaned mark');
  assert.deepEqual([p.quoteRaw, p.tokenRaw], [want.quoteRaw.toString(), want.tokenRaw.toString()], 'the positions came back to the paper row');
  for (const b of mints) {
    const doc = await repo.getBand(db, b.id);
    assert.equal(doc.status, 'removed', `band #${b.id}`);
    assert.equal(doc.liveAt.getTime(), post.landsAt * 1000, 'live from its landing');
    assert.ok(doc.returned && BigInt(doc.returned.quoteRaw) + BigInt(doc.returned.tokenRaw) > 0n, 'its figures are returned');
  }
  assert.equal((await repo.getPost(db, post.id)).status, 'landed', 'the row booked it landed');
  assert.deepEqual((await events('band_removed')).map((e) => e.reason), ['live_swaps']);
});

test('lastPostAt is the decision read\'s chain time, not the server clock: a clock that trails the chain does not shorten BAND_MIN_RECENTER_SEC (final review M7)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const behind = NOW - 100_000; // the server clock trails the chain by 100 s
  const out = await run({ nowMs: behind });
  assert.equal(out.action, 'place');
  assert.equal((await getState(db, config)).bands.lastPostAt.getTime(), T * 1000, 'the read\'s block time');
});

test('a removal that can prove no band alerts as a blocked removal: band_post_failed (removal_blocked, retrying) at once and every 5 min, and stays due (final review M8)', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(2, { status: 'unknown' })]);
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  const at = async (nowMs) => stepper().step({ state: await getState(db, config), swapMode: 'paper', m: null, nowMs, lockOrStop });
  assert.equal((await at(NOW)).reason, 'nothing_provable');
  assert.deepEqual(await events('band_post_failed'), [{ mode: 'paper', postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true }]);
  const due = (await getState(db, config)).bands.removeDue;
  assert.deepEqual([due.reason, due.alertedAt.getTime()], ['kill', NOW]);
  await at(NOW + 60_000);
  assert.equal((await events('band_post_failed')).length, 1, 'not again within 5 min');
  await at(NOW + 300_000);
  assert.equal((await events('band_post_failed')).length, 2, 'again after 5 min');
});

test('a due removal goes ahead when the trades, sends or stored row cannot be read: holds are only asked for with no removal in force (final review M9)', async () => {
  await getState(db, config);
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  for (const [name, method] of [['trades', 'findOne'], ['sends', 'find'], ['portfolio', 'findOne']]) {
    await clearDatabase(db);
    await getState(db, config);
    await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
    await repo.insertBands(db, [live(5)]);
    const out = await stepper({ db: failing(name, method) }).step({ state: await getState(db, config), swapMode: 'paper', m: null, nowMs: NOW, lockOrStop });
    assert.deepEqual([out.action, out.reason], ['remove_all', 'kill'], `${name}.${method} down`);
    assert.deepEqual((await repo.pendingPost(db, 'paper')).bandsOut, [5]);
  }
});
