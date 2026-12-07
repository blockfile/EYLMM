'use strict';
// The processes this harness starts, found and stopped by identity (README.md, "Stopping and the
// final check"). A pid in out/fork.json, out/mongo.json or out/elymm.json is only a hint: once the
// process is gone, Windows gives the number to the next process that starts. So before anything is
// killed, the process must still be the one recorded:
//   - its command line names what the harness started:
//       node <fork-sim>/fork.js --supervise              (the fork's supervisor)
//       anvil --chain-id 99901 --host 127.0.0.1 --port N (the fork)
//       mongod --dbpath <fork-sim>/out/mongo --port N     (the local mongod)
//       node --require <fork-sim>/elymmGuard.js <EYLMM>/agent.js or server.js (ELYMM)
//   - and it was created no later than the record's start time (plus a little clock slack). A
//     process created after the record is a newer process that got the number.
// A kill ends that one process: taskkill /F without /T, or SIGTERM then SIGKILL. A tree kill by a pid
// could take a stranger's children; anvil, the supervisor's one child, is not detached, so it sits
// in the supervisor's libuv job object (kill-on-close) and ends with it anyway.
//
//   node scripts/fork-sim/procs.js    every harness process still running, and the harness ports;
//                                     exit 1 when anything is left (the final check of a run)
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CHAIN_ID, OUT_DIR, forkPort, redactUrl, sleep } = require('./config');

const WIN = process.platform === 'win32';
const REPO = path.resolve(__dirname, '..', '..');
const FORK_JS = path.join(__dirname, 'fork.js');
const GUARD_JS = path.join(__dirname, 'elymmGuard.js');
const MONGO_DIR = path.join(OUT_DIR, 'mongo');
const ELYMM_API_PORT = 3299;
const DEFAULT_MONGO_PORT = 27018;
const KILL_TIMEOUT_MS = 15_000;
// A process's creation time against the record's start time: the record is written right after the
// spawn, so the slack only covers clock rounding (and ps's whole seconds off Windows).
const START_SLACK_MS = 2_000;
const NODE = /^node(\.exe)?$/i;

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Whether anything accepts TCP connections at 127.0.0.1:port.
function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (used) => { socket.destroy(); resolve(used); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(1500, () => done(false));
  });
}

// portInUse, asked again for up to waitMs while it says yes: a killed listener can take a moment.
async function portStillInUse(port, { waitMs = 3000 } = {}) {
  const until = Date.now() + waitMs;
  for (;;) {
    if (!(await portInUse(port))) return false;
    if (Date.now() >= until) return true;
    await sleep(250);
  }
}

// Command lines compared as text: quotes dropped, whitespace single, padded with a space on both
// sides; on Windows also lower case with \ for /.
function norm(text) {
  let s = ` ${String(text || '').replace(/"/g, ' ').replace(/\s+/g, ' ').trim()} `;
  if (WIN) s = s.toLowerCase().replace(/\//g, '\\');
  return s;
}
// A whole token (or several, space-separated) of the command line, such as "--port 8545" or a path.
const hasToken = (cmd, token) => norm(cmd).includes(norm(token));
// A word of the command line that ends with tail (a path given relative or absolute).
const hasWordEnding = (cmd, tail) => norm(cmd).trim().split(' ').some((w) => w.endsWith(norm(tail).trim()));

function powershell(script) {
  const exe = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return execFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Win32_Process rows for a WQL filter: { pid, name, commandLine, createdMs }.
function queryWindows(filter) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$rows = @(Get-CimInstance -ClassName Win32_Process -Filter "${filter}" | ForEach-Object {`,
    '  $created = $null',
    '  if ($_.CreationDate) { $created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }',
    '  [pscustomobject]@{ pid = [int]$_.ProcessId; name = [string]$_.Name; commandLine = [string]$_.CommandLine; createdMs = $created }',
    '})',
    'ConvertTo-Json -Compress -Depth 3 -InputObject $rows',
  ].join('\n');
  const text = powershell(script).trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

// ps's elapsed time, [[dd-]hh:]mm:ss, in seconds.
function etimeSeconds(s) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(s));
  if (!m) return null;
  return ((Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
}

function queryPosix(selector) {
  let text;
  try {
    text = execFileSync('ps', [...selector, '-o', 'pid=', '-o', 'etime=', '-o', 'args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    if (err.status === 1) return []; // no such pid
    throw err;
  }
  const now = Date.now();
  return text.split('\n').map((line) => /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line)).filter(Boolean).map((m) => {
    const secs = etimeSeconds(m[2]);
    return { pid: Number(m[1]), name: path.basename(m[3].split(/\s+/)[0]), commandLine: m[3], createdMs: secs === null ? null : now - secs * 1000 };
  });
}

// pid → { pid, name, commandLine, createdMs } for the live ones among pids. Throws when the system
// cannot be asked.
function describe(pids) {
  const list = [...new Set(pids.map(Number).filter((p) => Number.isInteger(p) && p > 0))];
  const out = new Map();
  if (!list.length) return out;
  const rows = WIN ? queryWindows(list.map((p) => `ProcessId=${p}`).join(' OR ')) : queryPosix(['-p', list.join(',')]);
  for (const row of rows) if (list.includes(Number(row.pid))) out.set(Number(row.pid), { ...row, pid: Number(row.pid) });
  return out;
}

// What the harness's processes look like (see the top of this file).
function expectSupervisor(mode = 'supervised') {
  return mode === 'foreground'
    ? { what: 'the fork (fork.js in the foreground)', name: NODE, endings: [path.join('fork-sim', 'fork.js')], none: ['--supervise', '--stop', '--status', '--detach'] }
    : { what: 'the fork supervisor (fork.js --supervise)', name: NODE, endings: [path.join('fork-sim', 'fork.js')], tokens: ['--supervise'] };
}
const expectAnvil = ({ port }) => ({ what: `anvil on port ${port}`, name: /^anvil(\.exe)?$/i, tokens: [`--chain-id ${CHAIN_ID}`, '--host 127.0.0.1', `--port ${port}`] });
const expectMongod = ({ port, dbpath = MONGO_DIR }) => ({ what: `mongod on port ${port}`, name: /^mongod/i, tokens: [`--dbpath ${dbpath}`, `--port ${port}`, '--bind_ip 127.0.0.1'] });
const expectElymm = (entry) => ({ what: `ELYMM's ${entry}.js`, name: NODE, tokens: [`--require ${GUARD_JS}`, path.join(REPO, `${entry}.js`)] });

// null when proc is the expected process started by startedAt; else { state, why }.
function mismatchOf(proc, expect, startedAt) {
  if (!expect.name.test(String(proc.name))) return { state: 'other', why: `it is ${proc.name}` };
  if (!proc.commandLine) return { state: 'unknown', why: 'its command line cannot be read' };
  for (const t of expect.tokens || []) if (!hasToken(proc.commandLine, t)) return { state: 'other', why: `its command line has no "${t}"` };
  for (const t of expect.endings || []) if (!hasWordEnding(proc.commandLine, t)) return { state: 'other', why: `its command line names no ${t}` };
  for (const t of expect.none || []) if (hasToken(proc.commandLine, t)) return { state: 'other', why: `its command line has "${t}"` };
  const t0 = Date.parse(startedAt);
  if (!Number.isFinite(t0)) return { state: 'unknown', why: 'the record has no start time to compare with' };
  if (!Number.isFinite(proc.createdMs)) return { state: 'unknown', why: 'its start time cannot be read' };
  if (proc.createdMs > t0 + START_SLACK_MS) return { state: 'other', why: `it started at ${new Date(proc.createdMs).toISOString()}, after the record's ${new Date(t0).toISOString()}` };
  return null;
}

// What pid is now: 'gone' (nothing runs under it), 'ours' (the recorded process), 'other' (another
// process has the number now) or 'unknown' (something runs under it that could not be checked).
function identify(pid, expect, startedAt) {
  if (!pidAlive(pid)) return { state: 'gone' };
  let proc;
  try {
    proc = describe([pid]).get(Number(pid));
  } catch (err) {
    return { state: 'unknown', why: `the process list could not be read (${err.message.split('\n')[0]})` };
  }
  if (!proc) return pidAlive(pid) ? { state: 'unknown', why: 'it is not in the process list' } : { state: 'gone' };
  const bad = mismatchOf(proc, expect, startedAt);
  return bad ? { ...bad, proc } : { state: 'ours', proc };
}

async function waitGone(pid, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!pidAlive(pid)) return true;
    await sleep(200);
  }
  return !pidAlive(pid);
}

// Ends this one process (no tree kill) and waits for it. → true once it is gone. The caller has made
// sure the pid is the process it means (a child it spawned itself, or identify() said 'ours').
async function killPid(pid, { timeoutMs = KILL_TIMEOUT_MS } = {}) {
  if (!pidAlive(pid)) return true;
  try {
    if (WIN) execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(pid, 'SIGTERM');
  } catch { /* gone already, or refused: looked at below */ }
  if (await waitGone(pid, timeoutMs)) return true;
  if (!WIN) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    return waitGone(pid, 5000);
  }
  return false;
}

// Stops a recorded process if it is still that process. → { role, pid, state, stopped, left }:
// left is true when it is ours and still running, or running and could not be checked.
async function stopRecorded({ role, pid, expect, startedAt, log = () => {} }) {
  if (Number(pid) === process.pid) return { role, pid, state: 'self', stopped: false, left: false };
  const who = identify(pid, expect, startedAt);
  if (who.state === 'gone') return { role, pid, state: 'gone', stopped: false, left: false };
  if (who.state === 'other') {
    log(`${role}: pid ${pid} is no longer ${expect.what} (${who.why}): left alone`);
    return { role, pid, state: 'other', stopped: false, left: false };
  }
  if (who.state === 'unknown') {
    log(`${role}: pid ${pid} is running but could not be checked (${who.why}): not stopped; stop it by hand if it is ${expect.what}`);
    return { role, pid, state: 'unknown', stopped: false, left: true };
  }
  const gone = await killPid(pid);
  log(gone ? `${role}: stopped (pid ${pid})` : `${role}: pid ${pid} is STILL RUNNING after the stop`);
  return { role, pid, state: 'ours', stopped: gone, left: !gone };
}

// What kind of harness process a process-list row is, or null.
function kindOf(row) {
  const cmd = row.commandLine || '';
  if (NODE.test(String(row.name))) {
    if (hasToken(cmd, GUARD_JS)) return 'elymm';
    if (hasWordEnding(cmd, path.join('fork-sim', 'fork.js')) && !hasToken(cmd, '--stop') && !hasToken(cmd, '--status')) return 'fork';
    if (norm(cmd).includes(norm(path.join('scripts', 'fork-sim')).trim())) return 'fork-sim script';
    return null;
  }
  if (/^anvil/i.test(String(row.name)) && hasToken(cmd, `--chain-id ${CHAIN_ID}`)) return 'anvil';
  if (/^mongod/i.test(String(row.name)) && hasToken(cmd, `--dbpath ${MONGO_DIR}`)) return 'mongod';
  return null;
}

// Every running process that looks like one the harness starts, whatever the records say: ELYMM with
// the guard preloaded, fork.js, any other fork-sim script, anvil on chain 99901, mongod on out/mongo.
// Leaves out this process and its parent.
function harnessProcesses() {
  const rows = WIN ? queryWindows("Name = 'node.exe' OR Name = 'anvil.exe' OR Name LIKE 'mongod%'") : queryPosix(['-A']);
  return rows
    .map((row) => ({ ...row, pid: Number(row.pid), kind: kindOf(row) }))
    .filter((row) => row.kind && row.pid !== process.pid && row.pid !== process.ppid);
}

// A command line for a log: URLs as scheme and host, at most 200 characters.
const shortCmd = (cmd) => String(cmd || '').replace(/https?:\/\/\S+/g, (u) => redactUrl(u)).slice(0, 200);

function mongoPortFromEnv() {
  const raw = String(process.env.MONGO_PORT || '').trim();
  return /^\d+$/.test(raw) ? Number(raw) : DEFAULT_MONGO_PORT;
}

// The final check: harness processes and ports. → the lines left over (none: all clear).
async function leftovers() {
  const left = harnessProcesses().map((p) => `${p.kind} pid ${p.pid}${Number.isFinite(p.createdMs) ? ` (started ${new Date(p.createdMs).toISOString()})` : ''}: ${shortCmd(p.commandLine)}`);
  const ports = [['the fork', forkPort()], ['mongod', mongoPortFromEnv()], ["ELYMM's API", ELYMM_API_PORT]];
  for (const [what, port] of ports) if (await portInUse(port)) left.push(`port ${port} (${what}) is in use`);
  return left;
}

async function main() {
  const left = await leftovers();
  if (!left.length) {
    console.log(`procs: nothing of the harness is running; ports ${forkPort()}, ${mongoPortFromEnv()} and ${ELYMM_API_PORT} are free`);
    return;
  }
  console.log('procs: still running or in use:');
  for (const line of left) console.log(`  ${line}`);
  console.log('procs: stop them with elymm.js --stop, mongo.js --stop and fork.js --stop (in that order); anything else by hand');
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}

module.exports = {
  pidAlive, portInUse, portStillInUse, describe, identify, killPid, stopRecorded, harnessProcesses, leftovers, shortCmd,
  expectSupervisor, expectAnvil, expectMongod, expectElymm, mismatchOf, etimeSeconds, hasToken, hasWordEnding,
  GUARD_JS, FORK_JS, MONGO_DIR, ELYMM_API_PORT, START_SLACK_MS,
};
