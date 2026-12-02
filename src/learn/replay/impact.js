'use strict';
const { toRaw, midFromSqrt, impactBps } = require('../../market/price');
const { MULTS, REFUSED_BPS } = require('../../market/depth');
const { buyDirection, sellDirection } = require('../../montra/trade');
const { poolMetaOf, sqrtOfSwap, liquidityOf, feePipsOf, lpFeePipsOf } = require('./market');

// Pricing a hypothetical trade (spec 7.2) with Uniswap v4's own integer math on one liquidity
// range: SqrtPriceMath and SwapMath.computeSwapStep (exact input, the target not reached), so a
// trade the replay prices delivers what v4 would deliver at that sqrtPriceX96, liquidity and fees,
// to the unit. A Montra trade pays two fees, which compound (docs 1432):
// - the hook's, h (feePips), outside v4's Swap amounts (docs 911);
// - the pool's own LP fee, lp (lpFeePips: Swap's `fee`, docs 1150), zero until the pool's LP line.
//   v4 charges it on what the pool swaps: amountRemainingLessFee = floor(amount × (1e6 − lp) / 1e6)
//   moves the price, and the rest is the LP's.
// An exact-input buy pays the hook's fee = amountIn × h / 1e6 off its quote first (docs 921), then
// the pool charges its LP fee on the rest and swaps what is left. An exact-input sell pays the LP
// fee on the token in before the pool swaps it, and the hook takes fee = quoteOut × h / 1e6 from the
// quote the pool pays out (docs 923). Every fee is floored.
const Q96 = 1n << 96n;
const U256 = 1n << 256n;
const PIPS = 1_000_000n;
const MIN_SQRT_PRICE = 4295128739n; // TickMath.MIN_SQRT_PRICE
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n; // TickMath.MAX_SQRT_PRICE

const divUp = (a, b) => a / b + (a % b === 0n ? 0n : 1n);

// SqrtPriceMath.getNextSqrtPriceFromAmount0RoundingUp(sqrtP, liquidity, amount, add = true).
function nextFromAmount0(sqrtP, liquidity, amount) {
  if (amount === 0n) return sqrtP;
  const numerator1 = liquidity << 96n;
  const product = amount * sqrtP;
  if (product < U256 && numerator1 + product < U256) return divUp(numerator1 * sqrtP, numerator1 + product);
  return divUp(numerator1, numerator1 / sqrtP + amount);
}

// SqrtPriceMath.getNextSqrtPriceFromAmount1RoundingDown(sqrtP, liquidity, amount, add = true).
const nextFromAmount1 = (sqrtP, liquidity, amount) => sqrtP + (amount * Q96) / liquidity;

// SqrtPriceMath.getAmount0Delta / getAmount1Delta, rounded down (an exact-input step's output).
function amount0Delta(a, b, liquidity) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return ((liquidity << 96n) * (hi - lo)) / hi / lo;
}
function amount1Delta(a, b, liquidity) {
  return (liquidity * (a < b ? b - a : a - b)) / Q96;
}

function refused(message) {
  const err = new Error(message);
  err.refused = true; // what the pool would revert: PartialFillRejected at the price limit
  return err;
}

// One exact-input v4 swap step that ends inside the range: the whole amount goes in, the LP fee
// (pips) taken from it first, as SwapMath.computeSwapStep does.
function swapExactIn(sqrtP, liquidity, amountIn, zeroForOne, lpFee) {
  const lessFee = (amountIn * (PIPS - lpFee)) / PIPS; // amountRemainingLessFee
  const next = zeroForOne ? nextFromAmount0(sqrtP, liquidity, lessFee) : nextFromAmount1(sqrtP, liquidity, lessFee);
  if (zeroForOne ? next <= MIN_SQRT_PRICE : next >= MAX_SQRT_PRICE) throw refused('quoteOut: the trade would run the price past v4\'s limit');
  const amountOut = zeroForOne ? amount1Delta(next, sqrtP, liquidity) : amount0Delta(sqrtP, next, liquidity);
  return { amountOut, next };
}

const isPips = (x) => Number.isInteger(x) && x >= 0 && x < 1e6;

// What an exact-input trade of amountInRaw delivers at this pool state, after both fees. lpFeePips
// is required (0 below the LP line), so no caller prices a pool past its line without it.
// → { amountOutRaw, feeRaw (the hook's, in the quote), sqrtPriceAfterX96, impactBps (stage 1's
// impactBps against the state's own mid and the pool's total fee, feePips + lpFeePips, as poolView's
// totalFee reads) }. 'buy' spends quote, 'sell' spends token.
function quoteOut({ sqrtPriceX96, liquidity, feePips, lpFeePips, side, amountInRaw, poolMeta }) {
  if (side !== 'buy' && side !== 'sell') throw new Error(`quoteOut: side must be buy or sell, got "${side}"`);
  if (typeof poolMeta.quoteIsCurrency0 !== 'boolean') throw new Error('quoteOut: poolMeta.quoteIsCurrency0 must be a boolean');
  const sqrtP = BigInt(sqrtPriceX96);
  const L = BigInt(liquidity);
  const amountIn = BigInt(amountInRaw);
  if (sqrtP < MIN_SQRT_PRICE || sqrtP >= MAX_SQRT_PRICE) throw new Error(`quoteOut: sqrtPriceX96 ${sqrtP} is outside v4's range`);
  if (L <= 0n) throw refused(`quoteOut: liquidity must be above 0, got ${L}`); // a pool with no liquidity prices nothing: a refusal, as a trade past v4's price limit
  if (amountIn < 0n) throw new Error(`quoteOut: amountInRaw must be >= 0, got ${amountIn}`);
  if (!isPips(feePips)) throw new Error(`quoteOut: feePips must be a whole number from 0 to 999999, got ${feePips}`);
  if (!isPips(lpFeePips)) throw new Error(`quoteOut: lpFeePips must be a whole number from 0 to 999999, got ${lpFeePips}`);
  if (feePips + lpFeePips >= 1e6) throw new Error(`quoteOut: feePips + lpFeePips must be under 1000000, got ${feePips + lpFeePips}`);
  if (amountIn === 0n) return { amountOutRaw: 0n, feeRaw: 0n, sqrtPriceAfterX96: sqrtP, impactBps: 0 };

  const fee = BigInt(feePips);
  const lpFee = BigInt(lpFeePips);
  let amountOutRaw;
  let feeRaw;
  let next;
  if (side === 'buy') {
    feeRaw = (amountIn * fee) / PIPS; // the hook's, off the quote in, before the pool
    ({ amountOut: amountOutRaw, next } = swapExactIn(sqrtP, L, amountIn - feeRaw, buyDirection(poolMeta.quoteIsCurrency0), lpFee));
  } else {
    const r = swapExactIn(sqrtP, L, amountIn, sellDirection(poolMeta.quoteIsCurrency0), lpFee);
    feeRaw = (r.amountOut * fee) / PIPS; // the hook's, off the quote the pool paid out
    amountOutRaw = r.amountOut - feeRaw;
    next = r.next;
  }
  const mid = midFromSqrt(sqrtP, poolMeta);
  return {
    amountOutRaw, feeRaw, sqrtPriceAfterX96: next,
    impactBps: impactBps({ side, amountInRaw: amountIn, amountOutRaw, mid, totalFee: feePips + lpFeePips, poolInfo: poolMeta }),
  };
}

// The depth probe of one step, in stage 1 probeDepth's shape: a buy of P × mult quote and a sell of
// its worth in tokens at the step's mid, for mult 0.25, 1 and 4, at the step's fees (its LP fee
// too). A trade v4 would refuse is REFUSED_BPS, as a reverted probe is in stage 1.
function depthAt(step, poolMeta, probeQuote) {
  if (!(probeQuote > 0) || !(step && step.mid > 0)) throw new Error(`depthAt needs probeQuote > 0 and a step with mid > 0, got ${probeQuote} and ${step && step.mid}`);
  const impact = (side, amountInRaw) => {
    try {
      const { sqrtPriceX96, liquidity, feePips, lpFeePips } = step;
      return quoteOut({ sqrtPriceX96, liquidity, feePips, lpFeePips, side, amountInRaw, poolMeta }).impactBps;
    } catch (err) {
      if (err.refused) return REFUSED_BPS;
      throw err;
    }
  };
  return MULTS.map((mult) => ({
    mult,
    buyImpactBps: impact('buy', toRaw(probeQuote * mult, poolMeta.quoteDecimals)),
    sellImpactBps: impact('sell', toRaw((probeQuote * mult) / step.mid, poolMeta.tokenDecimals)),
  }));
}

// The own pool's state as of a block, from `swaps`, as buildSteps builds a step: the last swap at or
// before it, the last liquidity recorded, the last paired fee, and the last LP fee recorded (0 when
// none is). null when the swap, the liquidity or the fee is missing.
async function stateAtBlock(db, blockNumber, meta) {
  const col = db.collection('swaps');
  const lastOf = (extra) => col.find({ blockNumber: { $lte: blockNumber }, ...extra }, { projection: { _id: 0 } }).sort({ blockNumber: -1, logIndex: -1 }).limit(1).next();
  const [last, withLiquidity, withFee, withLpFee] = await Promise.all([
    lastOf({}), lastOf({ liquidity: { $nin: [null, ''] } }), lastOf({ feeRaw: { $ne: null } }), lastOf({ lpFeePips: { $type: 'number' } }),
  ]);
  if (!last || !withLiquidity || !withFee) return null;
  const feePips = feePipsOf(withFee);
  if (feePips === null) return null;
  const lpFeePips = withLpFee ? lpFeePipsOf(withLpFee) : 0;
  return { sqrtPriceX96: sqrtOfSwap(last, meta), liquidity: liquidityOf(withLiquidity), feePips, lpFeePips };
}

// Model error (spec 7.2): every own paper fill with blockTime in [fromSec, toSec], priced by
// quoteOut from the pool as the swaps left it at the fill's block (the block whose quote the fill
// took: its price, liquidity, the hook's fee and the pool's LP fee), against the fill's real quote,
// amountOutRaw. → { n, medianBps, p90Bps } of |model − real| / real in bps; nulls when no fill could
// be priced. A fill whose block has no swap, liquidity or fee before it is left out, as is one v4
// would refuse.
async function modelError({ db, poolInfo, fromSec, toSec }) {
  const meta = poolMetaOf(poolInfo);
  const fills = await db.collection('trades')
    .find({ mode: 'paper', status: 'filled', blockTime: { $gte: fromSec, $lte: toSec } }, { projection: { _id: 0 } })
    .sort({ blockTime: 1, id: 1 }).toArray();
  const errors = [];
  for (const t of fills) {
    const real = BigInt(t.amountOutRaw ?? 0);
    if (real <= 0n || !Number.isInteger(t.blockNumber)) continue;
    const state = await stateAtBlock(db, t.blockNumber, meta);
    if (!state) continue;
    let model;
    try {
      model = quoteOut({ ...state, side: t.side, amountInRaw: BigInt(t.amountInRaw), poolMeta: meta });
    } catch (err) {
      if (err.refused) continue;
      throw err;
    }
    const diff = model.amountOutRaw > real ? model.amountOutRaw - real : real - model.amountOutRaw;
    errors.push((Number(diff) / Number(real)) * 1e4);
  }
  if (!errors.length) return { n: 0, medianBps: null, p90Bps: null };
  errors.sort((a, b) => a - b);
  const n = errors.length;
  const medianBps = n % 2 ? errors[(n - 1) / 2] : (errors[n / 2 - 1] + errors[n / 2]) / 2;
  const p90Bps = errors[Math.ceil(0.9 * n) - 1]; // nearest rank
  return { n, medianBps, p90Bps };
}

module.exports = { quoteOut, depthAt, modelError, MIN_SQRT_PRICE, MAX_SQRT_PRICE };
