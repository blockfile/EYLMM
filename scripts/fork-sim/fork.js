'use strict';
// The local "testnet": anvil forked from Elysium mainnet at the latest block, on chain id 99901,
// at 127.0.0.1:<FORK_PORT> (8545), one block a second (README.md, "fork.js").
//
//   node scripts/fork-sim/fork.js            start it in the foreground (Ctrl-C stops it)
//   node scripts/fork-sim/fork.js --detach   start it in the background and return
//   node scripts/fork-sim/fork.js --status   say whether the fork answers
//   node scripts/fork-sim/fork.js --stop     stop the background fork
//
// The public RPC is read by anvil alone (--fork-url). Every request these scripts make goes to the
// fork, through safety.js. Once anvil answers, two things make it behave like Elysium:
//   - chainMocks.js puts an ArbSys stand-in at 0x64 (the fork has 0xfe there);
//   - the blocks are made here, not by anvil's timer: anvil runs with --no-mining, and a block
//     producer sets the next block's base fee to Elysium's 0.5 gwei and then mines it, once a
//     second. Anvil alone lowers the base fee 12.5% for every empty block (EIP-1559), to a few wei
//     within minutes, and a keeper that resets it between anvil's own blocks loses the race while
//     anvil is busy reading fork state: the fee decays for some blocks, then jumps back, and every
//     transaction priced on the decayed fee (ELYMM prices at 2x the latest base fee) is refused
//     with "max fee per gas less than block base fee". Measured on 2026-12-08: 0.5 -> 0.13 gwei
//     during one launch's simulations.
// The producer runs in the process that started anvil, so --detach starts a small supervisor
// process (this file with --supervise) that owns anvil and the producer; --stop ends both.
//
// out/fork.json names the processes from the moment they exist: detach() writes the supervisor's
// pid right after spawning it, the supervisor adds anvil's pid right after spawning anvil, and the
// full record follows once the fork is ready. So a --stop during a start finds what is starting.
// --stop acts only on the processes the record names, and only while each is still that process
// (procs.js: command line and start time, never the pid alone); it then clears the pids, so a later
// --stop has nothing to act on, and exits 1 if a process or the port is left.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseArgs } = require('node:util');
const { toQuantity } = require('ethers');
const {
  CHAIN_ID, PUBLIC_RPC, FILES, forkPort, forkUrlFor, anvilBin, outPath, writeJson, readRecord, redactUrl, sleep,
} = require('./config');
const { connectFork, assertLocalFork, ForkGuardError } = require('./safety');
const { installChainMocks } = require('./chainMocks');
const {
  pidAlive, portInUse, portStillInUse, killPid, identify, stopRecorded, expectSupervisor, expectAnvil,
} = require('./procs');

// Elysium's base fee: its floor (ArbGasInfo.getMinimumGasPrice() 500,000,000 on 2026-11-27) and
// what its blocks show (0.5 to 0.50115 gwei over 257 blocks; montra research, fee-claim findings).
const BASE_FEE_WEI = 500_000_000n;
const READY_TIMEOUT_MS = 180_000;
const nowIso = () => new Date().toISOString();

function anvilArgs({ port, forkUrl, forkBlock }) {
  const args = [
    '--fork-url', forkUrl,
    '--chain-id', String(CHAIN_ID),
    '--host', '127.0.0.1',
    '--port', String(port),
    // The block producer below mines; anvil only holds transactions until it does.
    '--no-mining',
    // Elysium's own ceiling per transaction and block (ArbGasInfo, 2026-11-27). The fork block's
    // header says 2^50, which only makes anvil's gas estimates slow.
    '--gas-limit', '32000000',
    '--block-base-fee-per-gas', BASE_FEE_WEI.toString(),
    // Patient with the public RPC: anvil reads every account and slot it touches from it lazily.
    '--retries', '10',
    '--timeout', '60000',
    '--fork-retry-backoff', '1000',
    '--compute-units-per-second', '150',
  ];
  if (forkBlock !== null && forkBlock !== undefined) args.push('--fork-block-number', String(forkBlock));
  return args;
}

function tail(file, lines = 15) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
}

// One block every `blockMs`, each at base fee `fee`: set the next block's base fee, then mine it,
// in that order, from this one loop. A late block is mined at once, without a catch-up burst.
// Returns { mined: first block's promise, stop(), count() }.
function startBlockProducer(provider, { fee = BASE_FEE_WEI, blockMs = 1000, log }) {
  let stopped = false;
  let warned = false;
  let count = 0;
  let firstDone;
  const mined = new Promise((resolve) => { firstDone = resolve; });
  (async () => {
    let next = Date.now();
    while (!stopped) {
      try {
        await provider.send('anvil_setNextBlockBaseFeePerGas', [toQuantity(fee)]);
        await provider.send('evm_mine', []);
        count += 1;
        if (count === 1) firstDone();
      } catch (err) {
        if (!stopped && !warned) { warned = true; log(`fork: block producer: ${err.shortMessage || err.message}`); }
      }
      next += blockMs;
      const wait = next - Date.now();
      if (wait > 0) await sleep(wait);
      else next = Date.now();
    }
  })();
  return { mined, stop: () => { stopped = true; }, count: () => count };
}

// Start anvil, wait until the guard accepts it, install the mocks and the block producer.
// onSpawn(pid, startedAt) runs right after anvil is spawned (the supervisor records the pid then).
// Returns { url, port, pid, startedAt, provider, probe, mocks, stop }. stop() ends the producer and
// anvil, and resolves to true once anvil is gone.
async function startFork({
  port = forkPort(), forkUrl = PUBLIC_RPC, forkBlock = null, blockTime = 1,
  log = (line) => console.log(line), readyTimeoutMs = READY_TIMEOUT_MS, onSpawn = null,
} = {}) {
  const url = forkUrlFor(port);
  if (await portInUse(port)) {
    throw new Error(`port ${port} is already in use: a fork from an earlier run? Stop it with "node scripts/fork-sim/fork.js --stop", or set FORK_PORT.`);
  }
  const bin = anvilBin();
  if (!fs.existsSync(bin)) throw new Error(`anvil not found at ${bin}; set ANVIL_BIN`);
  const logFile = outPath(FILES.anvilLog);
  const fd = fs.openSync(logFile, 'w');
  log(`fork: starting anvil on ${url}, chain ${CHAIN_ID}, forked from ${redactUrl(forkUrl)} at ${forkBlock === null ? 'the latest block' : `block ${forkBlock}`}, ${blockTime}s blocks`);
  const child = spawn(bin, anvilArgs({ port, forkUrl, forkBlock }), { stdio: ['ignore', fd, fd], windowsHide: true });
  fs.closeSync(fd);
  const startedAt = nowIso();
  let exited = null;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  child.once('error', (err) => { exited = { error: err.message }; });
  // anvil never outlives this process, whatever ends it.
  const onExit = () => { if (exited === null) { try { child.kill(); } catch { /* gone */ } } };
  process.on('exit', onExit);

  let producer = null;
  let provider = null;
  let stopped = null;
  const stop = () => {
    if (!stopped) {
      stopped = (async () => {
        if (producer) producer.stop();
        if (provider) provider.destroy();
        const gone = exited !== null || (await killPid(child.pid));
        if (gone) process.removeListener('exit', onExit);
        return gone;
      })();
    }
    return stopped;
  };
  // A failed start stops anvil, and the error says whether it is gone (err.anvilGone).
  const failed = async (err) => {
    const gone = await stop();
    if (err && typeof err === 'object') err.anvilGone = gone;
    return err;
  };
  if (onSpawn && child.pid) {
    try {
      onSpawn(child.pid, startedAt);
    } catch (err) {
      throw await failed(err);
    }
  }

  try {
    const started = Date.now();
    let lastErr = null;
    while (!provider && Date.now() - started < readyTimeoutMs) {
      if (exited !== null) throw new Error(`anvil exited during start (${JSON.stringify(exited)}). Its log:\n${tail(logFile)}`);
      try {
        provider = await connectFork(url, { port });
      } catch (err) {
        lastErr = err;
        await sleep(500);
      }
    }
    if (!provider) throw new Error(`anvil did not answer at ${url} within ${readyTimeoutMs / 1000}s (${lastErr && lastErr.message}). Its log:\n${tail(logFile)}`);
    const mocks = await installChainMocks(provider);
    const probe = await assertLocalFork(provider, { port });
    producer = startBlockProducer(provider, { blockMs: blockTime * 1000, log });
    await producer.mined;
    const block = await provider.getBlock('latest');
    log(`fork: ready at ${url}: ${probe.version}, chain ${probe.chainId}, fork block ${probe.forkBlockNumber}, head ${block.number} (time ${block.timestamp}), base fee ${block.baseFeePerGas} wei (held at ${BASE_FEE_WEI}), a block every ${blockTime}s`);
    log(`fork: ArbSys stand-in at ${mocks.map((m) => m.address).join(', ')}`);
    return { url, port, pid: child.pid, startedAt, provider, probe, mocks, logFile, baseFeeWei: BASE_FEE_WEI, blocksMined: producer.count, stop };
  } catch (err) {
    throw await failed(err);
  }
}

// out/fork.json once the fork is ready, for the other scripts and for --stop. `own` is the process
// part of the record (mode, supervisorPid and the start times).
function saveForkInfo(fork, own = {}) {
  return writeJson(FILES.fork, {
    url: fork.url, port: fork.port, mode: 'foreground', supervisorPid: process.pid, anvilPid: fork.pid, anvilStartedAt: fork.startedAt,
    startedAt: fork.startedAt, ...own, chainId: fork.probe.chainId,
    anvil: fork.probe.version, forkUrl: fork.probe.forkUrl, forkBlockNumber: fork.probe.forkBlockNumber,
    baseFeeWei: fork.baseFeeWei, mocks: fork.mocks, logFile: fork.logFile, readyAt: nowIso(), ready: true,
  });
}

// The fork URL the other scripts use: --rpc, else FORK_URL, else out/fork.json, else the default.
// safety.js still checks it before any request.
function forkUrlFromArgs(rpcFlag) {
  if (rpcFlag) return rpcFlag;
  if (process.env.FORK_URL) return process.env.FORK_URL;
  const info = readRecord(FILES.fork);
  return info && info.url && !info.stoppedAt ? info.url : forkUrlFor();
}

// Stops the fork named in out/fork.json: the processes it names (the supervisor, whose end takes
// anvil with it, then anvil if it is still there), each only while it is still the recorded process.
// Then the record keeps no pid (and says stoppedAt), unless something of ours is left; a record that
// says stoppedAt is never acted on again. Sets process.exitCode = 1, and resolves to false, when a
// recorded process is still running or the fork's port still answers.
async function stopFromFile(log = console.log) {
  const info = readRecord(FILES.fork);
  const port = info && Number(info.port) ? Number(info.port) : forkPort();
  const left = [];
  if (!info) {
    log('fork: no out/fork.json: nothing to stop');
  } else if (info.stoppedAt) {
    log(`fork: the recorded fork was stopped at ${info.stoppedAt}: nothing to stop`);
  } else if (!info.supervisorPid && !info.anvilPid) {
    log('fork: out/fork.json names no running process: nothing to stop');
  } else {
    if (info.supervisorPid) {
      const r = await stopRecorded({ role: 'fork: supervisor', pid: info.supervisorPid, expect: expectSupervisor(info.mode), startedAt: info.supervisorStartedAt || info.startedAt, log });
      if (r.state === 'gone') log(`fork: supervisor: no longer running (pid ${info.supervisorPid})`);
      if (r.left) left.push(`the supervisor (pid ${info.supervisorPid})`);
    }
    // A supervisor that was still starting may have recorded its anvil meanwhile.
    const latest = readRecord(FILES.fork) || info;
    const rec = latest.supervisorPid === info.supervisorPid && !latest.stoppedAt ? latest : info;
    if (rec.anvilPid) {
      const r = await stopRecorded({ role: 'fork: anvil', pid: rec.anvilPid, expect: expectAnvil({ port }), startedAt: rec.anvilStartedAt || rec.startedAt, log });
      if (r.state === 'gone') log(`fork: anvil: no longer running (pid ${rec.anvilPid}; it ends with its supervisor)`);
      if (r.left) left.push(`anvil (pid ${rec.anvilPid})`);
    }
    writeJson(FILES.fork, left.length
      ? { ...rec, ready: false, stopFailedAt: nowIso() }
      : { ...rec, supervisorPid: null, anvilPid: null, ready: false, stoppedAt: nowIso() });
  }
  if (await portStillInUse(port)) left.push(`something answers on port ${port}${info && !info.stoppedAt ? '' : ' (no process this record names)'}`);
  if (left.length) {
    log(`fork: NOT everything is stopped: ${left.join('; ')}`);
    process.exitCode = 1;
    return false;
  }
  log(`fork: stopped; no recorded fork process is running and port ${port} is free`);
  return true;
}

// --detach: run this file with --supervise in the background, and return once it is ready.
async function detach(argv) {
  const port = forkPort();
  // The record is only overwritten when it names nothing that runs: a process that is still the
  // recorded one, or one that runs but cannot be checked, keeps it (and its --stop).
  const prior = readRecord(FILES.fork);
  if (prior && !prior.stoppedAt) {
    const running = [
      prior.supervisorPid ? ['supervisor', prior.supervisorPid, identify(prior.supervisorPid, expectSupervisor(prior.mode), prior.supervisorStartedAt || prior.startedAt)] : null,
      prior.anvilPid ? ['anvil', prior.anvilPid, identify(prior.anvilPid, expectAnvil({ port: Number(prior.port) || port }), prior.anvilStartedAt || prior.startedAt)] : null,
    ].filter((x) => x && (x[2].state === 'ours' || x[2].state === 'unknown'))
      .map(([role, pid, who]) => `${role} pid ${pid}${who.state === 'unknown' ? `: running, could not be checked (${who.why})` : ''}`);
    if (running.length) throw new Error(`out/fork.json names a fork that may still be running (${running.join('; ')}): stop it first with "node scripts/fork-sim/fork.js --stop"`);
  }
  if (await portInUse(port)) throw new Error(`port ${port} is already in use: a fork from an earlier run? Stop it with "node scripts/fork-sim/fork.js --stop", or set FORK_PORT.`);
  const supervisorLog = outPath('fork-supervisor.log');
  const fd = fs.openSync(supervisorLog, 'w');
  const child = spawn(process.execPath, [__filename, '--supervise', ...argv], {
    detached: true, stdio: ['ignore', fd, fd], windowsHide: true, cwd: process.cwd(), env: process.env,
  });
  fs.closeSync(fd);
  // The supervisor is this process's own child: until its exit is seen here, its pid is still it.
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.once('error', () => { /* seen below: no pid, or not alive */ });
  if (!child.pid) throw new Error('the fork supervisor did not start');
  child.unref();
  // The record exists from now on, so a --stop during the start finds this supervisor (the
  // supervisor adds anvil's pid the moment it spawns it).
  const startedAt = nowIso();
  writeJson(FILES.fork, { url: forkUrlFor(port), port, mode: 'supervised', supervisorPid: child.pid, supervisorStartedAt: startedAt, anvilPid: null, startedAt, ready: false });
  const started = Date.now();
  let failure = null;
  while (Date.now() - started < READY_TIMEOUT_MS + 10_000) {
    await sleep(500);
    const info = readRecord(FILES.fork);
    if (info && info.ready && info.supervisorPid === child.pid) {
      console.log(tail(supervisorLog, 4));
      console.log(`fork: running in the background (supervisor pid ${child.pid}, anvil pid ${info.anvilPid}); stop it with "node scripts/fork-sim/fork.js --stop"`);
      return;
    }
    if (!info || (info.supervisorPid && info.supervisorPid !== child.pid)) { failure = 'out/fork.json was replaced during the start (by another fork.js?)'; break; }
    // The supervisor clears its pid when it gives up (failedAt), and fork.js --stop when it stops it.
    if (!info.supervisorPid) {
      failure = info.failedAt ? 'the fork failed during its start' : info.stoppedAt ? 'the fork was stopped during its start (fork.js --stop)' : 'the fork supervisor ended during its start';
      if (info.stopFailedAt) failure += `; anvil (pid ${info.anvilPid}) was left running`;
      break;
    }
    if (exited || !pidAlive(child.pid)) { failure = 'the fork supervisor exited during start'; break; }
  }
  // Whatever this start left running is stopped: what the record names while the record is still
  // this start's (stopFromFile checks each process before it acts on it), then the supervisor itself
  // if it has not exited. A record another start has taken over is left to that start.
  const rec = readRecord(FILES.fork);
  if (rec && (!rec.supervisorPid || rec.supervisorPid === child.pid)) await stopFromFile();
  if (!exited && !(await killPid(child.pid))) {
    console.log(`fork: the supervisor (pid ${child.pid}) is STILL RUNNING after the stop`);
    process.exitCode = 1;
  }
  throw new Error(`${failure || 'the fork did not get ready in time'}. Its log:\n${tail(supervisorLog)}`);
}

// The supervisor's (or a foreground run's) own end: the record says stopped, unless anvil is left,
// and failedAt when the start failed. A record that names another supervisor by now is not touched.
function recordOwnStop({ anvilGone, failed = false }) {
  const rec = readRecord(FILES.fork);
  if (!rec || rec.supervisorPid !== process.pid) return;
  const at = nowIso();
  writeJson(FILES.fork, {
    ...rec, supervisorPid: null, ready: false, ...(failed ? { failedAt: at } : {}),
    ...(anvilGone ? { anvilPid: null, stoppedAt: at } : { stopFailedAt: at }),
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv,
    options: {
      detach: { type: 'boolean', default: false },
      supervise: { type: 'boolean', default: false },
      stop: { type: 'boolean', default: false },
      status: { type: 'boolean', default: false },
      'fork-block': { type: 'string' },
      'block-time': { type: 'string', default: '1' },
      port: { type: 'string' },
    },
  });
  if (values.port) process.env.FORK_PORT = values.port;
  if (values.stop) { await stopFromFile(); return; }
  if (values.status) {
    const url = forkUrlFromArgs();
    try {
      const probe = await assertLocalFork(url);
      console.log(`fork: ${url} answers: ${probe.version}, chain ${probe.chainId}, fork block ${probe.forkBlockNumber}, head ${probe.blockNumber}`);
    } catch (err) {
      console.log(`fork: ${url} does not answer as the fork (${err.message})`);
      process.exitCode = 1;
    }
    return;
  }
  if (values.detach) { await detach(argv.filter((a) => a !== '--detach')); return; }

  const blockTime = Number(values['block-time']);
  if (!(Number.isInteger(blockTime) && blockTime >= 1)) throw new Error('--block-time must be a whole number of seconds, at least 1');
  const forkBlock = values['fork-block'] === undefined ? null : Number(values['fork-block']);
  if (forkBlock !== null && !(Number.isInteger(forkBlock) && forkBlock > 0)) throw new Error('--fork-block must be a block number');
  // This process's part of the record: from the moment anvil is spawned, out/fork.json names both.
  const port = forkPort();
  const own = { url: forkUrlFor(port), port, mode: values.supervise ? 'supervised' : 'foreground', supervisorPid: process.pid, supervisorStartedAt: nowIso() };
  let anvilPid = null;
  let fork;
  try {
    fork = await startFork({
      port,
      forkBlock,
      blockTime,
      onSpawn: (pid, at) => {
        anvilPid = pid;
        writeJson(FILES.fork, { ...own, anvilPid: pid, anvilStartedAt: at, startedAt: own.supervisorStartedAt, ready: false });
      },
    });
  } catch (err) {
    // startFork has stopped its anvil (err.anvilGone says whether it is gone); none was spawned if
    // there is no anvilPid.
    const anvilGone = anvilPid === null || Boolean(err && err.anvilGone);
    if (!anvilGone) console.error(`fork: anvil (pid ${anvilPid}) is STILL RUNNING after the failed start`);
    recordOwnStop({ anvilGone, failed: true });
    throw err;
  }
  const file = saveForkInfo(fork, { ...own, startedAt: own.supervisorStartedAt });
  console.log(`fork: wrote ${path.relative(process.cwd(), file)}`);
  console.log(values.supervise ? 'fork: running under the supervisor' : 'fork: running; press Ctrl-C to stop it');
  await new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
    // Ends the wait if anvil dies on its own.
    const watch = setInterval(() => { if (!pidAlive(fork.pid)) { clearInterval(watch); resolve(); } }, 1000);
  });
  const anvilGone = await fork.stop();
  recordOwnStop({ anvilGone });
  console.log(anvilGone ? 'fork: stopped' : `fork: anvil (pid ${fork.pid}) is STILL RUNNING after the stop`);
  process.exit(anvilGone ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof ForkGuardError ? err.message : err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { startFork, saveForkInfo, stopFromFile, forkUrlFromArgs, portInUse, killPid, pidAlive, tail, anvilArgs, BASE_FEE_WEI };
