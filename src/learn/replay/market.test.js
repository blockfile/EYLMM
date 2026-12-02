'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { poolMetaOf, segmentsOf, buildSteps, sqrtOfSwap, feePipsOf, WARMUP_SEC } = require('./market');
const { midFromSqrt } = require('../../market/price');

const Q96 = 1n << 96n;
const POOL = `0x${'cd'.repeat(32)}`;
const DAY = 86_400;
const D = 1_800_057_600; // 2027-01-16T00:00:00Z
const meta = (quoteIsCurrency0 = false, over = {}) => poolMetaOf({ poolId: POOL, quoteIsCurrency0, quoteDecimals: 18, tokenDecimals: 18, ...over });
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} != ${b}`);

// A stored swap (ingest.js's toSwap, plus Task 6's liquidity and tick).
let seq = 0;
function swap(blockTime, over = {}) {
  seq += 1;
  return {
    txHash: `0x${seq.toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber: blockTime - D + 100_000, blockTime,
    trader: '0x00000000000000000000000000000000000000aa', side: 'buy', quoteRaw: '998000000000000000', tokenRaw: '997000000000000000',
    quote: 0.998, token: 0.997, priceAfter: 1, feeRaw: '2000000000000000', protocolPartRaw: '500000000000000', ours: false,
    liquidity: '1000000000000000000000', tick: 0, ...over,
  };
}

test('poolMetaOf keeps the pool id (lowercased), the quote side and both decimals, and refuses anything malformed', () => {
  const m = poolMetaOf({ poolId: POOL.toUpperCase().replace('0X', '0x'), quoteIsCurrency0: true, quoteDecimals: 6, tokenDecimals: 18, token: '0x01', hook: '0x02' });
  assert.deepEqual(m, { poolId: POOL, quoteIsCurrency0: true, quoteDecimals: 6, tokenDecimals: 18 });
  assert.ok(Object.isFrozen(m));
  assert.throws(() => poolMetaOf({ poolId: '0x1234', quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 }), /poolId/);
  assert.throws(() => poolMetaOf({ poolId: POOL, quoteIsCurrency0: 'yes', quoteDecimals: 18, tokenDecimals: 18 }), /quoteIsCurrency0/);
  assert.throws(() => poolMetaOf({ poolId: POOL, quoteIsCurrency0: false, quoteDecimals: 18.5, tokenDecimals: 18 }), /quoteDecimals/);
  assert.throws(() => poolMetaOf({ poolId: POOL, quoteIsCurrency0: false, quoteDecimals: 18, tokenDecimals: -1 }), /tokenDecimals/);
});

test('a swap\'s fee rate is the hook\'s fee over its input: a buy paid quoteRaw + feeRaw, a sell\'s fee came off quoteRaw', () => {
  // A buy of 1e18 at 1%: the hook took 1e16 and the pool swapped 9.9e17 (Swap's amount).
  assert.equal(feePipsOf(swap(D, { side: 'buy', quoteRaw: '990000000000000000', feeRaw: '10000000000000000' })), 10_000);
  // A sell the pool paid 1e18 for: the hook kept 2e15 of it.
  assert.equal(feePipsOf(swap(D, { side: 'sell', quoteRaw: '1000000000000000000', feeRaw: '2000000000000000' })), 2_000);
  // The hook floors each fee: 1 unit short still reads as the pool's rate.
  assert.equal(feePipsOf(swap(D, { side: 'sell', quoteRaw: '1000000000000000000', feeRaw: '1999999999999999' })), 2_000);
  assert.equal(feePipsOf(swap(D, { feeRaw: null })), null);
});

test('a swap\'s sqrtPriceX96 is the stored one, or rebuilt from priceAfter on either quote side and any decimals', () => {
  assert.equal(sqrtOfSwap({ sqrtPriceX96: '123456789012345678901234567890', priceAfter: 7 }, meta()), 123456789012345678901234567890n);
  for (const m of [meta(false), meta(true), meta(false, { quoteDecimals: 6 }), meta(true, { quoteDecimals: 6 })]) {
    for (const s of [Q96, (Q96 * 3n) / 7n, Q96 * 40n, Q96 / 1000n]) {
      const rebuilt = sqrtOfSwap({ priceAfter: midFromSqrt(s, m) }, m);
      near(Number(rebuilt) / Number(s), 1, 1e-12, `quoteIsCurrency0 ${m.quoteIsCurrency0}, quote decimals ${m.quoteDecimals}`);
    }
  }
});

test('segments are whole UTC days in the window with at least minSwaps swaps, oldest first', () => {
  const swaps = [];
  const fill = (start, n) => { for (let k = 0; k < n; k += 1) swaps.push(swap(start + 60 * k)); };
  fill(D - 3000, 40); // the window's first, partial day: not a segment
  fill(D, 25);
  fill(D + DAY, 19); // thin
  fill(D + 2 * DAY, 20); // exactly minSwaps
  fill(D + 3 * DAY, 30);
  fill(D + 4 * DAY, 40); // the window's last, partial day: not a segment
  const segs = segmentsOf({ swaps, poolMeta: meta(), fromSec: D - 3600, toSec: D + 4 * DAY + 7200 });
  assert.deepEqual(segs, [
    { id: `${POOL}:2027-01-16`, day: '2027-01-16', fromSec: D, toSec: D + DAY, swapCount: 25 },
    { id: `${POOL}:2027-01-18`, day: '2027-01-18', fromSec: D + 2 * DAY, toSec: D + 3 * DAY, swapCount: 20 },
    { id: `${POOL}:2027-01-19`, day: '2027-01-19', fromSec: D + 3 * DAY, toSec: D + 4 * DAY, swapCount: 30 },
  ]);
  assert.equal(segmentsOf({ swaps, poolMeta: meta(), fromSec: D - 3600, toSec: D + 4 * DAY + 7200, minSwaps: 19 }).length, 4);
});

test('a segment whose replayed span (the day and its 6 h warm-up) overlaps the anti-snipe window is skipped', () => {
  const swaps = [];
  for (const start of [D, D + DAY, D + 2 * DAY]) for (let k = 0; k < 20; k += 1) swaps.push(swap(start + 60 * k));
  const days = (antiSnipeUntilSec) => segmentsOf({ swaps, poolMeta: meta(), fromSec: D, toSec: D + 3 * DAY, antiSnipeUntilSec }).map((s) => s.day);
  assert.deepEqual(days(0), ['2027-01-16', '2027-01-17', '2027-01-18']);
  // The window ends 1 s into the next day's warm-up: that day goes too.
  assert.deepEqual(days(D + DAY - WARMUP_SEC + 1), ['2027-01-18']);
  // It ends exactly where the next day's warm-up starts: that day stays.
  assert.deepEqual(days(D + DAY - WARMUP_SEC), ['2027-01-17', '2027-01-18']);
  // A window that is not a number would skip nothing: refused rather than read as none.
  assert.throws(() => days(Number.NaN), /antiSnipeUntilSec/);
});

test('each step carries the state the last swap at or before it left, and the swaps since the step before', () => {
  const m = meta(false);
  const A = swap(D - 50, { sqrtPriceX96: String(Q96), tick: 0 }); // buy: 2e15 / (998e15 + 2e15) = 2000 pips
  const B = swap(D - 30, { side: 'sell', priceAfter: 1.21, liquidity: undefined, tick: undefined, feeRaw: null }); // a stage 1 row, no paired fee
  const C = swap(D + 5, { side: 'sell', sqrtPriceX96: String(2n * Q96), liquidity: '2000000000000000000000', quoteRaw: '1000000000000000000', feeRaw: '10000000000000000', tick: 13863 });
  const C2 = swap(D + 5, { logIndex: 1, txHash: C.txHash, blockNumber: C.blockNumber, sqrtPriceX96: String(3n * Q96), liquidity: null, feeRaw: null, tick: 21972 });
  const E = swap(D + 200, { sqrtPriceX96: String(5n * Q96) }); // after toSec
  const input = [C2, E, B, A, C];
  const before = [...input];
  const { steps, scoredFrom } = buildSteps({ swaps: input, poolMeta: m, fromSec: D, toSec: D + 120, stepSec: 15, warmupSec: 60 });
  assert.deepEqual(input, before, 'the input is not reordered');

  // D − 60 comes before the first swap and is left out; D − 45 … D + 105 remain, D is the first scored.
  assert.deepEqual(steps.map((s) => s.t - D), [-45, -30, -15, 0, 15, 30, 45, 60, 75, 90, 105]);
  assert.equal(scoredFrom, 3);
  const view = (s) => ({ sqrtPriceX96: s.sqrtPriceX96, liquidity: s.liquidity, feePips: s.feePips, tick: s.tick, blockNumber: s.blockNumber, swaps: s.swaps.map((x) => x.txHash + ':' + x.logIndex) });
  assert.deepEqual(view(steps[0]), { sqrtPriceX96: Q96, liquidity: 10n ** 21n, feePips: 2000, tick: 0, blockNumber: A.blockNumber, swaps: [`${A.txHash}:0`] });
  assert.equal(steps[0].mid, 1);
  // B lands exactly on D − 30: in that step. Its liquidity and fee are the ones before it; its price is its own.
  const b = view(steps[1]);
  assert.equal(b.liquidity, 10n ** 21n);
  assert.equal(b.feePips, 2000);
  assert.equal(b.tick, null);
  assert.deepEqual(b.swaps, [`${B.txHash}:0`]);
  near(steps[1].mid, 1.21, 1e-12);
  near(Number(steps[1].sqrtPriceX96) / Number(Q96), 1.1, 1e-12);
  assert.deepEqual(view(steps[2]).swaps, []);
  assert.equal(steps[3].mid, steps[1].mid, 'the state carries until the next swap');
  // Two swaps in one block: the later log is the state; the fee is C's (C2 has none), the liquidity C's.
  assert.deepEqual(view(steps[4]), { sqrtPriceX96: 3n * Q96, liquidity: 2n * 10n ** 21n, feePips: 10_000, tick: 21972, blockNumber: C.blockNumber, swaps: [`${C.txHash}:0`, `${C.txHash}:1`] });
  assert.equal(steps[4].mid, 9);
  for (const s of steps.slice(5)) assert.deepEqual(view(s), { ...view(steps[4]), swaps: [] });
  assert.ok(steps.every((s) => s.mid === midFromSqrt(s.sqrtPriceX96, m)));
});

test('before any swap records a liquidity, steps take the first one recorded', () => {
  const first = swap(D - 50, { liquidity: undefined });
  const later = swap(D + 20, { liquidity: '7000' });
  const { steps } = buildSteps({ swaps: [first, later], poolMeta: meta(), fromSec: D, toSec: D + 30, stepSec: 15, warmupSec: 60 });
  assert.deepEqual(steps.map((s) => [s.t - D, s.liquidity]), [[-45, 7000n], [-30, 7000n], [-15, 7000n], [0, 7000n], [15, 7000n]]);
});

test('steps carry the last swap\'s LP fee: 0 before any is known, the tier\'s once the pool passes its LP line', () => {
  const stage1 = swap(D - 50, { lpFeePips: undefined }); // no LP fee recorded, none known before: 0
  const below = swap(D + 10, { lpFeePips: 0 });
  const past = swap(D + 25, { lpFeePips: 3000 }); // the first trade past the LP line pays the tier's 0.3 %
  const unfilled = swap(D + 40, { lpFeePips: undefined }); // a stage 1 row after it carries the last known
  const { steps } = buildSteps({ swaps: [unfilled, past, below, stage1], poolMeta: meta(), fromSec: D, toSec: D + 60, stepSec: 15, warmupSec: 60 });
  assert.deepEqual(steps.map((s) => [s.t - D, s.lpFeePips]), [[-45, 0], [-30, 0], [-15, 0], [0, 0], [15, 0], [30, 3000], [45, 3000]]);
  assert.throws(() => buildSteps({ swaps: [swap(D, { lpFeePips: 2.5 })], poolMeta: meta(), fromSec: D, toSec: D + 60, stepSec: 15 }), /lpFeePips/);
  for (const bad of [1_000_000, 1_000_001, -1]) {
    assert.throws(() => buildSteps({ swaps: [swap(D, { lpFeePips: bad })], poolMeta: meta(), fromSec: D, toSec: D + 60, stepSec: 15 }), /lpFeePips .* 0 to 999999/, String(bad));
  }
});

test('a dust swap paired fee is not a rate (under 1,000,000 raw units one pip cannot be resolved): the step keeps the last resolvable fee', () => {
  assert.equal(feePipsOf(swap(D, { quoteRaw: '100', feeRaw: '0' })), null);
  assert.equal(feePipsOf(swap(D, { side: 'sell', quoteRaw: '999999', feeRaw: '1' })), null);
  assert.equal(feePipsOf(swap(D, { side: 'sell', quoteRaw: '1000000', feeRaw: '10000' })), 10_000);
  const real = swap(D - 20, { quoteRaw: '990000000000000000', feeRaw: '10000000000000000' }); // 10 000 pips
  const dust = swap(D - 5, { quoteRaw: '100', feeRaw: '0' });
  const { steps } = buildSteps({ swaps: [real, dust], poolMeta: meta(), fromSec: D, toSec: D + 15, stepSec: 15, warmupSec: 30 });
  assert.deepEqual(steps.map((s) => [s.t - D, s.feePips]), [[-15, 10_000], [0, 10_000]]);
});

test('a swap past the LP line with no paired fee moves the hook rate by the LP change, so the total stays', () => {
  const paired = swap(D - 20, { quoteRaw: '990000000000000000', feeRaw: '10000000000000000', lpFeePips: 0 }); // hook 10 000, LP 0
  const unpaired = swap(D - 5, { feeRaw: null, lpFeePips: 2000 }); // the first swap past the LP line, its pairing failed
  const { steps } = buildSteps({ swaps: [paired, unpaired], poolMeta: meta(), fromSec: D, toSec: D + 15, stepSec: 15, warmupSec: 30 });
  assert.deepEqual(steps.map((s) => [s.t - D, s.feePips + s.lpFeePips]), [[-15, 10_000], [0, 10_000]]);
  assert.deepEqual([steps[1].feePips, steps[1].lpFeePips], [8000, 2000]);
  // a paired swap sets the hook rate itself; the LP fee dropping back raises the hook rate by it, never below 0
  const back = swap(D + 5, { feeRaw: null, lpFeePips: 0 });
  const more = buildSteps({ swaps: [paired, unpaired, back], poolMeta: meta(), fromSec: D, toSec: D + 30, stepSec: 15, warmupSec: 30 });
  assert.equal(more.steps[2].feePips + more.steps[2].lpFeePips, 10_000);
  const big = swap(D - 5, { feeRaw: null, lpFeePips: 30_000 });
  assert.equal(buildSteps({ swaps: [paired, big], poolMeta: meta(), fromSec: D, toSec: D + 15, stepSec: 15, warmupSec: 30 }).steps[1].feePips, 0);
});

test('a segment with no swap before it scores from its first priced step; nothing to price with throws', () => {
  const late = swap(D + 40, { sqrtPriceX96: String(Q96) });
  const out = buildSteps({ swaps: [late], poolMeta: meta(), fromSec: D, toSec: D + 60, stepSec: 15, warmupSec: 60 });
  assert.deepEqual(out.steps.map((s) => s.t - D), [45]);
  assert.equal(out.scoredFrom, 0);
  assert.deepEqual(buildSteps({ swaps: [swap(D + 100)], poolMeta: meta(), fromSec: D, toSec: D + 60, stepSec: 15 }), { steps: [], scoredFrom: 0 });
  assert.throws(() => buildSteps({ swaps: [swap(D, { liquidity: null })], poolMeta: meta(), fromSec: D, toSec: D + 60, stepSec: 15 }), /no swap carries liquidity/);
  assert.throws(() => buildSteps({ swaps: [swap(D, { feeRaw: null })], poolMeta: meta(), fromSec: D, toSec: D + 60, stepSec: 15 }), /no swap carries a paired fee/);
  assert.throws(() => buildSteps({ swaps: [swap(D)], poolMeta: meta(), fromSec: D, toSec: D + 60, stepSec: 0 }), /stepSec/);
});
