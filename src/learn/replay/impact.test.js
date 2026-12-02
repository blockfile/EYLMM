'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { quoteOut, depthAt, modelError } = require('./impact');
const { poolMetaOf, sqrtOfSwap } = require('./market');
const { readPool, quoteExactInAt } = require('../../market/pool');
const { probeDepth, REFUSED_BPS } = require('../../market/depth');
const { toRaw } = require('../../market/price');
const { liveWorld } = require('../../../test/helpers/liveWorld');
const { liquidityForDepth, Q96 } = require('../../../test/helpers/v4');
const { startMongo } = require('../../../test/helpers/mongo');

const POOL = `0x${'cd'.repeat(32)}`;
const meta = (quoteIsCurrency0, over = {}) => poolMetaOf({ poolId: POOL, quoteIsCurrency0, quoteDecimals: 18, tokenDecimals: 18, ...over });
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} != ${b}`);
const E18 = 10n ** 18n;
const E16 = 10n ** 16n;
const NEXT_UP = Q96 + Q96 / 100n; // token1 in: √P + floor(a·2^96 / L), here 2^96 · 1.01 rounded down
const NEXT_DOWN = (Q96 * 100n + 100n) / 101n; // token0 in: ceil(L·2^96·√P / (L·2^96 + a·√P)), here ceil(2^96 · 100 / 101)
// The same two at √P = 1 and L = 1e18 for any amount a the pool swaps.
const up = (a) => Q96 + (a * Q96) / E18;
const down = (a) => (Q96 * E18 + E18 + a - 1n) / (E18 + a);

// Hand-computed: L = 1e18, √P = 1 (sqrtPriceX96 = 2^96), a = 1e16 in, no fee. Token1 in moves √P to
// 1 + a/L = 1.01; token0 in moves 1/√P to 1.01. Either way the pool pays out L·a/(L + a) =
// 1e34 / 1.01e18 = 9 900 990 099 009 900.99…; v4 rounds the new price and then the output in the
// pool's favour, which gives 9 900 990 099 009 900. Below the LP line (lpFeePips 0) these are
// the numbers quoteOut gave before it modelled the LP fee.
test('at √P = 1 with no fee, every direction pays L·a/(L + a), rounded in the pool\'s favour', () => {
  for (const [quoteIsCurrency0, side, next] of [
    [false, 'buy', NEXT_UP], // quote is currency1: a buy is token1 in
    [false, 'sell', NEXT_DOWN],
    [true, 'buy', NEXT_DOWN], // quote is currency0: a buy is token0 in
    [true, 'sell', NEXT_UP],
  ]) {
    const r = quoteOut({ sqrtPriceX96: Q96, liquidity: E18, feePips: 0, lpFeePips: 0, side, amountInRaw: E16, poolMeta: meta(quoteIsCurrency0) });
    assert.equal(r.amountOutRaw, 9_900_990_099_009_900n, `${side}, quoteIsCurrency0 ${quoteIsCurrency0}`);
    assert.equal(r.feeRaw, 0n);
    assert.equal(r.sqrtPriceAfterX96, next);
    near(r.impactBps, 1e4 / 101, 1e-9); // mid 1, no fee: 1e4 × (1 − 1/1.01)
  }
});

test('the hook\'s fee comes off a buy\'s quote before the pool swaps, and off a sell\'s quote after', () => {
  // 1%: a buy of 1e16 pays 1e14 and the pool swaps 9.9e15: L·9.9e15/(L + 9.9e15) = 9 802 950 787 206 654.1…
  const buy = quoteOut({ sqrtPriceX96: Q96, liquidity: E18, feePips: 10_000, lpFeePips: 0, side: 'buy', amountInRaw: E16, poolMeta: meta(false) });
  assert.equal(buy.feeRaw, 100_000_000_000_000n);
  assert.equal(buy.amountOutRaw, 9_802_950_787_206_654n);
  assert.equal(buy.sqrtPriceAfterX96, Q96 + (9_900_000_000_000_000n * Q96) / E18, 'the price moves by what the pool swapped');
  near(buy.impactBps, (1e4 * 0.0099) / 1.0099, 1e-6); // beyond the fee: a′/(1 + a′), a′ = 0.99 %
  // A sell's pool output is the fee-free 9 900 990 099 009 900, of which the hook keeps floor(1 %).
  const sell = quoteOut({ sqrtPriceX96: Q96, liquidity: E18, feePips: 10_000, lpFeePips: 0, side: 'sell', amountInRaw: E16, poolMeta: meta(false) });
  assert.equal(sell.feeRaw, 99_009_900_990_099n);
  assert.equal(sell.amountOutRaw, 9_801_980_198_019_801n);
  assert.equal(sell.sqrtPriceAfterX96, NEXT_DOWN, 'the whole token amount goes into the pool');
  near(sell.impactBps, 1e4 / 101, 1e-6);
});

// Past the LP line the pool charges its own LP fee on what it swaps, as v4 does:
// amountRemainingLessFee = floor(amount × (1e6 − lp) / 1e6). The two fees compound (docs 1432): a buy
// pays the hook first and the pool takes its LP fee from the rest; a sell pays the LP fee on the
// token in and the hook takes its fee from the quote the pool pays out. Hand-computed at √P = 1,
// L = 1e18, 1e16 in, hook 1 %, LP 0.3 %:
// - buy: the hook takes 1e14, the pool's LP fee floor(9.9e15 × 0.3 %) = 2.97e13, and it swaps
//   a = 9 870 300 000 000 000; L·a/(L + a) = 9 773 829 371 950 041.505…, so 9 773 829 371 950 041 out;
// - sell: the LP fee is 3e13 of the token, a = 9 970 000 000 000 000; the pool pays out
//   L·a/(L + a) = 9 871 580 343 970 612.988…, the hook keeps floor(1 %) = 98 715 803 439 706 of it,
//   and 9 772 864 540 530 906 is left.
test('the pool\'s LP fee comes off what it swaps, compounding with the hook\'s fee, in every direction', () => {
  const BUY_IN = 9_870_300_000_000_000n;
  const SELL_IN = 9_970_000_000_000_000n;
  for (const [quoteIsCurrency0, side, next] of [
    [false, 'buy', up(BUY_IN)], // token1 in
    [false, 'sell', down(SELL_IN)], // token0 in
    [true, 'buy', down(BUY_IN)], // token0 in
    [true, 'sell', up(SELL_IN)], // token1 in
  ]) {
    const r = quoteOut({ sqrtPriceX96: Q96, liquidity: E18, feePips: 10_000, lpFeePips: 3000, side, amountInRaw: E16, poolMeta: meta(quoteIsCurrency0) });
    const msg = `${side}, quoteIsCurrency0 ${quoteIsCurrency0}`;
    assert.equal(r.sqrtPriceAfterX96, next, msg);
    if (side === 'buy') {
      assert.equal(r.feeRaw, 100_000_000_000_000n, msg);
      assert.equal(r.amountOutRaw, 9_773_829_371_950_041n, msg);
      // Beyond the advertised total (hook + LP = 1.3 %, stage 1's totalFee): out/in = 0.99 × 0.997 / (1 + a/L).
      near(r.impactBps, 1e4 * (1 - 0.98703 / (0.987 * 1.0098703)), 1e-6, msg);
    } else {
      assert.equal(r.feeRaw, 98_715_803_439_706n, msg);
      assert.equal(r.amountOutRaw, 9_772_864_540_530_906n, msg);
      near(r.impactBps, 1e4 * (1 - 0.98703 / (0.987 * 1.00997)), 1e-6, msg);
    }
  }
  // One fee where the other was: on a buy a 1 % LP fee leaves the pool the same 9.9e15 as a 1 % hook
  // fee (and the hook keeps nothing); on a sell it comes off the token in, not the quote out.
  const lpBuy = quoteOut({ sqrtPriceX96: Q96, liquidity: E18, feePips: 0, lpFeePips: 10_000, side: 'buy', amountInRaw: E16, poolMeta: meta(false) });
  assert.deepEqual([lpBuy.amountOutRaw, lpBuy.feeRaw], [9_802_950_787_206_654n, 0n]);
  const lpSell = quoteOut({ sqrtPriceX96: Q96, liquidity: E18, feePips: 0, lpFeePips: 10_000, side: 'sell', amountInRaw: E16, poolMeta: meta(false) });
  assert.deepEqual([lpSell.amountOutRaw, lpSell.feeRaw, lpSell.sqrtPriceAfterX96], [9_802_950_787_206_654n, 0n, down(9_900_000_000_000_000n)]);
});

// The closed forms at any state, s = sqrtPriceX96, Q = 2^96, no fee: token1 in Δy pays
// Δy·Q²·L / (s·(s·L + Δy·Q)) of token0; token0 in Δx pays Δx·s²·L / (Q·(Q·L + Δx·s)) of token1.
// v4 is never above the exact value (it rounds for the pool) and at most 2 units under it.
test('at other prices and sizes, quoteOut is the exact v4 value: at most 2 units under the closed form, never over', () => {
  const states = [
    { s: (Q96 * 3n) / 2n, L: 5n * 10n ** 20n },
    { s: Q96 / 7n, L: 3n * 10n ** 25n },
    { s: Q96 * 40n, L: 10n ** 17n },
    { s: 2505414483750416482996060160n, L: 31622776601684586331792870n }, // liveWorld's ERC-20 pool at mid 0.001, 1e6 of depth
  ];
  for (const { s, L } of states) {
    for (const amount of [1n, 10n ** 12n, 10n ** 17n, 10n ** 19n]) {
      for (const [quoteIsCurrency0, side] of [[false, 'buy'], [true, 'sell'], [true, 'buy'], [false, 'sell']]) {
        const zeroForOne = (side === 'buy') === quoteIsCurrency0;
        const exact = zeroForOne
          ? (amount * s * s * L) / (Q96 * (Q96 * L + amount * s))
          : (amount * Q96 * Q96 * L) / (s * (s * L + amount * Q96));
        const got = quoteOut({ sqrtPriceX96: s, liquidity: L, feePips: 0, lpFeePips: 0, side, amountInRaw: amount, poolMeta: meta(quoteIsCurrency0) }).amountOutRaw;
        assert.ok(got <= exact && got >= exact - 2n, `s ${s}, L ${L}, ${amount} in, zeroForOne ${zeroForOne}: ${got} vs ${exact}`);
      }
    }
  }
});

test('zero in is zero out at the same price; malformed inputs throw; a trade past v4\'s price limit is refused', () => {
  assert.deepEqual(quoteOut({ sqrtPriceX96: Q96, liquidity: E18, feePips: 2000, lpFeePips: 3000, side: 'sell', amountInRaw: 0n, poolMeta: meta(false) }), { amountOutRaw: 0n, feeRaw: 0n, sqrtPriceAfterX96: Q96, impactBps: 0 });
  const base = { sqrtPriceX96: Q96, liquidity: E18, feePips: 2000, lpFeePips: 0, side: 'buy', amountInRaw: E16, poolMeta: meta(false) };
  assert.throws(() => quoteOut({ ...base, side: 'hold' }), /side/);
  assert.throws(() => quoteOut({ ...base, liquidity: 0n }), /liquidity/);
  assert.throws(() => quoteOut({ ...base, feePips: 1_000_000 }), /feePips/);
  assert.throws(() => quoteOut({ ...base, sqrtPriceX96: 1n }), /sqrtPriceX96/);
  // The LP fee is required: a caller that leaves it out would price a pool past its LP line too high.
  for (const lpFeePips of [undefined, -1, 1_000_000, 2.5, '3000']) assert.throws(() => quoteOut({ ...base, lpFeePips }), /lpFeePips/, String(lpFeePips));
  assert.throws(() => quoteOut({ ...base, feePips: 600_000, lpFeePips: 400_000 }), /feePips \+ lpFeePips/);
  for (const side of ['buy', 'sell']) {
    assert.throws(() => quoteOut({ ...base, side, liquidity: 1n, amountInRaw: 10n ** 30n }), (err) => err.refused === true, side);
  }
});

test('quoteOut matches the fake chain\'s quoter within 1 bp on a single-range pool, both quote sides, both directions', async () => {
  // liveWorld prices linearly against depthQuote (test/helpers/liveWorld.js outFor); v4 on the
  // liquidity whose virtual quote reserve is depthQuote agrees to first order. Up to 0.5 % of the
  // depth the difference is under 0.4 bp. The fake pool has no LP fee (its Swap logs carry 0).
  const sides = [];
  for (const opts of [{ quote: 'native' }, { quote: 'erc20' }]) {
    const world = liveWorld({ ...opts, mid: 0.001, totalFeePips: 2000, depthQuote: 1e6 });
    const poolInfo = world.poolInfo();
    const poolMeta = poolMetaOf(poolInfo);
    sides.push(poolMeta.quoteIsCurrency0);
    const read = await readPool(world.rpc, poolInfo);
    const liquidity = liquidityForDepth({ sqrtPriceX96: read.sqrtPriceX96, depthQuote: 1e6, quoteDecimals: poolInfo.quoteDecimals, quoteIsCurrency0: poolInfo.quoteIsCurrency0 });
    for (const side of ['buy', 'sell']) {
      for (const quoteSize of [10, 1000, 5000]) {
        const amountInRaw = side === 'buy' ? toRaw(quoteSize, poolInfo.quoteDecimals) : toRaw(quoteSize / read.mid, poolInfo.tokenDecimals);
        const chain = await quoteExactInAt(world.rpc, poolInfo, { side, amountInRaw });
        const model = quoteOut({ sqrtPriceX96: read.sqrtPriceX96, liquidity, feePips: read.totalFee, lpFeePips: 0, side, amountInRaw, poolMeta });
        const diff = model.amountOutRaw > chain ? model.amountOutRaw - chain : chain - model.amountOutRaw;
        const bps = (Number(diff) / Number(chain)) * 1e4;
        assert.ok(bps < 1, `${opts.quote} ${side} ${quoteSize}: ${bps} bps`);
      }
    }
  }
  assert.deepEqual(sides, [true, false], 'native is currency0, the ERC-20 quote currency1');
});

test('depthAt gives stage 1 probeDepth\'s shape, and within 1 bp of its numbers on the fake chain', async () => {
  for (const quote of ['native', 'erc20']) {
    const world = liveWorld({ quote, mid: 0.001, totalFeePips: 2000, depthQuote: 1e6 });
    const poolInfo = world.poolInfo();
    const poolMeta = poolMetaOf(poolInfo);
    const read = await readPool(world.rpc, poolInfo);
    const liquidity = liquidityForDepth({ sqrtPriceX96: read.sqrtPriceX96, depthQuote: 1e6, quoteDecimals: poolInfo.quoteDecimals, quoteIsCurrency0: poolInfo.quoteIsCurrency0 });
    const step = { t: read.blockTime, mid: read.mid, sqrtPriceX96: read.sqrtPriceX96, liquidity, feePips: read.totalFee, lpFeePips: 0, swaps: [] };
    const replayed = depthAt(step, poolMeta, 1250);
    const probed = await probeDepth(world.rpc, poolInfo, { probeQuote: 1250, mid: read.mid, totalFee: read.totalFee });
    assert.deepEqual(replayed.map((d) => Object.keys(d)), probed.map((d) => Object.keys(d)));
    assert.deepEqual(replayed.map((d) => d.mult), [0.25, 1, 4]);
    replayed.forEach((d, k) => {
      near(d.buyImpactBps, probed[k].buyImpactBps, 1, `${quote} buy ×${d.mult}`);
      near(d.sellImpactBps, probed[k].sellImpactBps, 1, `${quote} sell ×${d.mult}`);
    });
    assert.ok(replayed[0].buyImpactBps < replayed[1].buyImpactBps && replayed[1].buyImpactBps < replayed[2].buyImpactBps);
    near(replayed[2].buyImpactBps, 50, 1, 'a 5000 quote buy into 1e6 of depth: about 50 bps');
  }
  // A probe v4 would refuse (it runs past the price limit) is full impact, as a reverted probe is.
  const tiny = { t: 0, mid: 1, sqrtPriceX96: Q96, liquidity: 1n, feePips: 2000, lpFeePips: 0, swaps: [] };
  assert.deepEqual(depthAt(tiny, meta(false), 1e12), [0.25, 1, 4].map((mult) => ({ mult, buyImpactBps: REFUSED_BPS, sellImpactBps: REFUSED_BPS })));
  assert.throws(() => depthAt(tiny, meta(false), 0), /probeQuote/);
  // Past the LP line each probe is priced with the step's LP fee.
  const past = { t: 0, mid: 1, sqrtPriceX96: Q96, liquidity: 10n ** 21n, feePips: 10_000, lpFeePips: 3000, swaps: [] };
  const probe = (step, side, mult) => quoteOut({ ...step, side, amountInRaw: toRaw(mult, 18), poolMeta: meta(false) }).impactBps;
  const withLp = depthAt(past, meta(false), 1);
  assert.deepEqual(withLp, [0.25, 1, 4].map((mult) => ({ mult, buyImpactBps: probe(past, 'buy', mult), sellImpactBps: probe(past, 'sell', mult) })));
  assert.notDeepEqual(withLp, depthAt({ ...past, lpFeePips: 0 }, meta(false), 1));
});

test('model error prices each own paper fill from the swaps at its block and compares with the fill\'s real quote', async (t) => {
  const mongo = await startMongo();
  t.after(() => mongo.stop());
  const { db } = mongo;
  const poolInfo = { poolId: POOL, quoteIsCurrency0: false, quoteDecimals: 18, tokenDecimals: 18, token: '0x01', quoteSymbol: 'Q' };
  const m = poolMetaOf(poolInfo);
  const T = 1_800_000_000;
  const at = (blockNumber) => T + blockNumber;
  const s = (blockNumber, logIndex, over) => ({
    txHash: `0x${blockNumber.toString(16).padStart(64, '0')}`, logIndex, blockNumber, blockTime: at(blockNumber), trader: '0x00000000000000000000000000000000000000aa',
    side: 'buy', quoteRaw: '998000000000000000', tokenRaw: '1', quote: 0.998, token: 1, priceAfter: 1, feeRaw: '2000000000000000', protocolPartRaw: '0', ours: false, ...over,
  });
  const S1 = s(100, 0, { sqrtPriceX96: String(Q96), liquidity: '1000000000000000000000', tick: 0 }); // 2000 pips
  const S2 = s(200, 0, { side: 'sell', priceAfter: 1.21, feeRaw: null }); // a stage 1 row: no sqrtPriceX96, liquidity or tick; no paired fee
  const S3 = s(300, 0, { sqrtPriceX96: String(2n * Q96), liquidity: '2000000000000000000000', quoteRaw: '990000000000000000', feeRaw: '10000000000000000', tick: 13863 }); // 10 000 pips
  const S4 = s(400, 0, { sqrtPriceX96: String(Q96 / 2n), liquidity: '3000000000000000000000', tick: -13863, lpFeePips: 0 });
  // The pool passes its LP line: from S5 on it charges 0.3 % itself; S6 is a stage 1 row after it.
  const S5 = s(500, 0, { sqrtPriceX96: String(Q96), liquidity: '4000000000000000000000', tick: 0, lpFeePips: 3000 });
  const S6 = s(520, 0, { side: 'sell', priceAfter: 1.21, feeRaw: null });
  await db.collection('swaps').insertMany([S1, S2, S3, S4, S5, S6]);

  // The state each fill must be priced from. No swap before S5 records an LP fee: 0 until then.
  const st1 = { sqrtPriceX96: Q96, liquidity: 10n ** 21n, feePips: 2000, lpFeePips: 0 };
  const st2 = { sqrtPriceX96: sqrtOfSwap(S2, m), liquidity: 10n ** 21n, feePips: 2000, lpFeePips: 0 }; // S2's price; S1's liquidity and fee
  const st3 = { sqrtPriceX96: 2n * Q96, liquidity: 2n * 10n ** 21n, feePips: 10_000, lpFeePips: 0 };
  const st4 = { sqrtPriceX96: Q96 / 2n, liquidity: 3n * 10n ** 21n, feePips: 2000, lpFeePips: 0 };
  const st6 = { sqrtPriceX96: sqrtOfSwap(S6, m), liquidity: 4n * 10n ** 21n, feePips: 2000, lpFeePips: 3000 }; // S6's price; S5's liquidity, fee and LP fee
  let id = 0;
  // A fill whose real quote is `bps` under (or over) what the model gives at `state`.
  const fill = (blockNumber, side, state, bps, over = {}) => {
    const amountInRaw = 5n * 10n ** 18n;
    const model = quoteOut({ ...state, side, amountInRaw, poolMeta: m }).amountOutRaw;
    const real = (model * BigInt(10_000 - bps)) / 10_000n;
    id += 1;
    return { id, mode: 'paper', status: 'filled', decisionId: id, side, blockNumber, blockTime: at(blockNumber), amountInRaw: amountInRaw.toString(), amountOutRaw: real.toString(), ...over };
  };
  const lpFill = fill(550, 'sell', st6, 0); // its real quote paid the pool's LP fee
  await db.collection('trades').insertMany([
    fill(150, 'buy', st1, 3),
    fill(250, 'sell', st2, -5),
    fill(300, 'buy', st3, 8), // the same block as S3: the state after it
    fill(399, 'sell', st3, -13),
    fill(450, 'buy', st4, 40),
    lpFill,
    fill(150, 'buy', st1, 900, { mode: 'live' }),
    fill(150, 'buy', st1, 900, { mode: 'shadow' }),
    fill(150, 'buy', st1, 900, { status: 'reverted', amountOutRaw: '0' }),
    fill(50, 'buy', st1, 900), // before the pool's first swap: nothing to price it from
    fill(600, 'buy', st4, 900, { blockTime: T + 10_000 }), // outside the window
  ]);
  const err = (bps) => Math.abs(bps) / (1 - bps / 1e4); // |model − real| / real, real = model × (1 − bps/1e4)

  const all = await modelError({ db, poolInfo, fromSec: T, toSec: T + 1000 });
  assert.equal(all.n, 6);
  near(all.medianBps, (err(-5) + err(8)) / 2, 1e-6); // 0, err 3, err −5, err 8, err −13, err 40
  near(all.p90Bps, err(40), 1e-6);
  const four = await modelError({ db, poolInfo, fromSec: T, toSec: at(400) });
  assert.equal(four.n, 4);
  near(four.medianBps, (err(-5) + err(8)) / 2, 1e-6);
  near(four.p90Bps, err(-13), 1e-6);
  // Past the LP line the model charges the LP fee too, so the fill's error stays 0; without it, the
  // model would overstate the fill by about the LP fee, over LEARN_MAX_MODEL_ERROR_BPS's 25.
  assert.deepEqual(await modelError({ db, poolInfo, fromSec: at(500), toSec: T + 1000 }), { n: 1, medianBps: 0, p90Bps: 0 });
  const noLp = quoteOut({ ...st6, lpFeePips: 0, side: 'sell', amountInRaw: 5n * 10n ** 18n, poolMeta: m }).amountOutRaw;
  const real = BigInt(lpFill.amountOutRaw);
  assert.ok((Number(noLp - real) / Number(real)) * 1e4 > 25);
  assert.deepEqual(await modelError({ db, poolInfo, fromSec: T + 5000, toSec: T + 6000 }), { n: 0, medianBps: null, p90Bps: null });
});

// Final review items 13.10 and 13.11 (s2-45, s2-46).
test('zero liquidity is a refusal, not an error: depthAt gives REFUSED_BPS on both sides, and modelError skips a fill at a zero-liquidity block', async (t) => {
  const dry = { t: 0, mid: 1, sqrtPriceX96: Q96, liquidity: 0n, feePips: 2000, lpFeePips: 0, swaps: [] };
  assert.deepEqual(depthAt(dry, meta(false), 1), [0.25, 1, 4].map((mult) => ({ mult, buyImpactBps: REFUSED_BPS, sellImpactBps: REFUSED_BPS })));
  assert.throws(() => quoteOut({ ...dry, side: 'buy', amountInRaw: E18, poolMeta: meta(false) }), (err) => err.refused === true && /liquidity/.test(err.message));

  const mongo = await startMongo();
  t.after(() => mongo.stop());
  const { db } = mongo;
  const poolInfo = { poolId: POOL, quoteIsCurrency0: false, quoteDecimals: 18, tokenDecimals: 18, token: '0x01', quoteSymbol: 'Q' };
  const T = 1_800_000_000;
  const swap = (blockNumber, over) => ({
    txHash: `0x${blockNumber.toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber, blockTime: T + blockNumber, side: 'buy', quoteRaw: '998000000000000000', tokenRaw: '1',
    priceAfter: 1, feeRaw: '2000000000000000', sqrtPriceX96: String(Q96), tick: 0, ...over,
  });
  await db.collection('swaps').insertMany([swap(100, { liquidity: '1000000000000000000000' }), swap(200, { liquidity: '0' })]);
  const fill = (id, blockNumber) => ({ id, mode: 'paper', status: 'filled', decisionId: id, side: 'buy', blockNumber, blockTime: T + blockNumber, amountInRaw: String(E18), amountOutRaw: '990000000000000000' });
  await db.collection('trades').insertMany([fill(1, 150), fill(2, 250)]);
  const res = await modelError({ db, poolInfo, fromSec: T, toSec: T + 1000 });
  assert.equal(res.n, 1, 'the fill at the dry block is skipped, the other priced');
});

test('modelError gives the same numbers with the pool flipped (quote as currency0: reciprocal sqrt prices, the same liquidity)', async (t) => {
  const mongo = await startMongo();
  t.after(() => mongo.stop());
  const { db } = mongo;
  const T = 1_800_000_000;
  const run = async (quoteIsCurrency0) => {
    await db.collection('swaps').deleteMany({});
    await db.collection('trades').deleteMany({});
    const poolInfo = { poolId: POOL, quoteIsCurrency0, quoteDecimals: 18, tokenDecimals: 18, token: '0x01', quoteSymbol: 'Q' };
    const m = poolMetaOf(poolInfo);
    const sqrt = (x) => String(quoteIsCurrency0 ? (Q96 * Q96) / x : x);
    const swap = (blockNumber, x, liquidity, feeRaw, quoteRaw) => ({
      txHash: `0x${blockNumber.toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber, blockTime: T + blockNumber, side: 'buy', quoteRaw, tokenRaw: '1',
      priceAfter: 1, feeRaw, sqrtPriceX96: sqrt(x), liquidity, tick: 0,
    });
    await db.collection('swaps').insertMany([
      swap(100, Q96, '1000000000000000000000', '2000000000000000', '998000000000000000'),
      swap(300, 2n * Q96, '2000000000000000000000', '10000000000000000', '990000000000000000'),
    ]);
    const states = [
      [150, 'buy', { sqrtPriceX96: BigInt(sqrt(Q96)), liquidity: 10n ** 21n, feePips: 2000, lpFeePips: 0 }, 3],
      [250, 'sell', { sqrtPriceX96: BigInt(sqrt(Q96)), liquidity: 10n ** 21n, feePips: 2000, lpFeePips: 0 }, -5],
      [350, 'buy', { sqrtPriceX96: BigInt(sqrt(2n * Q96)), liquidity: 2n * 10n ** 21n, feePips: 10_000, lpFeePips: 0 }, 8],
      [360, 'sell', { sqrtPriceX96: BigInt(sqrt(2n * Q96)), liquidity: 2n * 10n ** 21n, feePips: 10_000, lpFeePips: 0 }, -13],
    ];
    await db.collection('trades').insertMany(states.map(([blockNumber, side, state, bps], k) => {
      const amountInRaw = 5n * E18;
      const model = quoteOut({ ...state, side, amountInRaw, poolMeta: m }).amountOutRaw;
      return { id: k + 1, mode: 'paper', status: 'filled', decisionId: k + 1, side, blockNumber, blockTime: T + blockNumber, amountInRaw: String(amountInRaw), amountOutRaw: String((model * BigInt(10_000 - bps)) / 10_000n) };
    }));
    return modelError({ db, poolInfo, fromSec: T, toSec: T + 1000 });
  };
  const normal = await run(false);
  const flipped = await run(true);
  assert.equal(normal.n, 4);
  assert.equal(flipped.n, 4);
  near(flipped.medianBps, normal.medianBps, 0.01);
  near(flipped.p90Bps, normal.p90Bps, 0.01);
});
