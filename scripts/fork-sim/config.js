'use strict';
// Shared settings of the fork simulation (README.md). Nothing in this file talks to a network.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHAIN_ID = 99901;
// The public Elysium RPC. Only anvil itself reads it (as --fork-url); no script here sends it a request.
const PUBLIC_RPC = 'https://rpc.montramarkets.xyz';
const REGISTRY = '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7';
const DEFAULT_PORT = 8545;

// The owner's real wallets: never a signer here, whatever a file or flag says (safety.js refuses them).
const FORBIDDEN_SIGNERS = Object.freeze([
  '0x150e78bd91440eb9bdb72361a9ac08148ac71761', // the ELYMM bot's real trading wallet
  '0x6ec15ee6395c9d072c95bc60e3bfd3b31b463fb0', // the TFG wallet (the real launch, fee and cold wallet)
]);

const OUT_DIR = path.join(__dirname, 'out');
const FILES = Object.freeze({
  fork: 'fork.json', // the running fork: url, port, pids, fork block
  mongo: 'mongo.json', // the local mongod (mongo.js): pid, port, data directory
  elymm: 'elymm.json', // ELYMM's processes on the fork (elymm.js): entry, pid, start time
  wallets: 'wallets.json', // the throwaway test wallets (keys made at runtime, worthless off the fork)
  launch: 'launch.json', // the launched test token
  swaps: 'swaps.jsonl', // one line per trader swap
  simEnv: 'elymm.sim.env', // the env file for ELYMM against the fork (simenv.js)
  anvilLog: 'anvil.log', // anvil's own output when fork.js runs it detached
  selftest: 'selftest.json', // the last self-test's evidence
});

// FORK_PORT (blank: 8545). The guard accepts this port only.
function forkPort(env = process.env) {
  const raw = env.FORK_PORT === undefined || env.FORK_PORT === null ? '' : String(env.FORK_PORT).trim();
  if (raw === '') return DEFAULT_PORT;
  if (!/^\d+$/.test(raw)) throw new Error(`FORK_PORT: not a port number: "${raw}"`);
  const port = Number(raw);
  if (port < 1024 || port > 65535) throw new Error(`FORK_PORT: must be 1024 to 65535, got ${port}`);
  return port;
}

const forkUrlFor = (port = forkPort()) => `http://127.0.0.1:${port}`;

// The anvil binary: ANVIL_BIN, else Foundry's default install (it is not on PATH on this machine).
function anvilBin(env = process.env) {
  if (env.ANVIL_BIN && String(env.ANVIL_BIN).trim()) return String(env.ANVIL_BIN).trim();
  return path.join(os.homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
}

function outPath(name) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  return path.join(OUT_DIR, name);
}

// JSON with bigints as decimal strings.
const toJson = (value) => JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

function writeJson(name, value) {
  const file = outPath(name);
  fs.writeFileSync(file, `${toJson(value)}\n`);
  return file;
}

function readJson(name, { required = true } = {}) {
  const file = path.join(OUT_DIR, name);
  if (!fs.existsSync(file)) {
    if (!required) return null;
    throw new Error(`${path.relative(process.cwd(), file)} does not exist yet (see scripts/fork-sim/README.md for the order to run things in)`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// A process record (fork.json, mongo.json, elymm.json) that another process may be writing at this
// moment: a half-written file is read again a few times before it counts as broken. null: no file.
function readRecord(name, { tries = 10 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return readJson(name, { required: false });
    } catch (err) {
      if (!(err instanceof SyntaxError) || attempt >= tries) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

// An RPC URL as scheme and host only: a URL may carry an API key in its path or query.
function redactUrl(url) {
  try {
    const u = new URL(String(url));
    return `${u.protocol}//${u.host}`;
  } catch {
    return '(not a URL)';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = {
  CHAIN_ID, PUBLIC_RPC, REGISTRY, DEFAULT_PORT, FORBIDDEN_SIGNERS, OUT_DIR, FILES,
  forkPort, forkUrlFor, anvilBin, outPath, writeJson, readJson, readRecord, toJson, redactUrl, sleep,
};
