'use strict';
const { sqrtAtTick, liquidityForAmount0, liquidityForAmount1, holdingsAt, mintOwed } = require('../market/v4math');
const { toNum, toRaw } = require('../market/price');
const { rowFor } = require('../engine/states');
const { clampSuggest } = require('../intel/merge');
const { TICK_SPACING: S, EDGE_TICK } = require('./settings');

// The band ladder (stage 3 spec §A3) and its budget (§A4.1), pure: no database, no RPC. Ticks are
// integers, amounts bigint raw units, capital and rates numbers in whole quote units.

const OVER_CAP = 1.1; // the re-centre trigger, and the threshold above which idle capital returns
const SIZE_MARGIN_PCT = 98n; // each side is placed at most at 98% of what the book can use
const SHORT_NUM = 9n; // a currency moves in when what the book has is under 9/10 of its target
const SHORT_DEN = 10n;

const orientation = (poolInfo) => ({ up: poolInfo.quoteIsCurrency0 ? -1 : 1 });
// The price no sale can pass (PastOpening, docs 905): the seed's upper tick when the quote is
// currency0, else its lower tick (docs 1419).
const openingTickOf = (read, poolInfo) => (poolInfo.quoteIsCurrency0 ? read.seedTickUpper : read.seedTickLower);
const tokenCurrency = (poolInfo) => (poolInfo.quoteIsCurrency0 ? 'currency1' : 'currency0');
const quoteCurrency = (poolInfo) => (poolInfo.quoteIsCurrency0 ? 'currency0' : 'currency1');
const floorTo = (t) => Math.floor(t / S) * S;
const ceilTo = (t) => Math.ceil(t / S) * S;
const min = (a, b) => (a < b ? a : b);

// A side's bands before any clamp: `below` the price or `above` it (spec §A3.2's table).
function rawRanges({ T0, n, G, W, where }) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push(where === 'below'
      ? { index: i, tickLower: T0 - S * (G + (i + 1) * W), tickUpper: T0 - S * (G + i * W) }
      : { index: i, tickLower: T0 + S * (1 + G + i * W), tickUpper: T0 + S * (1 + G + (i + 1) * W) });
  }
  return out;
}

// The ladder for this tick (spec §A3.2, §A3.3). Asks hold the token and sit where its price is
// higher (below the price when up = -1); bids hold the quote and sit on the other side. Every edge
// stays within ±887,200; no bid passes the opening; a band narrower than one spacing after a clamp
// is dropped. A side's amount is split equally among the count bands, a dropped band's share left
// unplaced, and a side whose bands are each worth under minQuote is dropped whole. What is unplaced
// is not moved into the book: it stays in the trading wallet (spec §A3.2, §A4.1). Each band's
// liquidity holds its share, and its held currency's maximum is mintOwed rounded up; the other
// currency's maximum is 0, so a mint the price has reached reverts (facts §3.8).
function planLadder({ tick, poolInfo, openingTick, settings, sides, budget }) {
  if (!Number.isInteger(tick)) throw new Error(`planLadder: tick is not an integer: ${tick}`);
  if (openingTick !== null && !Number.isInteger(openingTick)) throw new Error(`planLadder: openingTick must be an integer or null: ${String(openingTick)}`);
  const { count, gapSpacings, widthSpacings } = settings;
  if (!Number.isInteger(count) || count < 1 || count > 3) throw new Error(`planLadder: count must be 1 to 3: ${count}`);
  if (!Number.isInteger(gapSpacings) || gapSpacings < 2) throw new Error(`planLadder: gapSpacings must be at least 2: ${gapSpacings}`);
  if (!Number.isInteger(widthSpacings) || widthSpacings < 1) throw new Error(`planLadder: widthSpacings must be at least 1: ${widthSpacings}`);
  const { up } = orientation(poolInfo);
  const T0 = floorTo(tick);
  const bands = [];
  const dropped = [];
  const plan = [
    ['ask', sides.asks, BigInt(budget.askTokenRaw || 0n), tokenCurrency(poolInfo)],
    ['bid', sides.bids, BigInt(budget.bidQuoteRaw || 0n), quoteCurrency(poolInfo)],
  ];
  for (const [side, on, amount, holds] of plan) {
    if (!on || amount <= 0n) continue;
    const where = (side === 'ask') === (up < 0) ? 'below' : 'above';
    const kept = [];
    for (const r of rawRanges({ T0, n: settings.count, G: settings.gapSpacings, W: settings.widthSpacings, where })) {
      let { tickLower, tickUpper } = r;
      let why = null;
      if (side === 'bid' && openingTick !== null) {
        if (up < 0 && tickUpper > openingTick) { tickUpper = floorTo(openingTick); why = 'past_opening'; }
        if (up > 0 && tickLower < openingTick) { tickLower = ceilTo(openingTick); why = 'past_opening'; }
      }
      if (tickLower < -EDGE_TICK) { tickLower = -EDGE_TICK; why = why || 'range_limit'; }
      if (tickUpper > EDGE_TICK) { tickUpper = EDGE_TICK; why = why || 'range_limit'; }
      if (tickUpper - tickLower < S) {
        dropped.push({ side, index: r.index, why: why || 'range_limit' });
        continue;
      }
      kept.push({ index: r.index, tickLower, tickUpper });
    }
    if (!kept.length) continue;
    const per = amount / BigInt(count);
    const worth = side === 'bid' ? toNum(per, poolInfo.quoteDecimals) : toNum(per, poolInfo.tokenDecimals) * budget.rho;
    if (!(worth >= budget.minQuote)) {
      for (const r of kept) dropped.push({ side, index: r.index, why: 'below_min' });
      continue;
    }
    for (const r of kept) {
      const sa = sqrtAtTick(r.tickLower);
      const sb = sqrtAtTick(r.tickUpper);
      const liquidity = holds === 'currency0' ? liquidityForAmount0(sa, sb, per) : liquidityForAmount1(sa, sb, per);
      if (liquidity <= 0n) {
        dropped.push({ side, index: r.index, why: 'below_min' });
        continue;
      }
      const owed = mintOwed(holds === 'currency0' ? sa : sb, sa, sb, liquidity);
      const amountRaw = holds === 'currency0' ? owed.amount0 : owed.amount1;
      bands.push({
        side, index: r.index, tickLower: r.tickLower, tickUpper: r.tickUpper, holds, liquidity, amountRaw,
        amount0Max: holds === 'currency0' ? amountRaw : 0n, amount1Max: holds === 'currency1' ? amountRaw : 0n,
      });
    }
  }
  return { centreTick: T0, bands, dropped };
}

// Which sides may hold bands (spec §A3.4): BAND_SIDES, then v1.0's state table and Claude's
// suggest, which can only switch a side off. Asks need sells allowed, bids need buys. v1.0 is never
// rewritten, so no learned version moves a band.
function bandSides({ settings, effective, v1Table }) {
  const state = effective && effective.state;
  if (!state || state === 'manipulated' || state === 'unknown') return { asks: false, bids: false };
  const row = rowFor(state, v1Table);
  const suggest = clampSuggest(effective.suggest);
  return {
    asks: settings.sides !== 'bids' && Boolean(row.allowSells) && suggest.allow_sells,
    bids: settings.sides !== 'asks' && Boolean(row.allowBuys) && suggest.allow_buys,
  };
}

// The budget at a placement or re-centre (spec §A4.1). C is the row's whole capital, s its token
// value share and rho its liquidation rate per token, all from step 9's valuation. `available` is
// what the book will hold once this post's burns land; `trading` the trading part's holdings and
// `reserves` what it keeps (the gas reserve, when HYPE is the quote). A currency more than 10% short
// of its target moves in min(target − available, trading above its reserve); each side is then
// min(target, (available + moved in) × 0.98).
function bandBudget({ capitalQuote, tokenValueShare, bandsMaxPct, rho, available, trading, reserves, poolInfo }) {
  const pct = Number.isFinite(bandsMaxPct) && bandsMaxPct > 0 ? bandsMaxPct : 0;
  const C = Number.isFinite(capitalQuote) && capitalQuote > 0 ? capitalQuote : 0;
  // A corrupt share budgets nothing, like a corrupt cap or capital.
  const s = Number.isFinite(tokenValueShare) ? Math.min(1, Math.max(0, tokenValueShare)) : 0;
  const budgetQuote = Number.isFinite(tokenValueShare) ? (C * pct) / 100 : 0;
  const askQuote = budgetQuote * s;
  const bidQuote = budgetQuote * (1 - s);
  const askTokenRaw = Number.isFinite(rho) && rho > 0 ? toRaw(askQuote / rho, poolInfo.tokenDecimals) : 0n;
  const bidQuoteRaw = toRaw(bidQuote, poolInfo.quoteDecimals);
  const moveIn = (target, have, holding, keep) => {
    if (target <= 0n || have * SHORT_DEN >= target * SHORT_NUM) return 0n;
    const spare = holding > keep ? holding - keep : 0n;
    return min(target - have, spare);
  };
  const movesIn = {
    quoteRaw: moveIn(bidQuoteRaw, available.quoteRaw, trading.quoteRaw, reserves.quoteRaw),
    tokenRaw: moveIn(askTokenRaw, available.tokenRaw, trading.tokenRaw, reserves.tokenRaw),
  };
  const usable = (have, moved) => ((have + moved) * SIZE_MARGIN_PCT) / 100n;
  return {
    budgetQuote,
    targets: { askQuote, bidQuote, askTokenRaw, bidQuoteRaw },
    movesIn,
    askTokenRaw: min(askTokenRaw, usable(available.tokenRaw, movesIn.tokenRaw)),
    bidQuoteRaw: min(bidQuoteRaw, usable(available.quoteRaw, movesIn.quoteRaw)),
  };
}

// Whether a band holds none of the currency it was placed with: the price has crossed it whole.
function isConverted(band, sqrtPriceX96) {
  const sa = sqrtAtTick(band.tickLower);
  const sb = sqrtAtTick(band.tickUpper);
  const h = holdingsAt(BigInt(sqrtPriceX96), sa, sb, BigInt(band.liquidity));
  return (band.holds === 'currency0' ? h.amount0 : h.amount1) === 0n;
}

// Seconds from a stored Date to nowSec; Infinity when there is none.
const since = (nowSec, d) => (d === null || d === undefined ? Infinity : nowSec - Math.floor(new Date(d).getTime() / 1000));

// What the band step does this tick (spec §A4.3), in order: a removal ahead of everything (it waits
// only for a post in flight); then holds; then a post in flight; then place or re-centre, at most
// once per BAND_MIN_RECENTER_SEC. `book.placeable` names the sides planLadder would place a band on
// now, at the funded sizes the post would place (Plan ruling 10, final review M1). A removal waits
// for a post in flight before it asks whether anything is counted: that post may still land bands
// that none of the counted ones show (its bands are written after it, and a revert's fail before it
// resolves), so `nothing_to_remove`, which clears removeDue, is only answered with no post in flight.
function decideBands({ nowSec, read, settings, bandsState, counted, inFlight, effective, v1Table, holds, removal, book }) {
  if (removal) {
    if (inFlight) return { action: 'none', reason: 'removal_waits_for_post' };
    if (!counted.length) return { action: 'none', reason: 'nothing_to_remove' };
    return { action: 'remove_all', reason: removal.reason };
  }
  if (holds.length) return { action: 'none', reason: `hold:${holds[0]}` };
  if (inFlight) return { action: 'none', reason: 'in_flight' };
  if (!read) return { action: 'none', reason: 'hold:no_read' };
  const wait = settings.minRecentreSec;
  const placeable = (book && book.placeable) || { asks: false, bids: false };
  if (!counted.length) {
    if (since(nowSec, bandsState.lastPostAt) < wait || since(nowSec, bandsState.removedAt) < wait) return { action: 'none', reason: 'interval' };
    return placeable.asks || placeable.bids ? { action: 'place', reason: 'no_bands' } : { action: 'none', reason: 'nothing_to_place' };
  }
  if (since(nowSec, bandsState.lastPostAt) < wait) return { action: 'none', reason: 'interval' };
  const ladder = bandsState.ladder;
  const T0 = floorTo(read.tick);
  if (ladder && Number.isInteger(ladder.centreTick) && Math.abs(T0 - ladder.centreTick) >= settings.recentreSpacings * S) return { action: 'recentre', reason: 'moved' };
  if (counted.some((b) => b.status === 'live' && isConverted(b, read.sqrtPriceX96))) return { action: 'recentre', reason: 'converted' };
  if (book && Number.isFinite(book.valueQuote) && Number.isFinite(book.budgetQuote) && book.valueQuote > OVER_CAP * book.budgetQuote) {
    return { action: 'recentre', reason: 'over_cap' };
  }
  const sides = bandSides({ settings, effective, v1Table });
  const has = { asks: counted.some((b) => b.side === 'ask'), bids: counted.some((b) => b.side === 'bid') };
  if ((has.asks && !sides.asks) || (has.bids && !sides.bids)) return { action: 'recentre', reason: 'sides' };
  if ((placeable.asks && !has.asks) || (placeable.bids && !has.bids)) return { action: 'recentre', reason: 'sides' };
  return { action: 'none', reason: 'steady' };
}

module.exports = {
  OVER_CAP, SIZE_MARGIN_PCT, orientation, openingTickOf, tokenCurrency, quoteCurrency, planLadder, bandSides, bandBudget, isConverted, decideBands,
};
