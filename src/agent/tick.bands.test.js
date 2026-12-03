'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// Fault injection: the band runtime the agent builds is wrapped, before tick.js loads it, so a test
// can make one of its calls throw once (`faults.<name> = err`) and count its guard reads.
const runtimeModule = require('../bands/runtime');
const faults = {};
const calls = { guardFor: 0 };
const realCreateBandRuntime = runtimeModule.createBandRuntime;
runtimeModule.createBandRuntime = (args) => {
  const r = realCreateBandRuntime(args);
  const faulty = (name) => async (...xs) => {
    const err = faults[name];
    if (err) {
      delete faults[name];
      throw err;
    }
    return r[name](...xs);
  };
  const guardFor = async (mode) => { calls.guardFor += 1; return r.guardFor(mode); };
  return { ...r, settle: faulty('settle'), housekeeping: faulty('housekeeping'), step: faulty('step'), guardFor };
};

const { getState, patchState } = require('../db/state');
const { getPortfolio } = require('../db/portfolio');
const { insertBands } = require('../db/bands');
const { insertCommand, listCommands } = require('../db/commands');
const { bandsOf } = require('../exec/portfolio');
const { baselineParams, diffParams } = require('../strategy/params');
const { ensureBaseline, insertCandidate, setVersionStatus } = require('../strategy/versions');
const { dbOverriding } = require('../../test/helpers/dbProxy');
const { clearDatabase } = require('../../test/helpers/mongo');
const { LockLostError } = require('./tick');
const { NOT_SEEDED, traderA, traderB, agentFor, lock, setupDb } = require('../../test/helpers/agentHarness');

let db;
setupDb((d) => { db = d; });
test.beforeEach(() => {
  for (const k of Object.keys(faults)) delete faults[k];
  calls.guardFor = 0;
});

// A paper agent with bands at 40% on the fake chain (mid 0.001, HYPE quote), with 1,000 HYPE and
// 400,000 tokens; its context is dry. It starts on the harness's three minutes of seeded history: a
// fresh start reads `unknown` for about 3 minutes, and `unknown` places nothing (and removes every
// band). `tick()` runs one tick, then moves the clock 5 s.
async function bandAgent({ env = {}, world = {}, agentDb = null, sleep = null } = {}) {
  const a = await agentFor({ env: { BANDS_MAX_PCT: '40', PAPER_START_TOKEN: '400000', ...env }, world, agentDb, sleep });
  const tick = async () => {
    await lock(a);
    await a.agent.tick();
    a.clock.advance(5000);
  };
  return { ...a, tick };
}
const latestSnapshot = () => db.collection('snapshots').find(NOT_SEEDED).sort({ at: -1 }).limit(1).next();

// Three ticks with bands off and two other traders' swaps (pool volume for the volume-share check),
// then bands on: the next tick places (capital moves, no swap) and the one after lands the ladder.
async function landedLadder(a, { count = 6 } = {}) {
  await patchState(db, { 'switches.bands': false });
  await a.tick();
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.tick();
  await a.tick();
  await patchState(db, { 'switches.bands': true });
  await a.tick(); // places: capital moves, no swap
  await a.tick(); // lands
  assert.equal(await db.collection('bands').countDocuments({ mode: 'paper', status: 'live' }), count, 'the ladder landed');
}

// A candidate with the baseline's parameters, made the shadow as strategy_shadow does.
async function startShadow(a) {
  await ensureBaseline(db, a.config);
  const params = baselineParams(a.config);
  const v = await insertCandidate(db, { config: a.config, params, parentId: 'v1.0', cycleId: null, changes: diffParams(params, params) });
  await setVersionStatus(db, v._id, 'shadow');
  await patchState(db, { strategy: { activeId: 'v1.0', shadowId: v._id, shadowStartedAt: new Date(a.clock.now()), probation: null } });
  return v;
}

test('the first tick places the ladder at 40% of capital and makes no swap; the next tick lands it; a probation then stays clear (R1)', async () => {
  const a = await bandAgent();
  await a.tick();
  const b1 = bandsOf(await getPortfolio(db, 'paper'));
  assert.ok(BigInt(b1.movedInQuoteRaw) > 0n && BigInt(b1.movedInTokenRaw) > 0n, 'both currencies moved in');
  const post = await db.collection('band_posts').findOne({ status: 'pending' });
  assert.equal(post.purpose, 'place');
  assert.equal(await db.collection('bands').countDocuments({ status: 'pending_mint' }), 6);
  assert.equal(await db.collection('decisions').countDocuments(), 0, 'no swap on a tick whose band step moved capital (review I11)');
  await a.tick();
  assert.equal(await db.collection('bands').countDocuments({ status: 'live' }), 6);
  assert.equal((await db.collection('band_posts').findOne({ id: post.id })).status, 'landed');
  const snap = await latestSnapshot();
  assert.ok(snap.valuation.bands, 'the snapshot values the book');
  const share = snap.valuation.bandBookQuote / snap.valuation.capitalQuote;
  assert.ok(share > 0.38 && share < 0.41, `the book is ${share} of capital`); // 40% placed; gas since came off the trading part
  const p = await getPortfolio(db, 'paper');
  assert.ok(Math.abs(p.trading.dayStartCapitalQuote - snap.valuation.tradingMeasureQuote) / snap.valuation.tradingMeasureQuote < 0.01, 'the trading baselines are the trading measure\'s');
  await patchState(db, { 'strategy.probation': { previousId: 'v1.0', until: new Date(a.clock.now() + 86_400_000) } });
  await a.tick();
  assert.equal((await getState(db, a.config)).strategy.rollbackDue ?? null, null, 'a probation with 40% in bands does not trip');
});

test('a buy that would reach an ask is shrunk to the room and fills; its stored path is clear of every band (spec §A5.6, §A5.8)', async () => {
  const a = await bandAgent({ world: { seedDepthQuote: 300 } });
  await landedLadder(a);
  a.world.setMid(0.000985);
  await a.tick();
  const trade = await db.collection('trades').findOne({ mode: 'paper' });
  assert.ok(trade, 'the dip bought');
  const decision = await db.collection('decisions').findOne({ id: trade.decisionId });
  assert.ok(decision.proposal.reason.endsWith('; fit to own bands'), decision.proposal.reason);
  const check = decision.checks.find((c) => c.code === 'band_in_range');
  assert.deepEqual([check.ok, check.detail], [true, 'clear of 6 own bands']);
  assert.ok(trade.startSqrtPriceX96 && trade.endSqrtPriceX96, 'the fill stores its path');
  assert.equal(trade.selfCross, undefined);
  assert.equal(trade.crossChecked, true, 'checked once, and found clear');
  assert.equal((await getState(db, a.config)).bands.hold, null);
});

// Review fix round 1, Important 1 (spec §A5.2, §A6): the bands step 12a decides on a tick that moves no
// capital are counted by that tick's swap. The first placement's post is dropped (its bands failed,
// its capital left idle in the book), so the next placement needs no move in, and 12b runs.
test('the bands 12a decides without moving capital are seen by the same tick\'s swap: it is fitted to them and checked clear of them (spec §A5.2)', async () => {
  const a = await bandAgent({ world: { seedDepthQuote: 300 } });
  await patchState(db, { 'switches.bands': false });
  await a.tick();
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.tick();
  await a.tick();
  await patchState(db, { 'switches.bands': true });
  await a.tick(); // places, with a move in
  const first = await db.collection('band_posts').findOne({ status: 'pending' });
  await db.collection('band_posts').updateOne({ id: first.id }, { $set: { status: 'dropped', resolvedAt: new Date(a.clock.now()), error: 'test' } });
  await db.collection('bands').updateMany({ status: 'pending_mint' }, { $set: { status: 'failed' } });
  await patchState(db, { 'bands.ladder': null, 'bands.lastPostAt': null });
  const before = bandsOf(await getPortfolio(db, 'paper'));
  const decided = await db.collection('decisions').countDocuments({ mode: 'paper' });
  a.world.setMid(0.000985);
  await a.tick();
  const placed = await db.collection('band_posts').findOne({ status: 'pending' });
  assert.equal(placed.purpose, 'place');
  assert.equal(await db.collection('bands').countDocuments({ status: 'pending_mint', mintPostId: placed.id }), 6);
  const after = bandsOf(await getPortfolio(db, 'paper'));
  assert.deepEqual([after.movedInQuoteRaw, after.movedInTokenRaw], [before.movedInQuoteRaw, before.movedInTokenRaw], 'no capital moved at 12a');
  const decisions = (await db.collection('decisions').find({ mode: 'paper' }).sort({ id: 1 }).toArray()).slice(decided);
  assert.equal(decisions.length, 1, 'the same tick decided');
  const [d] = decisions;
  assert.ok(d.proposal.reason.endsWith('; fit to own bands'), d.proposal.reason);
  assert.equal(d.checks.find((c) => c.code === 'band_in_range').detail, 'clear of 6 own bands');
});

// Re-review N1, spec §A8.2: with a band book the swap engine and the size checks run on the trading
// part, not the whole capital. Bids only, so the book holds quote and the trading part's token share
// differs from the whole row's. On a deep seed the buy is clear of the bands and is not shrunk.
test('with a band book the swap is sized on the trading part, and trade_size measures it there (re-review N1)', async () => {
  const a = await bandAgent({ env: { BAND_SIDES: 'bids' } });
  await landedLadder(a, { count: 3 });
  a.world.setMid(0.000985);
  await a.tick();
  const trade = await db.collection('trades').findOne({ mode: 'paper' });
  const { proposal, checks } = await db.collection('decisions').findOne({ id: trade.decisionId });
  assert.ok(!proposal.reason.endsWith('; fit to own bands'), proposal.reason);
  const val = (await latestSnapshot()).valuation;
  assert.ok(val.tradingCapitalQuote < 0.8 * val.capitalQuote, 'the bids\' quote is in the book');
  assert.ok(val.tradingTokenValueShare - val.tokenValueShare > 0.05, `the trading part holds more of its value in tokens: ${val.tradingTokenValueShare} vs ${val.tokenValueShare}`);
  const pct = (await getState(db, a.config)).limits.maxTradePct;
  const sized = ((val.tradingCapitalQuote * pct) / 100) * Math.min(1, Math.abs(proposal.d) / (2 * proposal.t));
  assert.ok(Math.abs(proposal.amountInQuote - sized) <= 1e-9 * sized, `${proposal.amountInQuote} is sized on the trading part: ${sized}`);
  assert.ok(proposal.reason.endsWith(`skew ${(val.tradingTokenValueShare - a.config.engine.targetTokenPct / 100).toFixed(2)}`), proposal.reason);
  assert.equal(checks.find((c) => c.code === 'trade_size').detail, `${proposal.amountInQuote} of max ${(val.tradingCapitalQuote * pct) / 100}`);
});

test('a book that cannot be valued: no valuation and no swap at first, the row values again after 600 s (spec §A8.6, R2)', async () => {
  const a = await bandAgent();
  await insertBands(db, [{ id: 99, mode: 'paper', status: 'unknown', side: 'bid', index: 0, holds: 'currency0', tickLower: 0, tickUpper: 200, liquidity: '1000', liveAt: null, removedAt: null }]);
  await a.tick();
  assert.equal((await latestSnapshot()).valuation, null);
  assert.ok((await getState(db, a.config)).bands.unvaluedSince);
  assert.equal(await db.collection('band_posts').countDocuments(), 0, 'placements are held');
  a.clock.advance(600_000);
  await a.tick();
  const snap = await latestSnapshot();
  assert.ok(snap.valuation, 'valued again, the unknown band\'s principal from its liquidity');
  assert.equal(snap.valuation.bands.degraded, true);
});

// Task 13 amendment (from Task 11): a band step that throws says whether it moved capital
// (err.bandMoved). One that moved nothing does not cost the tick its swap; one that moved does.
test('a band step that throws before it moves anything leaves that tick its swap; one that throws after a move makes none', async () => {
  // Each run: bands off while the market warms up, then on at the dip, with the band step failing.
  const run = async (failing) => {
    let armed = false;
    const agentDb = dbOverriding(db, failing.collection, failing.method, (call, args) => {
      if (armed && failing.when(args)) {
        armed = false;
        return Promise.reject(new Error(`injected: ${failing.collection}.${failing.method}`));
      }
      return call(...args);
    });
    const a = await bandAgent({ agentDb });
    await patchState(db, { 'switches.bands': false });
    await a.tick();
    a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
    a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
    await a.tick();
    await a.tick();
    await patchState(db, { 'switches.bands': true });
    a.world.setMid(0.000985);
    const decisionsBefore = await db.collection('decisions').countDocuments();
    armed = true;
    await a.tick();
    assert.equal(armed, false, 'the failure was injected');
    const failed = a.log.lines.filter((l) => l.level === 'error' && /^band step failed: injected/.test(l.message));
    assert.equal(failed.length, 1, 'the throw is logged once');
    return { a, failed: failed[0].message, decided: (await db.collection('decisions').countDocuments()) - decisionsBefore };
  };

  // The band summary is the step's first write: nothing has moved yet.
  const before = await run({ collection: 'state', method: 'findOneAndUpdate', when: ([, update]) => Boolean(update.$set && 'bands.summary' in update.$set) });
  assert.match(before.failed, /nothing moved/);
  assert.equal(bandsOf(await getPortfolio(db, 'paper')).movedInQuoteRaw, '0');
  const bought = await db.collection('trades').findOne({ mode: 'paper' });
  assert.ok(bought && bought.status === 'filled', 'the dip bought on the same tick');
  assert.equal(before.decided, 1);

  await clearDatabase(db);
  // The post is written after the move in: capital has moved.
  const after = await run({ collection: 'band_posts', method: 'insertOne', when: () => true });
  assert.match(after.failed, /no swap this tick/);
  assert.ok(BigInt(bandsOf(await getPortfolio(db, 'paper')).movedInQuoteRaw) > 0n, 'the move in was saved');
  assert.equal(await db.collection('trades').countDocuments(), 0, 'no swap after a band step that moved capital');
  assert.equal(after.decided, 0, 'no decision on that tick');
});

// A throw that does not say whether it moved capital (no err.bandMoved) counts as moved: fail closed.
test('a band step that throws without saying whether it moved capital makes no swap', async () => {
  const a = await bandAgent();
  await patchState(db, { 'switches.bands': false });
  await a.tick();
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.tick();
  await a.tick();
  a.world.setMid(0.000985);
  faults.step = new Error('injected: untagged');
  await a.tick();
  assert.equal(faults.step, undefined, 'the failure was injected');
  assert.ok(a.log.lines.some((l) => l.level === 'error' && l.message === 'band step failed: injected: untagged; it may have moved capital, so no swap this tick'));
  assert.equal(await db.collection('trades').countDocuments(), 0, 'no swap');
});

// Review fix round 1, Minor 1: steps 2b and 11's band calls are contained as 12a's is. A settle that
// fails may leave band capital unbooked (Part B), so that tick makes no swap and places nothing, but
// a removal still runs at 12a; a housekeeping failure is logged.
test('a band settle or housekeeping that throws is logged, the tick goes on and 12a still removes; no swap follows a failed settle', async () => {
  const a = await bandAgent();
  await landedLadder(a);
  await patchState(db, { 'switches.bands': false });
  a.world.setMid(0.000985);
  faults.settle = new Error('injected: settle');
  faults.housekeeping = new Error('injected: housekeeping');
  await a.tick();
  assert.deepEqual([faults.settle, faults.housekeeping], [undefined, undefined], 'both failures were injected');
  const errors = a.log.lines.filter((l) => l.level === 'error').map((l) => l.message);
  assert.ok(errors.includes('settling band posts failed: injected: settle; no swap and no placement this tick'), errors.join(' | '));
  assert.ok(errors.includes('band housekeeping failed: injected: housekeeping'), errors.join(' | '));
  assert.equal((await db.collection('band_posts').findOne({ purpose: 'remove' })).reason, 'bands_off', '12a removed');
  assert.equal(await db.collection('trades').countDocuments(), 0, 'no swap after a failed settle');
  assert.ok(await latestSnapshot(), 'the market step ran');
});

// Spec §A6 step 12a (review M12): the band step renews the lock first. Lost there, the tick stops at
// once with LockLostError: it is never logged as a failed band step and the tick does not go on.
test('a lock lost at the band step stops the tick: nothing is placed, and it is not a band step failure', async () => {
  let renewals = 0;
  const agentDb = dbOverriding(db, 'locks', 'updateOne', (call, args) => {
    renewals += 1;
    return renewals === 2 ? Promise.resolve({ matchedCount: 0, modifiedCount: 0 }) : call(...args); // the tick's own, then the band step's
  });
  const a = await bandAgent({ agentDb });
  await lock(a);
  await assert.rejects(a.agent.tick(), LockLostError);
  assert.equal(renewals, 2, 'lost at the band step\'s renewal, and not renewed again');
  assert.equal(a.log.lines.filter((l) => /band step failed/.test(l.message)).length, 0);
  assert.equal(await db.collection('band_posts').countDocuments(), 0);
  assert.equal((await getState(db, a.config)).lastTickAt ?? null, null, 'the tick did not finish');
});

// Spec §A6, §A9 (review I1): the band step is held on a tick whose own trades could not be settled
// (step 2's settleFailed, here the paper bookings unreadable): nothing is placed until they are.
test('no band is placed on a tick whose own trades could not be settled; the next tick places (review I1)', async () => {
  let armed = false;
  const agentDb = dbOverriding(db, 'trades', 'find', (call, args) => {
    const cursor = call(...args);
    if (armed && args[0] && args[0].mode === 'paper' && args[0].booked === false) {
      armed = false;
      cursor.toArray = () => Promise.reject(new Error('injected: paper bookings unreadable'));
    }
    return cursor;
  });
  const a = await bandAgent({ agentDb });
  armed = true;
  await a.tick();
  assert.equal(armed, false, 'the failure was injected');
  assert.ok(a.log.lines.some((l) => /^booking paper trades failed: injected/.test(l.message)));
  assert.equal(await db.collection('band_posts').countDocuments(), 0, 'held while the trades are not settled');
  assert.equal(bandsOf(await getPortfolio(db, 'paper')).movedInQuoteRaw, '0');
  await a.tick();
  assert.equal((await db.collection('band_posts').findOne({})).purpose, 'place', 'placed once they are');
});

// Spec §A5.8 (step 12b): a paper fill's stored path is checked against the bands live at its time,
// as the trade recordStep12 stored. crossingFill runs the dip tick of a landed ladder with the price
// falling into bid 0 while the buy waits for its landing block (the agent's sleep), so the fill
// starts inside the band; `rejects` is that tick's expected error, if any. → { a, bid0 }.
async function crossingFill({ agentDb = null, rejects = null } = {}) {
  let onSleep = null;
  let a = null;
  a = await bandAgent({
    world: { seedDepthQuote: 300 },
    agentDb,
    sleep: async (ms) => {
      if (onSleep) { const f = onSleep; onSleep = null; f(); }
      await a.clock.sleep(ms);
    },
  });
  await landedLadder(a);
  const bid0 = await db.collection('bands').findOne({ mode: 'paper', side: 'bid', index: 0 });
  a.world.setMid(0.000985);
  // HYPE is currency0: the token's price is 1.0001^-tick.
  onSleep = () => a.world.setMid(1.0001 ** -((bid0.tickLower + bid0.tickUpper) / 2));
  if (rejects) {
    await lock(a);
    await assert.rejects(a.agent.tick(), rejects);
    a.clock.advance(5000);
  } else {
    await a.tick();
  }
  assert.equal(onSleep, null, 'the price moved while the fill waited for its block');
  return { a, bid0 };
}

test('a paper fill whose path crosses an own band is a self-cross: the trade is marked, every band is held and removed (spec §A5.8)', async () => {
  const { a, bid0 } = await crossingFill();
  const trade = await db.collection('trades').findOne({ mode: 'paper' });
  assert.equal(trade.status, 'filled');
  assert.deepEqual(trade.selfCross.bandIds, [bid0.id]);
  const bs = (await getState(db, a.config)).bands;
  assert.deepEqual([bs.hold.reason, bs.removeDue.reason], ['self_cross', 'self_cross']);
  const ev = await db.collection('events').findOne({ type: 'band_self_cross' });
  assert.deepEqual([ev.data.mode, ev.data.tradeId, ev.data.bandIds], ['paper', trade.id, [bid0.id]]);
  await a.tick();
  const removal = await db.collection('band_posts').findOne({ purpose: 'remove' });
  assert.equal(removal.reason, 'self_cross', 'the next tick removes every band');
  assert.equal((await db.collection('trades').findOne({ id: trade.id })).crossChecked, true);
  assert.equal(await db.collection('events').countDocuments({ type: 'band_self_cross' }), 1, 'a checked fill is not checked again');
});

// Review fix round 1 (the crossChecked ruling): every filled paper trade is checked for a self-cross
// once, whatever its booking did. Here the booking throws after the trade is stored, so the dip
// tick fails before 12b's detection; the next tick books it and checks it, and no later tick again.
test('a crossing fill whose booking throws is checked on the next tick, once', async () => {
  let armed = true;
  const agentDb = dbOverriding(db, 'trades', 'updateOne', (call, args) => {
    if (armed && args[1] && args[1].$set && args[1].$set.booked === true) {
      armed = false;
      return Promise.reject(new Error('injected: the booking was cut short'));
    }
    return call(...args);
  });
  const { a, bid0 } = await crossingFill({ agentDb, rejects: /injected: the booking was cut short/ });
  let trade = await db.collection('trades').findOne({ mode: 'paper' });
  assert.deepEqual([trade.status, trade.booked, trade.crossChecked, trade.selfCross], ['filled', false, false, undefined], 'stored, not booked, not checked');
  assert.equal(await db.collection('events').countDocuments({ type: 'band_self_cross' }), 0);
  await a.tick();
  trade = await db.collection('trades').findOne({ id: trade.id });
  assert.deepEqual([trade.booked, trade.crossChecked, trade.selfCross.bandIds], [true, true, [bid0.id]]);
  const ev = await db.collection('events').findOne({ type: 'band_self_cross' });
  assert.deepEqual([ev.data.tradeId, ev.data.bandIds], [trade.id, [bid0.id]]);
  assert.equal((await getState(db, a.config)).bands.hold.reason, 'self_cross');
  await a.tick();
  assert.equal(await db.collection('events').countDocuments({ type: 'band_self_cross' }), 1, 'checked once');
});

// A detection that throws (here the trade's mark cannot be written, once) is logged and never fails
// the tick; the hold and the removal, written first (Task 11), still stand. The fill is not marked
// checked, so the next tick checks it again and marks it.
test('a self-cross whose trade cannot be marked is logged, and the tick goes on: the hold and the removal stand', async () => {
  let armed = true;
  const agentDb = dbOverriding(db, 'trades', 'updateOne', (call, args) => {
    if (armed && args[1] && args[1].$set && args[1].$set.selfCross) {
      armed = false;
      return Promise.reject(new Error('injected: the mark failed'));
    }
    return call(...args);
  });
  const { a, bid0 } = await crossingFill({ agentDb }); // the dip tick resolved: the throw did not fail it
  let trade = await db.collection('trades').findOne({ mode: 'paper' });
  assert.deepEqual([trade.status, trade.booked, trade.selfCross, trade.crossChecked], ['filled', true, undefined, false]);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && l.message === `checking trade #${trade.id} for a self-cross failed: injected: the mark failed`));
  const bs = (await getState(db, a.config)).bands;
  assert.deepEqual([bs.hold.reason, bs.removeDue.reason], ['self_cross', 'self_cross']);
  await a.tick();
  trade = await db.collection('trades').findOne({ id: trade.id });
  assert.deepEqual([trade.selfCross.bandIds, trade.crossChecked], [[bid0.id], true], 'checked again, and marked');
  assert.equal(await db.collection('events').countDocuments({ type: 'band_self_cross' }), 1);
});

// Re-review N11, spec §A5.2: the shadow decides with the active row's guard (paper here), read after
// step 12a, and the same fit; its paper fill stores its path (N10: reported only).
test('the shadow decides with the active row\'s guard and the same fit, and its fill stores its path', async () => {
  const a = await bandAgent({ world: { seedDepthQuote: 300 } });
  const v = await startShadow(a);
  await landedLadder(a);
  a.world.setMid(0.000985);
  await a.tick();
  const sd = await db.collection('decisions').find({ mode: 'shadow', versionId: v._id }).sort({ id: -1 }).limit(1).next();
  assert.equal(sd.outcome, 'shadow_filled');
  assert.ok(sd.proposal.reason.endsWith('; fit to own bands'), sd.proposal.reason);
  assert.equal(sd.checks.find((c) => c.code === 'band_in_range').detail, 'clear of 6 own bands');
  const st = await db.collection('trades').findOne({ mode: 'shadow' });
  assert.ok(st.startSqrtPriceX96 && st.endSqrtPriceX96, 'the shadow\'s fill stores its path');
  assert.equal((await getState(db, a.config)).bands.hold, null);
});

// The step 2 check of stored fills is contained: a failure is logged, and the tick goes on.
test('a step 2 check of stored fills that fails is logged, and the tick goes on', async () => {
  let armed = true;
  const agentDb = dbOverriding(db, 'trades', 'find', (call, args) => {
    const cursor = call(...args);
    if (armed && args[0] && args[0].crossChecked === false) {
      armed = false;
      cursor.toArray = () => Promise.reject(new Error('injected: fills unreadable'));
    }
    return cursor;
  });
  const a = await bandAgent({ agentDb });
  await a.tick();
  assert.equal(armed, false, 'the failure was injected');
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && l.message === 'checking stored paper fills for a self-cross failed: injected: fills unreadable'));
  assert.ok((await getState(db, a.config)).lastTickAt, 'the tick finished');
  assert.equal((await db.collection('band_posts').findOne({})).purpose, 'place', '12a ran');
});

// Review fix round 1, Minor 2: a trial that starts on a tick whose band step moved capital starts
// from the row as 12a left it, not from step 9's row before the move.
test('a shadow trial that starts on a tick whose band step moved capital starts from the row after the move', async () => {
  const a = await bandAgent();
  await startShadow(a);
  await a.tick(); // 12a places, with a move in; the trial starts this tick
  const paper = await getPortfolio(db, 'paper');
  assert.ok(BigInt(bandsOf(paper).movedInQuoteRaw) > 0n, 'capital moved in');
  const shadow = await getPortfolio(db, 'shadow');
  assert.deepEqual([shadow.quoteRaw, shadow.tokenRaw], [paper.quoteRaw, paper.tokenRaw]);
});

// Review fix round 1, Minor 3: on a tick the shadow does not decide (here the row is unvalued), its
// guard is not read.
test('the shadow\'s guard is not read on a tick it does not decide', async () => {
  const a = await bandAgent();
  await startShadow(a);
  await insertBands(db, [{ id: 99, mode: 'paper', status: 'unknown', side: 'bid', index: 0, holds: 'currency0', tickLower: 0, tickUpper: 200, liquidity: '1000', liveAt: null, removedAt: null }]);
  await a.tick();
  assert.equal((await latestSnapshot()).valuation, null, 'unvalued');
  assert.ok(await getPortfolio(db, 'shadow'), 'the shadow ran');
  assert.equal(calls.guardFor, 0);
});

// ---- the operator's band commands at tick level (spec §A10.4, Plan ruling 12, Task 14) ----

const OPERATOR = 'ab12cd34';
const commandsById = async () => (await listCommands(db, { limit: 20 })).sort((x, y) => x.id - y.id);

test('an operator bands_remove_all on a landed ladder is posted at step 1 (removal: posted) and held; bands_on lifts the hold (spec §A10.4, Plan ruling 12)', async () => {
  const a = await bandAgent();
  await landedLadder(a);
  await insertCommand(db, { type: 'bands_remove_all', body: { reason: 'checking' }, by: OPERATOR });
  await a.tick();
  const [cmd] = await commandsById();
  assert.deepEqual([cmd.status, cmd.result], ['applied', { removal: 'posted' }]);
  const removal = await db.collection('band_posts').findOne({ purpose: 'remove' });
  assert.equal(removal.reason, 'bands_remove_all');
  assert.equal(await db.collection('bands').countDocuments({ mode: 'paper', status: 'pending_burn', burnPostId: removal.id }), 6, 'every landed band is burning');
  let bs = (await getState(db, a.config)).bands;
  assert.deepEqual([bs.hold.reason, bs.hold.by, bs.removeDue], ['bands_remove_all', 'operator', null], 'posted: nothing is left due');
  await a.tick();
  assert.equal(await db.collection('bands').countDocuments({ mode: 'paper', status: 'removed' }), 6, 'the removal landed');
  await a.tick();
  assert.equal(await db.collection('band_posts').countDocuments({ purpose: 'place' }), 1, 'held: nothing is placed again');
  await insertCommand(db, { type: 'bands_on', body: {}, by: OPERATOR });
  await a.tick();
  const on = (await commandsById())[1];
  assert.deepEqual([on.type, on.result], ['bands_on', { cleared: ['bands_remove_all'] }]);
  bs = (await getState(db, a.config)).bands;
  assert.deepEqual([bs.hold, bs.summary.mode, bs.summary.why], [null, 'paper', null]);
});

// Task 14 amendment (from Task 11's review): removeNow answers `due` while a post is in flight, and
// the command has written removeDue first, so the removal follows the landing. A bands_on after it
// clears that removal: otherwise the bands would be removed after the operator turned them back on.
test('bands_off while the placement is in flight answers due and removes the ladder once it lands, then returns the capital; with a bands_on after it the ladder lands and stays (Task 14 amendment)', async () => {
  let a = await bandAgent();
  await a.tick(); // places: the post is in flight
  await insertCommand(db, { type: 'bands_off', body: { reason: 'thin pool' }, by: OPERATOR });
  await a.tick(); // step 1: due; step 9 lands the placement; 12a removes it
  assert.deepEqual((await commandsById())[0].result, { removal: 'due' });
  const removal = await db.collection('band_posts').findOne({ purpose: 'remove' });
  assert.equal(removal && removal.reason, 'bands_off', 'the removal followed the landing');
  await a.tick(); // the removal lands
  await a.tick(); // nothing counted: the capital goes back
  assert.equal(await db.collection('bands').countDocuments({ mode: 'paper', status: 'removed' }), 6);
  const back = bandsOf(await getPortfolio(db, 'paper'));
  assert.ok(BigInt(back.movedOutQuoteRaw) > 0n && BigInt(back.movedOutTokenRaw) > 0n, 'bands_off returned the capital');

  await clearDatabase(db);
  a = await bandAgent();
  await a.tick(); // places: the post is in flight
  await insertCommand(db, { type: 'bands_off', body: { reason: 'thin pool' }, by: OPERATOR });
  await insertCommand(db, { type: 'bands_on', body: {}, by: OPERATOR });
  await a.tick();
  assert.deepEqual((await commandsById()).map((c) => c.result), [{ removal: 'due' }, { cleared: ['bands_off'] }]);
  const s = await getState(db, a.config);
  assert.deepEqual([s.switches.bands, s.bands.removeDue], [true, null]);
  await a.tick();
  await a.tick();
  assert.equal(await db.collection('bands').countDocuments({ mode: 'paper', status: 'live' }), 6, 'the ladder landed and stays');
  assert.equal(await db.collection('band_posts').countDocuments({ purpose: 'remove' }), 0, 'no removal after the operator turned bands back on');
  assert.equal(bandsOf(await getPortfolio(db, 'paper')).movedOutQuoteRaw, '0', 'nothing was returned');
});

test('a pause with removeBands removes the ladder at step 1 and keeps it removed under the pause (review M19)', async () => {
  const a = await bandAgent();
  await landedLadder(a);
  await insertCommand(db, { type: 'pause', body: { reason: 'maintenance', removeBands: true }, by: OPERATOR });
  await a.tick();
  const [cmd] = await commandsById();
  assert.deepEqual(cmd.result, { paused: true, removal: 'posted' });
  assert.equal((await db.collection('band_posts').findOne({ purpose: 'remove' })).reason, 'operator_pause');
  await a.tick();
  await a.tick();
  assert.equal(await db.collection('bands').countDocuments({ mode: 'paper', status: 'removed' }), 6);
  assert.equal(await db.collection('band_posts').countDocuments({ purpose: 'place' }), 1, 'the pause holds placement');
});

// Spec §A9 (Task 14 fix round 1, Minor 2): bandsMaxPct set to 0 is a removal that returns the
// capital, as bands_off is.
test('a limits command setting bandsMaxPct to 0 removes the landed ladder (max_pct_zero) and returns the capital', async () => {
  const a = await bandAgent();
  await landedLadder(a);
  await insertCommand(db, { type: 'limits', body: { bandsMaxPct: 0 }, by: OPERATOR });
  await a.tick();
  const [cmd] = await commandsById();
  assert.deepEqual([cmd.type, cmd.status, cmd.result.limits.bandsMaxPct], ['limits', 'applied', 0]);
  const removal = await db.collection('band_posts').findOne({ purpose: 'remove' });
  assert.equal(removal && removal.reason, 'max_pct_zero', 'the removal is posted on the same tick');
  await a.tick(); // the removal lands
  await a.tick(); // nothing counted: the capital goes back
  assert.equal(await db.collection('bands').countDocuments({ mode: 'paper', status: 'removed' }), 6);
  const back = bandsOf(await getPortfolio(db, 'paper'));
  assert.ok(BigInt(back.movedOutQuoteRaw) > 0n && BigInt(back.movedOutTokenRaw) > 0n, 'a cap of 0 returned the capital');
  assert.equal(await db.collection('band_posts').countDocuments({ purpose: 'place' }), 1, 'nothing is placed again at 0');
});

// Spec §A10.4: commands queued while the agent was down apply at start, before recovery; a removal
// among them is posted there through the same hook, not left for the first tick's band step.
test('start() posts an operator removal queued while the agent was down (removal: posted)', async () => {
  let a = null;
  let stopNext = false;
  a = await bandAgent({ sleep: async (ms) => { if (stopNext) a.agent.stop(); else await a.clock.sleep(ms); } });
  await landedLadder(a);
  await insertCommand(db, { type: 'bands_remove_all', body: { reason: 'restart check' }, by: OPERATOR });
  stopNext = true;
  await a.agent.start();
  const [cmd] = await commandsById();
  assert.deepEqual([cmd.status, cmd.result], ['applied', { removal: 'posted' }]);
  assert.equal((await db.collection('band_posts').findOne({ purpose: 'remove' })).reason, 'bands_remove_all');
});
