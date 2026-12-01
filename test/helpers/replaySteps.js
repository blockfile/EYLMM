'use strict';
// Synthetic replay steps in buildSteps' shape (Task 10) for the run and stress tests: one pool,
// the token as currency0 against an 18-decimal ERC-20 quote (POOL_META), one recorded swap a step.
const { midFromSqrt } = require('../../src/market/price');

const POOL_META = Object.freeze({ poolId: `0x${'ab'.repeat(32)}`, quoteIsCurrency0: false, quoteDecimals: 18, tokenDecimals: 18, quoteIsNative: false });
const T0 = Date.UTC(2026, 10, 2) / 1000; // 2026-11-02 00:00 UTC
const TRADERS = Object.freeze(['trader-a', 'trader-b', 'trader-c', 'trader-d', 'trader-e']);
const E18 = 10n ** 18n;
const raw = (x) => ((BigInt(Math.round(x * 1e6)) * E18) / 1_000_000n).toString();

// The pool's sqrtPriceX96 for a mid (quote per token), encoded as the fake chain encodes it.
function sqrtOf(mid, meta = POOL_META) {
  const scale = 10 ** (meta.tokenDecimals - meta.quoteDecimals);
  const raw1per0 = meta.quoteIsCurrency0 ? scale / mid : mid / scale;
  return BigInt(Math.round(Math.sqrt(raw1per0) * 2 ** 48)) * (1n << 48n);
}

// mids[i] is the price at step i. Each step records one swap of `swapQuote` quote at its own time,
// sides alternating and five traders taking turns, so no anomaly fires and the pool's volume is
// swapQuote a step. liquidity is a bigint on the step and a decimal string on the swap, as stored;
// so is sqrtPriceX96. feePips is the hook's fee, lpFeePips the pool's own LP fee (0 below its line).
function stepsFrom(mids, { startSec = T0, stepSec = 15, liquidity = 10n ** 24n, feePips = 2000, lpFeePips = 0, swapQuote = 100, meta = POOL_META } = {}) {
  return mids.map((m, i) => {
    const sqrtPriceX96 = sqrtOf(m, meta);
    const mid = midFromSqrt(sqrtPriceX96, meta);
    const t = startSec + i * stepSec;
    const blockNumber = 1000 + i;
    const swaps = swapQuote > 0 ? [{
      txHash: `0x${(i + 1).toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber, blockTime: t,
      trader: TRADERS[i % TRADERS.length], side: i % 2 ? 'sell' : 'buy',
      quote: swapQuote, token: swapQuote / mid, quoteRaw: raw(swapQuote), tokenRaw: raw(swapQuote / mid),
      priceAfter: mid, feeRaw: null, protocolPartRaw: null, ours: false,
      sqrtPriceX96: sqrtPriceX96.toString(), liquidity: liquidity.toString(), tick: 0, lpFeePips,
    }] : [];
    return { t, mid, sqrtPriceX96, liquidity, feePips, lpFeePips, tick: 0, blockNumber, swaps };
  });
}

// n prices from f(i), i the step index.
const midsOf = (n, f) => Array.from({ length: n }, (_, i) => f(i));

module.exports = { POOL_META, T0, TRADERS, sqrtOf, stepsFrom, midsOf };
