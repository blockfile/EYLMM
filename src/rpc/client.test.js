'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRpc, RpcError, SEND_METHODS } = require('./client');
const { fakeFetch } = require('../../test/helpers/fakeFetch');
const { fakeClock } = require('../../test/helpers/clock');

const rpcOk = (result) => (url, init) => {
  const body = JSON.parse(init.body);
  return { json: Array.isArray(body) ? body.map((b) => ({ jsonrpc: '2.0', id: b.id, result })) : { jsonrpc: '2.0', id: body.id, result } };
};

test('call posts JSON-RPC and returns the result', async () => {
  const f = fakeFetch([rpcOk('0x1')]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f });
  assert.equal(await rpc.call('eth_chainId'), '0x1');
  const body = JSON.parse(f.seen[0].init.body);
  assert.equal(body.method, 'eth_chainId');
  assert.equal(f.seen[0].init.method, 'POST');
});

test('a JSON-RPC error becomes RpcError with code and data', async () => {
  const f = fakeFetch([() => ({ json: { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'limited', data: { montra: 'busy', retryAfter: 3 } } } })]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, maxReadRetries: 0 });
  await assert.rejects(rpc.call('eth_getBalance', ['0x0', 'latest']), (e) => e instanceof RpcError && e.code === -32005 && e.data.montra === 'busy');
});

test('reads retry on 429 and on a Montra rate-limit refusal, waiting retryAfter', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    if (n === 1) return { status: 429, headers: { 'retry-after': '2' }, json: {} };
    if (n === 2) return { json: { jsonrpc: '2.0', id: 2, error: { code: -32005, message: 'x', data: { montra: 'limit', retryAfter: 4 } } } };
    return rpcOk('0xabc')(url, init);
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  const t0 = clock.now();
  assert.equal(await rpc.call('eth_blockNumber'), '0xabc');
  assert.equal(n, 3);
  assert.ok(clock.now() - t0 >= 6000);
});

test('eth_sendRawTransaction is never retried by the client', async () => {
  let n = 0;
  const f = fakeFetch([() => { n += 1; return { status: 429, json: {} }; }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
  await assert.rejects(rpc.call('eth_sendRawTransaction', ['0x00']));
  assert.equal(n, 1);
});

test('a read-only client refuses send and sign methods before any network call', async () => {
  const f = fakeFetch([rpcOk('0x')]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, allowSend: false });
  for (const m of SEND_METHODS) await assert.rejects(rpc.call(m, []), /read-only/);
  assert.equal(f.seen.length, 0);
});

test('batch returns per-request results and errors in order', async () => {
  const f = fakeFetch([(url, init) => {
    const body = JSON.parse(init.body);
    return { json: body.map((b, i) => (i === 1 ? { jsonrpc: '2.0', id: b.id, error: { code: -1, message: 'no' } } : { jsonrpc: '2.0', id: b.id, result: `r${i}` })) };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f });
  const out = await rpc.batch([{ method: 'a', params: [] }, { method: 'b', params: [] }, { method: 'c', params: [] }]);
  assert.equal(out[0].result, 'r0');
  assert.ok(out[1].error instanceof RpcError);
  assert.equal(out[2].result, 'r2');
});

test('a batch containing a send is never retried by the client', async () => {
  let n = 0;
  const f = fakeFetch([() => { n += 1; return { status: 429, json: {} }; }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
  await assert.rejects(rpc.batch([{ method: 'eth_chainId', params: [] }, { method: 'eth_sendRawTransaction', params: ['0x00'] }]));
  assert.equal(n, 1);
});

test('a whole-batch rate-limit error object is retried, not read as missing responses', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    if (n === 1) return { json: { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'limited', data: { montra: 'limit', retryAfter: 2 } } } };
    const body = JSON.parse(init.body);
    return { json: body.map((b, i) => ({ jsonrpc: '2.0', id: b.id, result: `r${i}` })) };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  const t0 = clock.now();
  const out = await rpc.batch([{ method: 'a', params: [] }, { method: 'b', params: [] }]);
  assert.equal(n, 2);
  assert.ok(clock.now() - t0 >= 2000);
  assert.equal(out[0].result, 'r0');
  assert.equal(out[1].result, 'r1');
});

test('a whole-batch non-rate-limit error object rejects with its own code and data', async () => {
  const f = fakeFetch([() => ({ json: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request', data: { why: 'shape' } } } })]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f });
  await assert.rejects(rpc.batch([{ method: 'a', params: [] }]), (e) => e instanceof RpcError && e.code === -32600 && e.data.why === 'shape');
});

// Per-item rate limits: a busy node fails just that call, the rest of the batch answers (Montra's busy
// answer, no longer in its docs; measured on 2026-12-03 as { code: -32005, message: 'this RPC is busy;
// try again in a second' }, with no data).
const busy = (id, retryAfter) => ({ jsonrpc: '2.0', id, error: { code: -32005, message: 'busy', data: { montra: 'busy', retryAfter } } });

test('a per-item busy error in a read batch is retried alone and merged back by index', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    if (n === 1) return { json: body.map((b, i) => (i === 1 ? busy(b.id, 2) : { jsonrpc: '2.0', id: b.id, result: `0x${i}` })) };
    return { json: body.map((b) => ({ jsonrpc: '2.0', id: b.id, result: '0xretried' })) };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  const t0 = clock.now();
  const out = await rpc.batch([{ method: 'eth_blockNumber' }, { method: 'eth_chainId' }, { method: 'eth_gasPrice' }]);
  assert.deepEqual(out, [{ result: '0x0' }, { result: '0xretried' }, { result: '0x2' }]);
  assert.equal(f.seen.length, 2);
  const second = JSON.parse(f.seen[1].init.body);
  assert.equal(second.length, 1);
  assert.equal(second[0].method, 'eth_chainId');
  assert.ok(clock.now() - t0 >= 2000);
});

test('an item that stays busy past maxReadRetries keeps its RpcError, the others succeed', async () => {
  const clock = fakeClock();
  const f = fakeFetch([(url, init) => {
    const body = JSON.parse(init.body);
    return { json: body.map((b) => (b.method === 'eth_chainId' ? busy(b.id, 1) : { jsonrpc: '2.0', id: b.id, result: '0xok' })) };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep, maxReadRetries: 2 });
  const out = await rpc.batch([{ method: 'eth_blockNumber' }, { method: 'eth_chainId' }]);
  assert.deepEqual(out[0], { result: '0xok' });
  assert.ok(out[1].error instanceof RpcError && out[1].error.code === -32005);
  assert.equal(f.seen.length, 3); // first try + 2 retries, then it gives up
});

test('a batch with a send method is never retried on a per-item busy error', async () => {
  const f = fakeFetch([(url, init) => {
    const body = JSON.parse(init.body);
    return { json: body.map((b) => (b.method === 'eth_sendRawTransaction' ? busy(b.id, 1) : { jsonrpc: '2.0', id: b.id, result: '0x1' })) };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
  const out = await rpc.batch([{ method: 'eth_blockNumber' }, { method: 'eth_sendRawTransaction', params: ['0x00'] }]);
  assert.equal(f.seen.length, 1);
  assert.ok(out[1].error instanceof RpcError);
});

// The live shape (2026-11-28, read-only probe of 50 getConfig calls beside a quotes batch):
// a node too busy for one call answers it with code -32005 and NO data field at all.
const busyNoData = (id) => ({ jsonrpc: '2.0', id, error: { code: -32005, message: 'this RPC is busy; try again in a second' } });

test('a per-item -32005 with no data (the live busy shape) is retried alone in a read batch', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    if (n === 1) return { json: body.map((b, i) => (i === 1 ? busyNoData(b.id) : { jsonrpc: '2.0', id: b.id, result: `0x${i}` })) };
    return { json: body.map((b) => ({ jsonrpc: '2.0', id: b.id, result: '0xretried' })) };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  const t0 = clock.now();
  const out = await rpc.batch([{ method: 'eth_call' }, { method: 'eth_call' }, { method: 'eth_call' }]);
  assert.deepEqual(out, [{ result: '0x0' }, { result: '0xretried' }, { result: '0x2' }]);
  assert.equal(f.seen.length, 2);
  assert.equal(JSON.parse(f.seen[1].init.body).length, 1);
  assert.ok(clock.now() - t0 >= 1000); // no retryAfter: the 1 s first backoff
});

test('a single read answered -32005 with no data is retried', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    return { json: n === 1 ? busyNoData(body.id) : { jsonrpc: '2.0', id: body.id, result: '0xabc' } };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  assert.equal(await rpc.call('eth_call', [{}, 'latest']), '0xabc');
  assert.equal(n, 2);
});

test('a read -32005 whose data names a non-rate-limit Montra code is not retried', async () => {
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    return { json: { jsonrpc: '2.0', id: body.id, error: { code: -32005, message: 'held', data: { montra: 'barred' } } } };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
  await assert.rejects(rpc.call('eth_call', [{}, 'latest']), (e) => e instanceof RpcError && e.data.montra === 'barred');
  assert.equal(n, 1);
});

test('a send answered -32005 with no data is still never retried', async () => {
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    return { json: busyNoData(body.id) };
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
  await assert.rejects(rpc.call('eth_sendRawTransaction', ['0x00']), (e) => e instanceof RpcError && e.code === -32005);
  assert.equal(n, 1);
});

test('another provider\'s rate limit (QuickNode: -32007, "50/second request limit reached") is retried for reads, in a call and per batch item', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    if (n === 1) return { json: { jsonrpc: '2.0', id: body.id, error: { code: -32007, message: '50/second request limit reached - reduce calls per second or upgrade your plan' } } };
    if (n === 2) return { json: { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'request limit reached' } } };
    if (n === 4) return { json: body.map((b, i) => (i === 0 ? { jsonrpc: '2.0', id: b.id, error: { code: -32007, message: '50/second request limit reached' } } : { jsonrpc: '2.0', id: b.id, result: '0x2' })) };
    return rpcOk('0x1')(url, init);
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  assert.equal(await rpc.call('eth_blockNumber'), '0x1');
  assert.equal(n, 3, 'two refusals, then the answer');
  const out = await rpc.batch([{ method: 'eth_call', params: [] }, { method: 'eth_call', params: [] }]);
  assert.deepEqual(out.map((o) => o.result), ['0x1', '0x2'], 'the limited item alone was re-sent and merged back');
});

test('a send answered with another provider\'s rate limit is still never retried', async () => {
  let n = 0;
  const f = fakeFetch([(url, init) => { n += 1; return { json: { jsonrpc: '2.0', id: JSON.parse(init.body).id, error: { code: -32007, message: '50/second request limit reached' } } }; }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
  await assert.rejects(rpc.call('eth_sendRawTransaction', ['0x02']), (e) => e.code === -32007);
  assert.equal(n, 1);
});

test('an HTTP 429 keeps the body\'s message, scope and retryAfter', async () => {
  const f = fakeFetch([() => ({
    status: 429,
    headers: { 'retry-after': '3' },
    json: { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'too many requests from your connection this minute', data: { montra: 'limit', scope: 'client-minute', retryAfter: 3 } } },
  })]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, maxReadRetries: 0 });
  await assert.rejects(rpc.call('eth_blockNumber'), (e) => e instanceof RpcError && e.code === 429 && e.data.scope === 'client-minute' && e.data.retryAfter === 3 && /too many requests/.test(e.message));
});

test('a read\'s retry-after over 60 s waits 60 s', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    if (n === 1) return { status: 429, headers: { 'retry-after': '3600' }, json: {} };
    return rpcOk('0xabc')(url, init);
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  const t0 = clock.now();
  assert.equal(await rpc.call('eth_blockNumber'), '0xabc');
  assert.equal(clock.now() - t0, 60_000);
});

// Measured on Montra's RPC on 2026-12-03 (read-only): a log query over its range limit answers HTTP 200
// with this error and no data.
const OVER_RANGE = 'query exceeds max block range 10000: ask for 10000 blocks at a time, or name a contract and an indexed topic to ask for up to 100000';

test('a -32005 that names a log limit is not retried', async () => {
  const f = fakeFetch([(url, init) => ({ json: { jsonrpc: '2.0', id: JSON.parse(init.body).id, error: { code: -32005, message: OVER_RANGE } } })]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
  await assert.rejects(rpc.call('eth_call', [{}, 'latest']), (e) => e instanceof RpcError && e.code === -32005);
  assert.equal(f.seen.length, 1);
});

test('an eth_getLogs answered busy is left to scanLogs', async () => {
  const f = fakeFetch([(url, init) => ({ json: busyNoData(JSON.parse(init.body).id) })]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
  await assert.rejects(rpc.call('eth_getLogs', [{ fromBlock: '0x0', toBlock: '0x186a0' }]), (e) => e instanceof RpcError && e.code === -32005);
  assert.equal(f.seen.length, 1);
});

test('an eth_getLogs answered with a rate limit is still retried', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    if (n === 1) return { status: 429, headers: { 'retry-after': '1' }, json: {} };
    if (n === 2) return { json: { jsonrpc: '2.0', id: body.id, error: { code: -32005, message: 'x', data: { montra: 'limit', retryAfter: 1 } } } };
    return rpcOk([])(url, init);
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  assert.deepEqual(await rpc.call('eth_getLogs', [{ fromBlock: '0x0', toBlock: '0x1' }]), []);
  assert.equal(n, 3);
});

test('an eth_getLogs answered with a provider\'s -32005 rate limit (no data.montra) backs off and is retried', async () => {
  const clock = fakeClock();
  let n = 0;
  const f = fakeFetch([(url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    if (n === 1) return { json: { jsonrpc: '2.0', id: body.id, error: { code: -32005, message: 'request rate exceeded' } } };
    return rpcOk([])(url, init);
  }]);
  const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: clock.sleep });
  const t0 = clock.now();
  assert.deepEqual(await rpc.call('eth_getLogs', [{ fromBlock: '0x0', toBlock: '0x1' }]), []);
  assert.equal(n, 2);
  assert.ok(clock.now() - t0 >= 1000, 'the first back-off');
});

test('a revert whose reason reads like a rate limit is never retried', async () => {
  for (const error of [
    { code: 3, message: 'execution reverted: Transfer rate exceeded', data: '0x08c379a0' },
    { code: -32000, message: 'execution reverted: rate limit' },
  ]) {
    let n = 0;
    const f = fakeFetch([(url, init) => { n += 1; return { json: { jsonrpc: '2.0', id: JSON.parse(init.body).id, error } }; }]);
    const rpc = createRpc({ url: 'https://x.invalid', fetchImpl: f, sleep: async () => {} });
    await assert.rejects(rpc.call('eth_call', [{}, 'latest']), (e) => e instanceof RpcError && e.code === error.code);
    assert.equal(n, 1, error.message);
  }
});
