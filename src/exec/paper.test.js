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
