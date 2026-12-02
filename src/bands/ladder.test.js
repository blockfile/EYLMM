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

test('no bid goes past the opening: cut to it, dropped when narrower than one spacing, its share split among the rest', () => {
  const plan = planLadder({ tick: 105004, poolInfo: hype, openingTick: 106000, settings, sides: both, budget });
  assert.deepEqual(ranges(plan, 'bid'), [[105600, 105800], [105800, 106000]]);
  assert.deepEqual(plan.dropped, [{ side: 'bid', index: 2, why: 'past_opening' }]);
  assert.equal(first(plan, 'bid').amountRaw, 9999900000000000000n);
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
