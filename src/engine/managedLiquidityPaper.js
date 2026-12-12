'use strict';
const {
  MAX_UINT128, MIN_TICK, MAX_TICK, min, max, raw, sqrtPrice, validTick, sqrtAtTick, tickAtSqrt,
  amountDelta, positionAmounts, quoteValue,
} = require('./managedLiquidityMath');

const PIPS = 1_000_000n;
// The stage-3 paper adapter models a shared 130k base with 130k to mint, 90k for the token leg
// and 90k to burn. One both-sided position uses these estimates and the pinned block's base fee.
const MINT_GAS = 350_000n;
const BURN_GAS = 220_000n;

function positionData(position) {
  if (!position || !validTick(position.tickLower) || !validTick(position.tickUpper) || position.tickLower >= position.tickUpper ||
    typeof position.quoteIsCurrency0 !== 'boolean') return null;
  const liquidity = raw(position.liquidity);
  const feeQuoteRaw = raw(position.feeQuoteRaw);
  const feeTokenRaw = raw(position.feeTokenRaw);
  const originalQuoteRaw = raw(position.originalQuoteRaw);
  const originalTokenRaw = raw(position.originalTokenRaw);
  if (!(liquidity > 0n && liquidity <= MAX_UINT128) || [feeQuoteRaw, feeTokenRaw, originalQuoteRaw, originalTokenRaw].includes(null)) return null;
  return { liquidity, feeQuoteRaw, feeTokenRaw, originalQuoteRaw, originalTokenRaw,
    lo: sqrtAtTick(position.tickLower), hi: sqrtAtTick(position.tickUpper), quoteIsCurrency0: position.quoteIsCurrency0 };
}

function managedLiquidityHoldings(position, sqrtPriceX96) {
  const p = positionData(position);
  const sqrt = sqrtPrice(sqrtPriceX96);
  if (!p || sqrt === null) return null;
  const principal = positionAmounts(sqrt, p.lo, p.hi, p.liquidity, p.quoteIsCurrency0);
  return {
    quoteRaw: principal.quoteRaw + p.feeQuoteRaw, tokenRaw: principal.tokenRaw + p.feeTokenRaw,
    quotePrincipalRaw: principal.quoteRaw, tokenPrincipalRaw: principal.tokenRaw,
    feeQuoteRaw: p.feeQuoteRaw, feeTokenRaw: p.feeTokenRaw,
  };
}

function paperReserves({ settings, reserves = {}, read }) {
  const cap = raw(settings.maxQuoteRaw);
  const minPosition = raw(settings.minPositionQuoteRaw ?? 0n);
  const creatorQuote = raw(reserves.creatorFeeQuoteRaw);
  const tokens = raw(reserves.tokenRaw);
  const gas = raw(reserves.gasQuoteRaw);
  const baseFee = raw(read?.baseFeePerGas);
  const mintGas = baseFee === null ? null : baseFee * MINT_GAS;
  const burnGas = baseFee === null ? null : baseFee * BURN_GAS;
  const canBurn = burnGas > 0n && gas !== null && gas >= burnGas;
  const quote = cap === null || creatorQuote === null ? null : min(cap, creatorQuote);
  const canMint = canBurn && mintGas > 0n && gas >= mintGas + burnGas && quote > 0n && tokens > 0n && minPosition !== null && cap >= minPosition;
  return { quote, tokens, cap, minPosition, mintGas, burnGas, canMint, canBurn };
}

function mintPaperPosition({ read, poolInfo, budget }) {
  const sqrt = sqrtPrice(read.sqrtPriceX96);
  const { tickSpacing: spacing } = poolInfo.key;
  const center = Math.round(tickAtSqrt(sqrt) / spacing) * spacing;
  const tickLower = Math.max(center - 2 * spacing, Math.ceil(MIN_TICK / spacing) * spacing);
  const tickUpper = Math.min(center + 2 * spacing, Math.floor(MAX_TICK / spacing) * spacing);
  const lo = sqrtAtTick(tickLower);
  const hi = sqrtAtTick(tickUpper);
  if (sqrt <= lo || sqrt >= hi) return null;
  const quoteIsCurrency0 = poolInfo.quoteIsCurrency0;
  const owed = (liquidity) => positionAmounts(sqrt, lo, hi, liquidity, quoteIsCurrency0, true);
  const fits = (amounts) => amounts.quoteRaw <= budget.quote && amounts.tokenRaw <= budget.tokens &&
    quoteValue(amounts, sqrt, quoteIsCurrency0) <= budget.cap;

  // Bound a position by each currency reserve and the combined quote-value cap. Round the deposit
  // up as the pool does. The per-tick bound is the v4 gross cap before other positions at that tick.
  const tickCount = Math.floor(MAX_TICK / spacing) - Math.floor(MIN_TICK / spacing) + 1;
  let below = 0n;
  let above = MAX_UINT128 / BigInt(tickCount);
  while (below < above) {
    const candidate = (below + above + 1n) / 2n;
    if (fits(owed(candidate))) below = candidate;
    else above = candidate - 1n;
  }
  if (below <= 0n) return null;
  const deposit = owed(below);
  if (quoteValue(deposit, sqrt, quoteIsCurrency0) < budget.minPosition) return null;
  const principal = positionAmounts(sqrt, lo, hi, below, quoteIsCurrency0);
  if (principal.quoteRaw === 0n || principal.tokenRaw === 0n) return null;
  return {
    poolId: poolInfo.poolId.toLowerCase(), quoteIsCurrency0, tickLower, tickUpper, liquidity: below.toString(),
    openedBlockNumber: read.blockNumber, openedBlockTime: read.blockTime, entrySqrtPriceX96: sqrt.toString(),
    depositQuoteRaw: deposit.quoteRaw.toString(), depositTokenRaw: deposit.tokenRaw.toString(),
    originalQuoteRaw: principal.quoteRaw.toString(), originalTokenRaw: principal.tokenRaw.toString(),
    feeQuoteRaw: '0', feeTokenRaw: '0',
  };
}

// Estimate the share of fees along an observed swap path. The seed gives a lower bound for the
// share of the path our liquidity would have seen after diluting the existing position(s). Skip
// an estimate when the overlapping path lacks that bound, or Uniswap charges a core protocol fee.
function feeFromSwap({ p, swap, read }) {
  const lpFee = swap.lpFeePips;
  if (!swap.outside || lpFee !== read.lpFeePips || !Number.isInteger(lpFee) || lpFee <= 0 || lpFee >= Number(PIPS)) return 0n;
  const currency0In = (swap.side === 'buy') === p.quoteIsCurrency0;
  const protocolFee = currency0In ? read.coreProtocolFeeZeroForOne : read.coreProtocolFeeOneForZero;
  if (protocolFee !== 0 || (currency0In ? swap.sqrt >= swap.previousSqrt : swap.sqrt <= swap.previousSqrt)) return 0n;
  const lo = max(p.lo, min(swap.previousSqrt, swap.sqrt));
  const hi = min(p.hi, max(swap.previousSqrt, swap.sqrt));
  const seed = raw(read.seedLiquidity);
  if (hi <= lo || !(seed > 0n) || !validTick(read.seedTickLower) || !validTick(read.seedTickUpper) ||
    lo < sqrtAtTick(read.seedTickLower) || hi > sqrtAtTick(read.seedTickUpper)) return 0n;
  const input = swap.side === 'buy' ? swap.quote : swap.token;
  const pips = BigInt(lpFee);
  const netInPosition = amountDelta(lo, hi, p.liquidity, currency0In);
  const lowerShare = (netInPosition * pips * seed) / ((PIPS - pips) * (seed + p.liquidity));
  return min(lowerShare, (input * pips) / PIPS);
}

function markPaperPosition(position, { swaps, read }) {
  const p = positionData(position);
  if (!p) return null;
  // A missing stretch of swaps can hide an exit from the range and a return. Previously observed
  // fees stay earned. A later return to the entry proportions cannot restore original principal.
  let originalQuote = swaps === null ? 0n : p.originalQuoteRaw;
  let originalToken = swaps === null ? 0n : p.originalTokenRaw;
  let quoteFees = p.feeQuoteRaw;
  let tokenFees = p.feeTokenRaw;
  const mark = (sqrt) => {
    const principal = positionAmounts(sqrt, p.lo, p.hi, p.liquidity, p.quoteIsCurrency0);
    originalQuote = min(originalQuote, principal.quoteRaw);
    originalToken = min(originalToken, principal.tokenRaw);
  };
  for (const swap of swaps ?? []) {
    mark(swap.sqrt);
    const fee = feeFromSwap({ p, swap, read });
    if (swap.side === 'buy') quoteFees += fee;
    else tokenFees += fee;
  }
  const end = sqrtPrice(read?.sqrtPriceX96);
  if (swaps !== null && end !== null) mark(end);
  return { ...position, originalQuoteRaw: originalQuote.toString(), originalTokenRaw: originalToken.toString(),
    feeQuoteRaw: quoteFees.toString(), feeTokenRaw: tokenFees.toString() };
}

module.exports = { managedLiquidityHoldings, paperReserves, mintPaperPosition, markPaperPosition };
