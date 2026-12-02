'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity } = require('ethers');
const { createLearnerRpc, countCalls, scanLogs, blockAtTime } = require('./rpc');
const { RpcError, SEND_METHODS } = require('../rpc/client');
const { DryRunError } = require('../send/dryrun');
const { testConfig } = require('../../test/helpers/montra');
const { fakeFetch } = require('../../test/helpers/fakeFetch');
const { fakeClock } = require('../../test/helpers/clock');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { launchWorld, timeOf } = require('../../test/helpers/launches');

const base = testConfig();
const cfg = (learn = {}) => ({ ...base, learn: { ...base.learn, ...learn } });

// A JSON-RPC answer to whatever was posted: `result` for each call.
function answer(init, result = '0x1') {
  const body = JSON.parse(init.body);
  return { json: Array.isArray(body) ? body.map((b) => ({ jsonrpc: '2.0', id: b.id, result })) : { jsonrpc: '2.0', id: body.id, result } };
}
const methodsSeen = (f) => f.seen.flatMap((s) => [].concat(JSON.parse(s.init.body))).map((b) => b.method);

test('the learner\'s client refuses every send and sign method, alone or in a batch, before the network', async () => {
  const f = fakeFetch([(url, init) => answer(init)]);
  const rpc = createLearnerRpc(cfg(), { fetchImpl: f });
  for (const m of SEND_METHODS) await assert.rejects(rpc.call(m, ['0x00']), (e) => e instanceof DryRunError && e.method === m);
  assert.equal(f.seen.length, 0);
  const out = await rpc.batch([{ method: 'eth_sendRawTransaction', params: ['0x00'] }, { method: 'eth_chainId', params: [] }]);
  assert.ok(out[0].error instanceof DryRunError);
  assert.equal(out[1].result, '0x1');
  assert.deepEqual(methodsSeen(f), ['eth_chainId'], 'only the read reached the network');
});

test('it reads READ_RPC_URL at LEARN_RPC_PER_SEC calls a second, a batch holding a slot per call', async () => {
  const clock = fakeClock(0);
  const at = [];
  const f = fakeFetch([(url, init) => { at.push(clock.now()); return answer(init); }]);
  const config = cfg({ rpcPerSec: 5 });
  const rpc = createLearnerRpc(config, { fetchImpl: f, now: clock.now, sleep: clock.sleep });
  await rpc.call('eth_blockNumber');
  await rpc.call('eth_blockNumber');
  await rpc.batch([1, 2, 3, 4].map(() => ({ method: 'eth_chainId', params: [] })));
  await rpc.call('eth_blockNumber');
  assert.deepEqual(at, [0, 200, 400, 1200]);
  assert.ok(f.seen.every((s) => s.url === config.readRpcUrl));
});

test('Montra\'s busy reply is retried as stage 1\'s client retries it', async () => {
  const clock = fakeClock(0);
  const at = [];
  const f = fakeFetch([(url, init) => {
    at.push(clock.now());
    if (at.length === 1) return { json: { jsonrpc: '2.0', id: JSON.parse(init.body).id, error: { code: -32005, message: 'this RPC is busy; try again in a second' } } };
    return answer(init, '0xabc');
  }]);
  const rpc = createLearnerRpc(cfg(), { fetchImpl: f, now: clock.now, sleep: clock.sleep });
  assert.equal(await rpc.call('eth_blockNumber'), '0xabc');
  assert.deepEqual(at, [0, 1000], 'one retry, a second later');
});

test('countCalls counts each call, and each call of a batch', async () => {
  const counted = countCalls(fakeRpc({ eth_chainId: () => '0x1' }));
  await counted.call('eth_chainId');
  await counted.batch([{ method: 'eth_chainId' }, { method: 'eth_chainId' }, { method: 'eth_chainId' }]);
  assert.equal(counted.count, 4);
});

// A node with one log at each block listed, refusing (or, with `cut`, silently cutting) an answer
// of more than `cap` logs, and too busy (Montra's busy answer, no data) for a query over more than
// `busyOver` blocks.
const BUSY = 'this RPC is busy; try again in a second';
function logsNode(blocks, { cap = Infinity, cut = false, busyOver = Infinity } = {}) {
  return fakeRpc({
    eth_getLogs: ([f]) => {
      if (Number(BigInt(f.toBlock)) - Number(BigInt(f.fromBlock)) + 1 > busyOver) throw new RpcError({ code: -32005, message: BUSY });
      const found = blocks.filter((b) => b >= Number(BigInt(f.fromBlock)) && b <= Number(BigInt(f.toBlock)))
        .map((b, i) => ({ blockNumber: toQuantity(b), logIndex: toQuantity(i), removed: false }));
      if (found.length <= cap) return found;
      if (cut) return found.slice(0, cap);
      throw new RpcError({ code: -32602, message: `query returned more than ${cap} results: ask for a smaller range` });
    },
  });
}
const blocksOf = (logs) => logs.map((l) => Number(BigInt(l.blockNumber)));

test('scanLogs reads in order and splits a range the node refuses for too many logs', async () => {
  const rpc = logsNode([5, 6, 7, 30, 31], { cap: 2 });
  const ranges = [];
  const seen = [];
  const out = await scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 39, maxBlocks: 20, onRange: (logs, r) => { ranges.push([r.from, r.to]); seen.push(...blocksOf(logs)); } });
  assert.equal(out.complete, true);
  assert.deepEqual(seen, [5, 6, 7, 30, 31]);
  assert.equal(ranges[0][0], 0);
  assert.equal(ranges[ranges.length - 1][1], 39);
  ranges.slice(1).forEach((r, i) => assert.equal(r[0], ranges[i][1] + 1, 'contiguous, oldest first'));
  assert.ok(ranges.every(([a, b]) => b - a < 20));
  assert.ok(ranges.length > 2, 'the first 20 blocks were split');
});

test('an answer of logCap logs is split too, as a node may have cut it short', async () => {
  const rpc = logsNode([5, 6, 7, 30, 31], { cap: 2, cut: true });
  const seen = [];
  await scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 39, maxBlocks: 20, logCap: 2, onRange: (logs) => { seen.push(...blocksOf(logs)); } });
  assert.deepEqual(seen, [5, 6, 7, 30, 31]);
});

test('scanLogs reads newest first on request, stops when onRange says so, and stops at maxQueries', async () => {
  const rpc = logsNode([5, 35]);
  const ranges = [];
  const newest = await scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 39, maxBlocks: 10, descending: true, onRange: (logs, r) => { ranges.push([r.from, r.to]); return logs.length > 0; } });
  assert.deepEqual(newest, { queries: 1, complete: false });
  assert.deepEqual(ranges, [[30, 39]]);
  ranges.length = 0;
  const capped = await scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 39, maxBlocks: 10, maxQueries: 2, onRange: (logs, r) => { ranges.push([r.from, r.to]); } });
  assert.deepEqual(capped, { queries: 2, complete: false });
  assert.deepEqual(ranges, [[0, 9], [10, 19]]);
});

test('a single block over the log cap is an error, and so is any other refusal', async () => {
  await assert.rejects(scanLogs(logsNode([5, 5, 5], { cap: 2 }), { fromBlock: 0, toBlock: 9, maxBlocks: 10 }), /block 5 alone/);
  const broken = fakeRpc({ eth_getLogs: () => { throw new RpcError({ code: -32000, message: 'header not found' }); } });
  await assert.rejects(scanLogs(broken, { fromBlock: 0, toBlock: 9, maxBlocks: 10 }), /header not found/);
});

test('blockAtTime finds the first block at or after a time by binary search', async () => {
  const w = launchWorld({ latest: 1_000 });
  assert.equal(await blockAtTime(w.rpc, timeOf(250), 1_000), 250);
  assert.equal(await blockAtTime(w.rpc, timeOf(0) - 500, 1_000), 0);
  assert.equal(await blockAtTime(w.rpc, timeOf(1_001), 1_000), 1_001, 'after the last block: none');
  w.rpc.calls.length = 0;
  await blockAtTime(w.rpc, timeOf(777), 1_000);
  assert.ok(w.rpc.calls.length <= 12, `${w.rpc.calls.length} reads`);
});

test('a descending scan over the log cap is split newest first', async () => {
  const rpc = logsNode([5, 6, 7, 30, 31]);
  const ranges = [];
  const seen = [];
  const out = await scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 39, maxBlocks: 20, logCap: 2, descending: true, onRange: (logs, r) => { ranges.push([r.from, r.to]); seen.push(blocksOf(logs)); } });
  assert.equal(out.complete, true);
  assert.deepEqual(seen.flat(), [31, 30, 7, 6, 5], 'newest range first, each range read once');
  assert.ok(ranges.every((r, i) => i === 0 || r[1] < ranges[i - 1][0]), 'ranges go down without overlap');
  assert.equal(ranges[0][1], 39);
  assert.equal(ranges[ranges.length - 1][0], 0);
  assert.ok(ranges.length > 2 && ranges.every(([a, b]) => b - a < 20), 'the 20-block ranges holding 2 logs were split');
});

const queriedRanges = (rpc) => rpc.calls.filter((c) => c.method === 'eth_getLogs').map((c) => [Number(BigInt(c.params[0].fromBlock)), Number(BigInt(c.params[0].toBlock))]);

test('scanLogs halves a range the node is too busy for, and reads the rest at that size', async () => {
  const blocks = Array.from({ length: 10 }, (_, i) => 5 + 20 * i); // 5, 25, 45, …, 185
  const rpc = logsNode(blocks, { busyOver: 20 });
  const seen = [];
  const out = await scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 199, maxBlocks: 80, onRange: (logs) => { seen.push(...blocksOf(logs)); } });
  assert.equal(out.complete, true);
  assert.deepEqual(seen, blocks, 'every block, in order');
  const queried = queriedRanges(rpc);
  // Two busy answers: the first range, then its lower half of 40. The upper half [40, 79] waits on
  // the stack and is cut to the 20-block window before it is asked, so it is never asked whole.
  assert.deepEqual(queried.filter(([a, b]) => b - a + 1 > 20), [[0, 79], [0, 39]], 'two busy answers: the halving alone');
  const lastBusy = queried.findIndex(([a, b]) => a === 0 && b === 39);
  const afterBusy = queried.slice(lastBusy + 1);
  assert.ok(afterBusy.length > 0 && afterBusy.every(([a, b]) => b - a + 1 <= 20), 'no later query over 20 blocks');
  // Newest first, the same: the pending half and the fresh ranges below the busy one are read at the halved size.
  const down = logsNode(blocks, { busyOver: 20 });
  const seenDown = [];
  const outDown = await scanLogs(down, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 199, maxBlocks: 80, descending: true, onRange: (logs) => { seenDown.push(...blocksOf(logs)); } });
  assert.equal(outDown.complete, true);
  assert.deepEqual(seenDown, [...blocks].reverse());
  assert.deepEqual(queriedRanges(down).filter(([a, b]) => b - a + 1 > 20), [[120, 199], [160, 199]]);
  const downRanges = queriedRanges(down).filter(([a, b]) => b - a + 1 <= 20);
  assert.ok(downRanges.every((r, i) => i === 0 || r[1] < downRanges[i - 1][0]), 'read ranges go down without overlap');
});

test('a node busy above a fifth of the span completes: the pending halves are cut to the window before they are asked', async () => {
  // The small-scale form of a node busy above 20,000 blocks in a 100,000-block ingest query: asked
  // whole, each pending half over the threshold cost a busy answer of its own (7 in all), and the
  // fifth threw after half the span was read. Now only the halving meets busy answers.
  const blocks = [5, 25, 45, 65, 85];
  const rpc = logsNode(blocks, { busyOver: 20 });
  const seen = [];
  const out = await scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 99, maxBlocks: 100, onRange: (logs) => { seen.push(...blocksOf(logs)); } });
  assert.equal(out.complete, true);
  assert.deepEqual(seen, blocks);
  const queried = queriedRanges(rpc);
  assert.deepEqual(queried.filter(([a, b]) => b - a + 1 > 20), [[0, 99], [0, 49], [0, 24]], 'three busy answers, under the cap');
  const read = queried.filter(([a, b]) => b - a + 1 <= 20);
  assert.ok(read.every((r, i) => r[0] === (i === 0 ? 0 : read[i - 1][1] + 1)), 'every block read once, oldest first');
  assert.equal(read.at(-1)[1], 99);
});

test('a single block too busy to read is an error, and so is a rate limit', async () => {
  await assert.rejects(scanLogs(logsNode([5], { busyOver: 0 }), { fromBlock: 5, toBlock: 5, maxBlocks: 10 }), (e) => e.code === -32005 && /busy/.test(e.message));
  const limited = fakeRpc({ eth_getLogs: () => { throw new RpcError({ code: -32005, message: 'too many requests', data: { montra: 'limit', retryAfter: 1 } }); } });
  await assert.rejects(scanLogs(limited, { fromBlock: 0, toBlock: 99, maxBlocks: 10 }), (e) => e.data && e.data.montra === 'limit');
  assert.equal(limited.calls.length, 1, 'thrown at the first query, not split');
});

test('a busy answer that outlasts the query budget leaves the scan incomplete, never complete', async () => {
  const rpc = logsNode([5, 25], { busyOver: 10 });
  const out = await scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 39, maxBlocks: 40, maxQueries: 3, onRange: () => {} });
  assert.deepEqual(out, { queries: 3, complete: false });
});

test('a fifth busy answer in one scan throws it: a node busy for every range is not halved down to one block', async () => {
  const rpc = logsNode([5], { busyOver: 0 });
  await assert.rejects(scanLogs(rpc, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 99, maxBlocks: 100, onRange: () => {} }), (e) => e instanceof RpcError && e.code === -32005 && /busy/.test(e.message));
  // The lower half of 25 blocks (13) is cut to the 12-block window before it is asked.
  assert.deepEqual(queriedRanges(rpc), [[0, 99], [0, 49], [0, 24], [0, 11], [0, 5]], 'exactly 5 queries');
  // The count is per call: the next scan starts afresh.
  const again = logsNode([5, 25, 45], { busyOver: 20 });
  const out = await scanLogs(again, { address: '0x01', topics: ['0x02'], fromBlock: 0, toBlock: 59, maxBlocks: 60, onRange: () => {} });
  assert.equal(out.complete, true);
});

test('a provider\'s -32005 rate limit (no data.montra) is not halved: it throws as a rate limit', async () => {
  const limited = fakeRpc({ eth_getLogs: () => { throw new RpcError({ code: -32005, message: 'request rate exceeded' }); } });
  await assert.rejects(scanLogs(limited, { fromBlock: 0, toBlock: 99, maxBlocks: 100 }), /request rate exceeded/);
  assert.equal(limited.calls.length, 1, 'thrown at the first query, not split');
});
