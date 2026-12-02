'use strict';
const { sqrtAtTick, liquidityForAmount0, liquidityForAmount1, mintOwed } = require('../market/v4math');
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
// is dropped. A side's amount is split equally among the bands left (Plan ruling 9), and a side
// whose bands are each worth under minQuote is dropped whole (its capital stays idle). Each band's
// liquidity holds its share, and its held currency's maximum is mintOwed rounded up; the other
// currency's maximum is 0, so a mint the price has reached reverts (facts §3.8).
function planLadder({ tick, poolInfo, openingTick, settings, sides, budget }) {
  if (!Number.isInteger(tick)) throw new Error(`planLadder: tick is not an integer: ${tick}`);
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
      if (side === 'bid' && Number.isInteger(openingTick)) {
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
    const per = amount / BigInt(kept.length);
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
  const s = Number.isFinite(tokenValueShare) ? Math.min(1, Math.max(0, tokenValueShare)) : 0;
  const budgetQuote = (C * pct) / 100;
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

module.exports = {
  OVER_CAP, SIZE_MARGIN_PCT, orientation, openingTickOf, tokenCurrency, quoteCurrency, planLadder, bandSides, bandBudget,
};
