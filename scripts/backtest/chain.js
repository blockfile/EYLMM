'use strict';
// The backtest's chain access (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 1):
// read-only, paced, Elysium only. Built on the learner's client (src/learn/rpc.js: createRpc with sends
// off, wrapped by guardSends, its POSTs paced), with a method allowlist in front that refuses anything
// else before a request is made. It never holds a key and never signs. The RPC is shown as scheme and
// host only (src/redact.js): a URL may carry an API key in its path or query.
// A read that failed on the network (timeout, dropped connection, HTTP 5xx) is asked again, 4 tries in all
// with 1 s, 2 s and 4 s between them; a JSON-RPC error answer never is, with one exception: Montra's busy
// answer to an eth_getLogs query (isBusyAnswer) is asked again, 3 tries in all with 2 s then 4 s between
// them, before it reaches scanLogs, which halves the range. The client's own rate-limit waits
// (src/rpc/client.js) come first.
const { toQuantity } = require('ethers');
const { createLearnerRpc } = require('../../src/learn/rpc');
const { redactUrl } = require('../../src/redact');
const { RpcError, isBusyAnswer } = require('../../src/rpc/client');
const { DEFAULT_RPC } = require('../../src/config');

const CHAIN_ID = 99901;
const ALLOWED_METHODS = Object.freeze(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_call', 'eth_getTransactionByHash']);
const PER_SEC = 10; // JSON-RPC calls a second, a batch of n counting n
const BATCH = 50; // calls a batch: Montra refuses a bigger one whole (docs 2026-12-03 2518)
const TIMELINE_STEP = 1_000_000; // blocks between the coarse lookup's samples (about 31 h at 8.9 blocks a second)

const TRIES = 4; // tries a call gets in all, a transient failure included
const RETRY_WAIT_MS = Object.freeze([1000, 2000, 4000]); // the waits between them
const BUSY_TRIES = 3; // tries an eth_getLogs query gets in all against Montra's busy answer
const BUSY_WAIT_MS = Object.freeze([2000, 4000]); // the waits between them
const NETWORK_CODE = /^(E[A-Z0-9]+|UND_ERR_[A-Z_]+)$/; // ECONNRESET, ETIMEDOUT, ENOTFOUND, UND_ERR_SOCKET ...

// A failure worth asking again: the network dropped or timed out (fetch's TypeError, AbortError and
// TimeoutError, a socket code) or the server answered HTTP 5xx. A JSON-RPC error answer (a revert, a bad
// parameter, a limit the client already waited out) is the node's reply and is never retried. Every call
// the client lets through is a read, so asking again is safe.
function isTransient(err) {
  if (err instanceof RpcError) return Number.isInteger(err.code) && err.code >= 500 && err.code <= 599;
  if (!err) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError' || err instanceof TypeError) return true;
  return [err.code, err.cause && err.cause.code].some((c) => typeof c === 'string' && NETWORK_CODE.test(c));
}

function refuse(method) {
  if (!ALLOWED_METHODS.includes(method)) throw new Error(`${method} refused: the backtest reads only (${ALLOWED_METHODS.join(', ')})`);
}

// The client: { host, calls, call(method, params), batch(requests) }. `calls` counts every call made
// (a batch of n counts n). fetchImpl, now and sleep are for tests (a stub transport, no waiting).
function createChain({ url = DEFAULT_RPC, fetchImpl = globalThis.fetch, perSec = PER_SEC, now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const inner = createLearnerRpc({ readRpcUrl: url, learn: { rpcPerSec: perSec } }, { fetchImpl, now, sleep });
  // Asks again after a transient failure (isTransient), TRIES tries in all, then throws the last error.
  // Each try counts as a call made.
  // `busyOk`: a busy answer is asked again too (BUSY_TRIES tries, BUSY_WAIT_MS apart), counted apart from
  // the transient failures; after the last try the busy error is thrown unchanged.
  async function tried(count, run, busyOk = false) {
    let busy = 0;
    for (let attempt = 0; ; attempt += 1) {
      chain.calls += count;
      try {
        return await run();
      } catch (err) {
        if (busyOk && isBusyAnswer(err)) {
          if (busy + 1 >= BUSY_TRIES) throw err;
          await sleep(BUSY_WAIT_MS[busy]);
          busy += 1;
          attempt -= 1; // a busy answer spends no transient try
          continue;
        }
        if (attempt + 1 >= TRIES || !isTransient(err)) throw err;
        await sleep(RETRY_WAIT_MS[attempt]);
      }
    }
  }
  const chain = {
    host: redactUrl(url),
    calls: 0,
    async call(method, params = []) {
      refuse(method);
      return tried(1, () => inner.call(method, params), method === 'eth_getLogs');
    },
    async batch(requests) {
      for (const r of requests) refuse(r.method);
      return tried(requests.length, () => inner.batch(requests));
    },
  };
  return chain;
}

// Refuses any chain but Elysium's. → the chain id.
async function assertChainId(chain) {
  const id = Number(BigInt(await chain.call('eth_chainId', [])));
  if (id !== CHAIN_ID) throw new Error(`chain id ${id}: the backtest runs on Elysium (chain ${CHAIN_ID}) only`);
  return id;
}

// The latest block: { number, time }.
async function headBlock(chain) {
  const b = await chain.call('eth_getBlockByNumber', ['latest', false]);
  if (!b) throw new Error('the node returned no latest block');
  return { number: Number(BigInt(b.number)), time: Number(BigInt(b.timestamp)) };
}

// Exact block times: Map(block → unix seconds), from batched eth_getBlockByNumber, BATCH calls a batch.
async function blockTimes(chain, blocks) {
  const list = [...new Set(blocks)].sort((a, b) => a - b);
  const times = new Map();
  for (let i = 0; i < list.length; i += BATCH) {
    const part = list.slice(i, i + BATCH);
    const out = await chain.batch(part.map((n) => ({ method: 'eth_getBlockByNumber', params: [toQuantity(n), false] })));
    out.forEach((r, k) => {
      if (r.error) throw r.error;
      if (!r.result) throw new Error(`the node has no block ${part[k]}`);
      times.set(part[k], Number(BigInt(r.result.timestamp)));
    });
  }
  return times;
}

// The coarse lookup between sampled blocks ([{ block, time }], any order, at least two blocks):
// piecewise linear, the end segments extrapolated, blockAt never below 0. Elysium's block rate has
// changed over its life (about 4.8 blocks a second on average since 2026-10-19, 8.9 in December), so
// one straight line from genesis would not do. → { samples, timeAt(block), blockAt(time) }.
function makeTimeline(samples) {
  const pts = [...new Map(samples.map((s) => [s.block, { block: s.block, time: s.time }])).values()].sort((a, b) => a.block - b.block);
  if (pts.length < 2) throw new Error('makeTimeline needs at least two sampled blocks');
  for (let i = 1; i < pts.length; i += 1) {
    if (pts[i].time < pts[i - 1].time) throw new Error(`makeTimeline: block ${pts[i].block} is older than block ${pts[i - 1].block}`);
  }
  // The segment whose right end is the first sample past v (the last segment past the samples).
  const segment = (key, v) => {
    let i = 0;
    while (i < pts.length - 2 && pts[i + 1][key] < v) i += 1;
    return [pts[i], pts[i + 1]];
  };
  return {
    samples: pts,
    timeAt(block) {
      const [a, b] = segment('block', block);
      return Math.round(a.time + ((block - a.block) * (b.time - a.time)) / (b.block - a.block));
    },
    blockAt(time) {
      const [a, b] = segment('time', time);
      if (b.time === a.time) return a.block;
      return Math.max(0, Math.floor(a.block + ((time - a.time) * (b.block - a.block)) / (b.time - a.time)));
    },
  };
}

// The coarse lookup sampled at fromBlock, every `step` blocks after it, and toBlock (one batched read).
async function sampleTimeline(chain, { fromBlock = 1, toBlock, step = TIMELINE_STEP }) {
  if (!(Number.isInteger(toBlock) && toBlock > fromBlock)) throw new Error(`sampleTimeline needs toBlock above fromBlock (${fromBlock}), got ${toBlock}`);
  const blocks = [];
  for (let b = fromBlock; b < toBlock; b += step) blocks.push(b);
  blocks.push(toBlock);
  const times = await blockTimes(chain, blocks);
  return makeTimeline(blocks.map((block) => ({ block, time: times.get(block) })));
}

module.exports = { CHAIN_ID, ALLOWED_METHODS, TRIES, RETRY_WAIT_MS, BUSY_TRIES, BUSY_WAIT_MS, isTransient, PER_SEC, BATCH, TIMELINE_STEP, createChain, assertChainId, headBlock, blockTimes, makeTimeline, sampleTimeline };
