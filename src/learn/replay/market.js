'use strict';
const { midFromSqrt } = require('../../market/price');

// Rebuilding one pool's market from its recorded swaps (spec 7.1). Pure: the caller loads the
// swaps (own: `swaps`; corpus: `corpus_swaps` of one poolId) and passes them in.
const DAY_SEC = 86_400;
const WARMUP_SEC = 21_600; // spec 7.1: the 6 h before a segment are replayed, not scored
const PIPS = 1_000_000n;
const POOL_ID = /^0x[0-9a-f]{64}$/;

const isInt = (x) => Number.isInteger(x);
const isSet = (x) => x !== undefined && x !== null && x !== '';
const utcDay = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
const byPosition = (a, b) => a.blockTime - b.blockTime || a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;

// What the replay needs to know about a pool: its id, which side the quote is, and both decimals.
// Takes a poolInfo (resolvePool) or a corpus_tokens document alike. Throws on anything malformed.
function poolMetaOf({ quoteIsCurrency0, quoteDecimals, tokenDecimals, poolId } = {}) {
  const id = String(poolId ?? '').toLowerCase();
  if (!POOL_ID.test(id)) throw new Error(`poolMetaOf: poolId must be a 32-byte hex string, got "${poolId}"`);
  if (typeof quoteIsCurrency0 !== 'boolean') throw new Error(`poolMetaOf: quoteIsCurrency0 must be a boolean, got ${quoteIsCurrency0}`);
  for (const [name, d] of [['quoteDecimals', quoteDecimals], ['tokenDecimals', tokenDecimals]]) {
    if (!isInt(d) || d < 0 || d > 36) throw new Error(`poolMetaOf: ${name} must be a whole number from 0 to 36, got ${d}`);
  }
  return Object.freeze({ poolId: id, quoteIsCurrency0, quoteDecimals, tokenDecimals });
}

// The pool's sqrtPriceX96 after a swap: the stored value (a decimal string; Task 6 keeps it on
// every row it writes or backfills), else, on a stage 1 row without one, rebuilt from priceAfter
// (midFromSqrt inverted; a double's precision, far under 1e-12 of the price).
function sqrtOfSwap(swap, poolMeta) {
  if (isSet(swap.sqrtPriceX96)) return BigInt(swap.sqrtPriceX96);
  const mid = Number(swap.priceAfter);
  if (!(Number.isFinite(mid) && mid > 0)) throw new Error(`sqrtOfSwap: swap ${swap.txHash}:${swap.logIndex} has no price`);
  const scale = 10 ** (poolMeta.tokenDecimals - poolMeta.quoteDecimals);
  const raw1per0 = poolMeta.quoteIsCurrency0 ? scale / mid : mid / scale;
  return BigInt(Math.round(Math.sqrt(raw1per0) * 2 ** 96));
}

// The swap's liquidity (Task 6 stores it as a decimal string), or null on a stage 1 row without it.
function liquidityOf(swap) {
  if (!isSet(swap.liquidity)) return null;
  return BigInt(swap.liquidity);
}

// The hook's fee rate of one swap, in pips, from its paired FeeAccrued (spec 7.1): the fee over the
// swap's input. Swap's amounts leave the hook's fee out (docs 911), so a buy's input is
// quoteRaw + feeRaw, and a sell's fee came off the quote the pool paid out, quoteRaw. Rounded to the
// nearest pip (the hook floors each fee). null when the swap has no paired fee. This is the hook's
// part alone: past the LP line the pool's own LP fee is inside Swap's amounts (lpFeePipsOf).
function feePipsOf(swap) {
  if (swap.feeRaw === undefined || swap.feeRaw === null) return null;
  const fee = BigInt(swap.feeRaw);
  const base = swap.side === 'buy' ? BigInt(swap.quoteRaw) + fee : BigInt(swap.quoteRaw);
  if (base < PIPS) return null; // under 1,000,000 raw units one pip is not resolvable: a dust swap's fee rounds to 0 and says nothing
  return Number((fee * PIPS * 2n + base) / (2n * base));
}

// The pool's own LP fee on one swap, in pips: the Swap event's `fee` (docs 1150), zero until the
// pool's LP line and the tier's after it (docs 1432). null on a row stored without it (stage 1 rows
// not yet backfilled). Throws on a malformed value.
function lpFeePipsOf(swap) {
  if (swap.lpFeePips === undefined || swap.lpFeePips === null) return null;
  const lp = swap.lpFeePips;
  if (!(Number.isInteger(lp) && lp >= 0 && lp < 1_000_000)) throw new Error(`lpFeePipsOf: swap ${swap.txHash}:${swap.logIndex} has lpFeePips ${lp}, not a whole number from 0 to 999999`);
  return lp;
}

// The UTC days of [fromSec, toSec] that a replay can score (spec 5.4): whole days only, each with
// at least minSwaps swaps, and none whose replayed span (the day and its warm-up) starts before
// the anti-snipe window ends, so every fee the replay reads is the pool's settled one (spec 7.1).
// Oldest first.
function segmentsOf({ swaps, poolMeta, fromSec, toSec, minSwaps = 20, antiSnipeUntilSec = 0, warmupSec = WARMUP_SEC }) {
  const meta = poolMetaOf(poolMeta);
  if (!isInt(fromSec) || !isInt(toSec)) throw new Error('segmentsOf needs whole fromSec and toSec');
  if (!isInt(minSwaps) || minSwaps < 0) throw new Error(`segmentsOf: minSwaps must be a whole number >= 0, got ${minSwaps}`);
  if (!isInt(warmupSec) || warmupSec < 0) throw new Error(`segmentsOf: warmupSec must be a whole number >= 0, got ${warmupSec}`);
  if (!Number.isFinite(antiSnipeUntilSec)) throw new Error(`segmentsOf: antiSnipeUntilSec must be a number (0 for none), got ${antiSnipeUntilSec}`);
  const counts = new Map();
  for (const s of swaps) {
    if (!Number.isFinite(s.blockTime)) continue;
    const day = Math.floor(s.blockTime / DAY_SEC) * DAY_SEC;
    counts.set(day, (counts.get(day) || 0) + 1);
  }
  const out = [];
  for (let start = Math.ceil(fromSec / DAY_SEC) * DAY_SEC; start + DAY_SEC <= toSec; start += DAY_SEC) {
    const swapCount = counts.get(start) || 0;
    if (swapCount < minSwaps) continue;
    if (start - warmupSec < antiSnipeUntilSec) continue;
    const day = utcDay(start);
    out.push({ id: `${meta.poolId}:${day}`, day, fromSec: start, toSec: start + DAY_SEC, swapCount });
  }
  return out;
}

// The step series of one segment (spec 7.1): a step every stepSec from fromSec − warmupSec while
// t < toSec. Each step carries the pool as the last swap at or before t left it (mid and
// sqrtPriceX96, tick, blockNumber), the last liquidity known (a swap without one carries the one
// before; before any, the first one recorded), the fee of the last swap with a paired FeeAccrued
// (before any, the first one recorded), the pool's LP fee (lpFeePips: the last one recorded, a
// swap without one carrying it; 0 before any, spec 7.2), and the swaps of (t − stepSec, t], as
// stored. Steps before the first swap have no price and are left out. scoredFrom is the index of
// the first step at or after fromSec (steps.length when there is none): the steps before it are
// warm-up.
// Pass every swap from before fromSec − warmupSec on, so the first steps have a state.
function buildSteps({ swaps, poolMeta, fromSec, toSec, stepSec, warmupSec = WARMUP_SEC }) {
  const meta = poolMetaOf(poolMeta);
  if (!isInt(fromSec) || !isInt(toSec) || fromSec >= toSec) throw new Error('buildSteps needs whole fromSec < toSec');
  if (!isInt(stepSec) || stepSec <= 0) throw new Error(`buildSteps: stepSec must be a whole number above 0, got ${stepSec}`);
  if (!isInt(warmupSec) || warmupSec < 0) throw new Error(`buildSteps: warmupSec must be a whole number >= 0, got ${warmupSec}`);
  const sorted = swaps.filter((s) => Number.isFinite(s.blockTime)).sort(byPosition);
  const firstLiquidity = sorted.map(liquidityOf).find((l) => l !== null);
  const firstFee = sorted.map(feePipsOf).find((f) => f !== null);
  if (firstLiquidity === undefined) throw new Error('buildSteps: no swap carries liquidity');
  if (firstFee === undefined) throw new Error('buildSteps: no swap carries a paired fee');

  let liquidity = firstLiquidity;
  let feePips = firstFee;
  let lpFeePips = 0;
  let last = null;
  let i = 0;
  const steps = [];
  let scoredFrom = null;
  for (let t = fromSec - warmupSec; t < toSec; t += stepSec) {
    const since = [];
    while (i < sorted.length && sorted[i].blockTime <= t) {
      const s = sorted[i];
      if (s.blockTime > t - stepSec) since.push(s);
      const l = liquidityOf(s);
      if (l !== null) liquidity = l;
      const f = feePipsOf(s);
      const lp = lpFeePipsOf(s);
      if (f !== null) feePips = f;
      // A swap with no paired fee that moves the LP fee (the first one past the LP line) moves the
      // carried hook rate by the same amount, so the total fee stays the tier's, not above it.
      else if (lp !== null && lp !== lpFeePips) feePips = Math.max(0, feePips - (lp - lpFeePips));
      if (lp !== null) lpFeePips = lp;
      last = s;
      i += 1;
    }
    if (!last) continue;
    const sqrtPriceX96 = sqrtOfSwap(last, meta);
    steps.push({
      t, mid: midFromSqrt(sqrtPriceX96, meta), sqrtPriceX96, liquidity, feePips, lpFeePips,
      tick: Number.isFinite(last.tick) ? last.tick : null, blockNumber: last.blockNumber, swaps: since,
    });
    if (scoredFrom === null && t >= fromSec) scoredFrom = steps.length - 1;
  }
  return { steps, scoredFrom: scoredFrom ?? steps.length };
}

module.exports = { poolMetaOf, segmentsOf, buildSteps, sqrtOfSwap, liquidityOf, feePipsOf, lpFeePipsOf, WARMUP_SEC, DAY_SEC };
