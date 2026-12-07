'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { liveConfig } = require('../../../test/helpers/liveWorld');
const { stepsFrom, midsOf, POOL_META, T0 } = require('../../../test/helpers/replaySteps');
const { baselineParams, withParam, strategyOf } = require('../../strategy/params');
const { quoteOut } = require('./impact');
const { replayVersion, prepareMarket, scoreOf, statsOf } = require('./run');

const config = liveConfig();
const LIMITS = Object.freeze({ ...config.limits });
const BASE = baselineParams(config);
const H = 240; // 15 s steps in an hour
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
// One version over `steps`, the first `warm` of them warm-up (scoredFrom is a step index, as buildSteps gives it).
// Every version starts from the baseline's split (final review item 3): startTokenPct is BASE's 50.
function replay(steps, { warm = 0, params = BASE, limits = LIMITS, cfg = config, prepared = null, trace = true, startTokenPct = BASE.targetTokenPct } = {}) {
  return replayVersion({ steps, scoredFrom: warm, poolMeta: POOL_META, strategy: strategyOf(params), limits, config: cfg, capitalQuote: '1000', startTokenPct, prepared, trace });
}
const scored = (r) => r.trace.filter((e) => e.outcome !== 'warmup');
const fillsOf = (r) => r.trace.filter((e) => e.fill).map((e) => ({ t: e.t, ...e.fill }));
// Flat at 0.001 for `at` steps, then `mult` × 0.001 for the rest: a dip (mult < 1) buys.
const stepMids = (n, at, mult) => midsOf(n, (i) => (i < at ? 0.001 : 0.001 * mult));

test('scoreOf is the return less LEARN_DD_WEIGHT × the drawdown and LEARN_INV_WEIGHT × the inventory deviation', () => {
  close(scoreOf({ returnPct: 2, maxDrawdownPct: 1.5, inventoryDevPct: 10 }, config), 0.3);
  const heavy = { ...config, learn: { ...config.learn, ddWeight: 2, invWeight: 0.1 } };
  close(scoreOf({ returnPct: 2, maxDrawdownPct: 1.5, inventoryDevPct: 10 }, heavy), -2);
});

test('statsOf reads the replay\'s own trades as tradeStats reads the trades collection', () => {
  const now = 100_000;
  const s = statsOf([
    { side: 'sell', status: 'filled', blockTime: now - 90_000, quote: 99, impactBps: 7 }, // older than a day
    { side: 'buy', status: 'filled', blockTime: now - 4000, quote: 30, impactBps: 10 }, // in the day, not the hour
    { side: 'buy', status: 'filled', blockTime: now - 600, quote: 20, impactBps: 12 },
    { side: 'sell', status: 'filled', blockTime: now - 300, quote: 15, impactBps: 8 },
    { side: 'buy', status: 'reverted', blockTime: now - 100, quote: 0, impactBps: 50 }, // an attempt only
  ], now);
  assert.deepEqual(s, {
    lastBuyAt: new Date((now - 600) * 1000), lastSellAt: new Date((now - 300) * 1000), lastTradeAt: new Date((now - 100) * 1000),
    tradesLastHour: 3, ourImpact60mBps: 20, ourVol60mQuote: 35, netBuy24hQuote: 35,
  });
  assert.deepEqual(statsOf([], now), { lastBuyAt: null, lastSellAt: null, lastTradeAt: null, tradesLastHour: 0, ourImpact60mBps: 0, ourVol60mQuote: 0, netBuy24hQuote: 0 });
});

test('the warm-up moves the reference price but neither trades nor scores; the segment starts from the capital split at startTokenPct', () => {
  // A 3 % dip inside the 30 min warm-up (it would buy if scored), back to 0.001 before scoring starts.
  const mids = midsOf(2 * 120, (i) => (i >= 40 && i < 100 ? 0.00097 : 0.001));
  const r = replay(stepsFrom(mids), { warm: 120 });
  const warm = r.trace.slice(0, 120);
  assert.ok(warm.every((e) => e.outcome === 'warmup'));
  assert.ok(fillsOf(r).every((f) => f.t >= r.trace[120].t), 'no fill in the warm-up');
  assert.ok(r.trace[120].ref < 0.001, 'the dip moved the reference price before scoring');
  close(r.startCapitalQuote, 1000, 1e-9);
  assert.equal(r.scoredSteps, 120);
  close(r.score, scoreOf(r, config));
});

// Final-review item 3. Each version used to start at its own targetTokenPct, for free, so in a
// falling market a lower target won on price direction alone (+2.18 over the baseline in the
// review's probe, with the same fills). Every version of a segment now starts from the same split.
test('every version starts from the same split: with no fills and a drifting price, a lower targetTokenPct gains nothing from the drift', () => {
  const low = withParam(BASE, 'targetTokenPct', 37.5);
  for (const drift of [-0.08, 0.08]) {
    // 6 h flat (warm-up), then a smooth drift over a day: the reference keeps up, nothing trades.
    const steps = stepsFrom(midsOf(30 * H, (i) => 0.001 * (1 + (drift * Math.max(0, i - 6 * H)) / (24 * H))));
    const prepared = prepareMarket({ steps });
    const b = replay(steps, { warm: 6 * H, prepared, trace: false });
    const l = replay(steps, { warm: 6 * H, prepared, params: low, trace: false });
    assert.deepEqual([b.fills, l.fills], [0, 0], `drift ${drift}: no trades`);
    close(l.startCapitalQuote, b.startCapitalQuote);
    close(l.returnPct, b.returnPct);
    close(l.maxDrawdownPct, b.maxDrawdownPct);
    // It holds 50 % against its own 37.5: its inventory deviation, and only that, scores it apart.
    assert.ok(l.inventoryDevPct > b.inventoryDevPct + 9, `drift ${drift}: ${l.inventoryDevPct} vs ${b.inventoryDevPct}`);
    close(l.score - b.score, -config.learn.invWeight * (l.inventoryDevPct - b.inventoryDevPct));
    assert.ok(l.score < b.score, `drift ${drift}: no gain from the drift alone`);
  }
});

test('a version whose target differs from the start split trades toward it through the engine, paying for it', () => {
  // ±1 % around 0.001 with a 2 h period, after a 6 h warm-up: both versions start at 50 %. The
  // swings are small enough that the skew's wider buy threshold (the 20 % version holds too much
  // token) keeps it from buying the shallower dips, while it still sells the rises.
  const steps = stepsFrom(midsOf(30 * H, (i) => 0.001 * (1 + 0.01 * Math.sin((2 * Math.PI * i) / (2 * H)))));
  const prepared = prepareMarket({ steps });
  const sides = (r) => fillsOf(r).reduce((n, f) => ({ ...n, [f.side]: (n[f.side] || 0) + 1 }), { buy: 0, sell: 0 });
  const b = replay(steps, { warm: 6 * H, prepared });
  const l = replay(steps, { warm: 6 * H, prepared, params: withParam(BASE, 'targetTokenPct', 20) });
  close(l.startCapitalQuote, b.startCapitalQuote);
  const [sb, sl] = [sides(b), sides(l)];
  assert.ok(sl.sell - sl.buy > sb.sell - sb.buy + 5, `the 20 % version sells its way down: ${JSON.stringify(sl)} vs ${JSON.stringify(sb)}`);
  assert.ok(l.inventoryDevPct < 15, `it started 30 points off its own target and got near it: ${l.inventoryDevPct}`);
});

test('a mean-reverting market scores a wider edgeBps above a too-narrow one (spec 13)', () => {
  // ±5 % around 0.001 with a 2 h period: 6 h of warm-up, then a day, each a whole number of periods.
  const steps = stepsFrom(midsOf(30 * H, (i) => 0.001 * (1 + 0.05 * Math.sin((2 * Math.PI * i) / (2 * H)))));
  const prepared = prepareMarket({ steps });
  const narrow = replay(steps, { warm: 6 * H, params: withParam(BASE, 'edgeBps', 10), prepared, trace: false });
  const wide = replay(steps, { warm: 6 * H, params: withParam(BASE, 'edgeBps', 150), prepared, trace: false });
  assert.equal(narrow.breached, false);
  assert.equal(wide.breached, false);
  assert.ok(narrow.fills > 0 && wide.fills > 0);
  assert.ok(wide.score > narrow.score + 1, `wide ${wide.score} vs narrow ${narrow.score}`);
});

test('a falling market scores trending_down.allowBuys = false above true (spec 13)', () => {
  // Flat for 30 min, then down 12 % an hour for two hours (the first inside the 1.5 h warm-up, so
  // scoring starts trending down), then flat for three hours. Loss limits wide enough not to trip.
  const warm = 120 + H;
  const end = warm + H;
  const steps = stepsFrom(midsOf(warm + 4 * H, (i) => 0.001 * (i < 120 ? 1 : 1 - (0.12 * (Math.min(i, end) - 120)) / H)));
  const limits = { ...LIMITS, maxDailyLossPct: 10, maxDrawdownPct: 25 };
  const prepared = prepareMarket({ steps });
  const off = replay(steps, { warm, limits, prepared, params: withParam(BASE, 'states.trending_down.allowBuys', false) });
  const on = replay(steps, { warm, limits, prepared, params: withParam(BASE, 'states.trending_down.allowBuys', true) });
  assert.equal(scored(off)[0].state, 'trending_down');
  const downBuys = (r) => scored(r).filter((e) => e.state === 'trending_down' && e.action === 'buy' && e.outcome === 'paper_filled').length;
  assert.equal(downBuys(off), 0);
  assert.ok(downBuys(on) > 0, 'allowBuys = true buys while trending down: the state check reads the version\'s table');
  assert.equal(off.breached, false);
  assert.equal(on.breached, false);
  assert.ok(off.score > on.score, `off ${off.score} vs on ${on.score}`);
});

test('a drawdown kill ends the segment at that step, valued there, and marks it breached', () => {
  // 15 min flat, then down 40 % over 20 min, then flat for an hour; the default limits (5 % daily, 15 % drawdown).
  const steps = stepsFrom(midsOf(60 + 80 + H, (i) => 0.001 * (i < 60 ? 1 : 1 - (0.4 * (Math.min(i, 140) - 60)) / 80)));
  const r = replay(steps);
  assert.equal(r.breached, true);
  assert.equal(r.dailyLossTrips, 1, 'the daily loss tripped first');
  const last = r.trace[r.trace.length - 1];
  assert.equal(last.outcome, 'killed');
  assert.ok(r.scoredSteps < steps.length && r.scoredSteps === r.trace.length);
  const kept = r.endCapitalQuote / r.startCapitalQuote;
  assert.ok(kept < 0.87 && kept > 0.8, `capital kept ${kept}`);
  assert.ok(r.trace.some((e) => e.outcome === 'paused'), 'the daily loss tripped first');
});

test('a daily loss stops trading for the rest of the UTC day and is counted, but is no breach (spec 7.4); the segment is still valued to its end', () => {
  // Down 14 % over 20 min, then flat for two hours: about 7 % of capital, under the 15 % drawdown.
  const steps = stepsFrom(midsOf(60 + 80 + 2 * H, (i) => 0.001 * (i < 60 ? 1 : 1 - (0.14 * (Math.min(i, 140) - 60)) / 80)));
  const r = replay(steps);
  assert.equal(r.dailyLossTrips, 1);
  assert.equal(r.breached, false);
  assert.equal('breach' in r, false);
  assert.equal(r.scoredSteps, steps.length);
  const first = r.trace.findIndex((e) => e.outcome === 'paused');
  assert.ok(first > 60);
  assert.ok(r.trace.slice(first).every((e) => e.outcome === 'paused'), 'no decision after the trip');
  assert.ok(r.endCapitalQuote < r.startCapitalQuote);
});

test('a daily loss on each of two UTC days counts two trips, once each however long the pause', () => {
  // From 23:00: down 14 % by 23:35, flat over midnight (a new day start), down 14 % more by 00:35.
  const fall = (i) => (0.14 * (Math.min(Math.max(i, 60), 140) - 60)) / 80 + (0.14 * (Math.min(Math.max(i, 300), 380) - 300)) / 80;
  const steps = stepsFrom(midsOf(500, (i) => 0.001 * (1 - fall(i))), { startSec: T0 - 3600 });
  const r = replay(steps, { limits: { ...LIMITS, maxDrawdownPct: 25 } });
  assert.equal(r.dailyLossTrips, 2);
  assert.equal(r.breached, false);
  assert.ok(r.trace.some((e) => e.t >= T0 && e.t < steps[300].t && e.outcome !== 'paused'), 'trading resumed at 00:00');
});

test('a paper fill lands PAPER_LATENCY_SEC later, on the step it lands on, and nothing is decided while it is on its way', () => {
  const steps = stepsFrom(stepMids(40, 20, 0.97));
  const late = replay(steps, { cfg: liveConfig({ PAPER_LATENCY_SEC: '20' }) });
  const [first] = fillsOf(late);
  assert.equal(late.trace[20].outcome, 'paper_filled');
  assert.equal(late.trace[21].outcome, 'pending');
  assert.equal(first.blockTime, steps[22].t, 'decided at step 20, landed on the first step at or after +20 s');
  const now = replay(steps, { cfg: liveConfig({ PAPER_LATENCY_SEC: '0' }) });
  assert.equal(fillsOf(now)[0].blockTime, steps[20].t);
});

test('our own impact is carried into the next fill of the same side, decaying linearly over LEARN_IMPACT_DECAY_MIN', () => {
  const steps = stepsFrom(stepMids(40, 20, 0.97));
  const carried = fillsOf(replay(steps));
  const plain = fillsOf(replay(steps, { cfg: { ...config, learn: { ...config.learn, impactDecayMin: 0 } } }));
  assert.ok(carried.length >= 2 && carried[0].side === 'buy' && carried[1].side === 'buy');
  assert.equal(carried[0].amountOutRaw, plain[0].amountOutRaw, 'nothing to carry into the first fill');
  assert.equal(carried[1].amountInRaw, plain[1].amountInRaw);
  const age = carried[1].blockTime - carried[0].blockTime;
  const expected = 1 - (carried[0].modelImpactBps * (1 - age / (config.learn.impactDecayMin * 60))) / 1e4;
  assert.ok(age > 0 && age < 600);
  close(Number(BigInt(carried[1].amountOutRaw)) / Number(BigInt(plain[1].amountOutRaw)), expected, 1e-6);
});

// Final review item 13.13 (s2-52): what the impact carry does not reach.
test('our own impact is carried only to the same side and only within LEARN_IMPACT_DECAY_MIN: a sell after a buy and a buy after the decay take none', () => {
  // A dip (buys), a rally (sells): a sell decided after the buys carries none of theirs.
  const mids = midsOf(120, (i) => (i < 20 ? 0.001 : i < 30 ? 0.00097 : 0.00104));
  const steps = stepsFrom(mids);
  // 30 minutes of decay, longer than the 10 minute gap between opposite sides, so a buy's impact is still in force at the sell.
  const withCarry = fillsOf(replay(steps, { cfg: { ...config, learn: { ...config.learn, impactDecayMin: 30 } } }));
  const firstSell = withCarry.findIndex((f) => f.side === 'sell');
  assert.ok(firstSell > 0, 'a sell comes after buys');
  assert.ok(withCarry.slice(0, firstSell).every((f) => f.side === 'buy'));
  const sell = withCarry[firstSell];
  const at = steps.find((st) => st.t === sell.blockTime);
  const bare = quoteOut({ sqrtPriceX96: at.sqrtPriceX96, liquidity: at.liquidity, feePips: at.feePips, lpFeePips: at.lpFeePips, side: 'sell', amountInRaw: BigInt(sell.amountInRaw), poolMeta: POOL_META });
  assert.equal(sell.amountOutRaw, bare.amountOutRaw.toString(), 'a sell takes no carried impact from the buys before it');

  // A decay of one minute: every buy is more than a minute after the one before, so none carries.
  const dip = stepsFrom(stepMids(80, 20, 0.97));
  const short = { ...config, learn: { ...config.learn, impactDecayMin: 1 } };
  const decayed = fillsOf(replay(dip, { cfg: short }));
  const plain = fillsOf(replay(dip, { cfg: { ...config, learn: { ...config.learn, impactDecayMin: 0 } } }));
  assert.ok(decayed.length >= 2 && decayed.every((f) => f.side === 'buy'));
  assert.ok(decayed[1].blockTime - decayed[0].blockTime >= 60, 'the next buy is past the decay');
  assert.deepEqual(decayed.map((f) => f.amountOutRaw), plain.map((f) => f.amountOutRaw), 'a buy after the decay takes none');
});

test('an unreadable step on a depth-probe turn uses that turn: the next probe is DEPTH_EVERY_TICKS steps after it, as the agent tick counter does', () => {
  // Steps 0-7 are the rules' warm-up: under 2 one-minute returns (steps 15 s apart, minutes 0 and
  // 1), so unknown whatever the probe says (M5, N3); the probe turns are those of the original test,
  // 8 steps later. Thin liquidity from step 12 on; step 12 (a probe turn at every 4) cannot be read.
  // Its turn is used, so the last probe (calm, step 8) holds through steps 13-15 and the next probe
  // at step 16 reads thin.
  const steps = stepsFrom(midsOf(20, () => 0.001));
  for (let i = 12; i < 20; i += 1) steps[i] = { ...steps[i], liquidity: i === 12 ? null : 10n ** 21n };
  const r = replay(steps, { cfg: liveConfig({ DEPTH_EVERY_TICKS: '4' }), params: withParam(BASE, 'targetTokenPct', 0), startTokenPct: 0 });
  const [C, T, U] = ['calm', 'thin', 'unknown'];
  assert.deepEqual(r.trace.map((e) => e.rulesState), [U, U, U, U, U, U, U, U, C, C, C, C, C, C, C, T, T, T, T], 'no step 12 in the trace; thin only from step 16');
});

test('the pool\'s LP fee counts: the engine\'s cost floor is the hook\'s fee plus the LP fee, and a fill pays both', () => {
  // A 3 % dip. With the hook's 0.2 % alone the band is 0.9 %; an LP fee of 1.2 % on top widens it
  // to 3.3 %, past the dip.
  const wide = replay(stepsFrom(stepMids(40, 20, 0.97), { lpFeePips: 12_000 }));
  assert.equal(wide.fills, 0);
  assert.equal(wide.trace[20].reason, 'inside_band');
  // With an LP fee of 0.3 % the dip still buys (band 1.5 %), and the fill is v4's price after both
  // fees on the step it lands on (the first fill: nothing carried).
  const steps = stepsFrom(stepMids(40, 20, 0.97), { lpFeePips: 3000 });
  const r = replay(steps);
  const [fill] = fillsOf(r);
  assert.equal(fill.t, steps[20].t);
  assert.equal(fill.blockTime, steps[21].t);
  const s = steps[21];
  const model = quoteOut({ sqrtPriceX96: s.sqrtPriceX96, liquidity: s.liquidity, feePips: s.feePips, lpFeePips: 3000, side: 'buy', amountInRaw: BigInt(fill.amountInRaw), poolMeta: POOL_META });
  assert.equal(fill.amountOutRaw, model.amountOutRaw.toString());
});

test('the volume_share check runs as in production: a pool with little volume blocks our trade', () => {
  const r = replay(stepsFrom(stepMids(40, 20, 0.97), { swapQuote: 0.5 }));
  assert.equal(r.fills, 0);
  const blocked = r.trace.filter((e) => e.outcome === 'blocked');
  assert.ok(blocked.length > 0);
  assert.ok(blocked.every((e) => e.failing.includes('volume_share')));
});

test('depth is probed every DEPTH_EVERY_TICKS steps, as the agent probes, and the last probe holds in between', () => {
  // Steps 0-7 are the rules' warm-up (under 2 one-minute returns: unknown, M5 and N3); the original
  // test follows, 8 steps later. Thin liquidity at steps 9-10 and 12-13 (no tokens to value, so only
  // the probe sees it).
  const steps = stepsFrom(midsOf(20, () => 0.001));
  for (const i of [9, 10, 12, 13]) steps[i] = { ...steps[i], liquidity: 10n ** 21n };
  const states = (every) => replay(steps, { cfg: liveConfig({ DEPTH_EVERY_TICKS: every }), params: withParam(BASE, 'targetTokenPct', 0), startTokenPct: 0 }).trace.map((e) => e.rulesState);
  const [C, T, U] = ['calm', 'thin', 'unknown'];
  const warm = [U, U, U, U, U, U, U, U];
  assert.deepEqual(states('4'), [...warm, C, C, C, C, T, T, T, T, C, C, C, C]);
  assert.deepEqual(states('1'), [...warm, C, T, T, C, T, T, C, C, C, C, C, C]);
});

test('inventoryDevPct is time-weighted: a step that could not be read or valued holds the last share', () => {
  // One buy (the trade gap is an hour) into a dip that then stays flat, so the share is constant
  // after the fill: replaying with 20 of those steps unreadable gives the same time-weighted mean.
  const limits = { ...LIMITS, minTradeGapSec: 3600 };
  const steps = stepsFrom(stepMids(60, 20, 0.97));
  const gappy = steps.map((s, i) => (i >= 30 && i < 50 ? { ...s, liquidity: null } : s));
  const all = replay(steps, { limits });
  const gap = replay(gappy, { limits });
  assert.equal(all.fills, 1);
  assert.equal(gap.fills, 1);
  assert.equal(gap.scoredSteps, 40);
  close(gap.inventoryDevPct, all.inventoryDevPct, 1e-12);
  assert.ok(all.inventoryDevPct > 1, 'the buy moved the share');
});

test('a step the agent could not have priced (no liquidity or no pool price) is skipped', () => {
  const steps = stepsFrom(stepMids(40, 20, 0.97));
  steps[5] = { ...steps[5], liquidity: null };
  steps[6] = { ...steps[6], sqrtPriceX96: null };
  const r = replay(steps);
  assert.equal(r.scoredSteps, 38);
  assert.ok(!r.trace.some((e) => e.t === steps[5].t || e.t === steps[6].t));
});

test('prepareMarket: a step that could not be read leaves its swaps to the next good one, as the agent\'s ingest cursor does', () => {
  const steps = stepsFrom(midsOf(20, () => 0.001));
  const [w] = steps[10].swaps;
  const sandwich = [{ ...w, trader: 'sandwicher', side: 'buy', txHash: '0xf1', logIndex: 0 }, { ...w, logIndex: 1 }, { ...w, trader: 'sandwicher', side: 'sell', txHash: '0xf2', logIndex: 2 }];
  steps[10] = { ...steps[10], liquidity: null, swaps: sandwich };
  const m = prepareMarket({ steps });
  assert.equal(m[10].usable, false);
  assert.ok(!m[9].anomalies.some((a) => a.type === 'sandwich'));
  assert.ok(m[11].anomalies.some((a) => a.type === 'sandwich'), 'the unread step\'s sandwich is found at the next read');
  assert.equal(m[11].poolVol60mQuote, 100 * 12 + 200, 'its volume counts');
});

test('a step whose valuation v4 would refuse is skipped as the agent skips a failed valuation, and the replay goes on', () => {
  // Liquidity of 1: selling the inventory would run the price past v4's limit, and so would the probes.
  const steps = stepsFrom(stepMids(40, 20, 0.97));
  steps[12] = { ...steps[12], liquidity: 1n };
  const r = replay(steps);
  assert.equal(r.trace[12].outcome, 'unpriced');
  assert.equal(r.trace[12].rulesState, 'thin', 'a refused probe reads as full impact');
  assert.equal(r.trace[12].ref, r.trace[11].ref, 'the reference price is not moved by a step that was not valued');
  assert.equal(r.scoredSteps, 39);
  assert.ok(r.fills > 0);
});

test('a trade whose quote v4 would refuse is an error decision, as the agent\'s failed proposal, and the replay goes on', () => {
  // No tokens to value (a start split and a target of 0), so the step is valued; the dip's buy into a liquidity of
  // 1 would run the price past v4's limit.
  const steps = stepsFrom(stepMids(40, 20, 0.97));
  steps[20] = { ...steps[20], liquidity: 1n };
  const r = replay(steps, { params: withParam(BASE, 'targetTokenPct', 0), startTokenPct: 0 });
  assert.equal(r.trace[20].outcome, 'error');
  assert.equal(r.trace[20].action, 'buy');
  assert.equal(r.outcomes.error, 1);
  assert.equal(fillsOf(r)[0].t, steps[21].t, 'the next step buys');
});

test('the same inputs give the same result, and a prepared market shared by versions changes nothing', () => {
  const steps = stepsFrom(midsOf(4 * H, (i) => 0.001 * (1 + 0.04 * Math.sin((2 * Math.PI * i) / H))));
  const a = replay(steps, { warm: H });
  assert.deepEqual(replay(steps, { warm: H }), a);
  assert.deepEqual(replay(steps, { warm: H, prepared: prepareMarket({ steps }) }), a);
  assert.ok(a.fills > 0);
});

test('malformed inputs are refused: scoredFrom must be a step index, a prepared market must be built from these very steps, capital above 0', () => {
  const steps = stepsFrom(stepMids(10, 5, 0.97));
  const run = (over) => replayVersion({ steps, scoredFrom: 0, poolMeta: POOL_META, strategy: strategyOf(BASE), limits: LIMITS, config, capitalQuote: '1000', startTokenPct: 50, ...over });
  for (const scoredFrom of [-1, 11, 1.5, steps[0].t, null]) assert.throws(() => run({ scoredFrom }), /scoredFrom must be a step index/);
  // A market prepared from other steps would replay those (a stress scenario silently undone).
  const notBuilt = /the prepared market was not built from these steps/;
  assert.throws(() => run({ prepared: prepareMarket({ steps: steps.slice(1) }) }), notBuilt);
  assert.throws(() => run({ prepared: prepareMarket({ steps: structuredClone(steps) }) }), notBuilt, 'an equal copy is not these steps');
  assert.throws(() => run({ prepared: prepareMarket({ steps }).slice() }), notBuilt, 'not prepareMarket\'s own output');
  assert.throws(() => run({ steps: null, prepared: prepareMarket({ steps }) }), notBuilt, 'the steps must come with it');
  assert.equal(run({ prepared: prepareMarket({ steps }) }).scoredSteps, 10);
  assert.throws(() => run({ capitalQuote: '0' }), /capitalQuote must be above 0/);
  for (const startTokenPct of [undefined, null, -1, 101, '50']) assert.throws(() => run({ startTokenPct }), /startTokenPct/, String(startTokenPct));
  assert.equal(run({ scoredFrom: 10 }).scoredSteps, 0, 'scoredFrom = steps.length: all warm-up, nothing scored');
});

// The integrity guards (2026-12-08), replayed as the agent's check context runs them
// (src/agent/checkContext.js): the owner's wallets (EXCLUDED_WALLETS) are no pool volume and no
// outside trade, and an outside trade must land between our opposite trades (OUTSIDE_TRADES_BETWEEN).
// Five owner wallets take turns, as the helper's traders do, so no anomaly reads their swaps.
const OWNERS = Object.freeze(['0x00000000000000000000000000000000000000c1', '0x00000000000000000000000000000000000000c2', '0x00000000000000000000000000000000000000c3', '0x00000000000000000000000000000000000000c4', '0x00000000000000000000000000000000000000c5']);
const ownedFrom = (steps, from) => steps.map((s, i) => (i < from ? s : { ...s, swaps: s.swaps.map((w) => ({ ...w, trader: OWNERS[i % OWNERS.length] })) }));
const guarded = { ...config, excludedWallets: OWNERS };

test('the replay needs an outside trade between our opposite trades, as the agent does: the owner\'s swaps are none', () => {
  // A dip (buys), a rally (sells), as above; from the dip on, only the owner's wallets trade.
  const steps = ownedFrom(stepsFrom(midsOf(120, (i) => (i < 20 ? 0.001 : i < 30 ? 0.00097 : 0.00104))), 20);
  const open = replay(steps);
  const firstSell = fillsOf(open).find((f) => f.side === 'sell');
  assert.ok(firstSell, 'not excluded: the owner\'s swaps count as outside, and the rally is sold into');
  const r = replay(steps, { cfg: guarded });
  assert.ok(fillsOf(r).length > 0 && fillsOf(r).every((f) => f.side === 'buy'), 'the dip is still bought, and nothing is sold');
  assert.deepEqual(fillsOf(r).filter((f) => f.side === 'buy'), fillsOf(open).filter((f) => f.side === 'buy'), 'the same buys');
  const at = r.trace.find((e) => e.t === firstSell.t);
  assert.deepEqual([at.action, at.outcome, at.failing], ['sell', 'blocked', ['opposite_side_gap']], 'past the time gap: only the missing outside trade blocks the sell');
  // One outside swap after the buys, and the sell goes.
  const back = steps.map((s, i) => (i === 60 ? { ...s, swaps: s.swaps.map((w) => ({ ...w, trader: 'trader-a' })) } : s));
  assert.ok(fillsOf(replay(back, { cfg: guarded })).some((f) => f.side === 'sell' && f.t > steps[60].t));
});

test('the replay leaves the owner\'s wallets out of the pool volume volume_share compares ours with, as the agent does', () => {
  const steps = ownedFrom(stepsFrom(stepMids(40, 20, 0.97)), 0); // every swap is the owner's
  assert.ok(replay(steps).fills > 0, 'not excluded: the owner\'s volume makes room for our buys');
  const r = replay(steps, { cfg: guarded });
  assert.equal(r.fills, 0);
  const blocked = r.trace.filter((e) => e.outcome === 'blocked');
  assert.ok(blocked.length > 0 && blocked.every((e) => e.failing.includes('volume_share')));
});

test('a prepared market must be built with the config\'s excluded wallets, or it is refused', () => {
  const steps = ownedFrom(stepsFrom(stepMids(40, 20, 0.97)), 0);
  assert.throws(() => replay(steps, { cfg: guarded, prepared: prepareMarket({ steps }) }), /excludedWallets/);
  assert.throws(() => replay(steps, { prepared: prepareMarket({ steps, excludedWallets: OWNERS }) }), /excludedWallets/);
  assert.deepEqual(replay(steps, { cfg: guarded, prepared: prepareMarket({ steps, excludedWallets: [...OWNERS].reverse() }) }), replay(steps, { cfg: guarded }));
  assert.throws(() => prepareMarket({ steps, excludedWallets: OWNERS[0] }), /excludedWallets must be a list of addresses/);
});

// Review 2026-12-08 (integrity-4): a recorded swap flagged ours is the live agent's own trade, not
// the replayed version's (statsOf holds those), so it is no pool volume either: it never makes room
// in volume_share for the version's trades.
test('prepareMarket leaves our own recorded swaps (ours: true) out of the pool volume', () => {
  const steps = stepsFrom(midsOf(20, () => 0.001));
  const [w] = steps[10].swaps;
  steps[10] = { ...steps[10], swaps: [{ ...w, trader: 'trader-us', quote: 50, ours: true }, { ...w, trader: 'trader-z', quote: 1, logIndex: 1 }] };
  const m = prepareMarket({ steps });
  assert.equal(m[10].poolVol60mQuote, 100 * 10 + 1, 'the ten outside swaps before it and the outside 1, not our 50');
  assert.equal(m[11].poolVol60mQuote, 100 * 11 + 1);
});
