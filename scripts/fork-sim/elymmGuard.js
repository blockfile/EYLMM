'use strict';
// The fork guard inside ELYMM (README.md, "Safety"). elymmLaunchSpec (simenv.js) starts agent.js and
// server.js as `node --require <this file> <EYLMM>/<entry>.js`, so this runs before any ELYMM module
// loads, and ELYMM runs behind the same checks as the harness's own scripts (safety.js), without a
// change to src/:
//
//   - fetch is ELYMM's only HTTP client (src/rpc/client.js createRpc, whose fetchImpl defaults to
//     globalThis.fetch; createSendContext and createLearnerRpc pass it on). It is replaced here by one
//     that reaches the fork's origin only (FORKSIM_FORK_URL, through checkUrl). Any other URL is
//     refused before a request is made: MONTRA_RPC_URL, READ_RPC_URL and any URL setting
//     src/config.js gains later are covered alike.
//   - It never follows a redirect (redirect: 'error'). fetch's default would POST the same body, a
//     signed transaction too, again to wherever a 307/308 points.
//   - The node is probed with the real fetch (probeAnvil: anvil_nodeInfo, "anvil/...", chain 99901)
//     before the first request, again before every body that holds eth_send*, eth_sign* or
//     personal_sign, and again when the last probe is older than REPROBE_MS. It must also be the
//     fork the harness started ELYMM on: the same fork block (FORKSIM_FORK_BLOCK).
//   - When something answers that is not that fork (another node, another fork, a redirect), the
//     process exits at once (exit code 3): ELYMM never outlives its fork into another one. When
//     nothing answers, the request is refused; after UNREACHABLE_EXIT_MS of that, it exits too.
//   - http, https and http2 client requests and WebSocket are refused (ELYMM makes none), and a raw
//     net or tls connection may go to loopback or a local pipe only (the fork, the local mongod).
//   - It refuses to start without its settings, with any other node flag or preload, or with a proxy
//     setting (HTTP_PROXY, NODE_USE_ENV_PROXY, NODE_OPTIONS ...).
// A refusal throws a ForkGuardError and is written to stderr (ELYMM's tick logs it and retries).
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const http2 = require('node:http2');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const { checkUrl, probeAnvil, isSendMethod, ForkGuardError } = require('./safety');

const STATE = Symbol.for('fork-sim.elymmGuard');
const REPROBE_MS = 30_000;
const UNREACHABLE_EXIT_MS = 10 * 60_000;
const EXIT_NOT_THE_FORK = 3;
// Never set for a guarded ELYMM: each could send requests around this file, or load other code first.
const FORBIDDEN_ENV = /^(NODE_OPTIONS|NODE_USE_ENV_PROXY|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|HTTPS?_PROXY|ALL_PROXY)$/i;

function say(line) {
  try { fs.writeSync(2, `${line}\n`); } catch { /* no stderr */ }
}

// Settings, all from elymmLaunchSpec; anything missing or odd stops ELYMM before it starts.
function settings(env) {
  for (const k of Object.keys(env)) {
    if (FORBIDDEN_ENV.test(k) && String(env[k]).trim() !== '') throw new ForkGuardError(`${k} is set: refused (a guarded ELYMM runs with no proxy and no extra node options)`);
  }
  const isThisFile = (p) => {
    const a = path.resolve(String(p));
    return process.platform === 'win32' ? a.toLowerCase() === __filename.toLowerCase() : a === __filename;
  };
  const argv = process.execArgv;
  const onlyThis = (argv.length === 2 && (argv[0] === '--require' || argv[0] === '-r') && isThisFile(argv[1]))
    || (argv.length === 1 && argv[0].startsWith('--require=') && isThisFile(argv[0].slice('--require='.length)));
  if (!onlyThis) throw new ForkGuardError(`node was started with "${argv.join(' ')}": refused (a guarded ELYMM runs with node --require ${__filename} and nothing else)`);
  const portRaw = String(env.FORKSIM_FORK_PORT || '');
  const port = Number(portRaw);
  if (!/^\d+$/.test(portRaw) || port < 1024 || port > 65535) throw new ForkGuardError('FORKSIM_FORK_PORT is not set: ELYMM runs on the fork only when started by scripts/fork-sim/elymm.js (elymmLaunchSpec)');
  const url = checkUrl(env.FORKSIM_FORK_URL, { port });
  const blockRaw = String(env.FORKSIM_FORK_BLOCK || '');
  const block = Number(blockRaw);
  if (!/^\d+$/.test(blockRaw) || !Number.isSafeInteger(block) || block <= 0) throw new ForkGuardError('FORKSIM_FORK_BLOCK is not set: ELYMM runs on the fork only when started by scripts/fork-sim/elymm.js (elymmLaunchSpec)');
  for (const k of ['MONTRA_RPC_URL', 'READ_RPC_URL']) {
    if (env[k] === undefined || String(env[k]).trim() === '') throw new ForkGuardError(`${k} is not set: ELYMM's default is the public RPC`);
    const given = checkUrl(String(env[k]).replace(/\/+$/, ''), { port });
    if (given !== url) throw new ForkGuardError(`${k} is ${given}, not the fork ${url}`);
  }
  return { url, port, block };
}

// Loopback: localhost, 127.0.0.0/8, ::1 (bracketed or not).
function isLoopback(host) {
  const h = String(host || '').toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

// The host a net.connect / tls.connect call names: (options), (port[, host]) or (path). A path is
// IPC (a pipe or a socket file): local.
function hostOfSocket(args) {
  const [first, second] = args;
  if (Array.isArray(first)) return hostOfSocket(first);
  if (first && typeof first === 'object') return first.path ? 'localhost' : (first.host || first.hostname || 'localhost');
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) return typeof second === 'string' ? second : 'localhost';
  return 'localhost';
}

function install() {
  if (globalThis[STATE]) return globalThis[STATE];
  const fork = settings(process.env);
  const stats = { calls: 0, refused: 0, forwarded: 0, probes: 0, sendProbes: 0 };
  const realFetch = globalThis.fetch;
  let firstProbe = null;
  let reprobe = null;
  let lastProbeAt = 0;
  let unreachableSince = null;
  let ending = null; // why the process is ending: from then on every request is refused

  const refuse = (message, kind = 'refused') => {
    const err = new ForkGuardError(String(message).replace(/^fork guard: /, ''), { kind });
    stats.refused += 1;
    say(`${err.message} (ELYMM under scripts/fork-sim/elymmGuard.js)`);
    return err;
  };
  // Something that is not ELYMM's fork answers at the fork URL (or the fork is long gone): from now on
  // every request is refused, and the process exits (code 3) from a fresh timer. Not process.exit()
  // right here: on Windows that aborts on a libuv assertion (UV_HANDLE_CLOSING) while fetch's sockets
  // are still open, measured on Node 24.18; from a timer 300 ms later it exits cleanly.
  const exitNow = (why) => {
    if (!ending) {
      ending = why;
      say(`fork guard: ${why}: ELYMM stops here (exit ${EXIT_NOT_THE_FORK}); it runs on the fork it was started on (${fork.url}, fork block ${fork.block}) and nothing else`);
      setTimeout(() => process.exit(EXIT_NOT_THE_FORK), 300);
    }
    throw new ForkGuardError(`${why}: ELYMM is stopping`, { kind: 'mismatch' });
  };

  // Is the node at the fork URL still the fork ELYMM was started on? Probed with the real fetch.
  async function probe(why) {
    let p;
    try {
      p = await probeAnvil(fork.url, { fetchImpl: realFetch });
    } catch (err) {
      if (err.kind !== 'unreachable') exitNow(`${why}: ${String(err.message).replace(/^fork guard: /, '')}`);
      if (unreachableSince === null) unreachableSince = Date.now();
      if (Date.now() - unreachableSince > UNREACHABLE_EXIT_MS) exitNow(`the fork has not answered for ${Math.round((Date.now() - unreachableSince) / 60_000)} min`);
      throw refuse(`${why}: ${err.message}`, 'unreachable');
    }
    if (p.forkBlockNumber !== fork.block) exitNow(`${why}: ${fork.url} is a fork of block ${p.forkBlockNumber}, not of block ${fork.block}: not the fork ELYMM was started on`);
    unreachableSince = null;
    lastProbeAt = Date.now();
    stats.probes += 1;
    return p;
  }

  function bodyText(body) {
    if (body === undefined || body === null) return '';
    if (typeof body === 'string') return body;
    if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
    if (body instanceof ArrayBuffer) return Buffer.from(body).toString('utf8');
    throw refuse('a fetch body the guard cannot read (a stream, form or blob): refused');
  }

  // The JSON-RPC methods a body holds (a call or a batch).
  function rpcMethods(text) {
    if (text === '') return [];
    let msg;
    try { msg = JSON.parse(text); } catch { throw refuse('a fetch body that is not JSON-RPC: refused'); }
    return (Array.isArray(msg) ? msg : [msg]).map((m) => (m && typeof m === 'object' && typeof m.method === 'string' ? m.method : ''));
  }

  async function guardedFetch(input, init) {
    stats.calls += 1;
    if (ending) throw refuse(`refused: ELYMM is stopping (${ending})`, 'mismatch');
    if (typeof input !== 'string' && !(input instanceof URL)) throw refuse('fetch of a Request object: refused (ELYMM fetches a URL)');
    let origin;
    try {
      origin = checkUrl(String(input), { port: fork.port });
    } catch (err) {
      throw refuse(`a request from ELYMM: ${err.message.replace(/^fork guard: /, '')}`);
    }
    if (origin !== fork.url) throw refuse(`a request from ELYMM to ${origin}: refused, the fork is ${fork.url}`);
    const options = init && typeof init === 'object' ? { ...init } : {};
    if (options.dispatcher !== undefined) throw refuse('a fetch with its own dispatcher (a proxy): refused');
    const methods = rpcMethods(bodyText(options.body));
    if (!firstProbe) firstProbe = probe('before the first request').catch((err) => { firstProbe = null; throw err; });
    await firstProbe;
    const send = methods.find(isSendMethod);
    if (send) {
      await probe(`before ${send}`);
      stats.sendProbes += 1;
    } else if (Date.now() - lastProbeAt > REPROBE_MS) {
      // One probe for all the reads that find the last one old.
      if (!reprobe) reprobe = probe('again after a while').finally(() => { reprobe = null; });
      await reprobe;
    }
    stats.forwarded += 1;
    return realFetch(input, { ...options, redirect: 'error' });
  }

  Object.defineProperty(globalThis, 'fetch', { value: guardedFetch, writable: false, configurable: false, enumerable: true });

  // ELYMM makes no other HTTP request: any is refused.
  for (const [name, mod] of [['http', http], ['https', https]]) {
    for (const fn of ['request', 'get']) {
      mod[fn] = function refusedRequest() { throw refuse(`${name}.${fn} refused: ELYMM's RPC goes through fetch, to the fork only`); };
    }
  }
  http2.connect = function refusedHttp2() { throw refuse('http2.connect refused'); };
  if (typeof globalThis.WebSocket === 'function') {
    Object.defineProperty(globalThis, 'WebSocket', {
      value: class RefusedWebSocket { constructor() { throw refuse('WebSocket refused'); } }, writable: false, configurable: false,
    });
  }
  // Raw sockets: loopback and local pipes only (the fork's anvil, the local mongod).
  const guardSocket = (mod, fn, what) => {
    const real = mod[fn];
    mod[fn] = function guardedConnect(...args) {
      const host = hostOfSocket(args);
      if (!isLoopback(host)) throw refuse(`a ${what} connection to ${host} refused: loopback only`);
      return real.apply(this, args);
    };
  };
  guardSocket(net, 'connect', 'net');
  guardSocket(net, 'createConnection', 'net');
  guardSocket(tls, 'connect', 'tls');

  const state = Object.freeze({ fork: Object.freeze({ ...fork }), stats, REPROBE_MS, UNREACHABLE_EXIT_MS });
  Object.defineProperty(globalThis, STATE, { value: state, writable: false, configurable: false });
  say(`fork guard: on: ELYMM may reach ${fork.url} (anvil, chain 99901, fork block ${fork.block}) and loopback only`);
  return state;
}

try {
  install();
} catch (err) {
  say(err instanceof ForkGuardError ? err.message : `fork guard: could not install: ${err.stack || err.message}`);
  process.exit(EXIT_NOT_THE_FORK);
}

module.exports = { isLoopback, hostOfSocket };
