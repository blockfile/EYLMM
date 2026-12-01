'use strict';
const { toNum } = require('../market/price');

// Spec 5.3 "Portfolio and P&L". Everything is in the quote asset. Pure: the caller loads and
// saves the document with getPortfolio / savePortfolio.
const big = (x) => BigInt(x ?? 0);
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
  if (poolInfo.quoteIsNative) quote -= gas; // gas is paid in HYPE, which is the quote here
  p.gasWei = (big(p.gasWei) + gas).toString();
  p.today.gasWei = (big(p.today.gasWei) + gas).toString();
  p.today.trades += 1;
  if (trade.status === 'filled') {
    const quoteAmt = big(trade.quoteRaw);
    const tokenAmt = big(trade.tokenRaw);
    const tokensBefore = toNum(token, td);
    if (trade.side === 'buy') {
      quote -= quoteAmt;
      token += tokenAmt;
      const bought = toNum(tokenAmt, td);
      p.avgCost = tokensBefore + bought > 0 ? (p.avgCost * tokensBefore + toNum(quoteAmt, qd)) / (tokensBefore + bought) : 0;
    } else {
      token -= tokenAmt;
      quote += quoteAmt;
      const realized = toNum(quoteAmt, qd) - toNum(tokenAmt, td) * p.avgCost;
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

function rollDay(portfolio, { day, capitalQuote }) {
  const p = copy(portfolio);
  if (Number.isFinite(capitalQuote)) p.peakCapitalQuote = Math.max(p.peakCapitalQuote || 0, capitalQuote);
  if (p.day === day) {
    if (!(p.dayStartCapitalQuote > 0) && Number.isFinite(capitalQuote)) p.dayStartCapitalQuote = capitalQuote;
    return { portfolio: p, closedDay: null };
  }
  const closedDay = p.day ? {
    day: p.day,
    startCapitalQuote: p.dayStartCapitalQuote,
    endCapitalQuote: capitalQuote,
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

module.exports = { newPortfolio, applyFill, valuation, rollDay, utcDay };
