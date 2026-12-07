'use strict';
// The self-test's look at elymmGuard.js from inside a guarded process. selftest.js runs it the way
// elymm.js runs ELYMM (`node --require elymmGuard.js elymmGuardCheck.js <steps>`, the sim env, no
// other flag), and it tries the steps below with ELYMM's own RPC client (src/rpc/client.js
// createRpc, fetch underneath) and with other clients. It prints one JSON line: each step's outcome
// and the guard's counters. Not run by npm test (no .test.js).
//
//   node --require scripts/fork-sim/elymmGuard.js scripts/fork-sim/elymmGuardCheck.js public,net,read,send
//
// The addresses that must be refused are the public RPC (refused before any request) and 192.0.2.1
// (TEST-NET-1, reserved: nothing answers there, so even a broken guard reaches nobody).
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { createRpc } = require('../../src/rpc/client');
const { PUBLIC_RPC } = require('./config');

const guard = globalThis[Symbol.for('fork-sim.elymmGuard')];
const STEP_TIMEOUT_MS = 20_000;
const NOWHERE = '192.0.2.1';

const rpc = (url) => createRpc({ url, maxReadRetries: 0 });
// A client call, to an outcome: a socket that neither fails nor connects within 3 s is "timed out".
const socketTry = (open) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out')), 3000);
  try {
    const s = open();
    s.once('error', (err) => { clearTimeout(timer); reject(err); });
    s.once('connect', () => { clearTimeout(timer); s.destroy(); resolve('connected'); });
    s.once('response', () => { clearTimeout(timer); resolve('answered'); });
  } catch (err) {
    clearTimeout(timer);
    reject(err);
  }
});

const STEPS = {
  public: () => rpc(PUBLIC_RPC).call('eth_chainId'),
  'other-port': () => rpc(`http://127.0.0.1:${guard.fork.port + 1}`).call('eth_chainId'),
  'other-host': () => rpc(`http://${NOWHERE}:${guard.fork.port}`).call('eth_chainId'),
  net: () => socketTry(() => net.connect(9, NOWHERE)),
  tls: () => socketTry(() => tls.connect({ host: NOWHERE, port: 9 })),
  http: () => socketTry(() => http.get(`http://${NOWHERE}:9/`)),
  https: () => socketTry(() => https.get(`https://${NOWHERE}:9/`)),
  ws: async () => { new WebSocket(`ws://127.0.0.1:${guard.fork.port}/`); return 'made'; }, // eslint-disable-line no-new
  read: () => rpc(process.env.MONTRA_RPC_URL).call('eth_chainId'),
  block: () => rpc(process.env.READ_RPC_URL).call('eth_blockNumber'),
  // A raw transaction anvil cannot even decode: the guard probes first, then anvil refuses it.
  send: () => rpc(process.env.MONTRA_RPC_URL).call('eth_sendRawTransaction', ['0x00']),
};

async function main() {
  const steps = String(process.argv[2] || '').split(',').filter(Boolean);
  const results = {};
  for (const step of steps) {
    if (!STEPS[step]) throw new Error(`no step "${step}"`);
    const before = { ...guard.stats };
    try {
      const value = await Promise.race([STEPS[step](), new Promise((_, reject) => setTimeout(() => reject(new Error('step timed out')), STEP_TIMEOUT_MS))]);
      results[step] = { ok: true, value };
    } catch (err) {
      results[step] = { ok: false, guard: err.name === 'ForkGuardError', kind: err.kind || null, error: `${err.name}: ${err.message}`, cause: err.cause ? String(err.cause.message || err.cause) : null };
    }
    results[step].forwarded = guard.stats.forwarded - before.forwarded;
    results[step].probes = guard.stats.probes - before.probes;
  }
  process.stdout.write(`${JSON.stringify({ fork: guard.fork, stats: guard.stats, results })}\n`);
}

main().catch((err) => {
  process.stdout.write(`${JSON.stringify({ error: err.message })}\n`);
  process.exit(1);
});
