'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { paperFill } = require('./paper');
const { poolInfoFixture, routerRpc, ADDR } = require('../../test/helpers/poolFixture');
const { GAS } = require('../montra/trade');
const { ROUTER } = require('../montra/abi');
const { RpcError } = require('../rpc/client');

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const poolInfo = poolInfoFixture();
const FROM = '0x00000000000000000000000000000000000000f1';
const buy = (o = {}) => ({ action: 'buy', reason: 't', d: -0.05, t: 0.025, amountInRaw: E18, amountInQuote: 1, expectedOutRaw: 1000n * E18, minOutRaw: 995n * E18, impactBps: 10, blockNumber: 100, blockTime: 1000, state: 'calm', feePips: 10000, ...o });
const LANDING = { number: 101, timestamp: 1004, baseFeePerGas: GWEI };
function waiter(block = LANDING) {
  const seen = [];
  return { seen, waitForBlock: async (minTime) => { seen.push(minTime); return block; } };
}
const fillWith = (rpc, o = {}) => paperFill({ rpc, poolInfo, proposal: buy(), latencySec: 3, waitForBlock: waiter().waitForBlock, from: FROM, ...o });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} is not ${b}`);

test('the fill is priced at the first block at or after decision time + latency', async () => {
  const { rpc, quotes } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
  const w = waiter();
  const t = await fillWith(rpc, { waitForBlock: w.waitForBlock });
  assert.deepEqual(w.seen, [1003]);
  assert.equal(BigInt(quotes[0].blockTag), 101n);
  assert.equal(t.status, 'filled');
  assert.equal(t.mode, 'paper');
  assert.equal(t.side, 'buy');
  assert.equal(t.blockNumber, 101);
  assert.equal(t.blockTime, 1004);
  assert.equal(t.amountInRaw, E18.toString());
  assert.equal(t.amountOutRaw, (996n * E18).toString());
  assert.equal(t.quoteRaw, E18.toString());
  assert.equal(t.tokenRaw, (996n * E18).toString());
  assert.equal(t.expectedOutRaw, (1000n * E18).toString());
  assert.equal(t.minOutRaw, (995n * E18).toString());
  close(t.price, 1 / 996);
  assert.equal(t.slippageBps, 40);
  assert.equal(t.impactBps, 10);
  assert.equal(t.feeRaw, (E18 / 100n).toString());
  assert.equal(t.gasWei, (200000n * GWEI).toString());
  assert.equal(t.txHash, null);
  assert.equal(t.at.getTime(), 1004 * 1000);
});

test('the gas estimate is the swap itself, from the given sender, at the landing block', async () => {
  const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
  await fillWith(rpc);
  const call = rpc.calls.find((c) => c.method === 'eth_estimateGas');
  const [tx, tag] = call.params;
  assert.equal(tx.from, FROM);
  assert.equal(tx.to, ADDR.router);
  assert.equal(BigInt(tag), 101n);
  assert.equal(BigInt(tx.value), E18, 'a native-quote buy sends its amount as value');
  const [s] = ROUTER.decodeFunctionData('swapExactIn', tx.data);
  assert.equal(s.amountIn, E18);
  assert.equal(s.minAmountOut, 995n * E18);
  assert.equal(s.recipient.toLowerCase(), FROM);
});

test('a quote below minOut is a paper revert that pays only 60,000 gas at the base fee', async () => {
  const { rpc } = routerRpc({ quote: () => 994n * E18, estimateGas: () => '0x30d40' });
  const t = await fillWith(rpc);
  assert.equal(t.status, 'reverted');
  assert.equal(t.gasWei, (60000n * GWEI).toString());
  assert.equal(t.amountOutRaw, '0');
  assert.equal(t.quoteRaw, '0');
  assert.equal(t.tokenRaw, '0');
  assert.equal(t.feeRaw, '0');
  assert.equal(t.price, null);
  assert.equal(t.slippageBps, 60);
  assert.equal(rpc.calls.some((c) => c.method === 'eth_estimateGas'), false);
});

test('a quote exactly at minOut fills', async () => {
  const { rpc } = routerRpc({ quote: () => 995n * E18 });
  assert.equal((await fillWith(rpc)).status, 'filled');
});

test('a swap that would revert at the landing block is a paper revert; an RPC failure is an error', async () => {
  const reverting = routerRpc({ quote: () => { throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' }); } });
  const t = await fillWith(reverting.rpc);
  assert.equal(t.status, 'reverted');
  assert.equal(t.slippageBps, null);
  assert.equal(t.gasWei, (60000n * GWEI).toString());
  const down = routerRpc({ quote: () => { throw new RpcError({ code: -32000, message: 'header not found' }); } });
  await assert.rejects(() => fillWith(down.rpc), /header not found/);
});

test('a failed estimate, or no sender, falls back to the swap gas cap', async () => {
  const failing = routerRpc({ quote: () => 996n * E18 });
  assert.equal((await fillWith(failing.rpc)).gasWei, (GAS.swapCap * GWEI).toString());
  const anon = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
  assert.equal((await fillWith(anon.rpc, { from: null })).gasWei, (GAS.swapCap * GWEI).toString());
  assert.equal(anon.rpc.calls.some((c) => c.method === 'eth_estimateGas'), false);
});

test('a sell books the fee on the quote it receives', async () => {
  const { rpc, quotes } = routerRpc({ quote: () => 990n * 10n ** 15n });
  const proposal = buy({ action: 'sell', amountInRaw: 1000n * E18, expectedOutRaw: 990n * 10n ** 15n, minOutRaw: 980n * 10n ** 15n });
  const t = await fillWith(rpc, { proposal });
  assert.equal(quotes[0].side, 'sell');
  assert.equal(t.quoteRaw, (990n * 10n ** 15n).toString());
  assert.equal(t.tokenRaw, (1000n * E18).toString());
  assert.equal(t.feeRaw, (10n ** 16n).toString());
  close(t.price, 0.00099);
  assert.equal(t.slippageBps, 0);
});

test('a wait proposal cannot be filled', async () => {
  const { rpc } = routerRpc({ quote: () => 1n });
  await assert.rejects(() => fillWith(rpc, { proposal: buy({ action: 'wait' }) }), /cannot fill/);
});

// The pure parts of paperFill, which the learner's replay (src/learn/replay/run.js) calls too.
const { paperLegs, paperReverts } = require('./paper');

test('paperLegs: the legs that move, and the hook\'s fee on the quote leg: off the quote in on a buy, off the quote out on a sell', () => {
  assert.deepEqual(paperLegs({ side: 'buy', amountInRaw: E18, outRaw: 996n * E18, feePips: 10000 }), { quoteRaw: E18, tokenRaw: 996n * E18, feeRaw: E18 / 100n });
  // A sell that received 990 after a 1 % fee: the pool paid 1000, the hook kept 10.
  assert.deepEqual(paperLegs({ side: 'sell', amountInRaw: 5n * E18, outRaw: 990n * E18, feePips: 10000 }), { quoteRaw: 990n * E18, tokenRaw: 5n * E18, feeRaw: 10n * E18 });
  assert.equal(paperLegs({ side: 'sell', amountInRaw: 1n, outRaw: 5n, feePips: 1_000_000 }).feeRaw, 0n);
  assert.equal(paperLegs({ side: 'buy', amountInRaw: E18, outRaw: 1n, feePips: undefined }).feeRaw, 0n);
});

test('paperReverts: a swap that would revert at the landing block, or would deliver under its minimum out', () => {
  assert.equal(paperReverts(null, 1n), true);
  assert.equal(paperReverts(994n, 995n), true);
  assert.equal(paperReverts(995n, 995n), false);
  assert.equal(paperReverts(995n, '995'), false);
});

test('a landing block earlier than decision time + latency is refused (the wait helper is not trusted)', async () => {
  const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
  const early = waiter({ number: 101, timestamp: 1002, baseFeePerGas: GWEI });
  await assert.rejects(() => fillWith(rpc, { waitForBlock: early.waitForBlock }), /the landing block 101 at 1002 is before 1003/);
  const bad = waiter({ number: 1.5, timestamp: 1004, baseFeePerGas: GWEI });
  await assert.rejects(() => fillWith(rpc, { waitForBlock: bad.waitForBlock }), /the landing block/);
  const nan = waiter({ number: 101, timestamp: NaN, baseFeePerGas: GWEI });
  await assert.rejects(() => fillWith(rpc, { waitForBlock: nan.waitForBlock }), /the landing block/);
});

test('a missing fee or base fee is refused, never booked as 0', async () => {
  const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
  const { feePips, ...noFee } = buy();
  await assert.rejects(() => fillWith(rpc, { proposal: noFee }), /feePips/);
  await assert.rejects(() => fillWith(rpc, { proposal: buy({ feePips: 1_000_000 }) }), /feePips/);
  await assert.rejects(() => fillWith(rpc, { proposal: buy({ feePips: -1 }) }), /feePips/);
  await assert.rejects(() => fillWith(rpc, { proposal: buy({ feePips: 0.5 }) }), /feePips/);
  for (const baseFeePerGas of [null, undefined, 0n, 5]) {
    const w = waiter({ number: 101, timestamp: 1004, baseFeePerGas });
    await assert.rejects(() => fillWith(rpc, { waitForBlock: w.waitForBlock }), /base fee/);
  }
  assert.equal((await fillWith(rpc, { proposal: buy({ feePips: 0 }) })).status, 'filled');
});

test('a transport failure of the gas estimate throws; only the node\'s answer falls back to the cap', async () => {
  const down = routerRpc({ quote: () => 996n * E18, estimateGas: () => { throw new Error('fetch failed'); } });
  await assert.rejects(() => fillWith(down.rpc), /fetch failed/);
  const reverts = routerRpc({ quote: () => 996n * E18, estimateGas: () => { throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' }); } });
  assert.equal((await fillWith(reverts.rpc)).gasWei, (GAS.swapCap * GWEI).toString());
  const answered = routerRpc({ quote: () => 996n * E18, estimateGas: () => { throw new RpcError({ code: -32000, message: 'gas required exceeds allowance' }); } });
  assert.equal((await fillWith(answered.rpc)).gasWei, (GAS.swapCap * GWEI).toString());
});

test('a sell that reverts (the quote under minOut) books only 60,000 gas at the base fee, and nothing moves', async () => {
  const { rpc } = routerRpc({ quote: () => 970n * 10n ** 15n, estimateGas: () => '0x30d40' });
  const proposal = buy({ action: 'sell', amountInRaw: 1000n * E18, expectedOutRaw: 990n * 10n ** 15n, minOutRaw: 980n * 10n ** 15n });
  const t = await fillWith(rpc, { proposal });
  assert.equal(t.status, 'reverted');
  assert.equal(t.side, 'sell');
  assert.equal(t.gasWei, (60000n * GWEI).toString());
  assert.equal(t.tokenRaw, '0');
  assert.equal(t.quoteRaw, '0');
});

test('the quote is read at the landing block, whichever block that is', async () => {
  const byBlock = { 101: 996n * E18, 105: 994n * E18 };
  const { rpc, quotes } = routerRpc({ quote: (side, amountIn, tag) => byBlock[Number(BigInt(tag))] });
  const early = await fillWith(rpc);
  assert.equal(early.status, 'filled');
  assert.equal(early.amountOutRaw, (996n * E18).toString());
  const late = waiter({ number: 105, timestamp: 1010, baseFeePerGas: GWEI });
  const t = await fillWith(rpc, { waitForBlock: late.waitForBlock });
  assert.equal(t.status, 'reverted', '994 is under minOut 995');
  assert.deepEqual(quotes.map((q) => Number(BigInt(q.blockTag))), [101, 105]);
  assert.equal(t.blockNumber, 105);
});

// Stage 3 spec §A5.8: a filled paper swap stores its path. The path's maths is band code
// (src/bands/paper.js's fillPath), which this file never loads (the learner's replay loads it), so
// the agent passes it in with readPathAt (Task 8 amendment).
{
  const { sqrtAtTick, tickAtSqrt } = require('../market/v4math');
  const { fillPath } = require('../bands/paper');
  const PATH_SEED = 205600513195795932137885n;
  test('a filled paper swap stores its path: the pool\'s price at the landing block, moved through the seed\'s liquidity (spec §A5.8)', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    const asked = [];
    const readPathAt = async (n) => { asked.push(n); return { sqrtPriceX96: sqrtAtTick(105004), seedLiquidity: PATH_SEED, lpFee: 0 }; };
    const t = await fillWith(rpc, { readPathAt, fillPath, proposal: buy({ amountInRaw: 5n * E18 }) });
    assert.deepEqual(asked, [101]);
    assert.equal(t.startSqrtPriceX96, sqrtAtTick(105004).toString());
    assert.equal(t.endSqrtPriceX96, '15028325566912989927209486491620');
    assert.equal(tickAtSqrt(BigInt(t.endSqrtPriceX96)), 104912);
  });

  test('a paper fill without readPathAt has no path; a failed path read stores nulls; a revert has none', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    const plain = await fillWith(rpc);
    assert.equal('startSqrtPriceX96' in plain, false);
    const failed = await fillWith(rpc, { readPathAt: async () => { throw new Error('node down'); }, fillPath });
    assert.deepEqual([failed.startSqrtPriceX96, failed.endSqrtPriceX96], [null, null]);
    const { rpc: low } = routerRpc({ quote: () => 1n, estimateGas: () => '0x30d40' });
    const asked = [];
    const reverted = await fillWith(low, { readPathAt: async (n) => { asked.push(n); return { sqrtPriceX96: sqrtAtTick(105004), seedLiquidity: PATH_SEED, lpFee: 0 }; }, fillPath });
    assert.equal(reverted.status, 'reverted');
    assert.equal('startSqrtPriceX96' in reverted, false);
    assert.deepEqual(asked, [], 'a revert reads no path');
  });

  test('a path read without a seed liquidity stores the start only; a read the path cannot use stores nulls', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    const unseeded = await fillWith(rpc, { readPathAt: async () => ({ sqrtPriceX96: sqrtAtTick(105004), seedLiquidity: 0n, lpFee: 0 }), fillPath });
    assert.deepEqual([unseeded.startSqrtPriceX96, unseeded.endSqrtPriceX96], [sqrtAtTick(105004).toString(), null]);
    const priceless = await fillWith(rpc, { readPathAt: async () => ({ sqrtPriceX96: null, seedLiquidity: PATH_SEED, lpFee: 0 }), fillPath });
    assert.deepEqual([priceless.startSqrtPriceX96, priceless.endSqrtPriceX96], [null, null]);
  });

  test('readPathAt without the band path helper is refused before the fill waits for its block', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    const w = waiter();
    await assert.rejects(() => fillWith(rpc, { readPathAt: async () => ({}), waitForBlock: w.waitForBlock }), /readPathAt needs fillPath/);
    assert.deepEqual(w.seen, []);
    assert.equal(rpc.calls.length, 0);
  });

  test('readPathAt and fillPath must both be functions: a truthy non-function, or either one alone, is refused before the wait', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    const w = waiter();
    const read = async () => ({});
    const wrong = [{ readPathAt: 'readPool', fillPath }, { readPathAt: {}, fillPath }, { readPathAt: false, fillPath }, { readPathAt: read, fillPath: {} }, { readPathAt: read, fillPath: 'fillPath' }, { fillPath }];
    for (const o of wrong) await assert.rejects(() => fillWith(rpc, { ...o, waitForBlock: w.waitForBlock }), /both must be functions/);
    assert.deepEqual(w.seen, []);
    assert.equal(rpc.calls.length, 0);
  });

  test('a path that cannot be read or computed stores a short, redacted reason as pathError; a stored path has pathError null', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    const readOk = async () => ({ sqrtPriceX96: sqrtAtTick(105004), seedLiquidity: PATH_SEED, lpFee: 0 });
    assert.equal((await fillWith(rpc, { readPathAt: readOk, fillPath })).pathError, null);
    assert.equal('pathError' in (await fillWith(rpc)), false, 'no path asked for: no field');
    const { rpc: low } = routerRpc({ quote: () => 1n, estimateGas: () => '0x30d40' });
    assert.equal('pathError' in (await fillWith(low, { readPathAt: readOk, fillPath })), false, 'a revert has no path');
    const down = await fillWith(rpc, { readPathAt: async () => { throw new Error('node down'); }, fillPath });
    assert.deepEqual([down.startSqrtPriceX96, down.endSqrtPriceX96, down.pathError], [null, null, 'read: node down']);
    const priceless = await fillWith(rpc, { readPathAt: async () => ({ sqrtPriceX96: null, seedLiquidity: PATH_SEED, lpFee: 0 }), fillPath });
    assert.equal(priceless.pathError, 'path: fillPath: the read has no price');
    const KEY = 'ab'.repeat(32);
    const leaky = await fillWith(rpc, { readPathAt: async () => { throw new Error(`request to https://rpc.example.org/v1/${KEY} failed: from 0x${'cd'.repeat(20)} ${'x'.repeat(400)}`); }, fillPath });
    assert.ok(leaky.pathError.startsWith('read: request to [url] failed: from [hex] xxx'), leaky.pathError);
    assert.ok(!leaky.pathError.includes(KEY) && !leaky.pathError.includes('rpc.example.org') && !leaky.pathError.includes('cdcd'), leaky.pathError);
    assert.ok(leaky.pathError.length <= 'read: '.length + 160 + 3, `${leaky.pathError.length} characters`);
    const odd = await fillWith(rpc, { readPathAt: async () => { throw 'not an Error'; }, fillPath }); // eslint-disable-line no-throw-literal
    assert.equal(odd.pathError, 'read: not an Error');
  });

  test('a path with a start but no end, from a read with no seed liquidity, records why in pathError (final review, T8)', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    for (const seedLiquidity of [0n, undefined]) {
      const unseeded = await fillWith(rpc, { readPathAt: async () => ({ sqrtPriceX96: sqrtAtTick(105004), seedLiquidity, lpFee: 0 }), fillPath });
      assert.deepEqual([unseeded.startSqrtPriceX96, unseeded.endSqrtPriceX96, unseeded.pathError], [sqrtAtTick(105004).toString(), null, 'path: the read has no seed liquidity'], `seed ${seedLiquidity}`);
    }
  });
}
