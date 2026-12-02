'use strict';
const { big, toNum } = require('../market/price');

// Spec 5.3 "Portfolio and P&L". Everything is in the quote asset. Pure: the caller loads and
// saves the document with getPortfolio / savePortfolio.
const floor0 = (x) => (x < 0n ? 0n : x);
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const emptyDay = () => ({ realizedQuote: 0, feesQuote: 0, gasWei: '0', trades: 0 });
const copy = (p) => ({ ...p, today: { ...emptyDay(), ...(p.today || {}) } });

// Stage 3 (spec §A8.1): a row's band book, with every default, and the trading part's own baselines
// (spec §A8.5). Both are added to a row lazily, by the band runtime; readers use these. Nothing here
// loads band code: the learner's replay loads this file (D14). `tradingGasPendingQuote` is paper band
// gas taken from the trading quote (src/bands/book.js chargeBandGas) that the trading baselines have
// not yet been scaled for: the next valuation does it (rollTrading).
const EMPTY_BANDS = Object.freeze({
  quoteRaw: '0', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0', gasWei: '0', revertedPosts: 0, adjustQuote: 0, fills: 0, startedAt: null,
  marks: Object.freeze({}), booked: Object.freeze([]), feeCursor: null, displacedSeedQuoteRaw: '0', displacedSeedTokenRaw: '0',
  movedInQuoteRaw: '0', movedInTokenRaw: '0', movedOutQuoteRaw: '0', movedOutTokenRaw: '0', fillNetQuoteRaw: '0', fillNetTokenRaw: '0',
  tradingGasPendingQuote: 0,
});
const bandsOf = (p) => ({ ...EMPTY_BANDS, ...((p && p.bands) || {}) });
// The stored `trading`, else the row's own baselines; no row has unset ones, as newPortfolio's.
function tradingOf(p) {
  if (!p) return { day: null, dayStartCapitalQuote: 0, peakCapitalQuote: 0 };
  return p.trading || { day: p.day, dayStartCapitalQuote: p.dayStartCapitalQuote, peakCapitalQuote: p.peakCapitalQuote };
}

// Unitised baselines (spec §A8.5): the loss limits are percentages of the baselines, so a flow into
// or out of the trading part scales both by measureAfter / measureBefore, valued at one price. The
// part's return since each baseline is then exactly what it was: a flow neither trips a limit nor
// hides a loss. An unset (0) baseline stays 0. A measure before that is not above 0, or a ratio that
// is not finite, leaves both unset, and the next valuation starts them at the measure.
function scaleBaselines(t, { before, after }) {
  const ratio = after / before;
  const known = before > 0 && Number.isFinite(ratio);
  const scale = (x) => (!known ? 0 : x > 0 ? Math.max(0, x * ratio) : x);
  return { ...t, dayStartCapitalQuote: scale(t.dayStartCapitalQuote), peakCapitalQuote: scale(t.peakCapitalQuote) };
}

// The trading part's baselines at a valuation (spec §A8.5, Plan ruling 1). With no band book the
// measure is the total, and `trading` (when the row has one) mirrors the row's own baselines. With a
// book they are the measure's own: paper band gas taken from the trading quote since the last
// valuation is first scaled out (the measure before it was this one plus that gas), then the day
// start rolls with the UTC day and the peak is the running maximum. A row whose book has no
// baselines yet starts them at the measure. No measure (not finite): the row is left as it is.
// The part's trips in force (`trading.tripped`, src/agent/limitEffects.js) go with the baseline
// they were measured from: the daily loss's at the day roll, and each one's when its baseline starts
// again from unset. Its other fields (the probation it was re-baselined for) are kept.
// While the part carries a probation's key (`trading.probation`, set when the probation re-baselined
// it, dropped when that probation is over), a book that closed does not make it mirror the row: it
// keeps its own baselines, rolled on the measure (then the total), so a book reopened within the
// same probation is judged from the probation's start (Task 12 re-review 1). The close itself was a
// flow, already scaled (shiftTrading).
function rollTrading(p, { day, measureQuote, hasBook }) {
  const gas = Number(bandsOf(p).tradingGasPendingQuote) || 0;
  const own = hasBook || Boolean(p.trading && p.trading.probation);
  if (own && !Number.isFinite(measureQuote)) return p;
  const row = gas ? { ...p, bands: { ...p.bands, tradingGasPendingQuote: 0 } } : p;
  if (!own) {
    if (!row.trading) return row;
    return { ...row, trading: { day: row.day, dayStartCapitalQuote: row.dayStartCapitalQuote, peakCapitalQuote: row.peakCapitalQuote } };
  }
  if (!row.trading) return { ...row, trading: { day, dayStartCapitalQuote: measureQuote, peakCapitalQuote: measureQuote } };
  const t = gas ? scaleBaselines(row.trading, { before: measureQuote + gas, after: measureQuote }) : row.trading;
  const newDayStart = t.day !== day || !(t.dayStartCapitalQuote > 0);
  const newPeak = !(t.peakCapitalQuote > 0);
  const trading = {
    ...t,
    day,
    dayStartCapitalQuote: newDayStart ? measureQuote : t.dayStartCapitalQuote,
    peakCapitalQuote: Math.max(t.peakCapitalQuote || 0, measureQuote),
  };
  if (t.tripped) {
    const tripped = { ...t.tripped };
    if (newDayStart) delete tripped.daily_loss;
    if (newPeak) delete tripped.drawdown;
    trading.tripped = tripped;
  }
  return { ...row, trading };
}

// An internal move or a funding receipt (spec §A8.5): both baselines scale by the measure after it
// over the measure before it, both valued at one price (scaleBaselines). A row with no `trading` yet
// scales the row's own baselines, which the measure equals while there is no book. Band gas still
// pending (chargeBandGas) is scaled out in the same step: the measure before the gas was `before`
// plus that gas. Throws a TypeError unless both measures are finite numbers: a stale (p, delta) call
// would otherwise unset the baselines and silently forget the part's day loss and drawdown.
function shiftTrading(p, measures) {
  const { before, after } = measures || {};
  if (!Number.isFinite(before) || !Number.isFinite(after)) {
    throw new TypeError(`shiftTrading: before and after must be finite measures in quote, got ${String(before)} and ${String(after)}`);
  }
  const gas = Number(bandsOf(p).tradingGasPendingQuote) || 0;
  const row = gas ? { ...p, bands: { ...p.bands, tradingGasPendingQuote: 0 } } : p;
  return { ...row, trading: scaleBaselines(tradingOf(p), { before: before + gas, after }) };
}

function newPortfolio({ startQuoteRaw, startTokenRaw = 0n, day, avgCost = 0 }) {
  return {
    quoteRaw: big(startQuoteRaw).toString(),
    tokenRaw: big(startTokenRaw).toString(),
    avgCost,
    realizedQuote: 0,
    feesQuote: 0,
    gasWei: '0',
    selfRebateQuote: 0,
    fundingQuote: 0,
    peakCapitalQuote: 0,
    dayStartCapitalQuote: 0,
    day,
    updatedAt: null,
    today: emptyDay(),
  };
}

function applyFill(portfolio, trade, { poolInfo, totalTokensBeforeRaw = null }) {
  const p = copy(portfolio);
  if (trade.status !== 'filled' && trade.status !== 'reverted') return p; // pending: booked when it settles
  const qd = poolInfo.quoteDecimals;
  const td = poolInfo.tokenDecimals;
  let quote = big(p.quoteRaw);
  let token = big(p.tokenRaw);
  const gas = big(trade.gasWei);
  if (poolInfo.quoteIsNative) quote = floor0(quote - gas); // gas is paid in HYPE, which is the quote here
  p.gasWei = (big(p.gasWei) + gas).toString();
  p.today.gasWei = (big(p.today.gasWei) + gas).toString();
  p.today.trades += 1;
  if (trade.status === 'filled') {
    const quoteAmt = big(trade.quoteRaw);
    const tokenAmt = big(trade.tokenRaw);
    // Stage 3 (spec §A8.3): avgCost is over the whole inventory, the band book's tokens too.
    const tokensBefore = totalTokensBeforeRaw === null ? toNum(token, td) : toNum(big(totalTokensBeforeRaw), td);
    if (trade.side === 'buy') {
      quote = floor0(quote - quoteAmt);
      token += tokenAmt;
      const bought = toNum(tokenAmt, td);
      p.avgCost = tokensBefore + bought > 0 ? (p.avgCost * tokensBefore + toNum(quoteAmt, qd)) / (tokensBefore + bought) : 0;
    } else {
      // At most the tokens held are sold (a live row's balances can lag the wallet), as the track
      // record does (tracked = min(tokens, held)); the quote received still adds in full.
      const sold = tokenAmt < token ? tokenAmt : token;
      token -= sold;
      quote += quoteAmt;
      const realized = (tokenAmt > 0n ? toNum((quoteAmt * sold) / tokenAmt, qd) : 0) - toNum(sold, td) * p.avgCost;
      p.realizedQuote += realized;
      p.today.realizedQuote += realized;
    }
    const fee = toNum(big(trade.feeRaw), qd);
    p.feesQuote += fee;
    p.today.feesQuote += fee;
  }
  p.quoteRaw = quote.toString();
  p.tokenRaw = token.toString();
  return p;
}

// Unrealized P&L is at liquidation value: quoteExactIn of selling every token the row holds (spec
// §A8.1): the trading part's and, with a band book (`book`: { quoteRaw, tokenRaw }, idle and positions
// and uncollected fees), the book's. One liquidation figure values them all: rho is its rate per
// token, so moves between the parts change no capital and nothing is valued at mid. The trading
// part is its quote plus its tokens at rho; the trading measure (spec §A8.5) is its quote plus its
// tokens' own liquidation (`tradingLiquidationQuoteRaw`). With no book, each equals stage 1's figure.
// The measure is never valued at rho, which band fills move: with a book, trading tokens and no
// figure for them, it is unknown (NaN), so band P&L can never reach a probation's rollback.
function valuation(portfolio, { liquidationQuoteRaw, poolInfo, book = null, tradingLiquidationQuoteRaw = null }) {
  const qd = poolInfo.quoteDecimals;
  const td = poolInfo.tokenDecimals;
  const quote = toNum(big(portfolio.quoteRaw), qd);
  const tradingTokens = toNum(big(portfolio.tokenRaw), td);
  const bookQuote = book ? toNum(big(book.quoteRaw), qd) : 0;
  const totalTokens = tradingTokens + (book ? toNum(big(book.tokenRaw), td) : 0);
  const liq = toNum(big(liquidationQuoteRaw), qd);
  const capitalQuote = quote + bookQuote + liq;
  const tokenValueShare = capitalQuote > 0 ? liq / capitalQuote : 0;
  const rho = totalTokens > 0 ? liq / totalTokens : 0;
  if (!book) {
    return {
      capitalQuote, tokenValueShare, unrealizedQuote: liq - totalTokens * portfolio.avgCost,
      tradingCapitalQuote: capitalQuote, tradingTokenValueShare: tokenValueShare, bandBookQuote: 0, rho, tradingMeasureQuote: capitalQuote,
    };
  }
  const tradingCapitalQuote = quote + tradingTokens * rho;
  const tradingLiq = tradingLiquidationQuoteRaw !== null ? toNum(big(tradingLiquidationQuoteRaw), qd) : tradingTokens > 0 ? NaN : 0;
  return {
    capitalQuote,
    tokenValueShare,
    unrealizedQuote: liq - totalTokens * portfolio.avgCost,
    tradingCapitalQuote,
    tradingTokenValueShare: tradingCapitalQuote > 0 ? (tradingTokens * rho) / tradingCapitalQuote : 0,
    bandBookQuote: capitalQuote - tradingCapitalQuote,
    rho,
    tradingMeasureQuote: quote + tradingLiq,
  };
}

function rollDay(portfolio, { day, capitalQuote }) {
  const p = copy(portfolio);
  if (Number.isFinite(capitalQuote)) p.peakCapitalQuote = Math.max(p.peakCapitalQuote || 0, capitalQuote);
  // No roll while the capital is unknown: the next finite valuation rolls it.
  if (p.day !== day && !Number.isFinite(capitalQuote)) return { portfolio: p, closedDay: null };
  if (p.day === day) {
    if (!(p.dayStartCapitalQuote > 0) && Number.isFinite(capitalQuote)) p.dayStartCapitalQuote = capitalQuote;
    return { portfolio: p, closedDay: null };
  }
  const closedDay = p.day ? {
    day: p.day,
    startCapitalQuote: p.dayStartCapitalQuote,
    endCapitalQuote: capitalQuote, // the capital at the first valuation after 00:00 UTC
    realizedQuote: p.today.realizedQuote,
    feesQuote: p.today.feesQuote,
    gasWei: p.today.gasWei,
    trades: p.today.trades,
  } : null;
  p.day = day;
  p.dayStartCapitalQuote = capitalQuote;
  p.today = emptyDay();
  return { portfolio: p, closedDay };
}

// A trade booked onto a row once (cleanup hd-15, final review C1): `book(p)` applies it, and the row
// keeps the ids of the trades it booked last (bookedTradeIds) in the same object, so one save writes
// both. A trade the row already holds is not booked again. → the row (the same object when it
// already held the trade).
const BOOKED_KEEP = 50;
function bookTradeOnce(p, trade, book) {
  const ids = Array.isArray(p.bookedTradeIds) ? p.bookedTradeIds : [];
  if (ids.includes(trade.id)) return p;
  return { ...book(p), bookedTradeIds: [...ids, trade.id].slice(-BOOKED_KEEP) };
}

module.exports = {
  newPortfolio, applyFill, valuation, rollDay, utcDay, bookTradeOnce,
  bandsOf, tradingOf, rollTrading, shiftTrading,
};
