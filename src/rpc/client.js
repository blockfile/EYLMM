'use strict';

// A thin JSON-RPC client over fetch. Not ethers' provider: Montra's refusals
// carry structured data (data.montra, scope, retryAfter; Montra's 2026-11-27
// refusals also next and need) that the send layer must see unchanged, and
// ethers' provider would also try to fill fee fields we set ourselves.

const SEND_METHODS = new Set([
  'eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'eth_signTransaction',
  'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTypedData_v4', 'personal_sign',
]);
const RATE_LIMIT_CODES = new Set(['limit', 'busy', 'nodes', 'budget']);

class RpcError extends Error {
  constructor({ code, message, data } = {}) {
    super(message || `RPC error ${code}`);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A -32005 that names a Montra code is a rate limit only for the codes above. One that
// names none is a node too busy for that call: Montra's busy answer, no longer in its docs;
// measured on 2026-12-03 as { code: -32005, message: 'this RPC is busy; try again in a second' },
// with no data. Callers retry only reads, so this never re-sends a transaction.
// Another provider's limit (RPC_URL may be a node of one's own, such as QuickNode's) is a rate
// limit too: -32007, or its message ("50/second request limit reached", "request rate exceeded",
// even under -32005). Reads only are retried.
const PROVIDER_LIMIT = /request limit reached|rate limit|rate exceeded|too many requests/i;
// A -32005 with no data that names a log limit is no rate limit: asked again, it is refused again.
// Measured on 2026-12-03: "query exceeds max block range 10000: ask for 10000 blocks at a time, or
// name a contract and an indexed topic to ask for up to 100000" (docs 2026-12-03 2519).
const LOG_LIMIT = /exceeds max block range|more than [\d,]+ results|answer is too large/i;
function isRateLimit(err) {
  if (!(err instanceof RpcError)) return false;
  if (err.code === 429 || err.code === -32007) return true;
  // A revert is the node's answer, whatever its reason says ("Transfer rate exceeded"): never a rate limit.
  if (err.code === 3 || /execution reverted/i.test(err.message || '')) return false;
  if (err.code !== -32005) return PROVIDER_LIMIT.test(err.message || '');
  const montra = err.data && typeof err.data === 'object' ? err.data.montra : undefined;
  return montra === undefined ? !LOG_LIMIT.test(err.message || '') : RATE_LIMIT_CODES.has(montra);
}

// Montra's answer when a node is too busy for a call: -32005 with no data.montra (a range over the
// log limit answers so too). Not a -32005 naming data.montra, nor one whose words are a provider's
// rate limit: those back off as rate limits. For eth_getLogs it is left to scanLogs, which halves
// the range.
function isBusyAnswer(err) {
  return Boolean(err) && err.code === -32005 && !(err.data && err.data.montra) && !PROVIDER_LIMIT.test(String(err.message || ''));
}

function backoffMs(err, attempt) {
  const ra = err.data && typeof err.data === 'object' ? Number(err.data.retryAfter) : NaN;
  // At most a minute: every budget is a minute's (docs 2026-12-03 2517-2520).
  if (Number.isFinite(ra) && ra > 0) return Math.min(60_000, ra * 1000);
  return Math.min(30_000, 1000 * 2 ** attempt);
}

function createRpc({ url, fetchImpl = globalThis.fetch, sleep = defaultSleep, maxReadRetries = 5, allowSend = true, timeoutMs = 15_000 } = {}) {
  if (!url) throw new Error('createRpc needs a url');
  let nextId = 0;

  async function post(body) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (res.status === 429) {
      // The body is a JSON-RPC error naming montra: "limit", a scope and retryAfter (docs 2026-12-03
      // 2523): kept, with the header's retry-after first. The code stays 429.
      const out = await res.json().catch(() => null);
      const error = out && typeof out === 'object' && out.error && typeof out.error === 'object' ? out.error : null;
      const bodyData = error && error.data && typeof error.data === 'object' ? error.data : {};
      const ra = Number(res.headers.get('retry-after'));
      throw new RpcError({
        code: 429,
        message: (error && typeof error.message === 'string' && error.message) || 'rate limited (HTTP 429)',
        data: { ...bodyData, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : bodyData.retryAfter },
      });
    }
    if (!res.ok) throw new RpcError({ code: res.status, message: `HTTP ${res.status} from RPC` });
    return res.json();
  }

  function refuseSends(method) {
    if (!allowSend && SEND_METHODS.has(method)) throw new Error(`${method} refused: this RPC client is read-only`);
  }

  async function call(method, params = []) {
    refuseSends(method);
    for (let attempt = 0; ; attempt++) {
      try {
        const out = await post({ jsonrpc: '2.0', id: ++nextId, method, params });
        if (out.error) throw new RpcError(out.error);
        return out.result;
      } catch (err) {
        // A log query the node is too busy for is not asked again here: a node too slow for a range
        // stays too slow for it, so scanLogs (src/learn/rpc.js, every eth_getLogs) halves it instead.
        // A rate limit (429, data.montra, or a provider's words) is still retried.
        const busyLogs = method === 'eth_getLogs' && isBusyAnswer(err);
        const retry = !SEND_METHODS.has(method) && isRateLimit(err) && !busyLogs && attempt < maxReadRetries;
        if (!retry) throw err;
        await sleep(backoffMs(err, attempt));
      }
    }
  }

  // One POST, with the whole-response rate-limit retry. Per-item errors come back as { error }.
  async function batchOnce(requests) {
    for (let attempt = 0; ; attempt++) {
      try {
        const body = requests.map((r) => ({ jsonrpc: '2.0', id: ++nextId, method: r.method, params: r.params || [] }));
        const out = await post(body);
        if (!Array.isArray(out)) {
          // The server answered the whole batch with one error object (for example a rate limit).
          if (out && out.error) throw new RpcError(out.error);
          throw new RpcError({ code: -32603, message: 'non-array batch response' });
        }
        const byId = new Map(out.map((o) => [o.id, o]));
        return body.map((b) => {
          const o = byId.get(b.id);
          if (!o) return { error: new RpcError({ code: -32603, message: 'missing batch response' }) };
          return o.error ? { error: new RpcError(o.error) } : { result: o.result };
        });
      } catch (err) {
        const hasSend = requests.some((r) => SEND_METHODS.has(r.method));
        if (hasSend || !isRateLimit(err) || attempt >= maxReadRetries) throw err;
        await sleep(backoffMs(err, attempt));
      }
    }
  }

  // A busy node fails just the calls it could not take, with -32005 on that item, and answers
  // the rest. Those items alone are re-sent (reads only; a batch holding a send is never retried)
  // and merged back by original index. Items still failing after maxReadRetries keep their error.
  async function batch(requests) {
    if (!requests.length) return [];
    requests.forEach((r) => refuseSends(r.method));
    const results = await batchOnce(requests);
    if (requests.some((r) => SEND_METHODS.has(r.method))) return results;
    for (let attempt = 0; attempt < maxReadRetries; attempt++) {
      const pending = [];
      results.forEach((r, i) => { if (r.error && isRateLimit(r.error)) pending.push(i); });
      if (!pending.length) break;
      await sleep(Math.max(...pending.map((i) => backoffMs(results[i].error, attempt))));
      const again = await batchOnce(pending.map((i) => requests[i]));
      pending.forEach((orig, k) => { results[orig] = again[k]; });
    }
    return results;
  }

  return { url, call, batch };
}

module.exports = { createRpc, RpcError, SEND_METHODS, isRateLimit, isBusyAnswer, LOG_LIMIT };
