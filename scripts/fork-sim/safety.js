'use strict';
// THE guard of the fork simulation (README.md, "Safety"). Every script here gets its provider from
// connectFork and every signer from forkSigner, and both run assertLocalFork first:
//
//   1. the URL must be http://127.0.0.1:<FORK_PORT> or http://localhost:<FORK_PORT> (no https, no
//      other host or port, no credentials). Anything else is refused BEFORE a request is made, so
//      the public RPC is never asked anything by these scripts: only anvil reads it (--fork-url).
//   2. the node at that URL must answer anvil_nodeInfo (an anvil-only method; a real Elysium node
//      has no such method), say "anvil/..." to web3_clientVersion, and answer chain id 99901.
//
// The provider repeats check 2 right before every send (eth_sendRawTransaction and friends), so a
// node swapped in behind the port later is caught too. forkSigner also refuses the owner's two real
// wallets as signers, whatever key it is handed.
//
// No request here follows a redirect. fetch's default (redirect: 'follow') and ethers' FetchRequest
// both POST the same body again to wherever a 307/308 points, a signed transaction included; a fork
// never redirects, so a redirect is refused like any other node that is not the fork.
//
// ELYMM runs behind the same checks: elymmGuard.js, preloaded into agent.js and server.js by
// elymmLaunchSpec (simenv.js), puts checkUrl and probeAnvil in front of its fetch.
const { FetchRequest, JsonRpcProvider, Network, Wallet } = require('ethers');
const { CHAIN_ID, FORBIDDEN_SIGNERS, forkPort, redactUrl } = require('./config');

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
const SEND_METHODS = new Set([
  'eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'eth_signTransaction',
  'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTypedData_v4', 'personal_sign',
]);
// Any method that sends or signs, the list above and whatever a node adds (eth_sendRawTransactionSync, ...).
const isSendMethod = (method) => typeof method === 'string' && (SEND_METHODS.has(method) || /^(eth_send|eth_sign|personal_sign)/.test(method));
const PROBE_TIMEOUT_MS = 5000;

// kind: 'refused' (the URL, before any request), 'unreachable' (nothing answers there) or 'mismatch'
// (something answers, and it is not the fork).
class ForkGuardError extends Error {
  constructor(message, { kind = 'refused' } = {}) {
    super(`fork guard: ${message}`);
    this.name = 'ForkGuardError';
    this.kind = kind;
  }
}

// Check 1, pure: the URL as http://<host>:<port>, or a ForkGuardError. `port` is the fork port.
function checkUrl(url, { port = forkPort() } = {}) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    throw new ForkGuardError('refused: not a URL');
  }
  const shown = redactUrl(url);
  if (u.protocol !== 'http:') throw new ForkGuardError(`refused ${shown}: only http:// to a local anvil is allowed`);
  if (!LOCAL_HOSTS.has(u.hostname)) throw new ForkGuardError(`refused ${shown}: the host must be 127.0.0.1 or localhost`);
  if (u.username || u.password) throw new ForkGuardError(`refused ${shown}: no credentials in a fork URL`);
  // new URL drops a port equal to the scheme default (80), so an empty port is 80, never the fork's.
  if (u.port === '' || Number(u.port) !== port) throw new ForkGuardError(`refused ${shown}: the fork port is ${port}`);
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) throw new ForkGuardError(`refused ${shown}: a fork URL has no path or query`);
  return `http://${u.hostname}:${port}`;
}

// One JSON-RPC call by fetch, for the probe only (url has passed checkUrl). fetchImpl: elymmGuard.js
// passes the real fetch it saved before wrapping the global one.
async function probeCall(url, method, params = [], { fetchImpl = globalThis.fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (err) {
    const why = err.cause ? err.cause.code || err.cause.message : err.message;
    if (/redirect/i.test(String(why))) throw new ForkGuardError(`${url} answered ${method} with a redirect: not an anvil node (a fork never redirects)`, { kind: 'mismatch' });
    throw new ForkGuardError(`no node answers at ${url} (${why})`, { kind: 'unreachable' });
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!body || typeof body !== 'object') throw new ForkGuardError(`${url} answered ${method} with HTTP ${res.status} and no JSON-RPC body`, { kind: 'mismatch' });
  if (body.error) throw new ForkGuardError(`${url} does not answer ${method} (${body.error.message || body.error.code}): not an anvil node`, { kind: 'mismatch' });
  return body.result;
}

// Check 2: the node at url (already through checkUrl) is anvil on chain 99901. Returns what it said.
async function probeAnvil(url, { fetchImpl = globalThis.fetch } = {}) {
  const call = (method) => probeCall(url, method, [], { fetchImpl });
  const info = await call('anvil_nodeInfo');
  if (!info || typeof info !== 'object' || !info.environment) throw new ForkGuardError(`${url} answered anvil_nodeInfo without an environment: not an anvil node`, { kind: 'mismatch' });
  const version = await call('web3_clientVersion');
  if (!/^anvil\//i.test(String(version))) throw new ForkGuardError(`${url} calls itself "${String(version).slice(0, 60)}", not anvil`, { kind: 'mismatch' });
  const chainHex = await call('eth_chainId');
  const chainId = typeof chainHex === 'string' && /^0x[0-9a-f]+$/i.test(chainHex) ? Number(BigInt(chainHex)) : NaN;
  if (chainId !== CHAIN_ID) throw new ForkGuardError(`${url} answers chain ${chainHex}, not ${CHAIN_ID}`, { kind: 'mismatch' });
  const fork = info.forkConfig || {};
  return {
    url,
    version: String(version),
    chainId,
    blockNumber: Number(info.currentBlockNumber),
    forkUrl: fork.forkUrl ? redactUrl(fork.forkUrl) : null,
    forkBlockNumber: fork.forkBlockNumber === undefined || fork.forkBlockNumber === null ? null : Number(fork.forkBlockNumber),
  };
}

const CONSTRUCT = Symbol('connectFork');

// ethers' FetchRequest for url, refusing a redirect instead of following it (FetchRequest follows
// 301/302/307/308 for a POST too, body and all).
function noRedirectRequest(url) {
  const getUrl = FetchRequest.createGetUrlFunc();
  const req = new FetchRequest(url);
  req.getUrlFunc = async (request, signal) => {
    const resp = await getUrl(request, signal);
    if (resp.statusCode >= 300 && resp.statusCode < 400) {
      const to = resp.headers && resp.headers.location ? ` to ${redactUrl(resp.headers.location)}` : '';
      throw new ForkGuardError(`${url} answered HTTP ${resp.statusCode}, a redirect${to}: refused (a fork never redirects)`, { kind: 'mismatch' });
    }
    return resp;
  };
  return req;
}

// A JsonRpcProvider that exists only through connectFork, and probes the node again before a send.
class ForkProvider extends JsonRpcProvider {
  #url;
  #probe;

  constructor(url, probe, token) {
    if (token !== CONSTRUCT) throw new ForkGuardError('a ForkProvider is made by connectFork(url) only');
    const network = Network.from(CHAIN_ID);
    super(noRedirectRequest(url), network, { staticNetwork: network, batchMaxCount: 1, cacheTimeout: -1, pollingInterval: 250 });
    this.#url = url;
    this.#probe = probe;
  }

  get forkUrl() { return this.#url; }

  get probe() { return this.#probe; }

  async _send(payload) {
    const list = Array.isArray(payload) ? payload : [payload];
    if (list.some((p) => p && isSendMethod(p.method))) await probeAnvil(this.#url);
    return super._send(payload);
  }
}

// assertLocalFork(target): target is a URL, a ForkProvider, or anything with a `url` (ELYMM's
// createRpc client). Throws a ForkGuardError unless both checks pass; returns the probe.
async function assertLocalFork(target, { port } = {}) {
  let url;
  if (target instanceof ForkProvider) url = target.forkUrl;
  else if (typeof target === 'string') url = target;
  else if (target && typeof target.url === 'string') url = target.url;
  else throw new ForkGuardError('assertLocalFork needs a URL, a ForkProvider or an RPC client with a url');
  const checked = checkUrl(url, { port: port === undefined ? forkPort() : port });
  return probeAnvil(checked);
}

// The only way to get a provider here: the URL is checked, the node probed, then it is wrapped.
async function connectFork(url, { port } = {}) {
  const checked = checkUrl(url, { port: port === undefined ? forkPort() : port });
  const probe = await probeAnvil(checked);
  return new ForkProvider(checked, probe, CONSTRUCT);
}

// The only way to get a signer here: a ForkProvider, and never one of the owner's real wallets.
function forkSigner(provider, privateKey) {
  if (!(provider instanceof ForkProvider)) throw new ForkGuardError('a signer needs a ForkProvider from connectFork(url)');
  let wallet;
  try {
    wallet = new Wallet(privateKey, provider);
  } catch {
    throw new ForkGuardError('not a valid private key');
  }
  if (FORBIDDEN_SIGNERS.includes(wallet.address.toLowerCase())) {
    throw new ForkGuardError(`refused signer ${wallet.address}: one of the owner's real wallets`);
  }
  return wallet;
}

module.exports = { assertLocalFork, connectFork, forkSigner, checkUrl, probeAnvil, ForkProvider, ForkGuardError, SEND_METHODS, isSendMethod };
