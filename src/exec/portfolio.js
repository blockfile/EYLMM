'use strict';
const { big, toNum } = require('../market/price');

// Spec 5.3 "Portfolio and P&L". Everything is in the quote asset. Pure: the caller loads and
// saves the document with getPortfolio / savePortfolio.
const floor0 = (x) => (x < 0n ? 0n : x);
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const emptyDay = () => ({ realizedQuote: 0, feesQuote: 0, gasWei: '0', trades: 0 });
const copy = (p) => ({ ...p, today: { ...emptyDay(), ...(p.today || {}) } });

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

function applyFill(portfolio, trade, { poolInfo }) {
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
    const tokensBefore = toNum(token, td);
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

// Unrealized P&L is at liquidation value: quoteExactIn of selling the whole token balance.
function valuation(portfolio, { liquidationQuoteRaw, poolInfo }) {
  const quote = toNum(big(portfolio.quoteRaw), poolInfo.quoteDecimals);
  const liq = toNum(big(liquidationQuoteRaw), poolInfo.quoteDecimals);
  const tokens = toNum(big(portfolio.tokenRaw), poolInfo.tokenDecimals);
  const capitalQuote = quote + liq;
  return {
    capitalQuote,
    tokenValueShare: capitalQuote > 0 ? liq / capitalQuote : 0,
    unrealizedQuote: liq - tokens * portfolio.avgCost,
  };
}

// `peakBasisQuote` is what may raise the drawdown peak: the capital, unless support mode leaves out
// the fees it was given (src/engine/support.js peakBasisQuote, support spec 6.3).
function rollDay(portfolio, { day, capitalQuote, peakBasisQuote = capitalQuote }) {
  const p = copy(portfolio);
  if (Number.isFinite(peakBasisQuote)) p.peakCapitalQuote = Math.max(p.peakCapitalQuote || 0, peakBasisQuote);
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

module.exports = { newPortfolio, applyFill, valuation, rollDay, utcDay, bookTradeOnce };
