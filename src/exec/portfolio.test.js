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

{
  const { bandsOf, tradingOf, rollTrading, shiftTrading } = require('./portfolio');
  const P_E18 = 10n ** 18n;
  const pool = poolInfoFixture();
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  const row = { ...newPortfolio({ startQuoteRaw: 60n * P_E18, startTokenRaw: 10000n * P_E18, day: '2026-12-03', avgCost: 0.001 }), peakCapitalQuote: 110, dayStartCapitalQuote: 110 };

  test('valuation with a band book: one liquidation figure for every token, ρ, the trading part and the book (spec §A8.1)', () => {
    const v = valuation(row, { liquidationQuoteRaw: 30n * P_E18, poolInfo: pool, book: { quoteRaw: 20n * P_E18, tokenRaw: 10000n * P_E18 }, tradingLiquidationQuoteRaw: 16n * P_E18 });
    near(v.capitalQuote, 110);
    near(v.rho, 0.0015);
    near(v.tradingCapitalQuote, 75);
    near(v.bandBookQuote, 35);
    near(v.tokenValueShare, 30 / 110);
    near(v.tradingTokenValueShare, 0.2);
    near(v.unrealizedQuote, 30 - 20000 * 0.001);
    near(v.tradingMeasureQuote, 76); // its quote and its tokens' own liquidation (§A8.5)
  });

  test('moves between the trading part and the book change no capital (spec §A8.1)', () => {
    const before = valuation(row, { liquidationQuoteRaw: 30n * P_E18, poolInfo: pool, book: { quoteRaw: 20n * P_E18, tokenRaw: 10000n * P_E18 } });
    const moved = { ...row, quoteRaw: (50n * P_E18).toString(), tokenRaw: (5000n * P_E18).toString() };
    const after = valuation(moved, { liquidationQuoteRaw: 30n * P_E18, poolInfo: pool, book: { quoteRaw: 30n * P_E18, tokenRaw: 15000n * P_E18 } });
    near(after.capitalQuote, before.capitalQuote);
    near(after.tradingCapitalQuote, 57.5);
    near(after.bandBookQuote, 52.5);
  });

  test('without a book, every new figure is stage 1\'s', () => {
    const v = valuation(row, { liquidationQuoteRaw: 50n * P_E18, poolInfo: pool });
    assert.equal(v.tradingCapitalQuote, v.capitalQuote);
    assert.equal(v.tradingTokenValueShare, v.tokenValueShare);
    assert.equal(v.tradingMeasureQuote, v.capitalQuote);
    assert.equal(v.bandBookQuote, 0);
  });

  test('applyFill weights avgCost by the whole inventory when given it (spec §A8.3); left out, by the row\'s own tokens', () => {
    const p = { ...newPortfolio({ startQuoteRaw: 100n * P_E18, day: '2026-12-03', avgCost: 0.002 }) };
    const f = fill({ quoteRaw: (10n * P_E18).toString(), tokenRaw: (10000n * P_E18).toString() });
    near(applyFill(p, f, { poolInfo: pool, totalTokensBeforeRaw: 10000n * P_E18 }).avgCost, 0.0015);
    near(applyFill(p, f, { poolInfo: pool }).avgCost, 0.001);
  });

  test('bandsOf and tradingOf supply the defaults and never change the row', () => {
    const b = bandsOf(row);
    assert.equal(b.quoteRaw, '0');
    assert.deepEqual(b.marks, {});
    assert.deepEqual(b.booked, []);
    assert.equal(b.feeCursor, null);
    assert.equal(row.bands, undefined);
    assert.deepEqual(tradingOf(row), { day: '2026-12-03', dayStartCapitalQuote: 110, peakCapitalQuote: 110 });
  });

  test('rollTrading: no book mirrors the row (or leaves it alone); a book keeps its own day start and peak (Plan ruling 1)', () => {
    assert.equal(rollTrading(row, { day: '2026-12-03', measureQuote: 66, hasBook: false }), row, 'no book and no baselines yet: untouched');
    const mirrored = rollTrading({ ...row, trading: { day: '2026-12-02', dayStartCapitalQuote: 1, peakCapitalQuote: 1 } }, { day: '2026-12-03', measureQuote: 66, hasBook: false });
    assert.deepEqual(mirrored.trading, { day: '2026-12-03', dayStartCapitalQuote: 110, peakCapitalQuote: 110 });
    const fresh = rollTrading(row, { day: '2026-12-03', measureQuote: 66, hasBook: true });
    assert.deepEqual(fresh.trading, { day: '2026-12-03', dayStartCapitalQuote: 66, peakCapitalQuote: 66 }, 'a book with no baselines starts them at the measure, never at the total');
    const sameDay = rollTrading({ ...row, trading: { day: '2026-12-03', dayStartCapitalQuote: 66, peakCapitalQuote: 70 } }, { day: '2026-12-03', measureQuote: 72, hasBook: true });
    assert.deepEqual(sameDay.trading, { day: '2026-12-03', dayStartCapitalQuote: 66, peakCapitalQuote: 72 });
    const nextDay = rollTrading(sameDay, { day: '2026-12-04', measureQuote: 60, hasBook: true });
    assert.deepEqual(nextDay.trading, { day: '2026-12-04', dayStartCapitalQuote: 60, peakCapitalQuote: 72 });
    assert.equal(rollTrading(sameDay, { day: '2026-12-04', measureQuote: NaN, hasBook: true }), sameDay);
  });

  test('rollTrading keeps the trading part\'s trips in force: a day roll clears the daily-loss trip, a restarted peak the drawdown\'s; its other fields are kept (Task 12 review, Important 2)', () => {
    const t = { day: '2026-12-03', dayStartCapitalQuote: 66, peakCapitalQuote: 80, tripped: { daily_loss: true, drawdown: true }, probation: 'v1.3@x' };
    const same = rollTrading({ ...row, trading: t }, { day: '2026-12-03', measureQuote: 60, hasBook: true });
    assert.deepEqual(same.trading, { ...t, peakCapitalQuote: 80 }, 'the same day: both trips stay, as does the probation it was re-baselined for');
    const next = rollTrading({ ...row, trading: t }, { day: '2026-12-04', measureQuote: 60, hasBook: true });
    assert.deepEqual(next.trading, { day: '2026-12-04', dayStartCapitalQuote: 60, peakCapitalQuote: 80, tripped: { drawdown: true }, probation: 'v1.3@x' });
    const unset = rollTrading({ ...row, trading: { ...t, dayStartCapitalQuote: 0, peakCapitalQuote: 0 } }, { day: '2026-12-03', measureQuote: 60, hasBook: true });
    assert.deepEqual(unset.trading.tripped, {}, 'baselines started again at the measure: their trips go with them');
    assert.deepEqual([unset.trading.dayStartCapitalQuote, unset.trading.peakCapitalQuote], [60, 60]);
    const scaled = shiftTrading({ ...row, trading: t }, { before: 60, after: 30 });
    assert.deepEqual([scaled.trading.tripped, scaled.trading.probation], [t.tripped, 'v1.3@x'], 'a move scales the baselines and keeps the trips');
    const { probation, ...noProbation } = t;
    assert.equal(probation, 'v1.3@x');
    assert.deepEqual(rollTrading({ ...row, trading: noProbation }, { day: '2026-12-03', measureQuote: 60, hasBook: false }).trading, { day: '2026-12-03', dayStartCapitalQuote: 110, peakCapitalQuote: 110 }, 'no book and no probation: the mirror carries no trips');
  });

  test('rollTrading with no book during a probation keeps the part\'s own baselines, trips and probation, rolled on the measure, instead of mirroring the row (Task 12 re-review 1)', () => {
    const t = { day: '2026-12-03', dayStartCapitalQuote: 101.6, peakCapitalQuote: 105, tripped: { drawdown: true }, probation: 'v1.3@x' };
    const kept = rollTrading({ ...row, trading: t }, { day: '2026-12-03', measureQuote: 97.6, hasBook: false });
    assert.deepEqual(kept.trading, t, 'the book closed mid-probation: its own baselines, not the row\'s 110');
    const peak = rollTrading({ ...row, trading: t }, { day: '2026-12-03', measureQuote: 107, hasBook: false });
    assert.equal(peak.trading.peakCapitalQuote, 107);
    const next = rollTrading({ ...row, trading: t }, { day: '2026-12-04', measureQuote: 97.6, hasBook: false });
    assert.deepEqual([next.trading.day, next.trading.dayStartCapitalQuote, next.trading.probation], ['2026-12-04', 97.6, 'v1.3@x']);
    assert.equal(rollTrading({ ...row, trading: t }, { day: '2026-12-03', measureQuote: NaN, hasBook: false }).trading, t, 'no measure: left as it is');
  });

  test('shiftTrading scales both baselines by measureAfter / measureBefore (unitised); an unset 0 stays 0, a measure before not above 0 unsets both', () => {
    const scaled = shiftTrading({ ...row, trading: { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 70 } }, { before: 60, after: 30 });
    assert.deepEqual(scaled.trading, { day: '2026-12-03', dayStartCapitalQuote: 30, peakCapitalQuote: 35 });
    assert.deepEqual(shiftTrading(row, { before: 110, after: 66 }).trading, { day: '2026-12-03', dayStartCapitalQuote: 66, peakCapitalQuote: 66 }, 'from the mirrored baselines');
    assert.deepEqual(shiftTrading({ ...row, trading: { day: 'x', dayStartCapitalQuote: 0, peakCapitalQuote: 5 } }, { before: 10, after: 5 }).trading, { day: 'x', dayStartCapitalQuote: 0, peakCapitalQuote: 2.5 });
    const set = { ...row, trading: { day: 'x', dayStartCapitalQuote: 60, peakCapitalQuote: 70 } };
    for (const [before, after] of [[0, 10], [-5, 10], [-5, -10], [60, -1]]) {
      assert.deepEqual(shiftTrading(set, { before, after }).trading, { day: 'x', dayStartCapitalQuote: 0, peakCapitalQuote: 0 }, `${before} → ${after}: unset, started again at the next measure`);
    }
    assert.equal(row.trading, undefined, 'the row is never changed');
  });

  test('shiftTrading refuses a stale numeric call or a measure that is not a finite number: it never unsets the baselines by accident', () => {
    const set = { ...row, trading: { day: 'x', dayStartCapitalQuote: 60, peakCapitalQuote: 70 } };
    assert.throws(() => shiftTrading(set, -10), TypeError, 'the old (p, delta) call');
    assert.throws(() => shiftTrading(set), TypeError);
    for (const [before, after] of [[NaN, 10], [60, NaN], [Infinity, 10], [60, -Infinity], [undefined, 10], ['60', 30], [60n, 30]]) {
      assert.throws(() => shiftTrading(set, { before, after }), TypeError, `${String(before)} → ${String(after)}`);
    }
  });

  {
    const { lossEffects } = require('../agent/checkShared');
    const limits = { maxDailyLossPct: 5, maxDrawdownPct: 15 };
    const nowMs = Date.parse('2026-12-03T12:00:00Z');
    const pct = (measure, p) => (100 * (measure - tradingOf(p).dayStartCapitalQuote)) / tradingOf(p).dayStartCapitalQuote;
    const quoteRow = (quote, o = {}) => ({ ...newPortfolio({ startQuoteRaw: BigInt(Math.round(quote * 1e6)) * 10n ** 12n, day: '2026-12-03' }), ...o });

    test('a 40% move into the book while the row is down 3.1% on the day makes no rollback: the part keeps its percentage (review scenario)', () => {
      const before = quoteRow(96.9, { dayStartCapitalQuote: 100, peakCapitalQuote: 100 });
      const moved = shiftTrading({ ...before, quoteRaw: (58140000n * 10n ** 12n).toString() }, { before: 96.9, after: 58.14 });
      near(pct(58.14, moved), -3.1);
      assert.deepEqual(lossEffects({ capitalQuote: 58.14, portfolio: tradingOf(moved), limits, nowMs }), [], 'the move alone trips nothing');
      assert.deepEqual([moved.dayStartCapitalQuote, moved.peakCapitalQuote], [100, 100], 'the total\'s own baselines are unchanged');
    });

    test('a return to the trading part while it is down does not hide a further loss (review scenario)', () => {
      const down = quoteRow(58, { dayStartCapitalQuote: 97, peakCapitalQuote: 97, trading: { day: '2026-12-03', dayStartCapitalQuote: 61, peakCapitalQuote: 61 } });
      const returned = shiftTrading(down, { before: 58, after: 97 });
      near(pct(97, returned), pct(58, down));
      assert.deepEqual(lossEffects({ capitalQuote: 97, portfolio: tradingOf(returned), limits, nowMs }), []);
      const fx = lossEffects({ capitalQuote: 97 - 1.16, portfolio: tradingOf(returned), limits, nowMs });
      assert.ok(fx.some((e) => e.pause === 'daily_loss'), 'a further 2% loss of the part still trips the daily loss');
    });

    test('a funding inflow while the trading part is down keeps its percentage, and a further loss still trips', () => {
      const down = quoteRow(58.2, { dayStartCapitalQuote: 60, peakCapitalQuote: 60, trading: { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 60 } });
      const funded = shiftTrading(down, { before: 58.2, after: 88.2 });
      near(pct(88.2, funded), -3);
      assert.deepEqual(lossEffects({ capitalQuote: 88.2, portfolio: tradingOf(funded), limits, nowMs }), []);
      const fx = lossEffects({ capitalQuote: 88.2 * 0.978, portfolio: tradingOf(funded), limits, nowMs });
      assert.ok(fx.some((e) => e.pause === 'daily_loss'), '-3% then -2.2% more is past the 5% daily loss');
    });
  }

  test('tradingOf(null) is null-safe, as bandsOf is: unset baselines', () => {
    assert.deepEqual(tradingOf(null), { day: null, dayStartCapitalQuote: 0, peakCapitalQuote: 0 });
    assert.deepEqual(tradingOf(undefined), { day: null, dayStartCapitalQuote: 0, peakCapitalQuote: 0 });
    assert.deepEqual(bandsOf(null).marks, {});
  });

  test('the trading measure is never valued at ρ: band changes leave it alone, and without its own liquidation figure it is unknown (spec §A8.5)', () => {
    const book = (liq, tokens) => valuation(row, { liquidationQuoteRaw: liq, poolInfo: pool, book: { quoteRaw: 20n * P_E18, tokenRaw: tokens }, tradingLiquidationQuoteRaw: 16n * P_E18 });
    const a = book(30n * P_E18, 10000n * P_E18);
    const b = book(40n * P_E18, 20000n * P_E18); // a band fill bought tokens: ρ and the total move
    assert.notEqual(a.rho, b.rho);
    assert.notEqual(a.capitalQuote, b.capitalQuote);
    assert.equal(a.tradingMeasureQuote, b.tradingMeasureQuote, 'band fills never reach the measure');
    const unknown = valuation(row, { liquidationQuoteRaw: 30n * P_E18, poolInfo: pool, book: { quoteRaw: 20n * P_E18, tokenRaw: 10000n * P_E18 } });
    assert.ok(Number.isNaN(unknown.tradingMeasureQuote), 'no figure for its tokens: unknown, never ρ × tokens');
    near(unknown.capitalQuote, 110);
    const noTokens = valuation({ ...row, tokenRaw: '0' }, { liquidationQuoteRaw: 15n * P_E18, poolInfo: pool, book: { quoteRaw: 20n * P_E18, tokenRaw: 10000n * P_E18 } });
    near(noTokens.tradingMeasureQuote, 60);
  });
}
