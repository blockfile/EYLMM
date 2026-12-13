'use strict';

const { QUIET_SEC } = require('./managedLiquidity');
const { raw } = require('./managedLiquidityMath');
const { managedBuyBudget, pctCapQuote } = require('./managedSignal');
const { rowFor } = require('./states');
const { clampSuggest } = require('../intel/merge');
const { toNum, toRaw } = require('../market/price');

const MAX_QUIET_MOVE = 0.02;
const MAX_CONSECUTIVE_QUIET_BUYS = 3;
// The paper runner's order size, in HYPE (scripts/live-paper.js). It was a hard ceiling on every quiet
// swap until 2026-12-13 (owner's ruling): the cap is now MANAGED_QUIET_SWAP_QUOTE alone, under the
// trade limits and the quarter of the fee credit a buy may spend.
const QUIET_SWAP_DEFAULT_QUOTE = 0.05;
// The ladder (MANAGED_QUIET_LADDER): the share of the lot each sale sells, by the sales made since the lot
// was empty, as [least, most]; the sale after the last step sells all of it.
const LADDER_SELL_SHARES = [[0.25, 0.40], [0.55, 0.65]];
const unit = (value) => (Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0);
const knownPrice = (value) => Number.isFinite(value) && value > 0;

function quietQuoteCapRaw(configured, poolInfo, paperQuoteCapRaw) {
  if (!Number.isFinite(configured) || configured <= 0) return 0n;
  if (poolInfo.quoteIsNative === true) return toRaw(configured, poolInfo.quoteDecimals);
  return raw(paperQuoteCapRaw) ?? 0n;
}

function quietMarket({ read, tape, ourAddress }) {
  const now = read.blockTime;
  const start = now - QUIET_SEC;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(read.blockNumber) || !knownPrice(read.mid) || tape?.complete !== true ||
      !Number.isSafeInteger(tape.coveredFromSec) || tape.coveredFromSec > start ||
      !Array.isArray(tape.swaps) || !Array.isArray(tape.points)) return 'managed_quiet_history';
  const own = ourAddress?.toLowerCase();
  let low = read.mid;
  let high = read.mid;
  for (const swap of tape.swaps) {
    if (swap.blockTime <= start || swap.blockTime > now || swap.blockNumber > read.blockNumber) continue;
    if (!Number.isFinite(swap.quote) || !knownPrice(swap.priceAfter)) return 'managed_quiet_history';
    if (swap.quote > 0 && swap.ours !== true && (!own || swap.trader?.toLowerCase() !== own)) return 'managed_quiet_activity';
    low = Math.min(low, swap.priceAfter);
    high = Math.max(high, swap.priceAfter);
  }
  let anchor = null;
  for (const point of tape.points) {
    if (!knownPrice(point.mid) || !Number.isSafeInteger(point.blockTime) || point.blockTime > now ||
        (point.blockNumber != null && point.blockNumber > read.blockNumber)) continue;
    if (point.blockTime <= start) {
      if (!anchor || point.blockTime >= anchor.blockTime) anchor = point;
      continue;
    }
    low = Math.min(low, point.mid);
    high = Math.max(high, point.mid);
  }
  if (!anchor) return 'managed_quiet_history';
  low = Math.min(low, anchor.mid);
  high = Math.max(high, anchor.mid);
  return high / low >= 1 + MAX_QUIET_MOVE ? 'managed_quiet_price_move' : null;
}

function quietOrderIntent({
  tape, ourAddress, ledger, funds, market, effective, engine, stateTable, read, poolInfo, rolls, tokenValueShare, maxTokenPct,
}) {
  const wait = (reason) => ({ reason });
  const marketReason = quietMarket({ read, tape, ourAddress });
  if (marketReason) return wait(marketReason);
  // Quiet swaps can restart on verified inactivity once the active market hazard ends.
  // The ordinary entry and exit signals still enforce their own latched recovery checks.
  if (market.buyReason && market.buyReason !== 'awaiting_recovery' && market.buyReason !== 'market_history_unavailable') {
    return wait(market.buyReason);
  }
  const row = rowFor(effective.state, stateTable);
  const suggest = clampSuggest(effective.suggest);
  if (!(row.sizeMult > 0 && suggest.size_mult > 0) || suggest.pause_minutes > 0 ||
      !(row.allowBuys && row.allowSells && suggest.allow_buys && suggest.allow_sells)) return wait('managed_quiet_side_paused');
  if (!funds.fundingAvailable) return wait('managed_fee_funds_low');
  if (!funds.inventoryKnown) return wait('managed_inventory_mismatch');
  const quiet = ledger.quiet;
  if (quiet?.lastFillSec != null && !(read.blockTime - quiet.lastFillSec >= rolls?.intervalSec)) {
    return wait('managed_quiet_interval');
  }

  const tokens = BigInt(quiet?.tokenRaw ?? 0);
  const inventoryQuote = toNum(tokens, poolInfo.tokenDecimals) * read.mid;
  const buyBudget = managedBuyBudget(funds);
  const inventoryFull = !Number.isFinite(tokenValueShare) || !(tokenValueShare < maxTokenPct / 100);
  const canSell = inventoryQuote >= Number(engine.minTradeQuote) * (1 - 1e-9);
  const buysLeft = MAX_CONSECUTIVE_QUIET_BUYS - (quiet?.buys ?? MAX_CONSECUTIVE_QUIET_BUYS);
  // Each remaining buy count is equally likely when both sides are eligible.
  const finishBuying = quiet?.lastFillSide === 'buy' && (
    buysLeft <= 0 || (canSell && unit(rolls?.side) < 1 / (buysLeft + 1))
  );
  // Finish a sell run before building a new lot. Older ledgers sell their existing lot first.
  const sell = tokens > 0n && (finishBuying || (canSell && (
    quiet?.lastFillSide !== 'buy' || inventoryFull || buyBudget < funds.minTradeRaw
  )));
  if (!sell && inventoryFull) return wait('inventory_full');
  const action = sell ? 'sell' : 'buy';
  return { action, inventoryQuote, maxInputRaw: sell ? tokens : buyBudget, sizeScale: row.sizeMult * suggest.size_mult };
}

function managedQuietSignal(inputs) {
  const { maxQuote, market, effective, engine, limits, strategy, depthCap, capitalQuote,
    poolInfo, paperQuoteCapRaw, sizeFactor = 1, ladder = false, rolls } = inputs;
  const capRaw = quietQuoteCapRaw(maxQuote, poolInfo, paperQuoteCapRaw);
  if (capRaw === 0n) return null;
  const quietCap = toNum(capRaw, poolInfo.quoteDecimals);
  const base = { state: effective.state, d: market.drawdownPct == null ? 0 : -market.drawdownPct / 100, t: 0 };
  const wait = (reason) => ({ ...base, action: 'wait', sizeQuote: 0, reason });
  const intent = quietOrderIntent(inputs);
  if (intent.reason) return wait(intent.reason);
  const { action, inventoryQuote, maxInputRaw, sizeScale } = intent;
  const sell = action === 'sell';
  const minTrade = Number(engine.minTradeQuote);
  const depth = depthCap?.[action];
  if (depthCap && !(Number.isFinite(depth) && depth >= 0)) return wait('no_depth');
  const cap = Math.min(quietCap, limits.maxTradeQuote ?? Infinity, pctCapQuote(capitalQuote, limits.maxTradePct), depth ?? Infinity);
  const scale = Math.min(1, Math.max(0, strategy.sizeScale)) * sizeScale;
  // When the entire lot already fits, a full unwind closes the cycle without leaving dust.
  const permittedQuote = cap * scale;
  // A buy may be drawn smaller (MANAGED_QUIET_SIZE_JITTER_PCT: `sizeFactor`, this minute's, in (0, 1]), so
  // the swaps are not all one size; never under the minimum trade, and never over the size without it.
  // The sale sells the lot the buy made, so it varies with it.
  const fullBuy = Math.min(permittedQuote, toNum(maxInputRaw, poolInfo.quoteDecimals));
  const factor = Number.isFinite(sizeFactor) && sizeFactor > 0 && sizeFactor < 1 ? sizeFactor : 1;
  let sizeQuote = sell ? Math.min(permittedQuote, inventoryQuote) : Math.min(fullBuy, Math.max(fullBuy * factor, minTrade));
  let wholeLot = sell;
  if (sell && ladder === true) {
    // A step sells its share of the lot, never under the minimum trade. Use the full lot when
    // the step would leave less than a minimum trade behind, subject to the per-order cap.
    const step = LADDER_SELL_SHARES[inputs.ledger.quiet?.sells ?? 0];
    const part = step ? Math.max(inventoryQuote * (step[0] + (step[1] - step[0]) * unit(rolls?.size)), minTrade) : inventoryQuote;
    if (inventoryQuote - part >= minTrade) {
      sizeQuote = Math.min(permittedQuote, part);
      wholeLot = false;
    }
  }
  if (!(sizeQuote >= minTrade * (1 - 1e-9))) return wait('below_min_trade');
  return {
    ...base, action, sizeQuote, maxInputRaw, ...(wholeLot && inventoryQuote <= permittedQuote ? { sellAllRaw: maxInputRaw } : {}),
    managed: { kind: 'quiet' }, reason: sell ? 'managed_quiet_sell' : 'managed_quiet_buy',
    ...(depthCap ? { depthCapQuote: depth } : {}),
  };
}

function approvedQuietQuote({ proposal, maxQuote, ...inputs }) {
  const capRaw = quietQuoteCapRaw(maxQuote, inputs.poolInfo, inputs.paperQuoteCapRaw);
  if (capRaw === 0n) return null;
  const intent = quietOrderIntent(inputs);
  if (intent.action !== proposal.action) return null;
  const inRaw = raw(proposal.amountInRaw);
  const quoteRaw = proposal.action === 'buy' ? inRaw : raw(proposal.expectedOutRaw);
  return inRaw > 0n && inRaw <= intent.maxInputRaw && quoteRaw > 0n &&
    quoteRaw <= capRaw ? toNum(capRaw, inputs.poolInfo.quoteDecimals) : null;
}

module.exports = { QUIET_SWAP_DEFAULT_QUOTE, quietMarket, managedQuietSignal, approvedQuietQuote };
