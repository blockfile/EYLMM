'use strict';

// Uniswap v4 TickMath and SqrtPriceMath, adapted from feat/stage-3's paper bands.
const Q96 = 1n << 96n;
const Q192 = Q96 * Q96;
const MAX_UINT128 = (1n << 128n) - 1n;
const MIN_TICK = -887272;
const MAX_TICK = 887272;
const MIN_SQRT_PRICE = 4295128739n;
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;

const FACTORS = [
  0xfffcb933bd6fad37aa2d162d1a594001n, 0xfff97272373d413259a46990580e213an,
  0xfff2e50f5f656932ef12357cf3c7fdccn, 0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c7900a88aedcffc83b479aa3a4n, 0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n, 0xa9f746462d870fdf8a65dc1f90e061e5n,
  0x70d869a156d2a1b890bb3df62baf32f7n, 0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n,
];

const min = (a, b) => a < b ? a : b;
const max = (a, b) => a > b ? a : b;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const validTick = (n) => Number.isInteger(n) && n >= MIN_TICK && n <= MAX_TICK;

function raw(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'string' && /^\d{1,78}$/.test(value)) return BigInt(value);
  return null;
}

function sqrtPrice(value) {
  const p = raw(value);
  return p !== null && p >= MIN_SQRT_PRICE && p < MAX_SQRT_PRICE ? p : null;
}

function sqrtAtTick(tick) {
  if (!validTick(tick)) throw new Error(`Invalid v4 tick ${tick}`);
  const abs = Math.abs(tick);
  let ratio = 1n << 128n;
  for (let bit = 0; bit < FACTORS.length; bit++) {
    if (abs & (1 << bit)) ratio = (ratio * FACTORS[bit]) >> 128n;
  }
  if (tick > 0) ratio = ((1n << 256n) - 1n) / ratio;
  return ceilDiv(ratio, 1n << 32n);
}

function tickAtSqrt(sqrt) {
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (sqrtAtTick(mid) <= sqrt) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function amountDelta(lo, hi, liquidity, currency0, roundUp = false) {
  const n = liquidity * (hi - lo) * (currency0 ? Q96 : 1n);
  const d = currency0 ? lo * hi : Q96;
  return roundUp ? ceilDiv(n, d) : n / d;
}

function positionAmounts(sqrt, lo, hi, liquidity, quoteIsCurrency0, roundUp = false) {
  const p = max(lo, min(hi, sqrt));
  const amount0 = amountDelta(p, hi, liquidity, true, roundUp);
  const amount1 = amountDelta(lo, p, liquidity, false, roundUp);
  return quoteIsCurrency0 ? { quoteRaw: amount0, tokenRaw: amount1 } : { quoteRaw: amount1, tokenRaw: amount0 };
}

function quoteValue({ quoteRaw, tokenRaw }, sqrt, quoteIsCurrency0) {
  const squared = sqrt * sqrt;
  return quoteRaw + (quoteIsCurrency0 ? ceilDiv(tokenRaw * Q192, squared) : ceilDiv(tokenRaw * squared, Q192));
}

module.exports = { MAX_UINT128, MIN_TICK, MAX_TICK, min, max, raw, sqrtPrice, validTick, sqrtAtTick, tickAtSqrt, amountDelta, positionAmounts, quoteValue };
