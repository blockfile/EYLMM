'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const book = require('./book');
const { sqrtAtTick } = require('../market/v4math');
const { newPortfolio, bandsOf, rollTrading, shiftTrading } = require('../exec/portfolio');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');

const E18 = 10n ** 18n;
const SEED = 205600513195795932137885n;
const pool = poolInfoFixture(); // HYPE as currency0
const s = (tick) => sqrtAtTick(tick);
const near = (a, b) => assert.ok(Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const BID = { id: 74, mode: 'paper', ladderId: 12, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000' };
const ASK = { id: 71, mode: 'paper', ladderId: 12, side: 'ask', index: 0, holds: 'currency1', tickLower: 104400, tickUpper: 104600, liquidity: '130283448870217649883609', amountRaw: (242072n * E18).toString() };
// A paper row: 100 HYPE and 1,000,000 tokens trading, 20 HYPE and 500,000 tokens idle in the book.
const row = () => ({
  ...newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: 1000000n * E18, day: '2026-12-03', avgCost: 0.00003 }),
  bands: { ...bandsOf({}), quoteRaw: (20n * E18).toString(), tokenRaw: (500000n * E18).toString() },
});
const minted = () => book.mintBand(row(), { band: BID, sqrtPriceX96: s(105004), poolInfo: pool });

test('holdings at a price: a bid holds the quote below its range, both inside it, the token above it', () => {
  assert.deepEqual(book.holdings(BID, s(105004), pool), { quoteRaw: 6666599999999999999n, tokenRaw: 0n });
  assert.deepEqual(book.holdings(BID, s(105700), pool), { quoteRaw: 3324967183993014854n, tokenRaw: 129434642268494672894445n });
  assert.deepEqual(book.holdings(BID, s(105800), pool), { quoteRaw: 0n, tokenRaw: 259518045862602220954572n });
  assert.equal(book.heldIsToken(ASK, pool), true);
  assert.equal(book.heldIsToken(BID, pool), false);
});

test('mintBand pays the band from idle and marks it at the landing price', () => {
  const b = bandsOf(minted());
  assert.equal(b.quoteRaw, (20n * E18 - 6666600000000000000n).toString());
  assert.deepEqual(b.marks['74'], { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' });
  assert.throws(() => book.mintBand({ ...row(), bands: bandsOf({}) }, { band: BID, sqrtPriceX96: s(105004), poolInfo: pool }), /idle/);
});

test('markBand books the conversion since the last mark as one band fill: cost basis only, never the trading balances', () => {
  const start = minted();
  const { portfolio: p, fill } = book.markBand(start, { band: BID, sqrtPriceX96: s(105700), poolInfo: pool, meta: { blockNumber: 9, blockTime: 1800, oursMoved: false, lpStage: 4 } });
  assert.deepEqual({ ...fill, price: null }, {
    mode: 'paper', bandId: 74, ladderId: 12, side: 'buy', tokenRaw: '129434642268494672894445', quoteRaw: '3341632816006985145', price: null,
    sqrtBefore: s(105004).toString(), sqrtAfter: s(105700).toString(), source: 'paper', blockNumber: 9, blockTime: 1800, oursMoved: false, lpStage: 4,
  });
  near(fill.price, 3.341632816006985145 / 129434.642268494672894445);
  const before = 1000000 + 500000; // trading + idle tokens; the bid held none
  near(p.avgCost, (0.00003 * before + 3.341632816006985145) / (before + 129434.642268494672894445));
  assert.equal(p.quoteRaw, start.quoteRaw);
  assert.equal(p.tokenRaw, start.tokenRaw);
  assert.equal(p.today.trades, 0);
  assert.equal(p.today.bandFills, 1);
  assert.equal(bandsOf(p).fills, 1);
  assert.equal(book.markBand(p, { band: BID, sqrtPriceX96: s(105700), poolInfo: pool }).fill, null, 'no move, no fill');
});

test('fills are path-independent: two steps end where one step does', () => {
  const start = minted();
  const via = book.markBand(book.markBand(start, { band: BID, sqrtPriceX96: s(105750), poolInfo: pool }).portfolio, { band: BID, sqrtPriceX96: s(105650), poolInfo: pool }).portfolio;
  const direct = book.markBand(start, { band: BID, sqrtPriceX96: s(105650), poolInfo: pool }).portfolio;
  const pick = (p) => { const b = bandsOf(p); return [b.marks['74'].quoteRaw, b.marks['74'].tokenRaw, b.fillNetQuoteRaw, b.fillNetTokenRaw]; };
  assert.deepEqual(pick(via), pick(direct));
});

test('a sell fill realizes quote − tokens × avgCost (spec §A8.3)', () => {
  const p = book.applyBandFill({ ...row(), avgCost: 0.00002 }, { side: 'sell', tokenRaw: (100000n * E18).toString(), quoteRaw: (3n * E18).toString() }, { totalTokensBeforeRaw: 1500000n * E18, poolInfo: pool });
  near(p.realizedQuote, 3 - 100000 * 0.00002);
  near(p.today.realizedQuote, 1);
  assert.equal(p.avgCost, 0.00002);
});

test('the fee share of a hand-worked swap (spec §A7.4): its part of the path × rate × L_band / (L_swap + L_band)', () => {
  const swap = (o) => ({ side: 'sell', quoteRaw: '1', tokenRaw: (1000000n * E18).toString(), sqrtPriceX96: s(105700).toString(), liquidity: SEED.toString(), lpFeePips: 3000, ours: false, ...o });
  const prev = { sqrtPriceX96: s(105500).toString() };
  assert.deepEqual(book.feeShare({ band: BID, swap: swap(), prev, seedLiquidity: SEED, poolInfo: pool }), { currency: 'token', feeRaw: 586707023146022033356n, displacedSeedRaw: 586707023146022033356n });
  assert.deepEqual(book.feeShare({ band: BID, swap: swap({ liquidity: (2n * SEED).toString() }), prev, seedLiquidity: SEED, poolInfo: pool }),
    { currency: 'token', feeRaw: 364451120877324596526n, displacedSeedRaw: 182225560438662298263n }, 'outside LPs take their part; the seed\'s displaced share is recorded');
  const buy = swap({ side: 'buy', quoteRaw: (10n * E18).toString(), tokenRaw: '1', sqrtPriceX96: s(105500).toString() });
  assert.deepEqual(book.feeShare({ band: BID, swap: buy, prev: { sqrtPriceX96: s(105700).toString() }, seedLiquidity: SEED, poolInfo: pool }), { currency: 'quote', feeRaw: 5837809555957735n, displacedSeedRaw: 5837809555957735n });
});

test('no fee before LpActive, from an ours swap, from a swap with missing fields, or off the band\'s range', () => {
  const swap = { side: 'sell', quoteRaw: '1', tokenRaw: (1000000n * E18).toString(), sqrtPriceX96: s(105700).toString(), liquidity: SEED.toString(), lpFeePips: 3000, ours: false };
  const prev = { sqrtPriceX96: s(105500).toString() };
  const share = (o, p = prev) => book.feeShare({ band: BID, swap: { ...swap, ...o }, prev: p, seedLiquidity: SEED, poolInfo: pool });
  assert.equal(share({ lpFeePips: 0 }), null);
  assert.equal(share({ ours: true }), null);
  assert.equal(share({ liquidity: null }), null);
  assert.equal(share({ lpFeePips: null }), null);
  assert.equal(share({}, null), null);
  assert.equal(share({ sqrtPriceX96: s(105550).toString() }), null, 'the path stops short of the band');
});

test('fees accrue on the mark, and a burn takes holdings and fees to idle: quote fees realized, token fees at zero cost', () => {
  let p = book.accrueFee(minted(), { bandId: 74, currency: 'quote', feeRaw: E18, displacedSeedRaw: E18 / 2n });
  p = book.accrueFee(p, { bandId: 74, currency: 'token', feeRaw: 1000n * E18, displacedSeedRaw: 0n });
  assert.equal(bandsOf(p).marks['74'].feesQuoteRaw, E18.toString());
  assert.equal(bandsOf(p).displacedSeedQuoteRaw, (E18 / 2n).toString());
  const { portfolio: out, collected } = book.burnBand(p, { band: BID, poolInfo: pool });
  const b = bandsOf(out);
  assert.deepEqual(collected, { quoteRaw: E18, tokenRaw: 1000n * E18 });
  assert.equal(b.marks['74'], undefined);
  assert.equal(b.quoteRaw, (20n * E18 - 6666600000000000000n + 6666599999999999999n + E18).toString());
  assert.equal(b.tokenRaw, (500000n * E18 + 1000n * E18).toString());
  assert.equal(b.feesQuoteRaw, E18.toString());
  near(out.realizedQuote, 1);
  near(out.avgCost, (0.00003 * 1500000) / 1501000);
});

test('moveCapital moves between the trading part and idle, counting each way; it never overdraws', () => {
  const p = book.moveCapital(row(), { direction: 'in', quoteRaw: 10n * E18, tokenRaw: 0n, at: new Date(0) });
  assert.equal(p.quoteRaw, (90n * E18).toString());
  assert.equal(bandsOf(p).quoteRaw, (30n * E18).toString());
  assert.equal(bandsOf(p).movedInQuoteRaw, (10n * E18).toString());
  const back = book.moveCapital(p, { direction: 'out', quoteRaw: 30n * E18, tokenRaw: 500000n * E18 });
  assert.equal(back.quoteRaw, (120n * E18).toString());
  assert.equal(bandsOf(back).tokenRaw, '0');
  assert.equal(bandsOf(back).movedOutTokenRaw, (500000n * E18).toString());
  assert.throws(() => book.moveCapital(row(), { direction: 'in', quoteRaw: 101n * E18, tokenRaw: 0n }), /trading part/);
  assert.throws(() => book.moveCapital(row(), { direction: 'out', quoteRaw: 21n * E18, tokenRaw: 0n }), /idle/);
});

test('a negative move is refused either way: it would overdraw the other side', () => {
  assert.throws(() => book.moveCapital(row(), { direction: 'in', quoteRaw: -30n * E18, tokenRaw: 0n }), /negative/);
  assert.throws(() => book.moveCapital(row(), { direction: 'out', quoteRaw: 0n, tokenRaw: -1n }), /negative/);
});

test('band gas is added to bands.gasWei and, with HYPE as the quote, taken from the trading quote (Plan ruling 6)', () => {
  const p = book.chargeBandGas(row(), { gasWei: 10n ** 15n, poolInfo: pool });
  assert.equal(bandsOf(p).gasWei, (10n ** 15n).toString());
  assert.equal(p.quoteRaw, (100n * E18 - 10n ** 15n).toString());
  assert.equal(bandsOf(p).quoteRaw, (20n * E18).toString(), 'never from idle');
  const erc = book.chargeBandGas(row(), { gasWei: 10n ** 15n, poolInfo: poolInfoFixture({ quoteIsNative: false }) });
  assert.equal(erc.quoteRaw, (100n * E18).toString());
});

test('the book\'s value: positions at the price, uncollected fees, idle; unreadable fees count 0 (Plan ruling 2)', () => {
  const p = book.accrueFee(minted(), { bandId: 74, currency: 'quote', feeRaw: E18, displacedSeedRaw: 0n });
  const v = book.bookValue({ bands: [BID], portfolio: p, sqrtPriceX96: s(105700), poolInfo: pool });
  assert.deepEqual(v.positions, { quoteRaw: 3324967183993014854n, tokenRaw: 129434642268494672894445n });
  assert.deepEqual(v.uncollected, { quoteRaw: E18, tokenRaw: 0n });
  assert.deepEqual(v.idle, { quoteRaw: 20n * E18 - 6666600000000000000n, tokenRaw: 500000n * E18 });
  assert.equal(v.quoteRaw, v.idle.quoteRaw + v.positions.quoteRaw + E18);
  assert.equal(v.tokenRaw, 500000n * E18 + 129434642268494672894445n);
  const zero = book.bookValue({ bands: [BID], portfolio: p, sqrtPriceX96: s(105700), poolInfo: pool, zeroFees: new Set([74]) });
  assert.deepEqual(zero.uncollected, { quoteRaw: 0n, tokenRaw: 0n });
  assert.deepEqual(zero.positions, v.positions, 'principal is always computed from liquidity and the price');
  assert.equal(book.totalTokensOf(p), 1000000n * E18 + 500000n * E18);
});

test('recordBooked keeps the last 50 posts booked, with their outcome', () => {
  let p = row();
  for (let id = 1; id <= 55; id += 1) p = book.recordBooked(p, { id, status: 'landed', revert: null });
  assert.equal(bandsOf(p).booked.length, 50);
  assert.deepEqual(book.bookedOf(p, 55), { id: 55, status: 'landed', revert: null });
  assert.equal(book.bookedOf(p, 3), null);
});

test('paper band gas never reaches the trading measure: the quote actually charged is scaled out of the baselines at the next valuation (review I2)', () => {
  const r = { ...row(), trading: { day: '2026-12-03', dayStartCapitalQuote: 125, peakCapitalQuote: 130 } };
  const gas = E18 / 10n;
  const charged = book.chargeBandGas(r, { gasWei: gas, poolInfo: pool });
  assert.equal(bandsOf(charged).tradingGasPendingQuote, 0.1);
  assert.deepEqual(charged.trading, r.trading, 'the measure is not known here: the valuation scales them');
  // The measure: the trading quote plus its 1,000,000 tokens' own liquidation, say 20.
  const before = 100 + 20;
  const after = 99.9 + 20;
  const rolled = rollTrading(charged, { day: '2026-12-03', measureQuote: after, hasBook: true });
  near(rolled.trading.dayStartCapitalQuote, (125 * after) / before);
  near(rolled.trading.peakCapitalQuote, (130 * after) / before);
  near((after - rolled.trading.dayStartCapitalQuote) / rolled.trading.dayStartCapitalQuote, (before - 125) / 125);
  assert.equal(bandsOf(rolled).tradingGasPendingQuote, 0, 'scaled out once');
  assert.deepEqual(rollTrading(rolled, { day: '2026-12-03', measureQuote: after, hasBook: true }).trading, rolled.trading);
  assert.equal(rollTrading(charged, { day: '2026-12-03', measureQuote: NaN, hasBook: true }), charged, 'no measure: kept for the next valuation');
  const fresh = rollTrading({ ...charged, trading: undefined }, { day: '2026-12-03', measureQuote: after, hasBook: true });
  assert.deepEqual([fresh.trading.dayStartCapitalQuote, bandsOf(fresh).tradingGasPendingQuote], [after, 0], 'baselines started at the measure already exclude it');
  assert.equal(bandsOf(rollTrading(charged, { day: '2026-12-03', measureQuote: after, hasBook: false })).tradingGasPendingQuote, 0, 'no book: the total\'s baselines rule');
  const poor = book.chargeBandGas({ ...r, quoteRaw: (E18 / 20n).toString() }, { gasWei: gas, poolInfo: pool });
  assert.deepEqual([poor.quoteRaw, bandsOf(poor).tradingGasPendingQuote], ['0', 0.05], 'only what the floor let it take');
  assert.equal(bandsOf(book.chargeBandGas(r, { gasWei: gas, poolInfo: poolInfoFixture({ quoteIsNative: false }) })).tradingGasPendingQuote, 0);
});

test('token fees join the inventory at zero cost when they accrue: no drift in the cost basis across accrue, a buy fill and the burn (review M1)', () => {
  const accrued = book.accrueFee(minted(), { bandId: 74, currency: 'token', feeRaw: 1000n * E18, displacedSeedRaw: 0n });
  near(accrued.avgCost, (0.00003 * 1500000) / 1501000);
  const { portfolio: filled } = book.markBand(accrued, { band: BID, sqrtPriceX96: s(105700), poolInfo: pool });
  const cost = 0.00003 * 1500000 + 3.341632816006985145; // the fee tokens cost nothing
  near(filled.avgCost, cost / (1501000 + 129434.642268494672894445));
  const { portfolio: burned } = book.burnBand(filled, { band: BID, poolInfo: pool });
  assert.equal(burned.avgCost, filled.avgCost, 'collecting them changes no cost basis');
  near((burned.avgCost * Number(book.totalTokensOf(burned))) / 1e18, cost);
  assert.equal(burned.realizedQuote, 0);
  assert.equal(book.accrueFee(minted(), { bandId: 74, currency: 'quote', feeRaw: E18, displacedSeedRaw: 0n }).avgCost, 0.00003, 'a quote fee leaves the cost basis');
});

test('bookValue counts a band\'s principal only where the ledger marks it: an unmarked band\'s capital is still idle (review M2)', () => {
  const v = book.bookValue({ bands: [BID], portfolio: row(), sqrtPriceX96: s(105004), poolInfo: pool });
  assert.deepEqual(v.positions, { quoteRaw: 0n, tokenRaw: 0n });
  assert.equal(v.quoteRaw, 20n * E18);
  assert.deepEqual(v.perBand, []);
});

test('mintBand refuses a band the price has reached: it would hold both currencies (review M3)', () => {
  assert.throws(() => book.mintBand(row(), { band: BID, sqrtPriceX96: s(105700), poolInfo: pool }), /reached/);
  assert.throws(() => book.mintBand(row(), { band: ASK, sqrtPriceX96: s(104500), poolInfo: pool }), /reached/);
  assert.doesNotThrow(() => book.mintBand(row(), { band: BID, sqrtPriceX96: s(105600), poolInfo: pool }), 'its edge is not reached');
  assert.doesNotThrow(() => book.mintBand(row(), { band: ASK, sqrtPriceX96: s(104600), poolInfo: pool }));
});

test('a move while band gas is pending scales the gas and the move in one exact step: the day % is exact (re-review)', () => {
  const day = '2026-12-03';
  const start = { ...newPortfolio({ startQuoteRaw: 80n * E18, day }), trading: { day, dayStartCapitalQuote: 86, peakCapitalQuote: 90 }, bands: { ...bandsOf({}) } };
  const exact = 80 / 86 - 1; // the all-quote trading part's day return, before the gas and the move
  const charged = book.chargeBandGas(start, { gasWei: E18 / 10n, poolInfo: pool });
  const moved = book.moveCapital(charged, { direction: 'in', quoteRaw: 30n * E18, tokenRaw: 0n });
  const shifted = shiftTrading(moved, { before: 79.9, after: 49.9 }); // the measures around the move, as bookMove values them
  assert.equal(bandsOf(shifted).tradingGasPendingQuote, 0, 'the pending gas is scaled out with the move');
  near(shifted.trading.dayStartCapitalQuote, (86 * 49.9) / 80);
  near(shifted.trading.peakCapitalQuote, (90 * 49.9) / 80);
  const valued = rollTrading(shifted, { day, measureQuote: 49.9, hasBook: true });
  near(49.9 / valued.trading.dayStartCapitalQuote - 1, exact);
  near(49.9 / valued.trading.peakCapitalQuote - 1, 80 / 90 - 1);
});
