'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const paper = require('./paper');
const { sqrtAtTick, MIN_SQRT_PRICE, MAX_SQRT_PRICE } = require('../market/v4math');
const { newPortfolio, bandsOf } = require('../exec/portfolio');
const { mintBand, holdings } = require('./book');
const { planLadder } = require('./ladder');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig } = require('../../test/helpers/liveWorld');

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const pool = poolInfoFixture();
const settings = liveConfig({ BANDS_MAX_PCT: '40' }).bands;
const s = (tick) => sqrtAtTick(tick);
const BID = { id: 74, mode: 'paper', ladderId: 12, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000' };
const ASK = { id: 71, mode: 'paper', ladderId: 12, side: 'ask', index: 0, holds: 'currency1', tickLower: 104400, tickUpper: 104600, liquidity: '130283448870217649883609', amountRaw: (242072n * E18).toString() };
const row = (idleQuote = 20n * E18, idleToken = 0n) => ({
  ...newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: 0n, day: '2026-12-03', avgCost: 0.00003 }),
  bands: { ...bandsOf({}), quoteRaw: idleQuote.toString(), tokenRaw: idleToken.toString() },
});
const POST = { id: 5, purpose: 'place', bandsIn: [74], bandsOut: [] };

test('the paper gas model is refit to facts §3.9 (spec §A7.2)', () => {
  const k = (x) => Number(x / 1000n);
  assert.equal(k(paper.paperPostGas({ mints: 1, askMints: 0, burns: 0 })), 260);
  assert.equal(k(paper.paperPostGas({ mints: 3, askMints: 0, burns: 0 })), 520);
  assert.equal(k(paper.paperPostGas({ mints: 1, askMints: 1, burns: 0 })), 350);
  assert.equal(k(paper.paperPostGas({ mints: 1, askMints: 0, burns: 1 })), 350);
  assert.equal(k(paper.paperPostGas({ mints: 0, askMints: 0, burns: 1 })), 220);
});

test('a mint reverts once the landing price has entered or passed its band; an edge is not entered (facts §3.8)', () => {
  assert.deepEqual(paper.revertedMints([BID, ASK], s(105004)), []);
  assert.deepEqual(paper.revertedMints([BID], s(105600)), []);
  assert.deepEqual(paper.revertedMints([BID], s(105600) + 1n), [74]);
  assert.deepEqual(paper.revertedMints([ASK], s(104600)), []);
  assert.deepEqual(paper.revertedMints([ASK], s(104599)), [71]);
  assert.deepEqual(paper.revertedMints([BID, ASK], s(104000)), [71]);
});

test('paperPost makes the post and its pending bands; it lands BAND_PAPER_LATENCY_SEC after the decision', () => {
  const plan = planLadder({ tick: 105004, poolInfo: pool, openingTick: 169800, settings: { ...settings, count: 1 }, sides: { asks: false, bids: true }, budget: { askTokenRaw: 0n, bidQuoteRaw: 6666600000000000000n, rho: 1, minQuote: 1 } });
  const at = new Date(1_800_000_000_000);
  const { post, bands } = paper.paperPost({
    postId: 5, purpose: 'place', ladderId: 12, planned: plan.bands, burnIds: [], bandIds: [74], reason: 'no_bands',
    decidedAt: at, decidedSec: 1_800_000_000, decidedSqrtPriceX96: s(105004), settings, budget: { capitalQuote: 100, bandsMaxPct: 40, placedQuote: 6.6666 }, prevLadder: null,
  });
  assert.equal(post.landsAt, 1_800_000_003);
  assert.deepEqual([post.status, post.mode, post.bandsIn, post.bandsOut, post.decidedSqrtPriceX96], ['pending', 'paper', [74], [], s(105004).toString()]);
  assert.deepEqual(bands.map((b) => [b.id, b.status, b.side, b.tickLower, b.tickUpper, b.liquidity, b.amountRaw, b.mintPostId]),
    [[74, 'pending_mint', 'bid', 105600, 105800, '131539408499387493098646', '6666600000000000000', 5]]);
});

test('landingPrice: the last recorded swap at or before the landing time, else the decision\'s price, else the read\'s', () => {
  const post = { decidedSqrtPriceX96: s(105004).toString() };
  assert.equal(paper.landingPrice({ lastSwap: { sqrtPriceX96: s(105100).toString() }, post, read: { sqrtPriceX96: s(1) } }).sqrtPriceX96, s(105100));
  assert.equal(paper.landingPrice({ lastSwap: null, post, read: { sqrtPriceX96: s(1) } }).from, 'decision');
  assert.equal(paper.landingPrice({ lastSwap: null, post: { decidedSqrtPriceX96: null }, read: { sqrtPriceX96: s(1) } }).from, 'read');
});

test('a landed place: idle pays the mint, the band is marked, gas is charged, the post is booked', () => {
  const out = paper.landPaperPost(row(), { post: POST, minting: [BID], burning: [], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.equal(out.status, 'landed');
  assert.equal(out.gasWei, 260000n * GWEI);
  const b = bandsOf(out.portfolio);
  assert.equal(b.quoteRaw, (20n * E18 - 6666600000000000000n).toString());
  assert.ok(b.marks['74']);
  assert.equal(b.gasWei, (260000n * GWEI).toString());
  assert.equal(out.portfolio.quoteRaw, (100n * E18 - 260000n * GWEI).toString(), 'HYPE gas from the trading quote');
  assert.deepEqual(b.booked, [{ id: 5, status: 'landed', revert: null }]);
});

test('a mint the price reached reverts MaximumAmountExceeded: the old book stays, gas is still charged', () => {
  const out = paper.landPaperPost(row(), { post: POST, minting: [BID], burning: [], landing: { sqrtPriceX96: s(105700) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.deepEqual([out.status, out.revert, out.reached], ['reverted', 'MaximumAmountExceeded', [74]]);
  const b = bandsOf(out.portfolio);
  assert.equal(b.quoteRaw, (20n * E18).toString());
  assert.deepEqual(b.marks, {});
  assert.equal(b.revertedPosts, 1);
  assert.equal(b.gasWei, (260000n * GWEI).toString());
  assert.deepEqual(b.booked, [{ id: 5, status: 'reverted', revert: 'MaximumAmountExceeded' }]);
});

test('a re-centre burns first (its conversion booked as a fill at the landing price) and then mints from the proceeds', () => {
  const live = mintBand(row(6666600000000000000n), { band: BID, sqrtPriceX96: s(105004), poolInfo: pool });
  const NEXT = { ...BID, id: 75, tickLower: 105800, tickUpper: 106000, liquidity: '1', amountRaw: '6000000000000000000' };
  const post = { id: 6, purpose: 'recentre', bandsIn: [75], bandsOut: [74] };
  const out = paper.landPaperPost(live, { post, minting: [NEXT], burning: [BID], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas: GWEI, poolInfo: pool, meta: { blockNumber: 3 } });
  assert.equal(out.status, 'landed');
  assert.deepEqual(out.fills, [], 'the price did not move: no conversion');
  assert.equal(out.gasWei, 350000n * GWEI);
  const b = bandsOf(out.portfolio);
  assert.equal(b.marks['74'], undefined);
  assert.ok(b.marks['75']);
  assert.equal(b.quoteRaw, (6666599999999999999n - 6000000000000000000n).toString());
  const entered = paper.landPaperPost(live, { post, minting: [NEXT], burning: [BID], landing: { sqrtPriceX96: s(105900) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.equal(entered.status, 'reverted', 'the price has entered the new band: the whole post reverts');
});

test('a re-centre whose burns and idle cannot pay its mints reverts shortfall (Plan ruling 7)', () => {
  const out = paper.landPaperPost(row(0n), { post: POST, minting: [BID], burning: [], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.deepEqual([out.status, out.revert], ['reverted', 'shortfall']);
  assert.equal(bandsOf(out.portfolio).quoteRaw, '0');
});

test('swapFees: one recorded swap\'s fee to every band it passed (spec §A7.4)', () => {
  const swap = { side: 'sell', quoteRaw: '1', tokenRaw: (1000000n * E18).toString(), sqrtPriceX96: s(105700).toString(), liquidity: '205600513195795932137885', lpFeePips: 3000, ours: false };
  const fees = paper.swapFees({ swap, prev: { sqrtPriceX96: s(105500).toString() }, bands: [BID, ASK], seedLiquidity: 205600513195795932137885n, poolInfo: pool });
  assert.deepEqual(fees, [{ bandId: 74, currency: 'token', feeRaw: 586707023146022033356n, displacedSeedRaw: 586707023146022033356n }]);
});

// Beyond the brief's tests: the burn's booking, an ask mint, the reverted re-centre's old book, and
// the refusals that keep a post from being booked wrong or never landing.

test('a landed removal books the burned band\'s conversion as a fill (with the landing\'s meta) and takes its holdings to idle', () => {
  const live = mintBand(row(6666600000000000000n), { band: BID, sqrtPriceX96: s(105004), poolInfo: pool });
  const post = { id: 7, purpose: 'remove', bandsIn: [], bandsOut: [74] };
  const out = paper.landPaperPost(live, { post, minting: [], burning: [BID], landing: { sqrtPriceX96: s(105700) }, baseFeePerGas: GWEI, poolInfo: pool, meta: { blockNumber: 3, blockTime: 1004 } });
  assert.equal(out.status, 'landed');
  assert.equal(out.gasWei, 220000n * GWEI, 'a burn-only post');
  assert.equal(out.fills.length, 1);
  const [f] = out.fills;
  assert.deepEqual([f.bandId, f.side, f.source, f.blockNumber, f.blockTime, f.sqrtAfter], [74, 'buy', 'paper', 3, 1004, s(105700).toString()]);
  const held = holdings(BID, s(105700), pool);
  assert.ok(held.tokenRaw > 0n && held.quoteRaw > 0n, 'the price is inside the band');
  const b = bandsOf(out.portfolio);
  assert.deepEqual(b.marks, {});
  assert.equal(b.quoteRaw, held.quoteRaw.toString());
  assert.equal(b.tokenRaw, held.tokenRaw.toString());
  assert.equal(b.fills, 1);
  assert.deepEqual(b.booked, [{ id: 7, status: 'landed', revert: null }]);
});

test('an ask mint is paid in tokens from idle and charged the ask MINT\'s gas, from the trading quote', () => {
  const out = paper.landPaperPost(row(0n, 300000n * E18), { post: { id: 8, purpose: 'place', bandsIn: [71], bandsOut: [] }, minting: [ASK], burning: [], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.equal(out.status, 'landed');
  assert.equal(out.gasWei, 350000n * GWEI);
  const b = bandsOf(out.portfolio);
  assert.equal(b.tokenRaw, ((300000n - 242072n) * E18).toString());
  assert.equal(b.quoteRaw, '0', 'gas never comes from idle');
  assert.equal(out.portfolio.quoteRaw, (100n * E18 - 350000n * GWEI).toString());
  const short = paper.landPaperPost(row(100n * E18, 242071n * E18), { post: { id: 9, purpose: 'place', bandsIn: [71], bandsOut: [] }, minting: [ASK], burning: [], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.deepEqual([short.status, short.revert], ['reverted', 'shortfall'], 'idle quote cannot pay an ask');
  assert.equal(bandsOf(short.portfolio).tokenRaw, (242071n * E18).toString());
});

test('a reverted re-centre keeps the old band\'s mark and idle as they were, and charges the full model', () => {
  const live = mintBand(row(6666600000000000000n), { band: BID, sqrtPriceX96: s(105004), poolInfo: pool });
  const NEXT = { ...BID, id: 75, tickLower: 105800, tickUpper: 106000, liquidity: '1', amountRaw: '6000000000000000000' };
  const post = { id: 6, purpose: 'recentre', bandsIn: [75], bandsOut: [74] };
  for (const [landing, revert] of [[s(105900), 'MaximumAmountExceeded'], [s(105004), 'shortfall']]) {
    const minting = revert === 'shortfall' ? [{ ...NEXT, amountRaw: (7n * E18).toString() }] : [NEXT];
    const out = paper.landPaperPost(live, { post, minting, burning: [BID], landing: { sqrtPriceX96: landing }, baseFeePerGas: GWEI, poolInfo: pool });
    assert.deepEqual([out.status, out.revert, out.fills], ['reverted', revert, []]);
    const b = bandsOf(out.portfolio);
    assert.deepEqual(b.marks, bandsOf(live).marks, `${revert}: the old band stays as booked`);
    assert.equal(b.quoteRaw, bandsOf(live).quoteRaw);
    assert.equal(b.gasWei, (350000n * GWEI).toString());
    assert.equal(b.revertedPosts, 1);
  }
});

test('a landing without a usable base fee is refused, never charged as 0 (Plan ruling 8: the caller defers it)', () => {
  for (const baseFeePerGas of [null, undefined, 0n, -1n, 5, '1000000000']) {
    assert.throws(() => paper.landPaperPost(row(), { post: POST, minting: [BID], burning: [], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas, poolInfo: pool }), /base fee/);
  }
});

test('paperPost refuses bands without ids and a post that could never land', () => {
  const planned = [{ side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, liquidity: 1n, holds: 'currency0', amountRaw: 1n, amount0Max: 1n, amount1Max: 0n }];
  const args = { postId: 5, purpose: 'place', ladderId: 12, planned, burnIds: [], bandIds: [74], reason: 'no_bands', decidedAt: new Date(0), decidedSec: 1000, decidedSqrtPriceX96: null, settings };
  assert.equal(paper.paperPost(args).post.landsAt, 1003);
  assert.throws(() => paper.paperPost({ ...args, bandIds: [] }), /ids/);
  assert.throws(() => paper.paperPost({ ...args, bandIds: [74, 75] }), /ids/);
  assert.throws(() => paper.paperPost({ ...args, decidedSec: undefined }), /land/);
  assert.throws(() => paper.paperPost({ ...args, settings: { ...settings, paperLatencySec: undefined } }), /land/);
});

test('paperPost refuses a null or non-number decision time or latency: null + 3 would land the post at once', () => {
  const planned = [{ side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, liquidity: 1n, holds: 'currency0', amountRaw: 1n, amount0Max: 1n, amount1Max: 0n }];
  const args = { postId: 5, purpose: 'place', ladderId: 12, planned, burnIds: [], bandIds: [74], reason: 'no_bands', decidedAt: new Date(0), decidedSec: 1000, decidedSqrtPriceX96: null, settings };
  for (const decidedSec of [null, '1000', NaN, Infinity]) assert.throws(() => paper.paperPost({ ...args, decidedSec }), /land/, `decidedSec ${decidedSec}`);
  for (const paperLatencySec of [null, '3', NaN]) assert.throws(() => paper.paperPost({ ...args, settings: { ...settings, paperLatencySec } }), /land/, `latency ${paperLatencySec}`);
  assert.equal(paper.paperPost({ ...args, settings: { ...settings, paperLatencySec: 0 } }).post.landsAt, 1000, 'a zero latency is a number');
});

test('landingPrice: a recorded swap whose price is unusable never falls back to the older decision price: the read\'s, else a throw', () => {
  const post = { decidedSqrtPriceX96: s(105004).toString() };
  for (const sqrtPriceX96 of ['0', 'x', undefined, MAX_SQRT_PRICE.toString()]) {
    const out = paper.landingPrice({ lastSwap: { sqrtPriceX96 }, post, read: { sqrtPriceX96: s(105700) } });
    assert.deepEqual([out.from, out.sqrtPriceX96], ['read', s(105700)], `swap price ${sqrtPriceX96}`);
    assert.throws(() => paper.landingPrice({ lastSwap: { sqrtPriceX96 }, post, read: { sqrtPriceX96: null } }), /no usable price/, `swap price ${sqrtPriceX96}, no read price`);
    assert.throws(() => paper.landingPrice({ lastSwap: { sqrtPriceX96 }, post, read: null }), /no usable price/);
  }
  assert.equal(paper.landingPrice({ lastSwap: null, post, read: { sqrtPriceX96: null } }).from, 'decision', 'no swap at all: the decision\'s price');
});

test('landingPrice passes over a price outside v4\'s range, and refuses when none is usable', () => {
  const post = { decidedSqrtPriceX96: s(105004).toString() };
  assert.equal(paper.landingPrice({ lastSwap: { sqrtPriceX96: '0' }, post, read: { sqrtPriceX96: s(1) } }).from, 'read');
  assert.equal(paper.landingPrice({ lastSwap: { sqrtPriceX96: 'x' }, post, read: { sqrtPriceX96: s(1) } }).from, 'read');
  assert.equal(paper.landingPrice({ lastSwap: {}, post: { decidedSqrtPriceX96: '0' }, read: { sqrtPriceX96: s(1) } }).from, 'read');
  assert.equal(paper.landingPrice({ lastSwap: null, post: { decidedSqrtPriceX96: MAX_SQRT_PRICE.toString() }, read: { sqrtPriceX96: s(1) } }).from, 'read');
  assert.throws(() => paper.landingPrice({ lastSwap: null, post: { decidedSqrtPriceX96: null }, read: { sqrtPriceX96: null } }), /no usable price/);
  assert.throws(() => paper.landingPrice({ lastSwap: null, post: { decidedSqrtPriceX96: null }, read: null }), /no usable price/);
});

const SEED = 205600513195795932137885n;
const READ = { sqrtPriceX96: s(105004), seedLiquidity: SEED, lpFee: 0 };
const BUY = { action: 'buy', amountInRaw: (5n * E18).toString(), feePips: 10000 };

test('fillPath: the read\'s price, moved by the fill\'s input through the seed\'s liquidity (spec §A5.8)', () => {
  assert.deepEqual(paper.fillPath({ read: READ, proposal: BUY, poolInfo: pool }), { startSqrtPriceX96: s(105004).toString(), endSqrtPriceX96: '15028325566912989927209486491620' });
  for (const seedLiquidity of [0n, undefined, 5]) {
    assert.deepEqual(paper.fillPath({ read: { ...READ, seedLiquidity }, proposal: BUY, poolInfo: pool }), { startSqrtPriceX96: s(105004).toString(), endSqrtPriceX96: null, why: 'the read has no seed liquidity' }, `seed ${seedLiquidity}: no end`);
  }
  for (const sqrtPriceX96 of [undefined, 0n, MAX_SQRT_PRICE]) {
    assert.throws(() => paper.fillPath({ read: { ...READ, sqrtPriceX96 }, proposal: BUY, poolInfo: pool }), /price/);
  }
  assert.throws(() => paper.fillPath({ read: { ...READ, lpFee: undefined }, proposal: BUY, poolInfo: pool }), /no price/, 'a price without its LP fee is no price');
});

test('fillPath: a move the seed cannot hold runs to v4\'s limit in the swap\'s direction, erring toward alerting', () => {
  const thin = { ...READ, seedLiquidity: 1n };
  const big = (action) => ({ action, amountInRaw: (10n ** 24n).toString(), feePips: 10000 });
  assert.equal(paper.fillPath({ read: thin, proposal: big('buy'), poolInfo: pool }).endSqrtPriceX96, MIN_SQRT_PRICE.toString(), 'a buy moves this pool\'s price down');
  assert.equal(paper.fillPath({ read: thin, proposal: big('sell'), poolInfo: pool }).endSqrtPriceX96, (MAX_SQRT_PRICE - 1n).toString());
  assert.equal(paper.fillPath({ read: thin, proposal: BUY, poolInfo: pool }).startSqrtPriceX96, s(105004).toString());
});

test('fillPath: with the token as currency0, a buy runs up to v4\'s upper limit and a sale down to its lower one', () => {
  const tokenFirst = poolInfoFixture({ quoteIsCurrency0: false, quoteIsNative: false });
  const thin = { ...READ, seedLiquidity: 1n };
  const big = (action) => ({ action, amountInRaw: (10n ** 24n).toString(), feePips: 10000 });
  assert.equal(paper.fillPath({ read: thin, proposal: big('buy'), poolInfo: tokenFirst }).endSqrtPriceX96, (MAX_SQRT_PRICE - 1n).toString(), 'the quote (currency1) in moves the price up');
  assert.equal(paper.fillPath({ read: thin, proposal: big('sell'), poolInfo: tokenFirst }).endSqrtPriceX96, MIN_SQRT_PRICE.toString());
  const moved = BigInt(paper.fillPath({ read: READ, proposal: BUY, poolInfo: tokenFirst }).endSqrtPriceX96);
  assert.ok(moved > s(105004), 'an ordinary buy moves it up too');
});
