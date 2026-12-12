'use strict';
const { ZeroAddress } = require('ethers');
const { addressSet } = require('../market/outside');
const { raw, sqrtPrice, sqrtAtTick, validTick } = require('./managedLiquidityMath');

const QUIET_SEC = 30 * 60;
const DEFAULT_MAX_GAP_SEC = 120;
const MOVE_BPS = 200n;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const natural = (n) => Number.isSafeInteger(n) && n >= 0;

function observationOf(read) {
  const sqrt = sqrtPrice(read?.sqrtPriceX96);
  if (sqrt === null || !natural(read.blockNumber) || !natural(read.blockTime)) return null;
  return { blockNumber: read.blockNumber, blockTime: read.blockTime, sqrtPriceX96: sqrt.toString() };
}

function poolSupportsLiquidity(read, poolInfo) {
  const spacing = poolInfo?.key?.tickSpacing;
  if (poolInfo?.quoteIsNative !== true || typeof poolInfo.quoteIsCurrency0 !== 'boolean' || !HASH.test(poolInfo.poolId) ||
    !Number.isInteger(spacing) || spacing <= 0 || spacing > 32767 || !read ||
    !validTick(read.lpLineTick) || read.lpStage !== 4 || read.liquiditySealed !== false || read.liquidityPolicy !== ZeroAddress ||
    !Number.isInteger(read.lpFeePips) || read.lpFeePips <= 0 || read.lpFeePips >= 1_000_000 || !(raw(read.activeLiquidity) > 0n)) return false;
  const current = sqrtPrice(read.sqrtPriceX96);
  const line = sqrtAtTick(read.lpLineTick);
  return current !== null && (poolInfo.quoteIsCurrency0 ? current < line : current > line);
}

// Work in raw quote per token. When the quote is currency0, the square price ratio is inverted.
function priceMoved(from, to, quoteIsCurrency0) {
  const prior = from * from;
  const current = to * to;
  const denominator = quoteIsCurrency0 ? current : prior;
  const distance = current >= prior ? current - prior : prior - current;
  return distance * 10_000n >= denominator * MOVE_BPS;
}

function observedSwaps({ previous, observation, tape, tradingAddress, excluded }) {
  const ex = addressSet(excluded);
  if (!ex || (tradingAddress != null && !ADDRESS.test(tradingAddress))) return null;
  if (tradingAddress) ex.add(tradingAddress.toLowerCase());
  if (previous && observation.blockNumber === previous.blockNumber) {
    return previous.blockTime === observation.blockTime && previous.sqrtPriceX96 === observation.sqrtPriceX96 ? [] : null;
  }
  if (tape?.complete !== true || !Array.isArray(tape.swaps)) return null;
  if (!previous) return [];
  if (observation.blockNumber < previous.blockNumber || observation.blockTime < previous.blockTime) return null;

  const swaps = tape.swaps.filter((s) => s && s.blockNumber > previous.blockNumber && s.blockNumber <= observation.blockNumber)
    .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const out = [];
  let blockNumber = previous.blockNumber;
  let blockTime = previous.blockTime;
  let lastIndex = -1;
  let lastSqrt = previous.sqrtPriceX96;
  for (const swap of swaps) {
    const quote = raw(swap.quoteRaw);
    const token = raw(swap.tokenRaw);
    const sqrt = sqrtPrice(swap.sqrtPriceX96);
    if (!natural(swap.blockNumber) || !natural(swap.logIndex) || !natural(swap.blockTime) || swap.blockTime < blockTime ||
      swap.blockTime > observation.blockTime || (swap.blockNumber === blockNumber && swap.logIndex <= lastIndex) ||
      (swap.side !== 'buy' && swap.side !== 'sell') || quote === null || token === null || sqrt === null ||
      !HASH.test(swap.txHash) || !ADDRESS.test(swap.trader)) return null;
    const outside = swap.ours !== true && !ex.has(swap.trader.toLowerCase()) && quote > 0n && token > 0n;
    out.push({ ...swap, outside, quote, token, sqrt, previousSqrt: BigInt(lastSqrt) });
    blockNumber = swap.blockNumber;
    blockTime = swap.blockTime;
    lastIndex = swap.logIndex;
    lastSqrt = sqrt.toString();
  }
  return lastSqrt === observation.sqrtPriceX96 ? out : null;
}

// The caller commits this decision and the updated paper balances in one write. Observation time
// comes from pinned blocks, and continuity must be re-established after outages.
function decideManagedLiquidity({ state = {}, read, tape, poolInfo, settings = {}, safe, fundingAvailable, settlementAvailable,
  tradingAddress, excluded, reserveAvailable }) {
  const position = state.position;
  const next = { ...state, position: position ?? null };
  const wait = (reason) => ({ action: 'wait', reason, state: { ...next, quietSinceSec: null }, swaps: null });
  if (settings.enabled !== true && !position) return wait('disabled');

  const observation = observationOf(read);
  const previous = observationOf(state.observation);
  const maxGapSec = settings.maxGapSec ?? DEFAULT_MAX_GAP_SEC;
  const gap = !natural(maxGapSec) || maxGapSec <= 0 || (previous && observation && observation.blockTime - previous.blockTime > maxGapSec);
  const oldRead = previous && observation && (observation.blockNumber < previous.blockNumber || observation.blockTime < previous.blockTime);
  const swaps = observation === null || oldRead ? null : observedSwaps({ previous: gap ? null : previous, observation, tape, tradingAddress, excluded });
  if (swaps !== null) next.observation = observation;
  const canSettle = settlementAvailable === true && swaps !== null;
  const continuous = swaps !== null && previous !== null && !gap;
  let baseReason = null;
  if (settings.enabled !== true) baseReason = 'disabled';
  else if (safe !== true) baseReason = 'unsafe_market';
  else if (fundingAvailable !== true) baseReason = 'funding_unavailable';
  else if (settlementAvailable !== true) baseReason = 'settlement_unavailable';
  else if (swaps === null) baseReason = 'market_data_unavailable';
  else if (!poolSupportsLiquidity(read, poolInfo)) baseReason = 'pool_lp_unavailable';
  else if (gap) baseReason = 'observation_gap';

  if (position) {
    const entered = sqrtPrice(position.entrySqrtPriceX96);
    const end = observation && sqrtPrice(observation.sqrtPriceX96);
    const sawBuy = swaps?.some((s) => s.outside && s.side === 'buy');
    const moved = entered !== null && end !== null && (priceMoved(entered, end, poolInfo.quoteIsCurrency0) ||
      swaps?.some((s) => priceMoved(entered, s.sqrt, poolInfo.quoteIsCurrency0)));
    const reason = state.removeReason || baseReason || (!continuous && 'market_data_unavailable') ||
      (sawBuy && 'outside_buy') || (moved && 'price_move') || null;
    const action = reason ? (canSettle ? 'withdraw' : 'wait') : 'hold';
    return { action, reason: reason || 'position_open', state: { ...next, quietSinceSec: null, removeReason: reason }, swaps: continuous ? swaps : null };
  }

  next.removeReason = null;
  // A recovered, complete observation can anchor a new quiet period after a long gap.
  if (baseReason && baseReason !== 'observation_gap') return wait(baseReason);
  if (!reserveAvailable) return wait('reserves_unavailable');
  const minQuote = raw(settings.minOutsideQuoteRaw);
  if (minQuote === null || minQuote <= 0n || !natural(maxGapSec) || maxGapSec <= 0) return wait('invalid_settings');
  const now = observation.blockTime;
  const priorQuiet = state.quietSinceSec;
  let quietSinceSec = continuous && natural(priorQuiet) && priorQuiet <= now ? priorQuiet : now;
  for (const swap of swaps) {
    if (swap.outside && swap.quote >= minQuote) quietSinceSec = Math.max(quietSinceSec, swap.blockTime);
  }
  return {
    action: now - quietSinceSec >= QUIET_SEC ? 'place' : 'wait',
    reason: now - quietSinceSec >= QUIET_SEC ? 'quiet_period_complete' : 'quiet_period',
    state: { ...next, quietSinceSec },
    swaps,
  };
}

module.exports = { decideManagedLiquidity, QUIET_SEC };
