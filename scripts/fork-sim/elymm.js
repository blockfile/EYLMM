'use strict';
// ELYMM against the fork, started and stopped by the harness (README.md, "Running ELYMM against the
// fork"):
//
//   node scripts/fork-sim/elymm.js --detach [--entry both|agent|server] [--live-allowed] [--set KEY=VALUE ...] [--mongo-uri URI]
//   node scripts/fork-sim/elymm.js --status
//   node scripts/fork-sim/elymm.js --stop
//
// --detach writes the sim env (simenv.js) and starts server.js, then agent.js, in the background,
// each through elymmLaunchSpec: the fork guard preloaded (elymmGuard.js), out/elymm-cwd/ as its cwd
// (no .env), and only right after the fork is probed and matched to out/fork.json. Each pid goes into
// out/elymm.json the moment it is spawned, so --stop always knows what to stop. Logs:
// out/elymm-server.log and out/elymm-agent.log.
// --stop ends exactly the recorded processes, the agent first, each only while it is still the one
// recorded (procs.js: node --require <elymmGuard.js> <EYLMM>/<entry>.js, started no later than the
// record). A guarded ELYMM process the record does not name is reported, not killed. It exits 1 when
// anything is left. Run it before mongo.js --stop and fork.js --stop.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseArgs } = require('node:util');
const { FILES, outPath, readJson, readRecord, writeJson, sleep } = require('./config');
const { checkUrl, ForkGuardError } = require('./safety');
const { forkUrlFromArgs, tail } = require('./fork');
const { mongoUriDefault, ping } = require('./mongo');
const {
  writeSimEnv, validateWithElymm, elymmLaunchSpec, recordedFork, overridesFromFlags,
} = require('./simenv');
const {
  pidAlive, portInUse, portStillInUse, identify, stopRecorded, harnessProcesses, expectElymm, shortCmd,
} = require('./procs');

const ENTRIES = ['server', 'agent'];
// The line each entry logs once it is up (agent.js, server.js).
const STARTED = { server: /ELYMM API on port/, agent: /ELYMM agent for/ };
const START_TIMEOUT_MS = 60_000;
const nowIso = () => new Date().toISOString();

// The recorded processes still to stop: a pid, not marked stopped.
const pending = (rec) => (rec && Array.isArray(rec.processes) ? rec.processes.filter((p) => p.pid && !p.stoppedAt) : []);

// Recorded processes that are running as recorded, or that run but cannot be checked.
function runningRecorded(rec) {
  return pending(rec).filter((p) => ['ours', 'unknown'].includes(identify(p.pid, expectElymm(p.entry), p.startedAt).state));
}

async function waitStarted(rec, { timeoutMs = START_TIMEOUT_MS, log }) {
  const until = Date.now() + timeoutMs;
  const seen = new Set();
  while (Date.now() < until) {
    for (const p of rec.processes) {
      if (!pidAlive(p.pid)) throw new Error(`${p.entry}.js exited during its start. Its log (out/elymm-${p.entry}.log):\n${tail(p.log, 25)}`);
      if (!seen.has(p.entry) && STARTED[p.entry].test(fs.existsSync(p.log) ? fs.readFileSync(p.log, 'utf8') : '')) {
        seen.add(p.entry);
        log(`elymm: ${p.entry}.js is up (pid ${p.pid})`);
      }
    }
    if (seen.size === rec.processes.length) return;
    await sleep(500);
  }
  const slow = rec.processes.filter((p) => !seen.has(p.entry)).map((p) => `${p.entry}.js`);
  throw new Error(`${slow.join(' and ')} did not log its start within ${timeoutMs / 1000}s. See out/elymm-*.log`);
}

// Starts ELYMM's entries (server first: it has no key; then the agent) against the recorded fork, and
// records each pid at once. A failure stops whatever did start. → the record.
async function startElymm({
  entries = ENTRIES, overrides = {}, rpc, mongoUri, log = (l) => console.log(l), timeoutMs = START_TIMEOUT_MS,
} = {}) {
  for (const e of entries) if (!ENTRIES.includes(e)) throw new Error(`entry must be server or agent, not "${e}"`);
  const prior = readRecord(FILES.elymm);
  const running = runningRecorded(prior);
  if (running.length) throw new Error(`ELYMM from an earlier start may still be running (${running.map((p) => `${p.entry}.js pid ${p.pid}`).join(', ')}): stop it first with "node scripts/fork-sim/elymm.js --stop"`);
  const strays = harnessProcesses().filter((p) => p.kind === 'elymm');
  if (strays.length) throw new Error(`ELYMM processes that out/elymm.json does not name are running (${strays.map((p) => `pid ${p.pid}`).join(', ')}): stop them by hand first (taskkill /PID <pid> /F)`);
  const fork = recordedFork();
  const port = Number(fork.port);
  const url = checkUrl(forkUrlFromArgs(rpc), { port });
  const launch = readJson(FILES.launch);
  const wallets = readJson(FILES.wallets);
  const { env } = writeSimEnv({ launch, wallets, url, mongoUri: mongoUri || mongoUriDefault(), overrides, port });
  try {
    validateWithElymm(env);
  } catch (err) {
    throw new Error(`ELYMM's loadConfig refuses the sim env: ${err.message}`);
  }
  try {
    await ping(env.MONGODB_URI);
  } catch (err) {
    throw new Error(`no mongod answers at ${env.MONGODB_URI} (${err.message}): start one with "node scripts/fork-sim/mongo.js --detach --fresh"`);
  }
  const apiPort = Number(env.PORT);
  if (entries.includes('server') && (await portInUse(apiPort))) throw new Error(`port ${apiPort} (ELYMM's API) is already in use`);

  const rec = { startedAt: nowIso(), token: env.TOKEN, fork: { url: fork.url, forkBlockNumber: fork.forkBlockNumber }, apiPort: entries.includes('server') ? apiPort : null, live: env.LIVE_SWAPS_ALLOWED === 'true' || env.LIVE_FUNDING_ALLOWED === 'true', processes: [] };
  writeJson(FILES.elymm, rec);
  try {
    for (const entry of ENTRIES.filter((e) => entries.includes(e))) {
      // Probed and matched to the recorded fork right before this spawn.
      const spec = await elymmLaunchSpec({ env, wallets, entry, fork });
      const logFile = outPath(`elymm-${entry}.log`);
      const fd = fs.openSync(logFile, 'w');
      let child;
      try {
        child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
      } finally {
        fs.closeSync(fd);
      }
      child.once('error', () => { /* seen in waitStarted: not alive */ });
      if (!child.pid) throw new Error(`${entry}.js did not start`);
      child.unref();
      rec.processes.push({ entry, pid: child.pid, startedAt: nowIso(), log: logFile, args: spec.args });
      writeJson(FILES.elymm, rec);
      log(`elymm: started ${entry}.js (pid ${child.pid}) on ${spec.probe.url}, fork block ${spec.probe.forkBlockNumber}; log out/elymm-${entry}.log`);
    }
    await waitStarted(rec, { timeoutMs, log });
  } catch (err) {
    await stopElymm({ log });
    throw err;
  }
  log(`elymm: running (${rec.live ? 'live allowed: still paper until the operator API turns the runtime switch on' : 'paper'}); stop it with "node scripts/fork-sim/elymm.js --stop"`);
  return rec;
}

// Stops the recorded ELYMM processes (the agent first: it holds the keys and the lock), each only
// while it is still the recorded process. Sets process.exitCode = 1, and resolves to false, when a
// recorded process, an unrecorded guarded ELYMM process or the API port is left.
async function stopElymm({ log = (l) => console.log(l) } = {}) {
  const rec = readRecord(FILES.elymm);
  const left = [];
  const todo = pending(rec).sort((a, b) => (a.entry === 'agent' ? -1 : 0) - (b.entry === 'agent' ? -1 : 0));
  if (!rec) log('elymm: no out/elymm.json: nothing recorded to stop');
  else if (!todo.length) log('elymm: out/elymm.json names no running process: nothing recorded to stop');
  for (const p of todo) {
    const r = await stopRecorded({ role: `elymm: ${p.entry}.js`, pid: p.pid, expect: expectElymm(p.entry), startedAt: p.startedAt, log });
    if (r.left) {
      left.push(`${p.entry}.js (pid ${p.pid})`);
    } else {
      p.pid = null;
      p.stoppedAt = nowIso();
    }
  }
  if (rec) writeJson(FILES.elymm, { ...rec, stoppedAt: left.length ? null : nowIso() });
  for (const p of harnessProcesses().filter((x) => x.kind === 'elymm')) {
    left.push(`a guarded ELYMM process out/elymm.json does not name: pid ${p.pid} (${shortCmd(p.commandLine)}); stop it by hand (taskkill /PID ${p.pid} /F)`);
  }
  if (rec && rec.apiPort && (await portStillInUse(rec.apiPort))) left.push(`something answers on port ${rec.apiPort} (ELYMM's API)`);
  if (left.length) {
    log(`elymm: NOT everything is stopped: ${left.join('; ')}`);
    process.exitCode = 1;
    return false;
  }
  log('elymm: stopped; no ELYMM process of this harness is running');
  return true;
}

function status() {
  const rec = readRecord(FILES.elymm);
  let any = false;
  for (const p of pending(rec)) {
    const who = identify(p.pid, expectElymm(p.entry), p.startedAt);
    any = any || who.state === 'ours';
    console.log(`elymm: ${p.entry}.js pid ${p.pid}: ${who.state === 'ours' ? 'running' : who.state}${who.why ? ` (${who.why})` : ''}`);
    if (who.state === 'ours') console.log(tail(p.log, 3).split('\n').map((l) => `    ${l}`).join('\n'));
  }
  const recorded = new Set(pending(rec).map((p) => Number(p.pid)));
  for (const p of harnessProcesses().filter((x) => x.kind === 'elymm' && !recorded.has(x.pid))) {
    any = true;
    console.log(`elymm: an unrecorded guarded ELYMM process: pid ${p.pid} (${shortCmd(p.commandLine)})`);
  }
  if (!any) console.log('elymm: no ELYMM process of this harness is running');
}

async function main() {
  const { values } = parseArgs({
    options: {
      detach: { type: 'boolean', default: false },
      stop: { type: 'boolean', default: false },
      status: { type: 'boolean', default: false },
      entry: { type: 'string', default: 'both' },
      'live-allowed': { type: 'boolean', default: false },
      set: { type: 'string', multiple: true, default: [] },
      'mongo-uri': { type: 'string' },
      rpc: { type: 'string' },
    },
  });
  if (values.stop) { await stopElymm(); return; }
  if (values.status) { status(); return; }
  if (values.detach) {
    const entries = values.entry === 'both' ? ENTRIES : [values.entry];
    await startElymm({ entries, overrides: overridesFromFlags({ set: values.set, liveAllowed: values['live-allowed'] }), rpc: values.rpc, mongoUri: values['mongo-uri'] });
    return;
  }
  console.log('elymm: give --detach [--entry both|agent|server] [--live-allowed] [--set KEY=VALUE ...], --status or --stop');
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof ForkGuardError ? err.message : err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { startElymm, stopElymm };
