'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { keccak256, toUtf8Bytes } = require('ethers');
const { toNum, toRaw, midFromSqrt, impactBps, priceMoveBps, shortHash } = require('./price');

const Q96 = 2n ** 96n;
const near = (a, b, rel = 1e-12) => assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(b)), `${a} != ${b}`);

test('toNum and toRaw convert between raw units and whole units', () => {
  assert.equal(toNum(1_500_000_000_000_000_000n, 18), 1.5);
  assert.equal(toNum(1234567n, 6), 1.234567);
  assert.equal(toRaw('1.5', 18), 1_500_000_000_000_000_000n);
  assert.equal(toRaw(' 2 ', 6), 2_000_000n);
  assert.equal(toRaw(0.25, 6), 250_000n);
  assert.equal(toRaw(1e-7, 18), 100_000_000_000n, 'a small number is not written in exponent form');
  assert.equal(toRaw('1.23456789', 6), 1_234_567n, 'extra digits are cut, not rounded up');
  assert.equal(toRaw('7.9', 0), 7n);
  assert.equal(toRaw(toNum(123_456_789n, 9), 9), 123_456_789n);
  assert.throws(() => toRaw('1e3', 18), /not a decimal/);
  assert.throws(() => toRaw(NaN, 18), /not a finite number/);
});

test('toRaw cuts number input past the decimals, never rounds it up', () => {
  assert.equal(toRaw(1.2345679, 6), 1_234_567n);
  assert.equal(toRaw(0.9999999, 6), 999_999n);
  assert.equal(toRaw(1.9999999, 0), 1n);
});

test('toRaw takes any finite number in plain decimal, never exponent form', () => {
  assert.equal(toRaw(1e21, 18), 10n ** 39n);
  assert.equal(toRaw(1.5e20, 0), 150n * 10n ** 18n);
  assert.equal(toRaw(-2.5, 1), -25n);
  assert.equal(toRaw(1e-7, 18), 100_000_000_000n);
  assert.throws(() => toRaw(Infinity, 18), /not a finite number/);
});

test('midFromSqrt is quote per token, whichever currency the quote is', () => {
  // sqrtPriceX96 = 2·2⁹⁶: currency1 per currency0 is 4 in raw units.
  const sqrt = 2n * Q96;
  near(midFromSqrt(sqrt, { quoteIsCurrency0: true, tokenDecimals: 18, quoteDecimals: 18 }), 0.25); // 4 tokens per quote
  near(midFromSqrt(sqrt, { quoteIsCurrency0: false, tokenDecimals: 18, quoteDecimals: 18 }), 4); // 4 quote per token
});

test('midFromSqrt adjusts for decimals both ways round', () => {
  // A 6-decimal quote as currency0 and an 18-decimal token: 4e12 raw token per raw quote = 4 tokens per quote.
  near(midFromSqrt(2_000_000n * Q96, { quoteIsCurrency0: true, tokenDecimals: 18, quoteDecimals: 6 }), 0.25);
  // An 18-decimal token as currency0 and a 6-decimal quote: 4e-12 raw quote per raw token = 4 quote per token.
  near(midFromSqrt(Q96 * 2n / 1_000_000n, { quoteIsCurrency0: false, tokenDecimals: 18, quoteDecimals: 6 }), 4, 1e-9);
});

const POOL = { tokenDecimals: 18, quoteDecimals: 18 };

test('impactBps is zero when the output is exactly the fee-adjusted mid', () => {
  // mid 0.5 quote per token, 1% fee: a buy of 100 quote gets 100 × 2 × 0.99 = 198 tokens.
  assert.equal(impactBps({ side: 'buy', amountInRaw: toRaw('100', 18), amountOutRaw: toRaw('198', 18), mid: 0.5, totalFee: 10_000, poolInfo: POOL }), 0);
  // A sell of 100 tokens gets 100 × 0.5 × 0.99 = 49.5 quote.
  assert.equal(impactBps({ side: 'sell', amountInRaw: toRaw('100', 18), amountOutRaw: toRaw('49.5', 18), mid: 0.5, totalFee: 10_000, poolInfo: POOL }), 0);
});

test('impactBps measures the shortfall beyond the fee', () => {
  // 1% short of the fee-adjusted output is 100 bps.
  near(impactBps({ side: 'buy', amountInRaw: toRaw('100', 18), amountOutRaw: toRaw('196.02', 18), mid: 0.5, totalFee: 10_000, poolInfo: POOL }), 100, 1e-9);
  near(impactBps({ side: 'sell', amountInRaw: toRaw('100', 18), amountOutRaw: toRaw('49.005', 18), mid: 0.5, totalFee: 10_000, poolInfo: POOL }), 100, 1e-9);
  // Decimals follow the side: a buy spends quote (6 dec) and gets token (18 dec).
  near(impactBps({ side: 'buy', amountInRaw: 100_000_000n, amountOutRaw: toRaw('196.02', 18), mid: 0.5, totalFee: 10_000, poolInfo: { tokenDecimals: 18, quoteDecimals: 6 } }), 100, 1e-9);
  assert.equal(impactBps({ side: 'buy', amountInRaw: 0n, amountOutRaw: 0n, mid: 0.5, totalFee: 10_000, poolInfo: POOL }), 0);
  assert.throws(() => impactBps({ side: 'hold', amountInRaw: 1n, amountOutRaw: 1n, mid: 1, totalFee: 0, poolInfo: POOL }), /side must be buy or sell/);
  assert.throws(() => impactBps({ side: 'buy', amountInRaw: 1n, amountOutRaw: 1n, mid: 0, totalFee: 0, poolInfo: POOL }), /mid must be above 0/);
});

test('shortHash is t_ and 10 hex of keccak256 of the lowercased address', () => {
  const addr = '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC';
  const h = shortHash(addr);
  assert.match(h, /^t_[0-9a-f]{10}$/);
  assert.equal(h, `t_${keccak256(toUtf8Bytes(addr.toLowerCase())).slice(2, 12)}`);
  assert.equal(shortHash(addr.toLowerCase()), h);
  assert.notEqual(shortHash('0x0000000000000000000000000000000000000001'), h);
  assert.equal(shortHash(null), null);
});

test('priceMoveBps: a fill\'s slippage against the mid becomes the price move, ((1 + i/1e4)^2 - 1) * 1e4', () => {
  assert.equal(priceMoveBps(0), 0);
  near(priceMoveBps(100), 201);
  near(priceMoveBps(79), 158.6241);
  assert.equal(priceMoveBps(-5), 0, 'a negative impact is no move');
  assert.equal(priceMoveBps(-500), 0);
  for (const bad of [NaN, null, undefined, 'x', Infinity]) assert.ok(Number.isNaN(priceMoveBps(bad)), `${bad} stays unknown`);
});
