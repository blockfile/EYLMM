'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { liveWorld, liveConfig } = require('../../test/helpers/liveWorld');
const { getPortfolio } = require('../db/portfolio');
const { readPool } = require('../market/pool');
const { toNum } = require('../market/price');
const { latestBlock } = require('../montra/call');
const { updateRef } = require('../engine/reference');
const { NEUTRAL_SUGGEST } = require('../intel/merge');
const { baselineParams, rangesFor, withParam, strategyOf } = require('../strategy/params');
const { ensureBaseline, baselineRanges } = require('../strategy/versions');
const { SHADOW, seedShadow, runShadow, strategyForVersion } = require('./shadow');

const E18 = 10n ** 18n;
const START = Date.parse('2026-12-01T12:00:00Z');
const CALM = Object.freeze({ state: 'calm', source: 'rules', reasons: [], suggest: { ...NEUTRAL_SUGGEST }, intelId: null });
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// One pool on the fake chain (mid 0.001, 0.2% fee, a HYPE quote) and what runShadow takes besides
// its strategy. Its waitForBlock moves the clock to the landing block at once.
function harness(env = {}) {
  const clock = fakeClock(START);
  const world = liveWorld({ now: clock.now });
  const config = liveConfig(env);
  const poolInfo = world.poolInfo();
  const waitForBlock = async (minTime) => {
    if (clock.now() < minTime * 1000) clock.advance(minTime * 1000 - clock.now());
    return latestBlock(world.rpc);
  };
  // One shadow tick of v1.1 (trial started at START) at the pool's current mid → { decision, row, read }.
  const step = async (strategy, over = {}) => {
    const read = await readPool(world.rpc, poolInfo);
    const decision = await runShadow({
      db, config, poolInfo, read, readAt: clock.now(), effective: CALM, shadowStrategy: strategy, versionId: 'v1.1', startedAt: new Date(START),
      limits: { ...config.limits }, paused: false, seedBalances: null, nowMs: clock.now(), now: clock.now, readRpc: world.rpc, waitForBlock, from: null,
      ...over,
    });
    return { decision, row: await getPortfolio(db, SHADOW), read };
  };
  return { clock, world, config, poolInfo, waitForBlock, step };
}

// The runtime view of the baseline with `changes` applied.
const strategyWith = (config, changes = {}) => strategyOf(Object.entries(changes).reduce((p, [name, value]) => withParam(p, name, value), baselineParams(config)));
const failing = (d) => d.checks.filter((c) => !c.ok).map((c) => c.code);

// Final-review item 3: a trial starts where the row it is compared against stands, never split at
// the version's own targetTokenPct for free.
test('seedShadow starts the trial from the balances it is given (the row the agent trades on), and falls back to the paper row\'s own start', async () => {
  const h = harness({ PAPER_START_TOKEN: '200000' });
  const row = await seedShadow({
    db, config: h.config, poolInfo: h.poolInfo, versionId: 'v1.1', startedAt: new Date(START - 60_000), mid: 0.002, nowMs: START,
    quoteRaw: String(1400n * E18), tokenRaw: String(300000n * E18),
  });
  assert.equal(row.quoteRaw, String(1400n * E18));
  assert.equal(row.tokenRaw, String(300000n * E18), 'as given: the row\'s own split');
  assert.equal(row.avgCost, 0.002);
  assert.equal(row.day, '2026-12-01');
  assert.deepEqual([row.mode, row.versionId, row.startedAt, row.seededAt], [SHADOW, 'v1.1', new Date(START - 60_000), new Date(START)]);
  assert.deepEqual([row.ref, row.pause, row.kill, row.lastWritten, row.trial], [null, null, null, null, null]);
  assert.equal((await db.collection('portfolio').findOne({ _id: 'shadow' })).quoteRaw, row.quoteRaw);

  const again = await seedShadow({ db, config: h.config, poolInfo: h.poolInfo, versionId: 'v1.2', startedAt: null, mid: 0.001, nowMs: START + 1000 });
  assert.equal(again.quoteRaw, String(1000n * E18), 'PAPER_START_QUOTE');
  assert.equal(again.tokenRaw, String(200000n * E18), 'PAPER_START_TOKEN');
  assert.deepEqual([again.versionId, again.startedAt], ['v1.2', new Date(START + 1000)]);
  assert.equal(await db.collection('portfolio').countDocuments(), 1, 'one shadow row: a new trial replaces the last');
  const half = { db, config: h.config, poolInfo: h.poolInfo, versionId: 'v1.3', mid: 0.001, nowMs: START };
  await assert.rejects(seedShadow({ ...half, quoteRaw: '1' }), /both quoteRaw and tokenRaw, or neither/);
  await assert.rejects(seedShadow({ ...half, quoteRaw: '-1', tokenRaw: '0' }), /0 or more/);
});

test('strategyForVersion validates a stored version against the ranges: a good one gives its runtime view, a bad or missing one is refused with reasons', () => {
  const config = liveConfig();
  const ranges = rangesFor(config, baselineParams(config));
  const params = withParam(baselineParams(config), 'edgeBps', 80);
  const ok = strategyForVersion({ _id: 'v1.1', params }, ranges);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.strategy, strategyOf(params));
  const outOfRange = strategyForVersion({ _id: 'v1.2', params: { ...params, edgeBps: 5000 } }, ranges);
  assert.deepEqual([outOfRange.ok, outOfRange.strategy], [false, null]);
  assert.ok(outOfRange.errors.length > 0);
  assert.equal(strategyForVersion({ _id: 'v1.3', params: { ...params, maxTradePct: 9 } }, ranges).ok, false, 'a risk limit is never a version\'s');
  assert.equal(strategyForVersion(null, ranges).ok, false);
});

test('strategyForVersion with baselineRanges validates around the stored v1.0, not the current environment (the Task 3 ruling)', async () => {
  // v1.0 was seeded with EDGE_BPS 400, outside the built-in 10 to 300: its range widens to 400.
  await ensureBaseline(db, liveConfig({ EDGE_BPS: '400' }));
  const config = liveConfig(); // EDGE_BPS 50 now
  const params = withParam(baselineParams(config), 'edgeBps', 350);
  const stored = strategyForVersion({ _id: 'v1.1', params }, await baselineRanges(db, config));
  assert.equal(stored.ok, true, stored.errors.join('; '));
  assert.equal(strategyForVersion({ _id: 'v1.1', params }, rangesFor(config, baselineParams(config))).ok, false, 'the environment\'s ranges would refuse it');
});

test('runShadow without a shadow version does nothing: no row, no decision, no read', async () => {
  const h = harness();
  const read = await readPool(h.world.rpc, h.poolInfo);
  const calls = h.world.rpc.calls.length;
  const out = await runShadow({
    db, config: h.config, poolInfo: h.poolInfo, read, readAt: h.clock.now(), effective: CALM, shadowStrategy: null, versionId: null,
    limits: { ...h.config.limits }, nowMs: h.clock.now(), readRpc: h.world.rpc, waitForBlock: h.waitForBlock,
  });
  assert.equal(out, null);
  assert.equal(h.world.rpc.calls.length, calls);
  assert.equal(await db.collection('portfolio').countDocuments(), 0);
  assert.equal(await db.collection('decisions').countDocuments(), 0);
});

test('runShadow keeps its own reference price, an EMA with the shadow version\'s half-life seeded from the first mid it sees, decides on it, and checks it against the pool', async () => {
  const h = harness();
  const strategy = strategyWith(h.config, { refHalflifeMin: 5 });
  const first = await h.step(strategy);
  assert.deepEqual(first.row.ref, { value: first.read.mid, blockTime: first.read.blockTime });
  assert.deepEqual([first.decision.mode, first.decision.versionId, first.decision.outcome], [SHADOW, 'v1.1', 'wait']);

  h.clock.advance(60_000);
  h.world.setMid(0.000985);
  const second = await h.step(strategy);
  const expected = updateRef(first.row.ref, second.read.mid, second.read.blockTime, 5);
  assert.deepEqual(second.row.ref, expected);
  assert.notDeepEqual(expected, updateRef(first.row.ref, second.read.mid, second.read.blockTime, 30), 'not the active version\'s 30 min');
  assert.equal(second.decision.ref, expected.value);
  assert.equal(second.decision.proposal.action, 'buy');
  assert.ok(Math.abs(second.decision.proposal.d - (second.read.mid - expected.value) / expected.value) < 1e-12);
  // Every check ran: with no pool volume recorded, only the volume share blocks it.
  assert.equal(second.decision.outcome, 'blocked');
  assert.deepEqual(failing(second.decision), ['volume_share']);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('runShadow\'s state check reads the shadow version\'s table: a side it turns back on passes there, though stage 1\'s table has it off', async () => {
  const h = harness();
  // Stage 1's trending_down row allows no buys; this shadow's does.
  const strategy = strategyWith(h.config, { refHalflifeMin: 5, 'states.trending_down.allowBuys': true });
  const down = { ...CALM, state: 'trending_down' };
  await h.step(strategy, { effective: down });
  h.clock.advance(60_000);
  h.world.setMid(0.000975);
  const { decision } = await h.step(strategy, { effective: down });
  assert.equal(decision.proposal.action, 'buy');
  const state = decision.checks.find((c) => c.code === 'state');
  assert.deepEqual([state.ok, state.detail], [true, 'trending_down']);
  assert.deepEqual(failing(decision), ['volume_share'], 'only the missing pool volume blocks it');
});

test('runShadow values its row at liquidation and keeps the trial\'s measures: start, peak, worst drawdown, time-weighted inventory deviation', async () => {
  const h = harness();
  const strategy = strategyWith(h.config, { targetTokenPct: 40 });
  const a = await h.step(strategy, { seedBalances: { quoteRaw: String(600n * E18), tokenRaw: String(400000n * E18) } });
  assert.equal(a.row.quoteRaw, String(600n * E18));
  const t1 = a.row.trial;
  assert.equal(t1.capitalQuote, 600 + toNum(h.world.outFor('sell', BigInt(a.row.tokenRaw)), 18), 'the token at what selling it all brings, never at mid');
  assert.equal(t1.startCapitalQuote, t1.capitalQuote);
  assert.deepEqual([t1.ms, t1.inventoryDevPctMs, t1.maxDrawdownPct, t1.breaches], [0, 0, 0, []]);

  h.clock.advance(30_000);
  h.world.setMid(0.00095);
  const b = await h.step(strategy);
  const t2 = b.row.trial;
  assert.equal(t2.ms, 30_000);
  assert.equal(t2.startCapitalQuote, t1.capitalQuote);
  assert.equal(t2.peakCapitalQuote, t1.capitalQuote);
  assert.ok(t2.capitalQuote < t1.capitalQuote);
  assert.ok(Math.abs(t2.maxDrawdownPct - ((t1.capitalQuote - t2.capitalQuote) / t1.capitalQuote) * 100) < 1e-9);
  assert.ok(Math.abs(t2.inventoryDevPctMs - Math.abs(t2.tokenValueShare - 0.4) * 100 * 30_000) < 1e-6);

  // Final-review item 9: a new peak above the start, then a fall from it. The worst fall is in
  // percent of the trial's starting capital, as the replay's (spec 7.4), not of the peak.
  h.clock.advance(30_000);
  h.world.setMid(0.00105);
  const t3 = (await h.step(strategy)).row.trial;
  h.clock.advance(30_000);
  h.world.setMid(0.0009);
  const t4 = (await h.step(strategy)).row.trial;
  assert.ok(t3.peakCapitalQuote > t1.capitalQuote, 'a new peak');
  const fromStart = ((t3.peakCapitalQuote - t4.capitalQuote) / t1.capitalQuote) * 100;
  assert.ok(fromStart > t2.maxDrawdownPct);
  assert.ok(Math.abs(t4.maxDrawdownPct - fromStart) < 1e-9, `${t4.maxDrawdownPct} is ${fromStart}, the fall over the start`);
});

test('the shadow\'s own loss limits trip on its own row only: kept as pause, kill and trial.breaches, never in state, and they stop its decisions', async () => {
  const h = harness();
  const strategy = strategyWith(h.config);
  await h.step(strategy);
  await db.collection('portfolio').updateOne({ _id: 'shadow' }, { $set: { peakCapitalQuote: 1250, dayStartCapitalQuote: 1100 } });
  h.clock.advance(5000);
  const { decision, row } = await h.step(strategy);
  assert.equal(decision, null, 'no decision once its own limits stop it');
  assert.match(row.kill.reason, /drawdown/);
  assert.deepEqual(row.pause.until, new Date('2026-12-02T00:00:00Z'));
  assert.deepEqual(row.trial.breaches.map((x) => x.code), ['daily_loss', 'drawdown']);
  assert.equal(await db.collection('state').countDocuments(), 0, 'the agent\'s state is never written');
  assert.equal(await db.collection('events').countDocuments(), 0);

  h.clock.advance(5000);
  h.world.setMid(0.00097);
  const later = await h.step(strategy);
  assert.equal(later.decision, null);
  assert.equal(later.row.trial.breaches.length, 2, 'each trip recorded once');
  assert.equal(await db.collection('decisions').countDocuments(), 1, 'only the first tick\'s wait');
});

test('a shadow row rolled across 00:00 UTC writes no pnl_daily row (trials share a day, and the unique { mode, day } index cannot tell them apart)', async () => {
  const h = harness();
  const strategy = strategyWith(h.config);
  await h.step(strategy);
  h.clock.advance(13 * 3600_000); // 01:00 UTC the next day
  const { row } = await h.step(strategy);
  assert.equal(row.day, '2026-12-02', 'the day rolled');
  assert.equal(await db.collection('pnl_daily').countDocuments({ mode: 'shadow' }), 0);
});

test('while the agent itself is paused the shadow writes no decision, but it is still valued and its reference price moves', async () => {
  const h = harness();
  const strategy = strategyWith(h.config);
  await h.step(strategy);
  h.clock.advance(60_000);
  h.world.setMid(0.00097);
  const { decision, row, read } = await h.step(strategy, { paused: true });
  assert.equal(decision, null);
  assert.equal(await db.collection('decisions').countDocuments(), 1);
  assert.equal(row.trial.ms, 60_000);
  assert.equal(row.ref.blockTime, read.blockTime);
});

// Final-fix follow-up (C1's shadow twin): a crash after the shadow row was saved with the fill and
// before the trade was marked booked. The next step only marks it: the row holds it once.
test('a shadow fill whose mark-booked write fails is in the row already: the next step marks it booked and books nothing twice', async () => {
  const { dbFailing } = require('../../test/helpers/dbProxy');
  const h = harness();
  const strategy = strategyWith(h.config);
  await h.step(strategy);
  // Pool volume for the volume-share check, then a 1.5 % dip: the shadow buys.
  h.world.externalSwap({ trader: '0xa11ce00000000000000000000000000000000a11', side: 'buy', quote: 150 });
  h.world.externalSwap({ trader: '0xb0b0000000000000000000000000000000000b0b', side: 'sell', quote: 150 });
  const { ingestSwaps } = require('../market/ingest');
  await ingestSwaps({ rpc: h.world.rpc, db, poolInfo: h.poolInfo, fromBlock: 0, toBlock: h.world.head() });
  h.clock.advance(60_000);
  h.world.setMid(0.000985);
  await assert.rejects(h.step(strategy, { db: dbFailing(db, 'trades', 'updateOne', 1, 'crash before the mark') }), /crash before the mark/);
  const t = await db.collection('trades').findOne({ mode: SHADOW });
  assert.deepEqual([t.status, t.booked], ['filled', false]);
  const saved = await getPortfolio(db, SHADOW);
  assert.deepEqual([saved.today.trades, saved.bookedTradeIds], [1, [t.id]], 'saved with the fill before the mark');

  h.clock.advance(5000);
  const next = await h.step(strategy);
  assert.equal((await db.collection('trades').findOne({ id: t.id })).booked, true);
  assert.deepEqual([next.row.quoteRaw, next.row.tokenRaw, next.row.today.trades, next.row.bookedTradeIds], [saved.quoteRaw, saved.tokenRaw, 1, [t.id]], 'booked once');
});

test('an unbooked shadow trade of an earlier trial is never booked onto a new trial\'s row', async () => {
  const h = harness();
  const strategy = strategyWith(h.config);
  const fill = {
    mode: SHADOW, versionId: 'v1.1', trialStartedAt: new Date(START - 3_600_000), decisionId: 1, side: 'buy', status: 'filled', blockNumber: 1, blockTime: Math.floor(START / 1000) - 600,
    at: new Date(START - 600_000), amountInRaw: String(E18), amountOutRaw: String(1000n * E18), quoteRaw: String(E18), tokenRaw: String(1000n * E18), price: 0.001,
    expectedOutRaw: String(1000n * E18), minOutRaw: '0', slippageBps: 0, impactBps: 0, feeRaw: '0', gasWei: '0', txHash: null, booked: false, bookNote: null,
  };
  await db.collection('trades').insertOne({ ...fill, id: 1 });
  await db.collection('trades').insertOne({ ...fill, id: 2, decisionId: 2, versionId: 'v1.2', trialStartedAt: new Date(START) });
  const { row } = await h.step(strategy); // the trial of v1.1 started at START
  assert.deepEqual([row.tokenRaw, row.today.trades, row.bookedTradeIds], ['0', 0, undefined]);
  assert.deepEqual((await db.collection('trades').find({}, { projection: { _id: 0, id: 1, booked: 1 } }).sort({ id: 1 }).toArray()), [{ id: 1, booked: false }, { id: 2, booked: false }]);
});

{
  test('the shadow gets the active row\'s guard and the same fit: a buy toward an ask is shrunk, not blocked (re-review N11)', async () => {
    const clock = fakeClock(START);
    const world = liveWorld({ now: clock.now, seedDepthQuote: 300 });
    const config = liveConfig({ BANDS_MAX_PCT: '40' });
    const poolInfo = world.poolInfo();
    const waitForBlock = async (minTime) => {
      if (clock.now() < minTime * 1000) clock.advance(minTime * 1000 - clock.now());
      return latestBlock(world.rpc);
    };
    const strategy = strategyWith(config);
    const first = await readPool(world.rpc, poolInfo);
    const T0 = Math.floor(first.tick / 200) * 200;
    const guard = { known: true, why: null, bands: [{ id: 1, mode: 'paper', status: 'live', tickLower: T0 - 600, tickUpper: T0 - 400 }] };
    const run = (read) => runShadow({
      db, config, poolInfo, read, readAt: clock.now(), effective: CALM, shadowStrategy: strategy, versionId: 'v1.1', startedAt: new Date(START),
      limits: { ...config.limits }, paused: false, seedBalances: null, nowMs: clock.now(), now: clock.now, readRpc: world.rpc, waitForBlock, from: null, guard,
    });
    await run(first);
    clock.advance(60_000);
    // The pool's own volume in the hour, so volume_share passes: one large swap by someone else.
    await db.collection('swaps').insertOne({ txHash: `0x${'01'.repeat(32)}`, logIndex: 0, blockNumber: 1, blockTime: Math.floor(clock.now() / 1000), side: 'buy', quote: 10000, ours: false });
    world.setMid(0.000985);
    const decision = await run(await readPool(world.rpc, poolInfo));
    assert.equal(decision.outcome, 'shadow_filled');
    assert.ok(decision.proposal.reason.endsWith('; fit to own bands'), decision.proposal.reason);
    assert.equal(decision.checks.find((c) => c.code === 'band_in_range').detail, 'clear of 1 own bands');
    // Shadow fills are reported only (re-review N10): bands:check reads their stored paths.
    const st = await db.collection('trades').findOne({ mode: SHADOW });
    assert.ok(st.startSqrtPriceX96 && st.endSqrtPriceX96, 'the shadow\'s fill stores its path');
  });

  test('runShadow with no guard given trades as with no own bands (Plan ruling 25: the tick always passes the active row\'s)', async () => {
    const h = harness();
    const strategy = strategyWith(h.config);
    await h.step(strategy);
    h.clock.advance(60_000);
    await db.collection('swaps').insertOne({ txHash: `0x${'02'.repeat(32)}`, logIndex: 0, blockNumber: 1, blockTime: Math.floor(h.clock.now() / 1000), side: 'buy', quote: 10000, ours: false });
    h.world.setMid(0.000985);
    const { decision } = await h.step(strategy);
    assert.equal(decision.checks.find((c) => c.code === 'band_in_range').detail, 'no own bands');
  });
}
