'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { newPortfolio, applyFill, valuation, rollDay, utcDay } = require('./portfolio');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');

const E18 = 10n ** 18n;
const poolInfo = poolInfoFixture();
const erc20 = poolInfoFixture({ quote: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327', quoteIsNative: false, quoteSymbol: 'MONTRA' });
const start = () => newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: 0n, day: '2026-12-01' });
const fill = (o) => ({ status: 'filled', side: 'buy', quoteRaw: '0', tokenRaw: '0', feeRaw: '0', gasWei: '0', ...o });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test('newPortfolio starts from the paper balances with an empty book', () => {
  assert.deepEqual(start(), {
    quoteRaw: '100000000000000000000', tokenRaw: '0', avgCost: 0, realizedQuote: 0, feesQuote: 0, gasWei: '0',
    selfRebateQuote: 0, fundingQuote: 0, peakCapitalQuote: 0, dayStartCapitalQuote: 0, day: '2026-12-01', updatedAt: null,
    today: { realizedQuote: 0, feesQuote: 0, gasWei: '0', trades: 0 },
  });
});

test('a buy moves quote to token, sets the average cost, and books fee and gas (native gas comes out of the quote)', () => {
  const p = applyFill(start(), fill({ quoteRaw: (10n * E18).toString(), tokenRaw: (10000n * E18).toString(), feeRaw: (E18 / 10n).toString(), gasWei: '200000000000000' }), { poolInfo });
  assert.equal(p.quoteRaw, (100n * E18 - 10n * E18 - 200000000000000n).toString());
  assert.equal(p.tokenRaw, (10000n * E18).toString());
  close(p.avgCost, 0.001);
  close(p.feesQuote, 0.1);
  assert.equal(p.gasWei, '200000000000000');
  assert.equal(p.today.trades, 1);
  assert.equal(p.today.gasWei, '200000000000000');
});

test('the average cost spans two buys, and a sell realizes against it', () => {
  let p = applyFill(start(), fill({ quoteRaw: (10n * E18).toString(), tokenRaw: (10000n * E18).toString() }), { poolInfo });
  p = applyFill(p, fill({ quoteRaw: (10n * E18).toString(), tokenRaw: (5000n * E18).toString() }), { poolInfo });
  close(p.avgCost, 20 / 15000);
  p = applyFill(p, fill({ side: 'sell', tokenRaw: (7500n * E18).toString(), quoteRaw: (15n * E18).toString() }), { poolInfo });
  close(p.realizedQuote, 5);
  close(p.today.realizedQuote, 5);
  close(p.avgCost, 20 / 15000);
  assert.equal(p.tokenRaw, (7500n * E18).toString());
  assert.equal(p.quoteRaw, (95n * E18).toString());
});

test('a reverted trade adds only gas', () => {
  const before = applyFill(start(), fill({ quoteRaw: (10n * E18).toString(), tokenRaw: (10000n * E18).toString() }), { poolInfo });
  const after = applyFill(before, { status: 'reverted', side: 'sell', quoteRaw: '0', tokenRaw: '0', feeRaw: '0', gasWei: '60000000000000' }, { poolInfo });
  assert.equal(after.quoteRaw, (BigInt(before.quoteRaw) - 60000000000000n).toString());
  assert.equal(after.tokenRaw, before.tokenRaw);
  assert.equal(after.avgCost, before.avgCost);
  assert.equal(after.realizedQuote, before.realizedQuote);
  assert.equal(after.feesQuote, before.feesQuote);
  assert.equal(after.gasWei, '60000000000000');
  assert.equal(after.today.trades, 2);
});

test('with an ERC-20 quote, gas is counted but never taken from the quote', () => {
  const p = applyFill(start(), fill({ quoteRaw: (10n * E18).toString(), tokenRaw: (10000n * E18).toString(), gasWei: '200000000000000' }), { poolInfo: erc20 });
  assert.equal(p.quoteRaw, (90n * E18).toString());
  assert.equal(p.gasWei, '200000000000000');
});

test('a pending trade changes nothing until it settles, and applyFill never mutates its input', () => {
  const p = start();
  const copy = structuredClone(p);
  assert.deepEqual(applyFill(p, fill({ status: 'pending', quoteRaw: '5' }), { poolInfo }), copy);
  applyFill(p, fill({ quoteRaw: (10n * E18).toString(), tokenRaw: '1' }), { poolInfo });
  assert.deepEqual(p, copy);
});

test('valuation is at liquidation value, never at mid', () => {
  const p = { ...start(), quoteRaw: (50n * E18).toString(), tokenRaw: (10000n * E18).toString(), avgCost: 0.004 };
  const v = valuation(p, { liquidationQuoteRaw: 50n * E18, poolInfo });
  close(v.capitalQuote, 100);
  close(v.tokenValueShare, 0.5);
  close(v.unrealizedQuote, 10);
  assert.equal(valuation({ ...start(), quoteRaw: '0' }, { liquidationQuoteRaw: 0n, poolInfo }).tokenValueShare, 0);
});

test('rollDay raises the peak and sets the day-start capital on the first call of a day', () => {
  const a = rollDay(start(), { day: '2026-12-01', capitalQuote: 100 });
  assert.equal(a.closedDay, null);
  assert.equal(a.portfolio.dayStartCapitalQuote, 100);
  assert.equal(a.portfolio.peakCapitalQuote, 100);
  const b = rollDay(a.portfolio, { day: '2026-12-01', capitalQuote: 90 });
  assert.equal(b.portfolio.peakCapitalQuote, 100);
  assert.equal(b.portfolio.dayStartCapitalQuote, 100);
});

test('a new UTC day closes the old one with its own figures and starts clean', () => {
  const p = { ...start(), dayStartCapitalQuote: 100, peakCapitalQuote: 100, today: { realizedQuote: 5, feesQuote: 0.2, gasWei: '1000', trades: 3 } };
  const { portfolio, closedDay } = rollDay(p, { day: '2026-12-02', capitalQuote: 104 });
  assert.deepEqual(closedDay, { day: '2026-12-01', startCapitalQuote: 100, endCapitalQuote: 104, realizedQuote: 5, feesQuote: 0.2, gasWei: '1000', trades: 3 });
  assert.equal(portfolio.day, '2026-12-02');
  assert.equal(portfolio.dayStartCapitalQuote, 104);
  assert.equal(portfolio.peakCapitalQuote, 104);
  assert.deepEqual(portfolio.today, { realizedQuote: 0, feesQuote: 0, gasWei: '0', trades: 0 });
});

test('utcDay is the UTC calendar day', () => {
  assert.equal(utcDay(Date.UTC(2026, 11, 1, 23, 59, 59, 999)), '2026-12-01');
  assert.equal(utcDay(Date.UTC(2026, 11, 2)), '2026-12-02');
});

test('a sell of more tokens than are held sells only the held tokens: the balance never goes negative', () => {
  let p = applyFill(start(), fill({ quoteRaw: (10n * E18).toString(), tokenRaw: (100n * E18).toString() }), { poolInfo });
  close(p.avgCost, 0.1);
  p = applyFill(p, fill({ side: 'sell', tokenRaw: (150n * E18).toString(), quoteRaw: (30n * E18).toString() }), { poolInfo });
  assert.equal(p.tokenRaw, '0');
  assert.equal(p.quoteRaw, (120n * E18).toString(), 'the quote received still adds in full');
  // 100 of the 150 tokens were held: they fetched 30 * 100 / 150 = 20 against a cost of 10.
  close(p.realizedQuote, 10);
  close(p.today.realizedQuote, 10);
});

test('a buy for more quote than is held, and gas on a native quote, floor the quote at 0', () => {
  const buyMore = applyFill(start(), fill({ quoteRaw: (150n * E18).toString(), tokenRaw: (1n * E18).toString() }), { poolInfo });
  assert.equal(buyMore.quoteRaw, '0');
  const gasMore = applyFill(start(), { status: 'reverted', side: 'buy', quoteRaw: '0', tokenRaw: '0', feeRaw: '0', gasWei: (200n * E18).toString() }, { poolInfo });
  assert.equal(gasMore.quoteRaw, '0');
  assert.equal(gasMore.gasWei, (200n * E18).toString(), 'the gas is still counted');
});

test('a losing sell realizes a negative P&L into today\'s counters; a full sell leaves no tokens', () => {
  let p = applyFill(start(), fill({ quoteRaw: (10n * E18).toString(), tokenRaw: (100n * E18).toString() }), { poolInfo });
  p = applyFill(p, fill({ side: 'sell', tokenRaw: (100n * E18).toString(), quoteRaw: (4n * E18).toString() }), { poolInfo });
  assert.equal(p.tokenRaw, '0');
  close(p.realizedQuote, -6);
  close(p.today.realizedQuote, -6);
  assert.equal(p.quoteRaw, (94n * E18).toString());
});

test('a non-finite capital on a day roll does not roll: no NaN day start or end is written', () => {
  const p = start();
  const r = rollDay(p, { day: '2026-12-02', capitalQuote: NaN });
  assert.equal(r.closedDay, null);
  assert.equal(r.portfolio.day, '2026-12-01');
  assert.equal(r.portfolio.dayStartCapitalQuote, p.dayStartCapitalQuote);
});

test('rollDay: a peak basis under the capital (support mode leaving its fees out) raises the peak only to the basis', () => {
  const a = rollDay(start(), { day: '2026-12-01', capitalQuote: 110, peakBasisQuote: 100 });
  assert.equal(a.portfolio.peakCapitalQuote, 100);
  assert.equal(a.portfolio.dayStartCapitalQuote, 110, 'the day start is the capital, as before');
  assert.equal(rollDay(a.portfolio, { day: '2026-12-01', capitalQuote: 120 }).portfolio.peakCapitalQuote, 120, 'left out, the basis is the capital');
  assert.equal(rollDay(a.portfolio, { day: '2026-12-01', capitalQuote: 120, peakBasisQuote: NaN }).portfolio.peakCapitalQuote, 100);
});
