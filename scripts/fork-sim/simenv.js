'use strict';
// The environment ELYMM needs to run against the fork, and how to start it without touching anything
// real (README.md, "Running ELYMM against the fork"). elymm.js starts and stops ELYMM with it.
//
//   node scripts/fork-sim/simenv.js [--live-allowed] [--set KEY=VALUE ...] [--mongo-uri ...] [--rpc ...]
//     writes out/elymm.sim.env from out/launch.json and out/wallets.json, checks it with ELYMM's own
//     loadConfig (src/config.js), and makes the launch spec against the running fork (starts nothing).
//     --live-allowed  the deployment half of both live switches on (LIVE_SWAPS_ALLOWED and
//                     LIVE_FUNDING_ALLOWED true); the agent still trades on paper until the
//                     operator API turns the runtime half on
//     --set           any other setting (TICK_MS=5000, MIN_TRADE_GAP_SEC=30, ...); never a key
//     --mongo-uri     default: the mongod mongo.js runs, else mongodb://127.0.0.1:27018
//
// The traps a start of ELYMM must not fall into, all handled by elymmLaunchSpec():
//   1. agent.js and server.js call require('dotenv').config(), which reads <cwd>/.env. Run from the
//      repo root, that is the REAL .env: its keystore settings would win over the sim key (a keystore
//      beats a raw key in src/wallets.js) and its other settings would fill every key the sim leaves
//      unset. So the spec runs ELYMM from out/elymm-cwd/ (no .env there), sets every key-bearing
//      variable explicitly (blank ones too: dotenv never overrides a variable that is set), and
//      passes only the sim env plus the few OS variables Node needs, never this process's env.
//   2. MONTRA_RPC_URL and READ_RPC_URL must be the fork; MONGODB_URI a local mongod, never the
//      deployment's. assertSimEnvSafe() refuses anything else.
//   3. ELYMM signs and sends on its own, through fetch. So the spec preloads elymmGuard.js (node
//      --require), which puts checkUrl and probeAnvil in front of that fetch, and is made only right
//      after the fork itself is probed and matched to out/fork.json (same URL, same fork block, its
//      anvil still the recorded process): ELYMM can only point at the fork this harness started.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseArgs } = require('node:util');
const { Wallet, getAddress } = require('ethers');
const { FILES, OUT_DIR, REGISTRY, FORBIDDEN_SIGNERS, forkPort, outPath, readJson, readRecord } = require('./config');
const { checkUrl, assertLocalFork, ForkGuardError } = require('./safety');
const { forkUrlFromArgs } = require('./fork');
const { BALANCES } = require('./accounts');
const { mongoUriDefault } = require('./mongo');
const { identify, expectAnvil, GUARD_JS } = require('./procs');

const REPO = path.resolve(__dirname, '..', '..');
const ELYMM_CWD = path.join(OUT_DIR, 'elymm-cwd');
const DEFAULT_MONGO_URI = 'mongodb://127.0.0.1:27018';
// Variables that can carry a key or point at one: always set, blank unless the sim fills them.
const KEY_VARS = ['TRADING_PRIVATE_KEY', 'TRADING_KEYSTORE', 'FEE_PRIVATE_KEY', 'FEE_KEYSTORE', 'KEYSTORE_PASSPHRASE', 'ANTHROPIC_API_KEY', 'OPERATOR_API_KEY'];
// The OS variables a Node child needs on Windows and elsewhere; nothing else of ours is passed on.
const OS_VARS = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'];
// Never in the sim env: node's own options and proxies (each could route ELYMM around the guard) and
// the guard's settings (elymmLaunchSpec sets those from the probe).
const RESERVED_VARS = /^(NODE_OPTIONS|NODE_USE_ENV_PROXY|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|(HTTPS?|ALL|NO)_PROXY|FORKSIM_.*)$/i;

// The sim environment, as strings. `overrides` wins (a runner may tune limits); keys never come from it.
function simEnv({ launch, wallets, url, mongoUri = DEFAULT_MONGO_URI, operatorApiKey = null, overrides = {} }) {
  const route = launch.route;
  if (route !== 'single' && route !== 'split') throw new Error(`launch.json has route "${route}"`);
  for (const k of Object.keys(overrides)) if (KEY_VARS.includes(k) || RESERVED_VARS.test(k)) throw new Error(`overrides may not set ${k}`);
  const fee = getAddress(wallets.fee.address);
  const owner = getAddress(wallets.owner.address);
  const env = {
    // Where: the fork, never the real chain.
    MONTRA_RPC_URL: url,
    READ_RPC_URL: url,
    REGISTRY: REGISTRY.toLowerCase(),
    TOKEN: launch.token.toLowerCase(),
    // The database: the runner's own local mongod, never the deployment's.
    MONGODB_URI: mongoUri,
    MONGODB_DB: 'elymm_forksim',
    // Paper first, as the real start: both live switches off. The runner turns them on (deployment
    // half here, runtime half through the operator API) when the rehearsal reaches "go".
    LIVE_SWAPS_ALLOWED: 'false',
    LIVE_FUNDING_ALLOWED: 'false',
    PAPER_START_QUOTE: BALANCES.bot,
    MIN_TRADE_QUOTE: '0.02',
    // The real plan (2026-12-08): each trade at most 1 HYPE; net buying at most 20% a day.
    MAX_TRADE_QUOTE: '1',
    MAX_NET_BUY_PCT_24H: '20',
    // Funding as planned: the bot keeps 80% of the fees; the rest stays with the owner.
    FUNDING_MODE: route === 'single' ? 'recipient' : 'splitter',
    SPLITTER: route === 'split' ? launch.splitter.toLowerCase() : '',
    FUNDING_AI_PCT: '80',
    FUNDING_EVERY_MIN: '60',
    AI_MAX_CAPITAL_QUOTE: BALANCES.bot,
    // The cold reserve: the fee wallet (in the real plan the TFG wallet is the launch, fee and cold
    // wallet at once). Its trades and the owner's are never outside flow.
    OWNER_ADDRESS: fee.toLowerCase(),
    EXCLUDED_WALLETS: [...new Set([owner, fee].map((a) => a.toLowerCase()))].join(','),
    // Keys: the throwaway sim keys; every other key variable set blank so no .env can fill it.
    TRADING_PRIVATE_KEY: wallets.bot.privateKey,
    TRADING_KEYSTORE: '',
    FEE_PRIVATE_KEY: route === 'single' ? wallets.fee.privateKey : '',
    FEE_KEYSTORE: '',
    KEYSTORE_PASSPHRASE: '',
    ANTHROPIC_API_KEY: '',
    OPERATOR_API_KEY: operatorApiKey || crypto.randomBytes(24).toString('hex'),
    AGENT_NAME: 'ELYMM fork sim',
    PORT: '3299',
    LOG_LEVEL: 'info',
    ...overrides,
  };
  return env;
}

// Refuses an env that could touch anything real: RPCs not the fork, keystores, keys not the sim's,
// a database that is not local, node options or proxies. URL form only: elymmLaunchSpec probes.
function assertSimEnvSafe(env, wallets, { port = forkPort() } = {}) {
  checkUrl(env.MONTRA_RPC_URL, { port });
  checkUrl(env.READ_RPC_URL, { port });
  for (const k of Object.keys(env)) if (RESERVED_VARS.test(k)) throw new ForkGuardError(`the sim env may not set ${k}`);
  for (const k of KEY_VARS) if (!(k in env)) throw new ForkGuardError(`the sim env must set ${k} (blank is fine): otherwise a .env could fill it`);
  for (const k of ['TRADING_KEYSTORE', 'FEE_KEYSTORE', 'KEYSTORE_PASSPHRASE']) if (env[k] !== '') throw new ForkGuardError(`${k} must be blank in the sim env`);
  const addressOf = (key) => new Wallet(key).address;
  if (getAddress(addressOf(env.TRADING_PRIVATE_KEY)) !== getAddress(wallets.bot.address)) throw new ForkGuardError('TRADING_PRIVATE_KEY is not the sim bot wallet');
  if (env.FEE_PRIVATE_KEY && getAddress(addressOf(env.FEE_PRIVATE_KEY)) !== getAddress(wallets.fee.address)) throw new ForkGuardError('FEE_PRIVATE_KEY is not the sim fee wallet');
  for (const key of [env.TRADING_PRIVATE_KEY, env.FEE_PRIVATE_KEY].filter(Boolean)) {
    if (FORBIDDEN_SIGNERS.includes(addressOf(key).toLowerCase())) throw new ForkGuardError('a sim key is one of the owner\'s real wallets');
  }
  let mongo;
  try { mongo = new URL(env.MONGODB_URI); } catch { throw new ForkGuardError('MONGODB_URI is not a URL'); }
  if (mongo.protocol !== 'mongodb:' || !['127.0.0.1', 'localhost'].includes(mongo.hostname)) throw new ForkGuardError('MONGODB_URI must be a local mongod (mongodb://127.0.0.1:<port>)');
  return true;
}

// ELYMM's own config reader on the sim env: what the agent would load, or why it would refuse.
// src/config.js is being changed elsewhere, so a new required key shows up here first.
function validateWithElymm(env) {
  const { loadConfig } = require('../../src/config');
  const c = loadConfig(env);
  return { token: c.token, montraRpcUrl: c.montraRpcUrl, readRpcUrl: c.readRpcUrl, chainId: c.chainId, fundingMode: c.funding.mode, splitter: c.funding.splitter, excluded: c.excludedWallets, ownerAddress: c.ownerAddress, live: c.live };
}

function envFileText(env, { launch }) {
  const lines = [
    '# ELYMM against the local anvil fork: written by scripts/fork-sim/simenv.js.',
    `# Token ${launch.symbol} ${launch.token}, fee route ${launch.route}, launched in fork block ${launch.launchBlock}.`,
    '# THROWAWAY KEYS, valid on the fork only. Never copy this file to a real .env, never fund these wallets on a real chain.',
    '# Start ELYMM with elymmLaunchSpec() (simenv.js), not by copying this file next to agent.js: see README.md.',
    '',
  ];
  for (const [k, v] of Object.entries(env)) lines.push(`${k}=${v}`);
  return `${lines.join('\n')}\n`;
}

function writeSimEnv({ launch, wallets, url, mongoUri, overrides, port } = {}) {
  const env = simEnv({ launch, wallets, url, mongoUri, overrides });
  assertSimEnvSafe(env, wallets, { port });
  const file = outPath(FILES.simEnv);
  fs.writeFileSync(file, envFileText(env, { launch }));
  return { file, env };
}

// The fork this harness started: out/fork.json, ready and not stopped.
function recordedFork() {
  const info = readRecord(FILES.fork);
  if (!info || !info.ready || info.stoppedAt || !info.anvilPid || !info.url) {
    throw new ForkGuardError('out/fork.json names no running fork: start one with "node scripts/fork-sim/fork.js --detach"');
  }
  return info;
}

// Right before ELYMM starts: both RPC URLs are the fork's (checkUrl), the node there is anvil on chain
// 99901 (probeAnvil), and it is the fork `fork` names (out/fork.json): the same URL, the same fork
// block, and its anvil still the recorded process (procs.js). → the probe.
async function assertEnvOnFork(env, fork) {
  const port = Number(fork.port);
  let probe = null;
  for (const k of ['MONTRA_RPC_URL', 'READ_RPC_URL']) {
    const p = await assertLocalFork(env[k], { port });
    if (p.url !== fork.url) throw new ForkGuardError(`${k} is ${p.url}, but the recorded fork is at ${fork.url}`);
    if (p.forkBlockNumber !== Number(fork.forkBlockNumber)) {
      throw new ForkGuardError(`${k} answers as a fork of block ${p.forkBlockNumber}, but the recorded fork is of block ${fork.forkBlockNumber}: not the fork this harness started`);
    }
    probe = p;
  }
  const who = identify(fork.anvilPid, expectAnvil({ port }), fork.anvilStartedAt || fork.startedAt);
  if (who.state !== 'ours') {
    throw new ForkGuardError(`the recorded anvil (pid ${fork.anvilPid}) is not running as recorded (${who.state}${who.why ? `: ${who.why}` : ''}): not the fork this harness started`);
  }
  return probe;
}

// How ELYMM is started against the fork (elymm.js does it; a runner that spawns ELYMM itself must use
// this, right before the spawn, and record the pid as elymm.js does):
//   const spec = await elymmLaunchSpec({ env, wallets, entry });   // env from writeSimEnv
//   child_process.spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ... })
// entry: 'agent' (trades; holds the keys) or 'server' (the API; no key). fork: the fork's record
// (default out/fork.json; the self-test passes its own fork's).
async function elymmLaunchSpec({ env, wallets = readJson(FILES.wallets), entry = 'agent', fork = recordedFork() }) {
  if (entry !== 'agent' && entry !== 'server') throw new Error('entry must be agent or server');
  assertSimEnvSafe(env, wallets, { port: Number(fork.port) });
  const probe = await assertEnvOnFork(env, fork);
  fs.mkdirSync(ELYMM_CWD, { recursive: true });
  if (fs.existsSync(path.join(ELYMM_CWD, '.env'))) throw new ForkGuardError(`${ELYMM_CWD} has a .env: remove it, dotenv would read it`);
  const base = {};
  for (const k of OS_VARS) if (process.env[k] !== undefined) base[k] = process.env[k];
  return {
    command: process.execPath,
    args: ['--require', GUARD_JS, path.join(REPO, `${entry}.js`)],
    cwd: ELYMM_CWD,
    env: { ...base, ...env, FORKSIM_FORK_URL: probe.url, FORKSIM_FORK_PORT: String(fork.port), FORKSIM_FORK_BLOCK: String(probe.forkBlockNumber) },
    entry,
    probe,
    note: 'the fork guard is preloaded, cwd has no .env, every key variable is set (blank where unused), and no variable of this process is passed on but the OS ones.',
  };
}

// --set KEY=VALUE ... and --live-allowed as overrides. Never the fork's own settings (nor a key:
// simEnv refuses those).
function overridesFromFlags({ set = [], liveAllowed = false } = {}) {
  const overrides = {};
  for (const kv of set) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(kv);
    if (!m) throw new Error(`--set takes KEY=VALUE, not "${kv}"`);
    overrides[m[1]] = m[2];
  }
  if (liveAllowed) Object.assign(overrides, { LIVE_SWAPS_ALLOWED: 'true', LIVE_FUNDING_ALLOWED: 'true' });
  for (const k of ['MONTRA_RPC_URL', 'READ_RPC_URL', 'MONGODB_URI', 'TOKEN', 'REGISTRY']) {
    if (k in overrides) throw new Error(`--set may not change ${k}: it is the fork's (use --rpc / --mongo-uri)`);
  }
  return overrides;
}

async function main() {
  const { values } = parseArgs({
    options: {
      rpc: { type: 'string' },
      'mongo-uri': { type: 'string' },
      'live-allowed': { type: 'boolean', default: false },
      set: { type: 'string', multiple: true, default: [] },
    },
  });
  const url = checkUrl(forkUrlFromArgs(values.rpc));
  const launch = readJson(FILES.launch);
  const wallets = readJson(FILES.wallets);
  const overrides = overridesFromFlags({ set: values.set, liveAllowed: values['live-allowed'] });
  const { file, env } = writeSimEnv({ launch, wallets, url, mongoUri: values['mongo-uri'] || mongoUriDefault(), overrides });
  console.log(`simenv: wrote ${path.relative(process.cwd(), file)} (FUNDING_MODE=${env.FUNDING_MODE}, TOKEN=${env.TOKEN}, LIVE_SWAPS_ALLOWED=${env.LIVE_SWAPS_ALLOWED}, LIVE_FUNDING_ALLOWED=${env.LIVE_FUNDING_ALLOWED}${Object.keys(overrides).length ? `, set ${Object.keys(overrides).join(', ')}` : ''})`);
  try {
    const c = validateWithElymm(env);
    console.log(`simenv: ELYMM's loadConfig accepts it: token ${c.token}, RPC ${c.montraRpcUrl}, chain ${c.chainId}, funding ${c.fundingMode}, excluded ${c.excluded.join(', ')}`);
  } catch (err) {
    console.log(`simenv: ELYMM's loadConfig refuses it: ${err.message}`);
    process.exitCode = 1;
  }
  try {
    const spec = await elymmLaunchSpec({ env, wallets });
    console.log(`simenv: elymm.js would start: ${spec.command} ${spec.args.join(' ')} (cwd ${path.relative(process.cwd(), spec.cwd)}), on fork block ${spec.probe.forkBlockNumber}; not started`);
  } catch (err) {
    console.log(`simenv: no launch spec for ELYMM right now: ${err.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof ForkGuardError ? err.message : err.stack || err.message);
    process.exit(1);
  });
}

module.exports = {
  simEnv, writeSimEnv, assertSimEnvSafe, validateWithElymm, elymmLaunchSpec, recordedFork, assertEnvOnFork, overridesFromFlags,
  ELYMM_CWD, KEY_VARS, RESERVED_VARS,
};
