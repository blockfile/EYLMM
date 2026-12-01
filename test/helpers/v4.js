'use strict';
// Uniswap v4 numbers for tests. liquidityForDepth: the single-range liquidity whose virtual quote
// reserve is `depthQuote` whole quote units at this price, L·√P of currency1 or L/√P of currency0
// (√P = sqrtPriceX96 / 2^96). A trade of q quote into it moves the price by about q / depthQuote,
// which is what liveWorld's linear model charges (out = q/mid × (1 − fee) × (1 − q/depthQuote)):
// the two agree to first order, and differ by about (q / depthQuote)² beyond it.
const { toRaw } = require('../../src/market/price');

const Q96 = 1n << 96n;

function liquidityForDepth({ sqrtPriceX96, depthQuote, quoteDecimals, quoteIsCurrency0 }) {
  const reserve = toRaw(depthQuote, quoteDecimals);
  const s = BigInt(sqrtPriceX96);
  return quoteIsCurrency0 ? (reserve * s) / Q96 : (reserve * Q96) / s;
}

module.exports = { liquidityForDepth, Q96 };
