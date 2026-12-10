'use strict';
// The backtest's read-only chain client (spec part 1): the method allowlist, the chain-id refusal, the
// URL never printed whole, and the block-time lookups. A stub transport answers: no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../scripts/backtest/chain');
const { hostOnly } = require('../src/redact');

// A fetch that answers JSON-RPC from `handler(request)` → { result } | { error }, and records every POST.
function stubFetch(handler) {
  const posts = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url, body });
    const answer = (req) => ({ jsonrpc: '2.0', id: req.id, ...handler(req) });
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => out };
  };
  return { fetchImpl, posts };
}

// A chain whose block n was made at 1,700,000,000 + n / 2 (two blocks a second), id 99901 unless told.
const hex = (n) => `0x${n.toString(16)}`;
function stubChain({ chainId = 99901 } = {}) {
  const s = stubFetch((req) => {
    if (req.method === 'eth_chainId') return { result: hex(chainId) };
    if (req.method === 'eth_getBlockByNumber') {
      const tag = req.params[0];
      const n = tag === undefined || tag === 'latest' ? 1000 : Number(BigInt(tag));
      return n > 1000 ? { result: null } : { result: { number: hex(n), timestamp: hex(1_700_000_000 + Math.floor(n / 2)) } };
    }
    return { result: '0x0' };
  });
  return { ...s, chain: C.createChain({ url: 'https://user:secret@rpc.example.com/v1/KEY123?apikey=KEY456', fetchImpl: s.fetchImpl, now: () => 0, sleep: async () => {} }) };
}

test('the allowlist is the spec\'s six read methods; anything else is refused before a request is made', async () => {
  assert.deepEqual([...C.ALLOWED_METHODS], ['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_call', 'eth_getTransactionByHash']);
  assert.ok(Object.isFrozen(C.ALLOWED_METHODS));
  const { chain, posts } = stubChain();
  for (const m of C.ALLOWED_METHODS) await chain.call(m, []);
  assert.equal(posts.length, 6);
  for (const m of ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'personal_sign', 'eth_getBalance', 'eth_estimateGas', 'debug_traceTransaction', 'anvil_setCode']) {
    await assert.rejects(chain.call(m, []), new RegExp(`^Error: ${m} refused: the backtest reads only`), m);
  }
  await assert.rejects(chain.batch([{ method: 'eth_call', params: [] }, { method: 'eth_sendRawTransaction', params: ['0x00'] }]), /eth_sendRawTransaction refused/);
  assert.equal(posts.length, 6, 'no refused call reached the transport');
  assert.equal(chain.calls, 6);
});

test('the client counts its calls (a batch of n counts n) and shows its RPC as scheme and host only', async () => {
  const { chain, posts } = stubChain();
  assert.equal(chain.host, 'https://rpc.example.com');
  assert.doesNotMatch(JSON.stringify(Object.keys(chain)), /url/i, 'the client carries no url to print');
  await chain.batch([{ method: 'eth_chainId', params: [] }, { method: 'eth_blockNumber', params: [] }]);
  assert.equal(chain.calls, 2);
  assert.equal(posts.length, 1);
});

test('the chain id must be 99901', async () => {
  assert.equal(await C.assertChainId(stubChain().chain), 99901);
  for (const id of [1, 31337, 99902]) {
    await assert.rejects(C.assertChainId(stubChain({ chainId: id }).chain), new RegExp(`^Error: chain id ${id}: the backtest runs on Elysium \\(chain 99901\\) only$`));
  }
});

test('the head block, and block times read in batches of at most 50 calls', async () => {
  const { chain, posts } = stubChain();
  assert.deepEqual(await C.headBlock(chain), { number: 1000, time: 1_700_000_500 });
  posts.length = 0;
  const blocks = Array.from({ length: 120 }, (_, i) => i * 3);
  const times = await C.blockTimes(chain, [...blocks, 3, 6]);
  assert.equal(times.size, 120);
  assert.equal(times.get(9), 1_700_000_004);
  assert.deepEqual(posts.map((p) => p.body.length), [50, 50, 20]);
  for (const p of posts) for (const req of p.body) assert.equal(req.method, 'eth_getBlockByNumber');
  await assert.rejects(C.blockTimes(chain, [2000]), /the node has no block 2000/);
});

test('the coarse lookup: piecewise linear between sampled blocks, extrapolated past them, never below block 0', () => {
  // 1 block a second up to block 100, then 4 a second.
  const tl = C.makeTimeline([{ block: 500, time: 1200 }, { block: 0, time: 1000 }, { block: 100, time: 1100 }]);
  assert.deepEqual(tl.samples.map((s) => s.block), [0, 100, 500]);
  assert.equal(tl.timeAt(50), 1050);
  assert.equal(tl.timeAt(300), 1150);
  assert.equal(tl.timeAt(900), 1300);
  assert.equal(tl.blockAt(1050), 50);
  assert.equal(tl.blockAt(1150), 300);
  assert.equal(tl.blockAt(1300), 900);
  assert.equal(tl.blockAt(900), 0);
  assert.throws(() => C.makeTimeline([{ block: 1, time: 5 }]), /at least two sampled blocks/);
  assert.throws(() => C.makeTimeline([{ block: 1, time: 5 }, { block: 2, time: 4 }]), /block 2 is older than block 1/);
});

test('sampleTimeline reads fromBlock, every step after it, and toBlock, in one batch', async () => {
  const { chain, posts } = stubChain();
  const tl = await C.sampleTimeline(chain, { fromBlock: 1, toBlock: 1000, step: 300 });
  assert.deepEqual(tl.samples.map((s) => s.block), [1, 301, 601, 901, 1000]);
  assert.equal(posts.length, 1);
  assert.equal(tl.timeAt(401), 1_700_000_200);
  assert.equal(C.TIMELINE_STEP, 1_000_000);
});

// A chain whose transport misbehaves as `script` says, one entry a POST: 'ok', 502 (an HTTP status), 'timeout',
// 'network', or an { error } JSON-RPC answer. The recorded sleeps are the retries' (the clock jumps, so the
// pacing never waits).
function flakyChain(script) {
  const sleeps = [];
  let posts = 0;
  let clock = 0;
  const fetchImpl = async (url, init) => {
    const step = script[Math.min(posts, script.length - 1)];
    posts += 1;
    if (step === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    if (step === 'abort') throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    if (step === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    if (typeof step === 'number') return { ok: false, status: step, headers: { get: () => null }, json: async () => ({}) };
    const body = JSON.parse(init.body);
    const answer = (req) => ({ jsonrpc: '2.0', id: req.id, ...(step === 'ok' ? { result: '0x1' } : step) });
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => (Array.isArray(body) ? body.map(answer) : answer(body)) };
  };
  const chain = C.createChain({ url: 'https://user:secret@rpc.example.com/v1/KEY123?apikey=KEY456', fetchImpl, now: () => { clock += 10_000; return clock; }, sleep: async (ms) => { sleeps.push(ms); } });
  return { chain, sleeps, posts: () => posts };
}

test('a transient failure of a read is retried, at most 4 tries in all, waiting 1 s, 2 s and 4 s', async () => {
  for (const [name, first] of [['an HTTP 502', 502], ['an HTTP 500', 500], ['a timeout', 'timeout'], ['an abort', 'abort'], ['a dropped connection', 'network']]) {
    const f = flakyChain([first, 'ok']);
    assert.equal(await f.chain.call('eth_blockNumber', []), '0x1', name);
    assert.deepEqual([f.posts(), f.sleeps], [2, [1000]], name);
    assert.equal(f.chain.calls, 2, 'a retry is a call made');
  }
  const f = flakyChain([502, 'timeout', 'network', 'ok']);
  assert.equal(await f.chain.call('eth_chainId', []), '0x1');
  assert.deepEqual([f.posts(), f.sleeps], [4, [1000, 2000, 4000]]);
  const b = flakyChain([503, 'ok']);
  assert.deepEqual(await b.chain.batch([{ method: 'eth_chainId', params: [] }, { method: 'eth_blockNumber', params: [] }]), [{ result: '0x1' }, { result: '0x1' }]);
  assert.deepEqual([b.posts(), b.sleeps, b.chain.calls], [2, [1000], 4]);
});

test('four failures in a row throw the last error, which still shows no more than the host', async () => {
  const f = flakyChain([502]);
  await assert.rejects(f.chain.call('eth_blockNumber', []), (err) => {
    assert.match(err.message, /HTTP 502/);
    assert.doesNotMatch(hostOnly(err.message), /KEY123|KEY456|secret/);
    return true;
  });
  assert.deepEqual([f.posts(), f.sleeps], [4, [1000, 2000, 4000]]);
  const t = flakyChain(['timeout']);
  await assert.rejects(t.chain.batch([{ method: 'eth_chainId', params: [] }]), /timeout/);
  assert.equal(t.posts(), 4);
  assert.doesNotMatch(JSON.stringify(Object.keys(t.chain)), /url/i);
});

test('a JSON-RPC error answer (a revert, a bad parameter) is never retried, nor is a refused method', async () => {
  for (const error of [{ code: 3, message: 'execution reverted' }, { code: -32602, message: 'invalid params' }, { code: -32000, message: 'header not found' }]) {
    const f = flakyChain([{ error }, 'ok']);
    await assert.rejects(f.chain.call('eth_call', []), (err) => err.code === error.code);
    assert.deepEqual([f.posts(), f.sleeps], [1, []]);
    const b = flakyChain([{ error }, 'ok']);
    const out = await b.chain.batch([{ method: 'eth_call', params: [] }]);
    assert.equal(out[0].error.code, error.code, 'a per-call error in a batch is returned, not retried');
    assert.deepEqual([b.posts(), b.sleeps], [1, []]);
  }
  const g = flakyChain(['ok']);
  await assert.rejects(g.chain.call('eth_sendRawTransaction', []), /refused/);
  assert.equal(g.posts(), 0);
});

// Montra's busy answer: code -32005, no data.montra. scanLogs halves a range it is thrown for; the client asks
// a log query again first, 3 tries in all, 2 s then 4 s apart.
const BUSY = { error: { code: -32005, message: 'this RPC is busy; try again in a second' } };

test('a busy log query is asked again, 3 tries in all, waiting 2 s then 4 s; a retry is a call made', async () => {
  assert.equal(C.BUSY_TRIES, 3);
  assert.deepEqual([...C.BUSY_WAIT_MS], [2000, 4000]);
  const one = flakyChain([BUSY, 'ok']);
  assert.equal(await one.chain.call('eth_getLogs', [{}]), '0x1');
  assert.deepEqual([one.posts(), one.sleeps, one.chain.calls], [2, [2000], 2]);
  const two = flakyChain([BUSY, BUSY, 'ok']);
  assert.equal(await two.chain.call('eth_getLogs', [{}]), '0x1');
  assert.deepEqual([two.posts(), two.sleeps, two.chain.calls], [3, [2000, 4000], 3]);
});

test('three busy answers throw the busy error unchanged, for scanLogs to halve', async () => {
  const f = flakyChain([BUSY]);
  await assert.rejects(f.chain.call('eth_getLogs', [{}]), (err) => {
    assert.equal(err.code, -32005);
    assert.match(err.message, /busy; try again in a second/);
    return true;
  });
  assert.deepEqual([f.posts(), f.sleeps, f.chain.calls], [3, [2000, 4000], 3]);
});

test('the busy rule is for eth_getLogs only, and no other JSON-RPC error on it is asked again', async () => {
  const other = flakyChain([BUSY, 'ok']);
  assert.equal(await other.chain.call('eth_call', []), '0x1');
  assert.ok(!other.sleeps.includes(2000) && !other.sleeps.includes(4000), `eth_call waits ${other.sleeps}: not this rule's`);
  for (const error of [{ code: -32602, message: 'a log filter may list 100 addresses and topics at most' }, { code: -32000, message: 'query returned more than 10000 results' }, { code: -32005, message: 'rate limited', data: { montra: { kind: 'rate' } } }]) {
    const f = flakyChain([{ error }, 'ok']);
    await assert.rejects(f.chain.call('eth_getLogs', [{}]), (err) => err.code === error.code);
    assert.ok(!f.sleeps.includes(2000), `${error.message}: not asked again by this rule`);
    assert.ok(f.posts() <= 6);
  }
  const plain = flakyChain([{ error: { code: -32602, message: 'invalid params' } }, 'ok']);
  await assert.rejects(plain.chain.call('eth_getLogs', [{}]), (err) => err.code === -32602);
  assert.deepEqual([plain.posts(), plain.sleeps], [1, []]);
});
