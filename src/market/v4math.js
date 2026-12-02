'use strict';

// Uniswap v4's integer maths, exact, in bigint (spec §A1.4): TickMath (getSqrtPriceAtTick, and
// getTickAtSqrtPrice by bisection over it, which gives the same greatest-tick answer),
// SqrtPriceMath (the amount deltas and the next price from an exact input) and LiquidityAmounts.
// The replay (src/learn/replay/impact.js) and the bands (src/bands/) share this one copy.

const Q96 = 1n << 96n;
const U256 = 1n << 256n;
const MAX_U256 = U256 - 1n;
const MIN_TICK = -887272;
const MAX_TICK = 887272;
const MIN_SQRT_PRICE = 4295128739n; // TickMath.MIN_SQRT_PRICE
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n; // TickMath.MAX_SQRT_PRICE

const mulDiv = (a, b, d) => (a * b) / d;
const mulDivUp = (a, b, d) => {
  const p = a * b;
  return p / d + (p % d === 0n ? 0n : 1n);
};
const divUp = (a, b) => a / b + (a % b === 0n ? 0n : 1n);
const ordered = (a, b) => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? [x, y] : [y, x];
};

// TickMath.getSqrtPriceAtTick's factors: bit k of |tick| multiplies by 2^128 / sqrt(1.0001^(2^k)).
const FACTORS = [
  [0x2n, 0xfff97272373d413259a46990580e213an], [0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n], [0x10n, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20n, 0xff973b41fa98c081472e6896dfb254c0n], [0x40n, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80n, 0xfe5dee046a99a2a811c461f1969c3053n], [0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200n, 0xf987a7253ac413176f2b074cf7815e54n], [0x400n, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n], [0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n], [0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000n, 0x31be135f97d08fd981231505542fcfa6n], [0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000n, 0x5d6af8dedb81196699c329225ee604n], [0x40000n, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000n, 0x48a170391f7dc42444e8fa2n],
];

function sqrtAtTick(tick) {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`sqrtAtTick: tick ${tick} is outside ${MIN_TICK}..${MAX_TICK}`);
  const abs = BigInt(Math.abs(tick));
  let ratio = (abs & 0x1n) !== 0n ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  for (const [bit, factor] of FACTORS) if ((abs & bit) !== 0n) ratio = (ratio * factor) >> 128n;
  if (tick > 0) ratio = MAX_U256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

// The greatest tick whose sqrtAtTick is at most `sqrtPriceX96` (TickMath.getTickAtSqrtPrice).
function tickAtSqrt(sqrtPriceX96) {
  const s = BigInt(sqrtPriceX96);
  if (s < MIN_SQRT_PRICE || s >= MAX_SQRT_PRICE) throw new Error(`tickAtSqrt: ${s} is outside v4's price range`);
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (sqrtAtTick(mid) <= s) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// SqrtPriceMath.getAmount0Delta / getAmount1Delta.
function amount0Delta(a, b, L, roundUp = false) {
  const [lo, hi] = ordered(a, b);
  const n1 = BigInt(L) << 96n;
  const n2 = hi - lo;
  return roundUp ? divUp(mulDivUp(n1, n2, hi), lo) : mulDiv(n1, n2, hi) / lo;
}
function amount1Delta(a, b, L, roundUp = false) {
  const [lo, hi] = ordered(a, b);
  return roundUp ? mulDivUp(BigInt(L), hi - lo, Q96) : mulDiv(BigInt(L), hi - lo, Q96);
}

// SqrtPriceMath.getNextSqrtPriceFromAmount0RoundingUp(sqrtP, L, amount, add = true).
function nextSqrtFromAmount0(sqrtP, L, amount) {
  if (amount === 0n) return sqrtP;
  const numerator1 = L << 96n;
  const product = amount * sqrtP;
  if (product < U256 && numerator1 + product < U256) return divUp(numerator1 * sqrtP, numerator1 + product);
  return divUp(numerator1, numerator1 / sqrtP + amount);
}
// SqrtPriceMath.getNextSqrtPriceFromAmount1RoundingDown(sqrtP, L, amount, add = true).
const nextSqrtFromAmount1 = (sqrtP, L, amount) => sqrtP + (amount * Q96) / L;

// LiquidityAmounts.getLiquidityForAmount0 / getLiquidityForAmount1 (spec §A3.3).
function liquidityForAmount0(sa, sb, amount0) {
  const [lo, hi] = ordered(sa, sb);
  return mulDiv(BigInt(amount0), mulDiv(lo, hi, Q96), hi - lo);
}
function liquidityForAmount1(sa, sb, amount1) {
  const [lo, hi] = ordered(sa, sb);
  return mulDiv(BigInt(amount1), Q96, hi - lo);
}

// A position's two amounts at a price: below its range all currency0, above it all currency1.
function amountsAt(sqrtP, sa, sb, L, roundUp) {
  const p = BigInt(sqrtP);
  const [lo, hi] = ordered(sa, sb);
  if (p <= lo) return { amount0: amount0Delta(lo, hi, L, roundUp), amount1: 0n };
  if (p < hi) return { amount0: amount0Delta(p, hi, L, roundUp), amount1: amount1Delta(lo, p, L, roundUp) };
  return { amount0: 0n, amount1: amount1Delta(lo, hi, L, roundUp) };
}
// What a position holds (rounded down, as a burn pays out) and what a mint owes (rounded up).
const holdingsAt = (sqrtP, sa, sb, L) => amountsAt(sqrtP, sa, sb, L, false);
const mintOwed = (sqrtP, sa, sb, L) => amountsAt(sqrtP, sa, sb, L, true);

module.exports = {
  Q96, MIN_TICK, MAX_TICK, MIN_SQRT_PRICE, MAX_SQRT_PRICE, mulDiv, mulDivUp,
  sqrtAtTick, tickAtSqrt, amount0Delta, amount1Delta, nextSqrtFromAmount0, nextSqrtFromAmount1,
  liquidityForAmount0, liquidityForAmount1, holdingsAt, mintOwed,
};
