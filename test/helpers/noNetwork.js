'use strict';
// The test network guard (final review M14). `npm test` preloads this file (`node --import`) into
// every test process: a fetch, or an http or https request, to a host that is not loopback throws
// at once, before any connection is made. Tests use the fakes (fakeChain, liveWorld, fakeRpc,
// fakeAnthropic) and local servers; a test that forgot its fake (createSendContext, createRpc and
// createLearnerRpc default to globalThis.fetch and the real RPC URL) fails here instead of reaching
// Montra. The one other host allowed is mongodb-memory-server's download host, used only when its
// mongod binary is not cached (MONGOMS_RUNTIME_DOWNLOAD=false turns that off in CI). Installing it
// twice changes nothing.
const http = require('http');
const https = require('https');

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
  globalThis[INSTALLED] = true;
}

install();

module.exports = { installed: () => globalThis[INSTALLED] === true, isAllowedHost };
