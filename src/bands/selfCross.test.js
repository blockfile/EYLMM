'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CLEAR_CROSS, postTradeTick, bandCross, bandRoom, fitToBands, crossedBands } = require('./selfCross');
const { sqrtAtTick, tickAtSqrt } = require('../market/v4math');
const { quoteOut } = require('../learn/replay/impact');
const { planLadder } = require('./ladder');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig } = require('../../test/helpers/liveWorld');

const E18 = 10n ** 18n;
const SEED = 205600513195795932137885n; // the seed's liquidity on a 1e9-supply HYPE row (facts §1.7)
const settings = liveConfig({ BANDS_MAX_PCT: '40' }).bands;
const hype = poolInfoFixture();
const tokenFirst = poolInfoFixture({ quoteIsCurrency0: false, quoteIsNative: false });
const at = (tick, o = {}) => ({ blockNumber: 1, tick, sqrtPriceX96: sqrtAtTick(tick), seedLiquidity: SEED, lpFee: 0, ...o });
// LiquidV's own price at block 15,493,018 (facts §1.6): tick 105,004.
const READ = { blockNumber: 1, tick: 105004, sqrtPriceX96: 15097897422453478032527489257885n, seedLiquidity: SEED, lpFee: 0 };
const ASK = { id: 71, mode: 'paper', status: 'live', tickLower: 104400, tickUpper: 104600 };
const BID = { id: 74, mode: 'paper', status: 'live', tickLower: 105600, tickUpper: 105800 };
const GUARD = { known: true, why: null, bands: [ASK, BID] };
const buy = (quote) => ({ action: 'buy', amountInRaw: quote, amountInQuote: Number(quote) / 1e18, feePips: 10000, reason: 'd -2.00%' });
const sell = (tokens) => ({ action: 'sell', amountInRaw: tokens, amountInQuote: 1, feePips: 10000, reason: 'd +2.00%' });
const cross = (proposal, o = {}) => bandCross({ proposal, read: READ, poolInfo: hype, guard: GUARD, settings, ...o });
const BUY_ROOM = 11218044625679366700n; // the largest buy whose end stays at tick 104,800 or above
const SELL_ROOM = 781793393834553249508629n; // the largest sale whose end stays at tick 105,399 or below

test('postTradeTick runs the replay\'s single-range step at the seed\'s liquidity, the hook fee off a buy\'s input', () => {
  assert.equal(postTradeTick({ proposal: buy(5n * E18), read: READ, poolInfo: hype }).tick, 104913);
  assert.equal(postTradeTick({ proposal: buy(12n * E18), read: READ, poolInfo: hype }).tick, 104785);
  assert.equal(postTradeTick({ proposal: sell(300000n * E18), read: READ, poolInfo: hype }).tick, 105157);
  assert.equal(postTradeTick({ proposal: buy(5n * E18), read: at(-105004), poolInfo: tokenFirst }).tick, -104913, 'mirrored: a buy moves the tick up');
});

test('the estimate is exact on a seed-only pool and never short where outside LPs sit (spec §A5.3)', () => {
  const est = postTradeTick({ proposal: buy(12n * E18), read: READ, poolInfo: hype });
  const exact = quoteOut({ sqrtPriceX96: READ.sqrtPriceX96, liquidity: SEED, feePips: 10000, lpFeePips: 0, side: 'buy', amountInRaw: 12n * E18, poolMeta: hype });
  assert.equal(est.sqrtPriceX96, exact.sqrtPriceAfterX96);
  const withOutside = quoteOut({ sqrtPriceX96: READ.sqrtPriceX96, liquidity: 2n * SEED, feePips: 10000, lpFeePips: 0, side: 'buy', amountInRaw: 12n * E18, poolMeta: hype });
  assert.equal(tickAtSqrt(withOutside.sqrtPriceAfterX96), 104895);
  assert.ok(est.tick <= 104895, 'the estimate moves at least as far as the real swap');
});

test('the rule, ahead, at the exact edges (spec §A5.4): a buy toward the asks below, a sale toward the bids above', () => {
  assert.deepEqual(cross(buy(5n * E18)), { ...CLEAR_CROSS, postTick: 104913, count: 2, h: 1 });
  assert.equal(cross(buy(BUY_ROOM)).reaches, false, 'post 104,800 = b + g·S is allowed');
  const over = cross(buy(BUY_ROOM + 10n ** 15n));
  assert.deepEqual([over.reaches, over.bandId, over.edge, over.postTick], [true, 71, 104800, 104799]);
  assert.equal(cross(sell(SELL_ROOM)).reaches, false, 'post 105,399 is allowed');
  const up = cross(sell(SELL_ROOM + E18));
  assert.deepEqual([up.reaches, up.bandId, up.edge, up.postTick], [true, 74, 105400, 105400]);
  const past = cross(sell(10n ** 60n));
  assert.deepEqual([past.reaches, past.bandId, past.postTick], [true, 74, 887272], 'a swap v4 would refuse at its price limit reaches everything ahead');
});

test('the rule, mirrored: with the token as currency0 a buy moves up toward the asks above', () => {
  const guard = { known: true, bands: [{ id: 81, tickLower: -104600, tickUpper: -104400 }, { id: 84, tickLower: -105800, tickUpper: -105600 }] };
  const m = (proposal, tick = -105004) => bandCross({ proposal, read: at(tick), poolInfo: tokenFirst, guard, settings });
  assert.equal(m(buy(5n * E18)).reaches, false);
  const big = m(buy(12n * E18));
  assert.deepEqual([big.reaches, big.bandId, big.edge], [true, 81, -104800]);
  const behind = m(sell(1000n * E18), -104799);
  assert.deepEqual([behind.behind, behind.bandId], [true, 81], 'a sale moves down, away from the ask 199 ticks above');
  assert.equal(m(sell(1000n * E18), -104801).behind, false);
});

test('inside a band, and within h spacings behind, refuse whatever the size', () => {
  const inside = bandCross({ proposal: buy(E18), read: at(104500), poolInfo: hype, guard: GUARD, settings });
  assert.deepEqual([inside.inside, inside.bandId], [true, 71]);
  for (const [tick, proposal] of [[104400, buy(E18)], [104400, sell(1000n * E18)], [104599, buy(E18)], [104599, sell(1000n * E18)]]) {
    const edge = bandCross({ proposal, read: at(tick), poolInfo: hype, guard: GUARD, settings });
    assert.deepEqual([edge.inside, edge.bandId], [true, 71], `a ${proposal.action} at tick ${tick}: a band's lower tick is inside it, its upper tick is not`);
  }
  const behindBuy = bandCross({ proposal: buy(E18), read: at(105401), poolInfo: hype, guard: GUARD, settings });
  assert.deepEqual([behindBuy.behind, behindBuy.bandId, behindBuy.edge, behindBuy.h], [true, 74, 105600, 1]);
  assert.equal(bandCross({ proposal: buy(E18), read: at(105400), poolInfo: hype, guard: GUARD, settings }).behind, false);
  assert.equal(bandCross({ proposal: sell(1000n * E18), read: at(104799), poolInfo: hype, guard: GUARD, settings }).behind, true);
  assert.equal(bandCross({ proposal: sell(1000n * E18), read: at(104800), poolInfo: hype, guard: GUARD, settings }).behind, false);
});

test('the room the defaults leave (spec §A5.5): 200 to 399 ticks each way, just after a placement', () => {
  for (const tick of [105000, 105100, 105199]) {
    const plan = planLadder({ tick, poolInfo: hype, openingTick: 169800, settings, sides: { asks: true, bids: true }, budget: { askTokenRaw: 3n * E18, bidQuoteRaw: 3n * E18, rho: 10, minQuote: 0.0001 } });
    const guard = { known: true, bands: plan.bands.map((b, i) => ({ id: i + 1, tickLower: b.tickLower, tickUpper: b.tickUpper })) };
    const upEdge = bandCross({ proposal: sell(10n ** 30n), read: at(tick), poolInfo: hype, guard, settings }).edge;
    const downEdge = bandCross({ proposal: buy(10n ** 25n), read: at(tick), poolInfo: hype, guard, settings }).edge;
    const upRoom = upEdge - 1 - tick;
    const downRoom = tick - downEdge;
    assert.ok(upRoom >= 200 && upRoom <= 399, `tick ${tick}: ${upRoom} up`);
    assert.ok(downRoom >= 200 && downRoom <= 399, `tick ${tick}: ${downRoom} down`);
    assert.equal(bandCross({ proposal: buy(E18), read: at(tick), poolInfo: hype, guard, settings }).behind, false, 'a fresh ladder never blocks behind');
  }
});

test('pending bands count like live ones; an unknown guard, or a counted band with no seed liquidity, fails closed', () => {
  const pending = { known: true, bands: [{ ...ASK, status: 'pending_mint' }, { ...BID, status: 'pending_burn' }] };
  assert.equal(cross(buy(12n * E18), { guard: pending }).reaches, true);
  const burning = cross(sell(SELL_ROOM + E18), { guard: pending });
  assert.deepEqual([burning.reaches, burning.bandId], [true, 74], 'a band pending its burn still counts');
  assert.deepEqual(cross(buy(E18), { guard: { known: false, why: 'own band #9 is unknown', bands: [] } }), { known: false, why: 'own band #9 is unknown', count: 0 });
  assert.equal(cross(buy(E18), { guard: undefined }).known, false);
  const noSeed = cross(buy(E18), { read: { ...READ, seedLiquidity: 0n } });
  assert.deepEqual([noSeed.known, noSeed.why], [false, 'the pool read has no seed liquidity']);
  assert.deepEqual(cross(buy(E18), { read: { ...READ, seedLiquidity: undefined }, guard: { known: true, bands: [] } }), CLEAR_CROSS, 'nothing counted: nothing to reach (Plan ruling 4)');
});

test('bandRoom is the closed-form room, grossed up for the LP fee and, on a buy, the hook\'s part', () => {
  assert.equal(bandRoom({ proposal: buy(1n), read: READ, poolInfo: hype, edge: 104800 }), BUY_ROOM);
  assert.equal(bandRoom({ proposal: sell(1n), read: READ, poolInfo: hype, edge: 105400 }), SELL_ROOM);
  const lpRead = { ...READ, lpFee: 3000 };
  const withLp = bandRoom({ proposal: buy(1n), read: lpRead, poolInfo: hype, edge: 104800 });
  assert.equal(withLp, 11217806672204501755n);
  assert.equal(postTradeTick({ proposal: buy(withLp), read: lpRead, poolInfo: hype }).tick, 104800);
  assert.equal(bandRoom({ proposal: buy(1n), read: READ, poolInfo: hype, edge: 105100 }), 0n, 'an edge behind the swap leaves no room');
});

test('fitToBands: clear keeps the proposal; reaching shrinks it to the room and re-quotes; inside, behind or under the minimum waits', async () => {
  const asked = [];
  const requote = async (amountInRaw) => {
    asked.push(amountInRaw);
    return { ...buy(amountInRaw), reason: 'd -2.00%; fit to own bands' };
  };
  const fit = (proposal, o = {}) => fitToBands({ proposal, read: READ, poolInfo: hype, guard: GUARD, settings, requote, minTradeQuote: '1', ...o });
  const small = buy(5n * E18);
  assert.equal((await fit(small)).proposal, small);
  const shrunk = await fit(buy(12n * E18));
  assert.deepEqual(asked, [BUY_ROOM]);
  assert.equal(shrunk.shrunk, true);
  assert.equal(shrunk.proposal.amountInRaw, BUY_ROOM);
  assert.ok(shrunk.proposal.reason.endsWith('; fit to own bands'));
  assert.equal(shrunk.cross.reaches, false, 'the fitted swap is checked forward');
  assert.equal((await fit(buy(12n * E18), { minTradeQuote: '12' })).wait, 'band_room');
  assert.equal((await fit(buy(E18), { read: at(104500) })).wait, 'band_room', 'inside');
  assert.equal((await fit(buy(E18), { read: at(105401) })).wait, 'band_room', 'behind');
  const unknown = await fit(small, { guard: { known: false, why: 'x', bands: [] } });
  assert.equal(unknown.proposal, small, 'unknown is left to band_in_range, which blocks it and says why');
});

test('a counted band that cannot be checked, or a read with no price, fails closed; no v4 maths runs on a zero seed or price', async () => {
  assert.deepEqual(cross(buy(E18), { guard: { known: true, bands: [ASK, { ...BID, status: 'unknown' }] } }), { known: false, why: 'own band #74 is unknown', count: 2 });
  assert.deepEqual(cross(buy(E18), { guard: { known: true, bands: [ASK, { id: 75, tickLower: undefined, tickUpper: 105800 }] } }), { known: false, why: 'own band #75 has no valid range', count: 2 });
  assert.deepEqual(cross(buy(E18), { guard: { known: true, bands: [ASK, { id: 76, tickLower: 105800, tickUpper: 105600 }] } }).why, 'own band #76 has no valid range');
  for (const read of [{ ...READ, sqrtPriceX96: 0n }, { ...READ, sqrtPriceX96: undefined }, { ...READ, tick: undefined }]) {
    assert.deepEqual(cross(buy(E18), { read }), { known: false, why: 'the pool read has no price', count: 2 });
  }
  assert.throws(() => postTradeTick({ proposal: buy(E18), read: { ...READ, seedLiquidity: 0n }, poolInfo: hype }), (err) => /no seed liquidity/.test(err.message) && !err.refused);
  assert.throws(() => postTradeTick({ proposal: buy(E18), read: { ...READ, sqrtPriceX96: 0n }, poolInfo: hype }), /no price/);
  assert.equal(bandRoom({ proposal: buy(1n), read: { ...READ, seedLiquidity: 0n }, poolInfo: hype, edge: 104800 }), 0n);
  assert.equal(bandRoom({ proposal: sell(1n), read: { ...READ, sqrtPriceX96: 0n }, poolInfo: hype, edge: 105400 }), 0n);
  assert.equal(bandRoom({ proposal: buy(1n), read: READ, poolInfo: hype, edge: 889000 }), 0n, 'an edge past v4\'s ticks (only one behind the swap can be) leaves no room');
  const notFit = await fitToBands({ proposal: buy(12n * E18), read: READ, poolInfo: hype, guard: GUARD, settings, minTradeQuote: '1', requote: async () => buy(12n * E18) });
  assert.deepEqual([notFit.wait, notFit.cross.reaches], ['band_room', true], 'a re-quote that does not fit waits');
});

test('a guard without a band list, settings without guard spacings, or a read without its LP fee fails closed', () => {
  for (const bands of [new Set([ASK, BID]), { 0: ASK, length: 1 }, undefined, null]) {
    assert.deepEqual(cross(buy(E18), { guard: { known: true, why: null, bands } }), { known: false, why: 'the guard has no band list', count: 0 });
  }
  for (const key of ['guardSpacings', 'behindGuardSpacings']) {
    for (const bad of [undefined, 0, -1, 1.5, '1', NaN]) {
      const c = cross(buy(E18), { settings: { ...settings, [key]: bad } });
      assert.deepEqual([c.known, c.why], [false, 'the band settings have no guard spacings'], `${key} ${String(bad)}`);
    }
  }
  assert.deepEqual([cross(buy(E18), { settings: undefined }).known, cross(buy(E18), { settings: undefined, guard: { known: true, bands: [] } }).known], [false, false]);
  for (const lpFee of [undefined, null, 1.5, '3000', -1, 1_000_000, NaN]) {
    assert.deepEqual(cross(buy(E18), { read: { ...READ, lpFee } }), { known: false, why: 'the pool read has no price', count: 2 }, `lpFee ${String(lpFee)}`);
    assert.throws(() => postTradeTick({ proposal: buy(E18), read: { ...READ, lpFee }, poolInfo: hype }), /no price/);
    assert.equal(bandRoom({ proposal: buy(1n), read: { ...READ, lpFee }, poolInfo: hype, edge: 104800 }), 0n);
  }
  assert.deepEqual(cross(buy(E18), { read: { ...READ, lpFee: undefined }, guard: { known: true, bands: [] } }), CLEAR_CROSS, 'nothing counted: nothing to reach');
});

test('crossedBands: overlapping a band\'s range is a cross; touching an edge is not (spec §A5.8)', () => {
  const bands = [ASK, BID];
  assert.deepEqual(crossedBands({ startSqrtX96: sqrtAtTick(105000), endSqrtX96: sqrtAtTick(104600), bands }), []);
  assert.deepEqual(crossedBands({ startSqrtX96: sqrtAtTick(105000), endSqrtX96: sqrtAtTick(104599), bands }), [71]);
  assert.deepEqual(crossedBands({ startSqrtX96: sqrtAtTick(104300), endSqrtX96: sqrtAtTick(105700), bands }), [71, 74], 'either direction, both bands');
  assert.deepEqual(crossedBands({ startSqrtX96: sqrtAtTick(105600), endSqrtX96: sqrtAtTick(105000), bands }), []);
  assert.deepEqual(crossedBands({ startSqrtX96: null, endSqrtX96: sqrtAtTick(105000), bands }), []);
});
