'use strict';

// Market metrics over trailing windows of block time (spec section 3). Pure.
const { addressSet } = require('./outside');

const WINDOWS = Object.freeze({ w5m: 300, w15m: 900, w1h: 3600, w24h: 86400 });

function isOurs(swap, ourAddress) {
  if (swap.ours === true) return true;
  return Boolean(ourAddress && swap.trader && swap.trader.toLowerCase() === ourAddress.toLowerCase());
}

// The 1-minute log returns of `points`: each minute keeps its last mid, and a return is taken only
// between adjacent minutes, so a gap in the data is not one big return.
function minuteReturns(points) {
  const lastByMinute = new Map();
  for (const p of [...points].sort((a, b) => a.blockTime - b.blockTime)) lastByMinute.set(Math.floor(p.blockTime / 60), p.mid);
  const minutes = [...lastByMinute.keys()].sort((a, b) => a - b);
  const returns = [];
  for (let i = 1; i < minutes.length; i += 1) {
    if (minutes[i] !== minutes[i - 1] + 1) continue;
    returns.push(Math.log(lastByMinute.get(minutes[i]) / lastByMinute.get(minutes[i - 1])));
  }
  return returns;
}

// Sample standard deviation of 1-minute log returns (minuteReturns). Under 2 returns it is 0: the
// rules then read the window as unknown (`returns`, final re-review N3), never as calm.
function volatilityOf(points) {
  const returns = minuteReturns(points);
  if (returns.length < 2) return 0;
  const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance);
}

// The longest stretch of the window [fromSec, nowSec] with no price, from `points` (all of them,
// sorted) and the window's own. A stretch counts from the last price before the window when there
// is one (clipped at the window's start), and runs to nowSec after the last price. With no price
// before it (a fresh start), the time before the window's first price is not counted: nothing is
// known to be missing there.
function longestGap(points, inWindow, fromSec, nowSec) {
  const before = points.some((p) => p.blockTime < fromSec);
  let prev = before ? fromSec : null;
  let gap = 0;
  for (const p of inWindow) {
    if (prev !== null) gap = Math.max(gap, p.blockTime - prev);
    prev = p.blockTime;
  }
  if (prev !== null) gap = Math.max(gap, nowSec - prev);
  return gap;
}

function windowMetrics(swaps, points, fromSec, nowSec, ourAddress) {
  let buyVolQuote = 0;
  let sellVolQuote = 0;
  let ourVolQuote = 0;
  let trades = 0;
  const byTrader = new Map();
  for (const s of swaps) {
    if (s.blockTime < fromSec || s.blockTime > nowSec) continue;
    trades += 1;
    const q = Math.abs(Number(s.quote) || 0);
    if (s.side === 'buy') buyVolQuote += q;
    else if (s.side === 'sell') sellVolQuote += q;
    if (isOurs(s, ourAddress)) ourVolQuote += q;
    if (s.trader) {
      const t = s.trader.toLowerCase();
      byTrader.set(t, (byTrader.get(t) || 0) + q);
    }
  }
  const poolVolQuote = buyVolQuote + sellVolQuote;
  const top = byTrader.size ? Math.max(...byTrader.values()) : 0;
  const inWindow = points.filter((p) => p.blockTime >= fromSec && p.blockTime <= nowSec);
  const first = inWindow[0];
  const last = inWindow[inWindow.length - 1];
  return {
    // How much price history the window holds (final review M5; src/intel/rules.js reads a thin
    // window as unknown): its prices, and its longest stretch without one.
    points: inWindow.length,
    gapSec: longestGap(points, inWindow, fromSec, nowSec),
    // How many adjacent one-minute returns its volatility is measured on (final re-review N3).
    returns: minuteReturns(inWindow).length,
    priceChangePct: inWindow.length >= 2 ? (last.mid / first.mid - 1) * 100 : 0,
    volatility: volatilityOf(inWindow),
    trades,
    buyVolQuote,
    sellVolQuote,
    imbalance: poolVolQuote > 0 ? (buyVolQuote - sellVolQuote) / poolVolQuote : 0,
    uniqueTraders: byTrader.size,
    topTraderShare: poolVolQuote > 0 ? top / poolVolQuote : 0,
    ourShare: poolVolQuote > 0 ? ourVolQuote / poolVolQuote : 0,
    poolVolQuote,
    ourVolQuote,
  };
}

function computeMetrics({ swaps = [], snapshots = [], nowSec, ourAddress = null }) {
  const points = snapshots
    .filter((p) => Number.isFinite(p.blockTime) && Number.isFinite(p.mid) && p.mid > 0)
    .sort((a, b) => a.blockTime - b.blockTime);
  const out = {};
  for (const [name, sec] of Object.entries(WINDOWS)) out[name] = windowMetrics(swaps, points, nowSec - sec, nowSec, ourAddress);
  return out;
}

// `metrics` with each window's outside flow added, for the public API (GET /api/market): the swaps
// whose trader is known and is neither us nor one of `excluded` (the owner's wallets and the fee
// wallet), who src/market/outside.js says is outside. Unlike its OUTSIDE_TRADES_BETWEEN count, every
// such swap counts here, whatever its size. A new object: the metrics the rules and Claude read are
// left as they are. A list that is not one gives null figures (unknown), so the owner's swaps are
// never shown as outside.
function withOutsideFlow(metrics, { swaps = [], nowSec, ourAddress = null, excluded = [] }) {
  const organic = organicFilter({ ourAddress, excluded });
  const out = {};
  for (const [name, w] of Object.entries(metrics)) {
    const fromSec = nowSec - WINDOWS[name];
    let outsideTrades = 0;
    let outsideBuyVolQuote = 0;
    let outsideSellVolQuote = 0;
    for (const s of organic ? swaps : []) {
      if (s.blockTime < fromSec || s.blockTime > nowSec) continue;
      if (!organic(s)) continue;
      outsideTrades += 1;
      const q = Math.abs(Number(s.quote) || 0);
      if (s.side === 'buy') outsideBuyVolQuote += q;
      else if (s.side === 'sell') outsideSellVolQuote += q;
    }
    out[name] = organic
      ? { ...w, outsideTrades, outsideBuyVolQuote, outsideSellVolQuote, outsideVolQuote: outsideBuyVolQuote + outsideSellVolQuote }
      : { ...w, outsideTrades: null, outsideBuyVolQuote: null, outsideSellVolQuote: null, outsideVolQuote: null };
  }
  return out;
}

// Organic flow (Module B, V2.0 7.1): a swap whose trader is known and is neither us (`ours`, or
// `ourAddress`) nor one of `excluded` (the owner's wallets and the fee wallet), who src/market/outside.js
// says is outside. → a predicate on a swap, or null when `excluded` is not a list of addresses: then
// nothing can be called organic (unknown), and the caller fails closed.
function organicFilter({ ourAddress = null, excluded = [] } = {}) {
  const ex = addressSet(excluded);
  if (!ex) return null;
  return (s) => {
    const who = typeof s.trader === 'string' ? s.trader.toLowerCase() : '';
    return Boolean(who) && !isOurs(s, ourAddress) && !ex.has(who);
  };
}

// The points from `cutoffSec` on, sorted, plus the last one before it: the price a window's gap is
// counted from (longestGap). Used to trim the history a caller keeps.
function keepSince(points, cutoffSec) {
  const sorted = [...points].sort((a, b) => a.blockTime - b.blockTime);
  const i = sorted.findIndex((p) => p.blockTime >= cutoffSec);
  if (i === -1) return sorted.slice(-1);
  return sorted.slice(Math.max(0, i - 1));
}

module.exports = { computeMetrics, withOutsideFlow, organicFilter, volatilityOf, keepSince, isOurs, WINDOWS };
