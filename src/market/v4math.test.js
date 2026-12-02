'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const v = require('./v4math');

const E18 = 10n ** 18n;

test('sqrtAtTick is v4 TickMath: its ends, tick 0, and the published vectors', () => {
  assert.equal(v.sqrtAtTick(0), 1n << 96n);
  assert.equal(v.sqrtAtTick(v.MIN_TICK), v.MIN_SQRT_PRICE);
  assert.equal(v.sqrtAtTick(v.MAX_TICK), v.MAX_SQRT_PRICE);
  const vectors = {
    50: 79426470787362580746886972461n,
    100: 79625275426524748796330556128n,
    150000: 143194173941309278083010301478497n,
    500000: 5697689776495288729098254600827762987878n,
    738203: 847134979253254120489401328389043031315994541n,
  };
  for (const [t, s] of Object.entries(vectors)) assert.equal(v.sqrtAtTick(Number(t)), s, `tick ${t}`);
  // 1024 and 4096 use the 0x400 and 0x1000 factors, which no vector above does.
  assert.equal(v.sqrtAtTick(1024), 83390072131320151908154831282n);
  assert.equal(v.sqrtAtTick(4096), 97234110755111693312479820774n);
  assert.equal(v.sqrtAtTick(-1024), 75273969370139069689486932538n);
  assert.throws(() => v.sqrtAtTick(887273), /outside/);
  assert.throws(() => v.sqrtAtTick(1.5), /outside/);
});

test('tickAtSqrt is the greatest tick whose price is at most the input', () => {
  for (const t of [0, 1, -1, 105004, -69078, 887271, -887272]) assert.equal(v.tickAtSqrt(v.sqrtAtTick(t)), t, `tick ${t}`);
  assert.equal(v.tickAtSqrt(v.sqrtAtTick(105000) - 1n), 104999);
  assert.equal(v.tickAtSqrt(15097897422453478032527489257885n), 105004); // LiquidV, facts §1.6
  assert.throws(() => v.tickAtSqrt(v.MAX_SQRT_PRICE), /outside/);
  assert.throws(() => v.tickAtSqrt(v.MIN_SQRT_PRICE - 1n), /outside/);
});

test('LiquidityAmounts and a band\'s amounts match the spec §A10.1 example', () => {
  const sa = v.sqrtAtTick(105600);
  const sb = v.sqrtAtTick(105800);
  const L = v.liquidityForAmount0(sa, sb, 6666600000000000000n);
  assert.equal(L, 131539408499387493098646n);
  const at = v.sqrtAtTick(105004);
  assert.deepEqual(v.mintOwed(at, sa, sb, L), { amount0: 6666600000000000000n, amount1: 0n });
  assert.deepEqual(v.holdingsAt(at, sa, sb, L), { amount0: 6666599999999999999n, amount1: 0n });
  assert.deepEqual(v.holdingsAt(v.sqrtAtTick(105700), sa, sb, L), { amount0: 3324967183993014854n, amount1: 129434642268494672894445n });
  assert.deepEqual(v.holdingsAt(sb, sa, sb, L), { amount0: 0n, amount1: 259518045862602220954572n });
  const asa = v.sqrtAtTick(104400);
  const asb = v.sqrtAtTick(104600);
  const La = v.liquidityForAmount1(asa, asb, 242072n * E18);
  assert.equal(La, 130283448870217649883609n);
  assert.equal(v.mintOwed(at, asa, asb, La).amount1, 242072n * E18);
});

test('the amount deltas round as SqrtPriceMath does, in either argument order', () => {
  const a = v.sqrtAtTick(0);
  const b = v.sqrtAtTick(200);
  const L0 = v.liquidityForAmount0(a, b, E18);
  assert.equal(L0, 100505833206951600031n);
  assert.equal(v.amount0Delta(a, b, L0, true), E18);
  assert.equal(v.amount0Delta(b, a, L0, false), E18 - 1n);
  const L1 = v.liquidityForAmount1(a, b, E18);
  assert.equal(L1, 99505833206951600031n);
  assert.equal(v.amount1Delta(b, a, L1, true), E18);
  assert.equal(v.amount1Delta(a, b, L1), E18 - 1n);
  assert.deepEqual(v.holdingsAt(v.sqrtAtTick(100), a, b, L0), { amount0: 498750065099603224n, amount1: 503762334722654427n });
});

test('the next price from an exact input moves the way v4 moves it', () => {
  const p = v.sqrtAtTick(0);
  const L = 10n ** 24n;
  assert.equal(v.nextSqrtFromAmount1(p, L, 0n), p);
  assert.equal(v.nextSqrtFromAmount1(p, L, E18), p + (E18 * v.Q96) / L);
  assert.ok(v.nextSqrtFromAmount0(p, L, E18) < p);
  assert.equal(v.nextSqrtFromAmount0(p, L, 0n), p);
});
