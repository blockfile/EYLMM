'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { orientation, openingTickOf, planLadder, bandSides, bandBudget } = require('./ladder');
const { STATE_TABLE } = require('../engine/states');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig } = require('../../test/helpers/liveWorld');

const E18 = 10n ** 18n;
const hype = poolInfoFixture(); // HYPE is currency0: the token's price rises as the tick falls (up = -1)
const tokenFirst = poolInfoFixture({ quoteIsCurrency0: false, quoteIsNative: false }); // the token is currency0 (up = +1)
const settings = liveConfig({ BANDS_MAX_PCT: '40' }).bands;
const both = { asks: true, bids: true };
const RHO = 6.6666 / 242072; // quote per token at the spec §A10.1 ask
const budget = { askTokenRaw: 3n * 242072n * E18, bidQuoteRaw: 3n * 6666600000000000000n, rho: RHO, minQuote: 1 };
const ranges = (plan, side) => plan.bands.filter((b) => b.side === side).map((b) => [b.tickLower, b.tickUpper]);
const first = (plan, side) => plan.bands.find((b) => b.side === side && b.index === 0);

test('orientation and the opening (spec §A3.1): up is -1 with the quote as currency0, +1 with the token', () => {
  assert.deepEqual(orientation(hype), { up: -1 });
  assert.deepEqual(orientation(tokenFirst), { up: 1 });
  assert.equal(openingTickOf({ seedTickLower: -887200, seedTickUpper: 169800 }, hype), 169800);
  assert.equal(openingTickOf({ seedTickLower: -169800, seedTickUpper: 887200 }, tokenFirst), -169800);
});

test('the spec §A10.1 ladder at tick 105,004 on a HYPE pool: asks below, bids above, each single-sided', () => {
  const plan = planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings, sides: both, budget });
  assert.equal(plan.centreTick, 105000);
  assert.deepEqual(ranges(plan, 'ask'), [[104400, 104600], [104200, 104400], [104000, 104200]]);
  assert.deepEqual(ranges(plan, 'bid'), [[105600, 105800], [105800, 106000], [106000, 106200]]);
  const ask0 = first(plan, 'ask');
  assert.equal(ask0.holds, 'currency1');
  assert.equal(ask0.liquidity, 130283448870217649883609n);
  assert.deepEqual([ask0.amountRaw, ask0.amount0Max, ask0.amount1Max], [242072n * E18, 0n, 242072n * E18]);
  const bid0 = first(plan, 'bid');
  assert.equal(bid0.holds, 'currency0');
  assert.equal(bid0.liquidity, 131539408499387493098646n);
  assert.deepEqual([bid0.amountRaw, bid0.amount0Max, bid0.amount1Max], [6666600000000000000n, 6666600000000000000n, 0n]);
  assert.deepEqual(plan.dropped, []);
  for (const b of plan.bands) assert.ok(b.tickUpper <= 105004 || b.tickLower > 105004, `band ${b.side}${b.index} is one-sided`);
});

test('r = 0 and r = 199: the near edges are 600 and 401 ticks up, 400 and 599 down (spec §A3.2)', () => {
  for (const [tick, up, down] of [[105000, 600, 400], [105199, 401, 599]]) {
    const plan = planLadder({ tick, poolInfo: hype, openingTick: 169800, settings, sides: both, budget });
    assert.equal(first(plan, 'bid').tickLower - tick, up, `tick ${tick}, up`);
    assert.equal(tick - first(plan, 'ask').tickUpper, down, `tick ${tick}, down`);
  }
});

test('mirrored: the token as currency0 at a negative tick puts asks above and bids below', () => {
  const plan = planLadder({ tick: -105004, poolInfo: tokenFirst, openingTick: -169800, settings, sides: both, budget });
  assert.equal(plan.centreTick, -105200, 'T0 is rounded toward -infinity');
  assert.deepEqual(ranges(plan, 'ask'), [[-104600, -104400], [-104400, -104200], [-104200, -104000]]);
  assert.deepEqual(ranges(plan, 'bid'), [[-105800, -105600], [-106000, -105800], [-106200, -106000]]);
  assert.ok(plan.bands.filter((b) => b.side === 'ask').every((b) => b.holds === 'currency0'));
  assert.ok(plan.bands.filter((b) => b.side === 'bid').every((b) => b.holds === 'currency1'));
});

test('no bid goes past the opening: cut to it, dropped when narrower than one spacing, its share stays idle', () => {
  const plan = planLadder({ tick: 105004, poolInfo: hype, openingTick: 106000, settings, sides: both, budget });
  assert.deepEqual(ranges(plan, 'bid'), [[105600, 105800], [105800, 106000]]);
  assert.deepEqual(plan.dropped, [{ side: 'bid', index: 2, why: 'past_opening' }]);
  assert.equal(first(plan, 'bid').amountRaw, 6666600000000000000n);
  const mirrored = planLadder({ tick: -105004, poolInfo: tokenFirst, openingTick: -105800, settings, sides: both, budget });
  assert.deepEqual(ranges(mirrored, 'bid'), [[-105800, -105600]]);
});

test('every edge stays within ±887,200', () => {
  const plan = planLadder({ tick: -887000, poolInfo: tokenFirst, openingTick: null, settings, sides: both, budget });
  assert.deepEqual(ranges(plan, 'bid'), []);
  assert.deepEqual(plan.dropped.filter((d) => d.side === 'bid').map((d) => d.why), ['range_limit', 'range_limit', 'range_limit']);
  for (const b of plan.bands) assert.ok(b.tickLower >= -887200 && b.tickUpper <= 887200);
});

test('a side that is off places nothing; a band worth under BAND_MIN_QUOTE is dropped and its share stays idle', () => {
  assert.deepEqual(ranges(planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings, sides: { asks: true, bids: false }, budget }), 'bid'), []);
  const dust = planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings, sides: both, budget: { ...budget, bidQuoteRaw: 2n * E18 } });
  assert.deepEqual(ranges(dust, 'bid'), []);
  assert.deepEqual(dust.dropped.map((d) => d.why), ['below_min', 'below_min', 'below_min']);
  const one = planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings: { ...settings, count: 1 }, sides: both, budget });
  assert.deepEqual(ranges(one, 'bid'), [[105600, 105800]]);
  assert.equal(first(one, 'bid').amountRaw, 3n * 6666600000000000000n);
});

test('sides come from v1.0\'s table and Claude\'s suggest, which can only switch a side off (spec §A3.4)', () => {
  const eff = (state, suggest = {}) => ({ state, suggest: { allow_buys: true, allow_sells: true, ...suggest } });
  assert.deepEqual(bandSides({ settings, effective: eff('calm'), v1Table: STATE_TABLE }), both);
  assert.deepEqual(bandSides({ settings, effective: eff('trending_down'), v1Table: STATE_TABLE }), { asks: true, bids: false });
  assert.deepEqual(bandSides({ settings, effective: eff('calm', { allow_sells: false }), v1Table: STATE_TABLE }), { asks: false, bids: true });
  assert.deepEqual(bandSides({ settings, effective: eff('manipulated'), v1Table: STATE_TABLE }), { asks: false, bids: false });
  assert.deepEqual(bandSides({ settings, effective: null, v1Table: STATE_TABLE }), { asks: false, bids: false });
  assert.deepEqual(bandSides({ settings: { ...settings, sides: 'bids' }, effective: eff('calm'), v1Table: STATE_TABLE }), { asks: false, bids: true });
  // Only the table it is handed counts: the runtime hands it v1.0's (Task 10), never the active version's.
  const learned = { ...STATE_TABLE, trending_down: { ...STATE_TABLE.trending_down, allowBuys: true } };
  assert.equal(bandSides({ settings, effective: eff('trending_down'), v1Table: learned }).bids, true);
});

const budgetOf = (o) => bandBudget({
  capitalQuote: 100, tokenValueShare: 0.5, bandsMaxPct: 40, rho: 0.25, available: { quoteRaw: 0n, tokenRaw: 0n },
  trading: { quoteRaw: 50n * E18, tokenRaw: 200n * E18 }, reserves: { quoteRaw: 5n * 10n ** 16n, tokenRaw: 0n }, poolInfo: hype, ...o,
});

test('the budget (spec §A4.1): B = C × pct; asks B·s as tokens at ρ, bids B·(1 − s); each side at most 98% of what the book can use', () => {
  const b = budgetOf();
  assert.equal(b.budgetQuote, 40);
  assert.equal(b.targets.askQuote, 20);
  assert.equal(b.targets.bidQuote, 20);
  assert.equal(b.targets.askTokenRaw, 80n * E18);
  assert.equal(b.targets.bidQuoteRaw, 20n * E18);
  assert.deepEqual(b.movesIn, { quoteRaw: 20n * E18, tokenRaw: 80n * E18 });
  assert.equal(b.bidQuoteRaw, (20n * E18 * 98n) / 100n);
  assert.equal(b.askTokenRaw, (80n * E18 * 98n) / 100n);
});

test('moves in only what is short, at most what the trading part holds above its reserve; within 10% nothing moves', () => {
  const nearly = budgetOf({ available: { quoteRaw: 18n * E18, tokenRaw: 72n * E18 } });
  assert.deepEqual(nearly.movesIn, { quoteRaw: 0n, tokenRaw: 0n }, 'exactly 10% short moves nothing');
  assert.equal(nearly.bidQuoteRaw, (18n * E18 * 98n) / 100n);
  const short = budgetOf({ available: { quoteRaw: 5n * E18, tokenRaw: 0n }, trading: { quoteRaw: 10n * E18, tokenRaw: 30n * E18 } });
  assert.equal(short.movesIn.quoteRaw, 10n * E18 - 5n * 10n ** 16n, 'the trading part keeps its gas reserve');
  assert.equal(short.movesIn.tokenRaw, 30n * E18);
  assert.equal(short.bidQuoteRaw, ((5n * E18 + short.movesIn.quoteRaw) * 98n) / 100n);
  assert.equal(short.askTokenRaw, (30n * E18 * 98n) / 100n);
});

test('a cap of 0, a corrupt cap or no capital budgets nothing and moves nothing', () => {
  for (const o of [{ bandsMaxPct: 0 }, { bandsMaxPct: NaN }, { bandsMaxPct: undefined }, { capitalQuote: 0 }, { capitalQuote: NaN }]) {
    const b = budgetOf(o);
    assert.equal(b.budgetQuote, 0);
    assert.deepEqual(b.movesIn, { quoteRaw: 0n, tokenRaw: 0n });
    assert.equal(b.askTokenRaw + b.bidQuoteRaw, 0n);
  }
  assert.equal(budgetOf({ rho: 0 }).targets.askTokenRaw, 0n, 'no rate for the token: no asks');
});

test('a tick that is not an integer is refused; a zero or corrupt rate drops the asks instead of reaching the maths', () => {
  assert.throws(() => planLadder({ tick: NaN, poolInfo: hype, openingTick: null, settings, sides: both, budget }), /not an integer/);
  for (const rho of [0, NaN]) {
    const plan = planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings, sides: both, budget: { ...budget, rho } });
    assert.deepEqual(ranges(plan, 'ask'), []);
    assert.deepEqual(plan.dropped.filter((d) => d.side === 'ask').map((d) => d.why), ['below_min', 'below_min', 'below_min']);
    assert.equal(ranges(plan, 'bid').length, 3);
  }
});

const { decideBands, isConverted } = require('./ladder');
const { sqrtAtTick } = require('../market/v4math');

const NOW = 1_800_000_000;
const ago = (sec) => new Date((NOW - sec) * 1000);
const readAt = (tick) => ({ tick, sqrtPriceX96: sqrtAtTick(tick), blockTime: NOW });
const calm = { state: 'calm', suggest: { allow_buys: true, allow_sells: true } };
const bidBand = (o = {}) => ({ id: 74, side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, holds: 'currency0', liquidity: '131539408499387493098646', status: 'live', ...o });
const askBand = (o = {}) => ({ id: 71, side: 'ask', index: 0, tickLower: 104400, tickUpper: 104600, holds: 'currency1', liquidity: '130283448870217649883609', status: 'live', ...o });
const steady = { ladder: { id: 12, mode: 'paper', centreTick: 105000 }, lastPostAt: ago(400), removedAt: null };
const fullBook = { valueQuote: 40, budgetQuote: 40, placeable: { asks: true, bids: true } };
const decide = (o = {}) => decideBands({
  nowSec: NOW, read: readAt(105004), settings, bandsState: steady, counted: [bidBand(), askBand()], inFlight: false,
  effective: calm, v1Table: STATE_TABLE, holds: [], removal: null, book: fullBook, ...o,
});

test('isConverted: a band holds none of its own currency once the price has crossed it', () => {
  assert.equal(isConverted(bidBand(), sqrtAtTick(105004)), false);
  assert.equal(isConverted(bidBand(), sqrtAtTick(105700)), false, 'half converted');
  assert.equal(isConverted(bidBand(), sqrtAtTick(105850)), true);
  assert.equal(isConverted(askBand(), sqrtAtTick(104300)), true);
});

test('a removal comes ahead of everything, even with no read and under every hold (spec §A4.3 step 1)', () => {
  assert.deepEqual(decide({ removal: { reason: 'kill', returnCapital: false }, read: null, holds: ['no_read', 'pause_operator'] }), { action: 'remove_all', reason: 'kill' });
  assert.deepEqual(decide({ removal: { reason: 'kill' }, inFlight: true }), { action: 'none', reason: 'removal_waits_for_post' });
  assert.deepEqual(decide({ removal: { reason: 'bands_off', returnCapital: true }, counted: [] }), { action: 'none', reason: 'nothing_to_remove' });
});

test('a removal waits for a post in flight even when nothing is counted: the post may yet land bands (Task 11 amendment)', () => {
  assert.deepEqual(decide({ removal: { reason: 'operator_pause', returnCapital: false }, counted: [], inFlight: true }), { action: 'none', reason: 'removal_waits_for_post' });
  assert.deepEqual(decide({ removal: { reason: 'bands_off', returnCapital: true }, counted: [], inFlight: true }), { action: 'none', reason: 'removal_waits_for_post' }, 'no return while a post can still land');
});

test('holds, then a post in flight, keep the bands and decide nothing (steps 2 and 3)', () => {
  assert.deepEqual(decide({ holds: ['trade_pending'], read: readAt(105404) }), { action: 'none', reason: 'hold:trade_pending' });
  assert.deepEqual(decide({ inFlight: true, read: readAt(105404) }), { action: 'none', reason: 'in_flight' });
  assert.deepEqual(decide({ read: null }), { action: 'none', reason: 'hold:no_read' });
});

test('place: no bands, a fresh read, and BAND_MIN_RECENTER_SEC since the last post and the last removal (step 4)', () => {
  assert.deepEqual(decide({ counted: [], bandsState: { ...steady, lastPostAt: ago(300) } }), { action: 'place', reason: 'no_bands' });
  assert.deepEqual(decide({ counted: [], bandsState: { ...steady, lastPostAt: ago(299) } }), { action: 'none', reason: 'interval' });
  assert.deepEqual(decide({ counted: [], bandsState: { ...steady, removedAt: ago(100) } }), { action: 'none', reason: 'interval' });
  assert.deepEqual(decide({ counted: [], bandsState: { ladder: null, lastPostAt: null, removedAt: null } }), { action: 'place', reason: 'no_bands' });
  assert.deepEqual(decide({ counted: [], book: { ...fullBook, placeable: { asks: false, bids: false } } }), { action: 'none', reason: 'nothing_to_place' });
});

test('re-centre when T0 has moved R spacings; R ≤ G + 1 makes it fire before the price reaches a band (step 5, §A5.5)', () => {
  assert.deepEqual(decide({ read: readAt(105404) }), { action: 'recentre', reason: 'moved' });
  assert.deepEqual(decide({ read: readAt(105399) }), { action: 'none', reason: 'steady' });
  assert.deepEqual(decide({ read: readAt(104600) }), { action: 'recentre', reason: 'moved' });
  assert.ok(settings.recentreSpacings <= settings.gapSpacings + 1, 'the nearest bid starts G + 1 spacings above T0');
  assert.deepEqual(decide({ read: readAt(105404), bandsState: { ...steady, lastPostAt: ago(200) } }), { action: 'none', reason: 'interval' });
});

test('re-centre on a converted band, a book over 1.1 × the cap, or a side the state turned off or on (step 5)', () => {
  const near = { ...steady, ladder: { ...steady.ladder, centreTick: 105600 } };
  assert.deepEqual(decide({ read: readAt(105850), bandsState: near }), { action: 'recentre', reason: 'converted' });
  assert.deepEqual(decide({ book: { ...fullBook, valueQuote: 44.01 } }), { action: 'recentre', reason: 'over_cap' });
  assert.deepEqual(decide({ book: { ...fullBook, valueQuote: 44 } }), { action: 'none', reason: 'steady' });
  const trendingDown = { state: 'trending_down', suggest: { allow_buys: true, allow_sells: true } };
  assert.deepEqual(decide({ effective: trendingDown }), { action: 'recentre', reason: 'sides' });
  assert.deepEqual(decide({ counted: [bidBand()] }), { action: 'recentre', reason: 'sides' }, 'asks are placeable but none is placed');
  assert.deepEqual(decide({ counted: [bidBand()], book: { ...fullBook, placeable: { asks: false, bids: true } } }), { action: 'none', reason: 'steady' });
});

test('the share of a dropped band stays idle (spec §A3.2): near the opening one band holds a third, and a range_limit drop does the same', () => {
  const near = planLadder({ tick: 169004, poolInfo: hype, openingTick: 169800, settings, sides: both, budget });
  assert.deepEqual(ranges(near, 'bid'), [[169600, 169800]]);
  assert.equal(first(near, 'bid').amountRaw, 6666600000000000000n);
  const edge = planLadder({ tick: 886400, poolInfo: tokenFirst, openingTick: null, settings, sides: both, budget });
  assert.deepEqual(ranges(edge, 'ask'), [[887000, 887200]], 'the upper edge drops the bands that start past it');
  assert.deepEqual(edge.dropped.filter((d) => d.side === 'ask'), [{ side: 'ask', index: 1, why: 'range_limit' }, { side: 'ask', index: 2, why: 'range_limit' }]);
  const askRaw = first(edge, 'ask').amountRaw;
  assert.ok(askRaw >= 242072n * E18 - 1n && askRaw <= 242072n * E18 + 1n, 'a third of the ask budget, not all of it');
  const wide = planLadder({ tick: 886000, poolInfo: tokenFirst, openingTick: null, settings: { ...settings, widthSpacings: 2 }, sides: both, budget });
  assert.deepEqual(ranges(wide, 'ask'), [[886600, 887000], [887000, 887200]], 'a partial clamp keeps the band');
  assert.deepEqual(wide.dropped.filter((d) => d.side === 'ask'), [{ side: 'ask', index: 2, why: 'range_limit' }]);
});

test('only null means the opening is unknown; any other non-integer throws', () => {
  for (const openingTick of [106000n, undefined, '106000', NaN]) {
    assert.throws(() => planLadder({ tick: 105004, poolInfo: hype, openingTick, settings, sides: both, budget }), /openingTick/);
  }
  assert.equal(planLadder({ tick: 105004, poolInfo: hype, openingTick: null, settings, sides: both, budget }).bands.length, 6);
});

test('a band whose share builds no liquidity is dropped as below_min', () => {
  const plan = planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings, sides: both, budget: { ...budget, askTokenRaw: 3n, minQuote: 0 } });
  assert.deepEqual(plan.bands.filter((b) => b.side === 'ask'), []);
  assert.deepEqual(plan.dropped.filter((d) => d.side === 'ask').map((d) => d.why), ['below_min', 'below_min', 'below_min']);
});

test('settings outside the ladder bounds throw', () => {
  for (const bad of [{ count: 0 }, { count: 4 }, { count: 1.5 }, { gapSpacings: 1 }, { widthSpacings: 0 }, { widthSpacings: NaN }]) {
    assert.throws(() => planLadder({ tick: 105004, poolInfo: hype, openingTick: null, settings: { ...settings, ...bad }, sides: both, budget }), /planLadder: /);
  }
});

test('a corrupt token value share budgets nothing and moves nothing', () => {
  for (const tokenValueShare of [NaN, undefined]) {
    const b = budgetOf({ tokenValueShare });
    assert.equal(b.budgetQuote, 0);
    assert.deepEqual(b.movesIn, { quoteRaw: 0n, tokenRaw: 0n });
    assert.equal(b.askTokenRaw + b.bidQuoteRaw, 0n);
  }
});
