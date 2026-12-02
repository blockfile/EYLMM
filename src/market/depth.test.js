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
  const { w, pool } = await setup((zeroForOne, amountIn) => { seen.push({ zeroForOne, amountIn }); return amountIn; }, { quoteDecimals: 6 });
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
  const quote = (zeroForOne, amountIn) => (amountIn * 98n) / 100n;
  const { w, pool } = await setup(quote);
  const plain = await probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000 });
  const sniped = await probeDepth(w.rpc, pool, { probeQuote: 100, mid: 1, totalFee: 10_000, buyFee: 200_000 });
  for (let k = 0; k < plain.length; k += 1) {
    assert.ok(sniped[k].buyImpactBps < plain[k].buyImpactBps, 'a higher buy fee leaves less impact beyond the fee');
    near(sniped[k].buyImpactBps, 1e4 * (1 - 0.98 / 0.8));
    near(sniped[k].sellImpactBps, plain[k].sellImpactBps);
  }
});
