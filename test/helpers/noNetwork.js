'use strict';
// The test network guard (final review M14). `npm test` preloads this file (`node --import`) into
// every test process: a fetch, an http or https request, or a raw net, tls or http2 connection
// (final re-review N5) to a host that is not loopback throws at once, before any connection is
// made. A local IPC path (a socket file, a named pipe) is local. Tests use the fakes (fakeChain, liveWorld, fakeRpc,
// fakeAnthropic) and local servers; a test that forgot its fake (createSendContext, createRpc and
// createLearnerRpc default to globalThis.fetch and the real RPC URL) fails here instead of reaching
// Montra. The one other host allowed is mongodb-memory-server's download host, used only when its
// mongod binary is not cached (MONGOMS_RUNTIME_DOWNLOAD=false turns that off in CI). Installing it
// twice changes nothing.
const http = require('http');
const https = require('https');
const http2 = require('http2');
const net = require('net');
const tls = require('tls');

const INSTALLED = Symbol.for('elymm.test.networkGuard');
const DOWNLOAD_HOSTS = new Set(['fastdl.mongodb.org']);

// Loopback: localhost, 127.0.0.0/8, ::1 (bracketed or not).
function isLoopback(host) {
  const h = String(host || '').toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

const isAllowedHost = (host) => isLoopback(host) || DOWNLOAD_HOSTS.has(String(host || '').toLowerCase());

// The host an http(s).request/get call names: a URL string or object first, else the options'
// hostname or host (host may carry a port).
function hostOfRequest(args) {
  const [first, second] = args;
  if (typeof first === 'string') return new URL(first).hostname;
  if (first instanceof URL) return first.hostname;
  const opts = first && typeof first === 'object' ? first : second && typeof second === 'object' ? second : {};
  if (opts.hostname) return opts.hostname;
  if (opts.host) return String(opts.host).replace(/:\d+$/, '');
  return 'localhost'; // Node's own default
}

// The host a net.connect / tls.connect call names: (options), (port[, host]) or (path). An options
// object with a `path`, or a bare path, is IPC: local.
function hostOfSocket(args) {
  const [first, second] = args;
  if (first && typeof first === 'object') return first.path ? 'localhost' : (first.host || first.hostname || 'localhost');
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) return typeof second === 'string' ? second : 'localhost';
  return 'localhost';
}

function refused(what, host) {
  return new Error(`test network guard: ${what} to ${host} refused; tests use the fakes in test/helpers or a loopback server`);
}

function install() {
  if (globalThis[INSTALLED]) return;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async function guardedFetch(input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (!isAllowedHost(url.hostname)) throw refused('fetch', url.host);
    return realFetch(input, init);
  };
  for (const [name, mod] of [['http', http], ['https', https]]) {
    for (const fn of ['request', 'get']) {
      const real = mod[fn];
      mod[fn] = function guarded(...args) {
        const host = hostOfRequest(args);
        if (!isAllowedHost(host)) throw refused(`${name} request`, host);
        return real.apply(this, args);
      };
    }
  }
  const guardSocket = (mod, fn, what) => {
    const real = mod[fn];
    mod[fn] = function guardedConnect(...args) {
      const host = hostOfSocket(args);
      if (!isAllowedHost(host)) throw refused(`${what} connection`, host);
      return real.apply(this, args);
    };
  };
  guardSocket(net, 'connect', 'net');
  guardSocket(net, 'createConnection', 'net');
  guardSocket(tls, 'connect', 'tls');
  const realHttp2 = http2.connect;
  http2.connect = function guardedHttp2(authority, ...rest) {
    const host = new URL(String(authority)).hostname;
    if (!isAllowedHost(host)) throw refused('http2 connection', host);
    return realHttp2.call(this, authority, ...rest);
  };
  globalThis[INSTALLED] = true;
}

install();

module.exports = { installed: () => globalThis[INSTALLED] === true, isAllowedHost };
