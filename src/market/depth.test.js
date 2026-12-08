'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity } = require('ethers');
const { probeDepth, REFUSED_BPS } = require('./depth');
const { resolvePool } = require('./pool');
const { toRaw } = require('./price');
const { ROUTER, ALL_ERRORS } = require('../montra/abi');
const { RpcError } = require('../rpc/client');
const { A } = require('../../test/helpers/montra');
const { poolWorld, TOKEN_ADDR, BLOCK0 } = require('../../test/helpers/pool');

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
async function setup(quoteOut, opts = {}) {
  const w = poolWorld({ quoteOut, ...opts });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  w.rpc.calls.length = 0;
  return { w, pool };
}

test('probes a buy and a sell at 0.25, 1 and 4 times P, all at one block, sells converted at mid', async () => {
  // Every probe gets 98% of its input back: with mid 1 and a 1% fee that is 1e4 × (1 − 0.98/0.99) bps.
  const { w, pool } = await setup((zeroForOne, amountIn) => (amountIn * 98n) / 100n);
  const depth = await probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000, blockTag: BLOCK0 });
  assert.deepEqual(depth.map((d) => d.mult), [0.25, 1, 4]);
  for (const d of depth) {
    near(d.buyImpactBps, 1e4 * (1 - 0.98 / 0.99));
    near(d.sellImpactBps, 1e4 * (1 - 0.98 / 0.99));
  }
  const evals = w.rpc.calls.filter((c) => c.method === 'eth_call');
  assert.equal(evals.length, 6);
  assert.ok(evals.every((c) => c.params[1] === toQuantity(BLOCK0)));
  const args = evals.map((c) => ROUTER.decodeFunctionData('quoteExactIn', c.params[0].data));
  // Quote is currency0 here: a buy is zeroForOne, a sell is not.
  assert.deepEqual(args.map((a) => [a[1], a[2]]), [
    [true, toRaw('25', 18)], [false, toRaw('25', 18)],
    [true, toRaw('100', 18)], [false, toRaw('100', 18)],
    [true, toRaw('400', 18)], [false, toRaw('400', 18)],
  ]);
});

test('a sell probe is P converted to tokens at mid, in the token\'s decimals', async () => {
  const seen = [];
  // Nothing back: full impact, a number a pool can give (a quote that beats the mid is refused).
  const { w, pool } = await setup((zeroForOne, amountIn) => { seen.push({ zeroForOne, amountIn }); return 0n; }, { quoteDecimals: 6 });
  await probeDepth(w.rpc, pool, { probeQuote: 10, mid: 0.5, totalFee: 0 });
  const sells = seen.filter((s) => !s.zeroForOne).map((s) => s.amountIn);
  assert.deepEqual(sells, [toRaw('5', 18), toRaw('20', 18), toRaw('80', 18)]);
  const buys = seen.filter((s) => s.zeroForOne).map((s) => s.amountIn);
  assert.deepEqual(buys, [2_500_000n, 10_000_000n, 40_000_000n]);
});

test('a probe the pool refuses is full impact; the others are still measured', async () => {
  const big = toRaw('400', 18);
  const { w, pool } = await setup((zeroForOne, amountIn) => {
    if (!zeroForOne && amountIn === big) throw new RpcError({ code: 3, message: 'execution reverted', data: ALL_ERRORS.encodeErrorResult('UnexpectedRevert', ['0x486aa307']) });
    return (amountIn * 99n) / 100n;
  });
  const depth = await probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000 });
  assert.equal(depth[2].sellImpactBps, REFUSED_BPS);
  near(depth[2].buyImpactBps, 0);
  near(depth[0].sellImpactBps, 0);
});

test('a read failure that is not a revert throws', async () => {
  const { w, pool } = await setup(() => { throw new RpcError({ code: -32603, message: 'internal error' }); });
  await assert.rejects(probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000 }), /internal error/);
});

test('a probe answered with decodable revert data under another code (no "execution reverted") is still refused, full impact', async () => {
  const big = toRaw('400', 18);
  const { w, pool } = await setup((zeroForOne, amountIn) => {
    if (!zeroForOne && amountIn === big) throw new RpcError({ code: -32000, message: 'reverted', data: ALL_ERRORS.encodeErrorResult('PoolNotInitialized', []) });
    return (amountIn * 99n) / 100n;
  });
  const depth = await probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000 });
  assert.equal(depth[2].sellImpactBps, REFUSED_BPS);
  near(depth[2].buyImpactBps, 0);
});

test('probeQuote and mid must be above 0', async () => {
  const { w, pool } = await setup();
  await assert.rejects(probeDepth(w.rpc, pool, { probeQuote: 0, mid: 1, totalFee: 0 }), /probeQuote > 0 and mid > 0/);
  await assert.rejects(probeDepth(w.rpc, pool, { probeQuote: 10, mid: 0, totalFee: 0 }), /probeQuote > 0 and mid > 0/);
  assert.equal(w.rpc.calls.length, 0);
});

test('a buy probe is priced with the buy fee, a sell probe with the pool fee', async () => {
  // 70% back: under the 80% a 20% buy fee leaves, so the sniped buys read an impact a pool can give.
  const quote = (zeroForOne, amountIn) => (amountIn * 70n) / 100n;
  const { w, pool } = await setup(quote);
  const plain = await probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000 });
  const sniped = await probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000, buyFee: 200_000 });
  for (let k = 0; k < plain.length; k += 1) {
    assert.ok(sniped[k].buyImpactBps < plain[k].buyImpactBps, 'a higher buy fee leaves less impact beyond the fee');
    near(sniped[k].buyImpactBps, 1e4 * (1 - 0.7 / 0.8));
    near(sniped[k].sellImpactBps, plain[k].sellImpactBps);
  }
});

// Rehearsal E, 2026-12-08: on the fork, a probe's quotes and its mid came from states about 159 bps
// apart: it read buy impacts of -141.4, -89.3 and +114.0 bps. A quote cannot beat the mid after the
// fee, so an impact under -1 bps (more than rounding), or one that is not a number, is refused as a
// probe that failed to read: the caller keeps its last probe.
test('a probe whose buy quotes beat the mid after the fee is refused, the error naming the side, the multiple and the impact', async () => {
  // 100.02% back with no fee: -2 bps on every buy.
  const { w, pool } = await setup((zeroForOne, amountIn) => (zeroForOne ? (amountIn * 10002n) / 10000n : (amountIn * 99n) / 100n));
  await assert.rejects(probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 0 }), { message: 'the probe\'s quotes and its mid disagree: buy at 0.25x reads -2.0 bps' });
});

test('so is one whose sell side alone does, at any multiple', async () => {
  const big = toRaw('400', 18);
  const { w, pool } = await setup((zeroForOne, amountIn) => (!zeroForOne && amountIn === big ? (amountIn * 10002n) / 10000n : (amountIn * 99n) / 100n));
  await assert.rejects(probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 0 }), { message: 'the probe\'s quotes and its mid disagree: sell at 4x reads -2.0 bps' });
});

test('so is an impact that is not a finite number', async () => {
  const { w, pool } = await setup((zeroForOne, amountIn) => (amountIn * 99n) / 100n);
  await assert.rejects(probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000, buyFee: NaN }), { message: 'the probe\'s quotes and its mid disagree: buy at 0.25x reads NaN bps' });
});

test('an impact of -0.5 bps (rounding) stands, and so does a refused probe beside it', async () => {
  const big = toRaw('400', 18);
  const { w, pool } = await setup((zeroForOne, amountIn) => {
    if (!zeroForOne && amountIn === big) throw new RpcError({ code: 3, message: 'execution reverted', data: ALL_ERRORS.encodeErrorResult('UnexpectedRevert', ['0x486aa307']) });
    return (amountIn * 100005n) / 100000n; // 100.005% back with no fee: -0.5 bps
  });
  const depth = await probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 0 });
  for (const d of depth) near(d.buyImpactBps, -0.5);
  near(depth[0].sellImpactBps, -0.5);
  near(depth[1].sellImpactBps, -0.5);
  assert.equal(depth[2].sellImpactBps, REFUSED_BPS);
});

// The line itself, either side of -1 bps, so that a line moved to -1.9 or to -0.6 shows (review of
// rehearsal E, 2026-12-08). Not at -1.0 exactly, which floating point reads a hair under.
test('the line is -1 bps: a buy at -1.1 is refused, one at -0.9 stands', async () => {
  const buysBack = async (millionths) => {
    const { w, pool } = await setup((zeroForOne, amountIn) => (zeroForOne ? (amountIn * millionths) / 1_000_000n : (amountIn * 99n) / 100n));
    return probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 0 });
  };
  await assert.rejects(buysBack(1_000_110n), { message: 'the probe\'s quotes and its mid disagree: buy at 0.25x reads -1.1 bps' });
  const depth = await buysBack(1_000_090n);
  for (const d of depth) near(d.buyImpactBps, -0.9);
});
