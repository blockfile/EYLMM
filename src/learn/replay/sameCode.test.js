'use strict';
// Spec 13, "Same code in replay and production": the agent's tick and replayVersion, over the
// same recorded market, make the same decisions.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, clearDatabase } = require('../../../test/helpers/mongo');
const { fakeClock } = require('../../../test/helpers/clock');
const { liveWorld, liveConfig, quietLog } = require('../../../test/helpers/liveWorld');
const { liquidityForDepth } = require('../../../test/helpers/v4');
const { sqrtOf } = require('../../../test/helpers/replaySteps');
const { acquireLock } = require('../../db/lock');
const { getState } = require('../../db/state');
const { createAgent } = require('../../agent/tick');
const { baselineParams, strategyOf } = require('../../strategy/params');
const { poolMetaOf, buildSteps } = require('./market');
const { replayVersion } = require('./run');

const OWNER = 'same-code-test';
const START_MS = Date.parse('2026-12-01T12:00:00Z');
const STEP_SEC = 15;
// The rules' warm-up: from a fresh start they read unknown until the 15 min window holds 2
// one-minute returns (final re-review N3), 2 minutes of 15 s ticks. The market below runs after it.
const WARM = 8;
const TICKS = 200 + WARM;
const DEPTH_QUOTE = 3.16e10;
const traderA = '0xa11ce00000000000000000000000000000000a11';
const traderB = '0xb0b0000000000000000000000000000000000b0b';
const traderC = '0xc0c0000000000000000000000000000000000c0c';
// The recorded market: at tick k (15 s apart) the price moves to `mid` with another trader's swap.
// Every |d| is either well inside the band or past 2t, so no decision sits on an edge.
// (Every tick after the first is WARM later than when the market was written.)
const PATH = [
  { tick: 0, mid: 0.001, trader: traderA, side: 'buy', quote: 200 },
  { tick: WARM + 4, mid: 0.00097, trader: traderB, side: 'sell', quote: 200 }, // a 3 % dip: a buy every 75 s
  { tick: WARM + 20, mid: 0.000999, trader: traderC, side: 'buy', quote: 500 }, // back inside the band (the buy decided the tick before reverts on it)
  { tick: WARM + 42, mid: 0.00103, trader: traderA, side: 'buy', quote: 500 }, // a 3 % rise: sells once 10 min have passed since the last buy
  ...[84, 88, 92, 96, 100].map((tick, n) => ({ // 9 % swings a minute: volatile
    tick: WARM + tick, mid: n % 2 ? 0.00105 : 0.00096, trader: n % 2 ? traderC : traderB, side: n % 2 ? 'buy' : 'sell', quote: 300,
  })),
];
const DROP_TICK = WARM + 140; // the pool's liquidity falls to DROP_DEPTH_QUOTE of depth: both read `thin`
const DROP_DEPTH_QUOTE = 4000;
const SANDWICH_TICK = WARM + 170; // one block: a buy, a victim's buy, the first trader's sell (a critical anomaly): both make no trade
const close = (a, b, what) => assert.ok(Math.abs(a - b) <= 1e-9 * Math.abs(b), `${what}: ${a} is not ${b}`);
const failingOf = (checks) => checks.filter((c) => !c.ok).map((c) => c.code);

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// The world's market moves only at its scheduled times, whoever moves the clock: the test between
// ticks, or the agent's own sleep while it waits PAPER_LATENCY_SEC for a paper fill's block.
function scheduled(clock) {
  const events = [];
  return {
    at(ms, run) {
      events.push({ ms, run });
      events.sort((a, b) => a.ms - b.ms);
    },
    async advanceTo(ms) {
      while (events.length && events[0].ms <= ms) {
        const e = events.shift();
        if (e.ms > clock.now()) clock.advance(e.ms - clock.now());
        e.run();
      }
      if (ms > clock.now()) clock.advance(ms - clock.now());
    },
  };
}

// The recorded market run through the agent's tick, then through replayVersion, with `env` on top of
// the settings below; asserts that both made the same decisions and fills. → what the agent wrote.
async function bothOver(env = {}) {
  const clock = fakeClock(START_MS);
  const market = scheduled(clock);
  // An ERC-20 quote (paper gas never touches it); a pool so deep that neither the fake chain's
  // linear pricing nor the replay's v4 math moves a decision, its recorded liquidity the v4 range
  // of that depth (liquidityForDepth); a paper start of 500 quote and 500,000 tokens, which is the
  // replay's 1000 split at the baseline's 50 % at the first mid; every size capped by
  // MAX_TRADE_QUOTE; a paper fill landing on the next tick (PAPER_LATENCY_SEC = the step); depth
  // probed at the default DEPTH_EVERY_TICKS, by both.
  const world = liveWorld({ now: clock.now, quote: 'erc20', mid: 0.001, depthQuote: DEPTH_QUOTE });
  const pool = world.poolInfo();
  world.state.activeLiquidity = liquidityForDepth({ sqrtPriceX96: sqrtOf(0.001, pool), depthQuote: DEPTH_QUOTE, quoteDecimals: pool.quoteDecimals, quoteIsCurrency0: pool.quoteIsCurrency0 });
  const config = liveConfig({
    PAPER_START_QUOTE: '500', PAPER_START_TOKEN: '500000', PAPER_LATENCY_SEC: String(STEP_SEC),
    MAX_TRADE_QUOTE: '10', THIN_IMPACT_BPS: '20', ...env,
  });
  for (const p of PATH) {
    market.at(START_MS + p.tick * STEP_SEC * 1000, () => {
      world.setMid(p.mid);
      world.externalSwap({ trader: p.trader, side: p.side, quote: p.quote });
    });
  }
  market.at(START_MS + DROP_TICK * STEP_SEC * 1000, () => {
    world.state.depthQuote = DROP_DEPTH_QUOTE;
    world.state.activeLiquidity = liquidityForDepth({ sqrtPriceX96: sqrtOf(0.00096, pool), depthQuote: DROP_DEPTH_QUOTE, quoteDecimals: pool.quoteDecimals, quoteIsCurrency0: pool.quoteIsCurrency0 });
    world.externalSwap({ trader: traderA, side: 'buy', quote: 20 }); // a swap that records the new liquidity
  });
  market.at(START_MS + SANDWICH_TICK * STEP_SEC * 1000, () => {
    world.externalSwap({ trader: traderB, side: 'buy', quote: 20 });
    world.externalSwap({ trader: traderC, side: 'buy', quote: 20 });
    world.externalSwap({ trader: traderB, side: 'sell', quote: 20 });
  });
  const agent = createAgent({ config, db, readRpc: world.rpc, now: clock.now, sleep: (ms) => market.advanceTo(clock.now() + ms), log: quietLog(), owner: OWNER });
  await getState(db, config);
  await acquireLock(db, OWNER, 60_000, { nowMs: clock.now() });
  for (let k = 0; k < TICKS; k += 1) {
    await market.advanceTo(START_MS + k * STEP_SEC * 1000);
    await agent.tick();
  }

  const swaps = await db.collection('swaps').find({}, { projection: { _id: 0 } }).sort({ blockNumber: 1, logIndex: 1 }).toArray();
  const snapshots = await db.collection('snapshots').find().sort({ at: 1 }).toArray();
  const decisions = await db.collection('decisions').find().sort({ id: 1 }).toArray();
  const trades = await db.collection('trades').find().sort({ id: 1 }).toArray();
  const { limits } = await getState(db, config);

  // The replay of the same swaps: steps on the ticks' times, one past the last so its fill lands.
  const poolMeta = { ...poolMetaOf({ quoteIsCurrency0: pool.quoteIsCurrency0, quoteDecimals: pool.quoteDecimals, tokenDecimals: pool.tokenDecimals, poolId: pool.poolId }), quoteIsNative: false };
  const fromSec = START_MS / 1000;
  const lastTick = fromSec + (TICKS - 1) * STEP_SEC;
  const { steps, scoredFrom } = buildSteps({ swaps, poolMeta, fromSec, toSec: lastTick + 2 * STEP_SEC, stepSec: STEP_SEC, warmupSec: 0 });
  const r = replayVersion({ steps, scoredFrom, poolMeta, strategy: strategyOf(baselineParams(config)), limits, config, capitalQuote: '1000', startTokenPct: baselineParams(config).targetTokenPct, trace: true });
  const byT = new Map(r.trace.map((e) => [e.t, e]));

  // Every tick: a replay step at its block time with the same mid, reference price and states.
  assert.equal(snapshots.length, TICKS);
  for (const s of snapshots) {
    const e = byT.get(s.blockTime);
    assert.ok(e, `a replay step at ${s.blockTime}`);
    close(e.mid, s.mid, `mid at ${s.blockTime}`);
    close(e.ref, s.ref, `reference price at ${s.blockTime}`);
    assert.equal(e.rulesState, s.rulesState, `rules' state at ${s.blockTime}`);
    assert.equal(e.state, s.effectiveState, `effective state at ${s.blockTime}`);
  }
  // Every decision the agent wrote is the replay's decision at that time.
  assert.ok(decisions.length > 20);
  for (const d of decisions) {
    const at = d.at.getTime() / 1000;
    const e = byT.get(at);
    assert.equal(e.outcome, d.outcome, `outcome at ${at}`);
    assert.equal(e.action, d.proposal.action, `action at ${at}`);
    if (d.proposal.action === 'wait') assert.equal(e.reason, d.proposal.reason, `wait reason at ${at}`);
    else assert.equal(e.amountInRaw, String(d.proposal.amountInRaw), `amount in at ${at}`);
    assert.deepEqual(e.failing, failingOf(d.checks), `failing checks at ${at}`);
  }
  // The same fills: side, landing time and amount in.
  const agentFills = trades.map((t) => ({ side: t.side, status: t.status, blockTime: t.blockTime, amountInRaw: t.amountInRaw }));
  const replayFills = r.trace.filter((e) => e.fill && e.t <= lastTick).map((e) => ({
    side: e.fill.side, status: e.outcome === 'paper_filled' ? 'filled' : 'reverted', blockTime: e.fill.blockTime, amountInRaw: e.fill.amountInRaw,
  }));
  assert.deepEqual(replayFills, agentFills);
  return { decisions, snapshots, agentFills, replayFills };
}

test('the agent\'s tick and replayVersion over the same recorded market make the same decisions (spec 13)', async () => {
  const { decisions, snapshots, agentFills, replayFills } = await bothOver();

  // The market did what it is for: buys in the dip, a revert, sells in the rise and the swings,
  // both gaps blocking, and two states.
  assert.ok(agentFills.filter((f) => f.side === 'buy' && f.status === 'filled').length >= 3, 'buys in the dip');
  assert.ok(agentFills.some((f) => f.status === 'reverted'), 'a buy reverted on the jump it landed on');
  assert.ok(agentFills.filter((f) => f.side === 'sell').length >= 3, 'sells');
  const failing = new Set(decisions.flatMap((d) => failingOf(d.checks)));
  assert.ok(failing.has('min_trade_gap') && failing.has('opposite_side_gap'), [...failing].join(','));
  // And unknown on the first ticks, the rules' warm-up (M5, N3).
  assert.deepEqual([...new Set(snapshots.map((s) => s.effectiveState))].sort(), ['calm', 'manipulated', 'thin', 'unknown', 'volatile']);
  // The liquidity drop reads `thin` in both (every snapshot above matched its replay step), and the
  // recorded sandwich is a critical anomaly in both: from its tick on, neither makes a trade.
  const sandwichSec = (START_MS + SANDWICH_TICK * STEP_SEC * 1000) / 1000;
  const after = (tick) => snapshots.filter((s) => s.blockTime >= (START_MS + tick * STEP_SEC * 1000) / 1000);
  assert.ok(after(DROP_TICK).some((s) => s.effectiveState === 'thin'), 'thin after the drop');
  assert.ok(after(SANDWICH_TICK + 1).every((s) => s.effectiveState === 'manipulated'), 'manipulated from the tick after the sandwich on');
  assert.ok(!agentFills.some((f) => f.blockTime >= sandwichSec), 'no trade once the sandwich is in force');
  assert.ok(!replayFills.some((f) => f.blockTime >= sandwichSec));
});

// The integrity guards (2026-12-08) in both: with traderC the owner's (EXCLUDED_WALLETS) and two
// outside trades needed between our opposite trades, the agent and the replay still decide alike,
// check for check. Once the 10 min since the dip's last buy have passed, the rise's sell waits:
// traderA's buy is the one outside trade since, traderC's is the owner's. The market has no second.
test('with EXCLUDED_WALLETS and OUTSIDE_TRADES_BETWEEN the agent\'s tick and replayVersion still make the same decisions', async () => {
  const { decisions, agentFills } = await bothOver({ EXCLUDED_WALLETS: traderC, OUTSIDE_TRADES_BETWEEN: '2' });
  const gaps = decisions.flatMap((d) => d.checks || []).filter((c) => c.code === 'opposite_side_gap' && !c.ok).map((c) => c.detail);
  assert.ok(gaps.includes('1 outside trade since the last buy, 2 needed'), gaps.join('; '));
  assert.equal(agentFills.filter((f) => f.side === 'sell').length, 0, 'no sell without two outside trades since our buy');
  assert.ok(agentFills.some((f) => f.side === 'buy' && f.status === 'filled'), 'the buys still go');
});
