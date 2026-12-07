'use strict';
// A throwaway local mongod for ELYMM against the fork (README.md, "Running ELYMM against the fork").
// ELYMM keeps all its state in MongoDB; against the fork it must use a database of its own, never
// the deployment's. This runs the mongod binary that mongodb-memory-server already keeps in its
// cache (~/.cache/mongodb-binaries, the 7.0.24 that test/helpers/mongo.js pins; MONGOD_BIN
// overrides), on 127.0.0.1:27018 (MONGO_PORT), with its data in out/mongo/. Nothing is downloaded.
//
//   node scripts/fork-sim/mongo.js --detach [--fresh]   start it in the background; --fresh empties
//                                                       out/mongo/ first (a new ELYMM history)
//   node scripts/fork-sim/mongo.js --status             say whether it answers
//   node scripts/fork-sim/mongo.js --stop               shut it down (run it after a failure too)
//
// --stop acts on the mongod out/mongo.json names only while it is still that process (procs.js:
// mongod --dbpath out/mongo --port N, started no later than the record): mongodb-memory-server runs
// the very same binary for ELYMM's tests, so the image name says nothing. The shutdown command goes
// only to a server that reports that pid and that data directory. Then the record keeps no pid (and
// says stoppedAt), and --stop exits 1 if the mongod or the port is left.
//
// A standalone mongod is enough: ELYMM uses no transactions or change streams.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseArgs } = require('node:util');
const { OUT_DIR, FILES, outPath, readRecord, writeJson, sleep } = require('./config');
const { tail } = require('./fork');
const {
  pidAlive, portInUse, portStillInUse, killPid, identify, stopRecorded, expectMongod,
} = require('./procs');

const DEFAULT_MONGO_PORT = 27018;
const PINNED_BINARY = process.platform === 'win32' ? 'mongod-x64-win32-7.0.24.exe' : null;
const INFO_FILE = FILES.mongo;
const DATA_DIR = path.join(OUT_DIR, 'mongo');
const READY_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 20_000;
const nowIso = () => new Date().toISOString();

function mongoPort(env = process.env) {
  const raw = env.MONGO_PORT === undefined ? '' : String(env.MONGO_PORT).trim();
  if (raw === '') return DEFAULT_MONGO_PORT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1024 || Number(raw) > 65535) throw new Error(`MONGO_PORT: not a port number from 1024 to 65535: "${raw}"`);
  return Number(raw);
}

const mongoUriFor = (port = mongoPort()) => `mongodb://127.0.0.1:${port}`;

// The mongod binary: MONGOD_BIN, else the pinned one in mongodb-memory-server's cache, else any
// mongod there.
function mongodBin(env = process.env) {
  if (env.MONGOD_BIN && String(env.MONGOD_BIN).trim()) return String(env.MONGOD_BIN).trim();
  const dir = path.join(os.homedir(), '.cache', 'mongodb-binaries');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^mongod/i.test(n)) : [];
  const pick = names.includes(PINNED_BINARY) ? PINNED_BINARY : names.sort().pop();
  if (!pick) throw new Error(`no mongod in ${dir}: set MONGOD_BIN, or run ELYMM's npm test once (mongodb-memory-server fetches it)`);
  return path.join(dir, pick);
}

// The URI the sim env should use: the running mongod's (out/mongo.json), else the default port's.
function mongoUriDefault() {
  const info = readRecord(INFO_FILE);
  return info && info.uri && info.ready && !info.stoppedAt ? info.uri : mongoUriFor();
}

async function ping(uri, { timeoutMs = 2000 } = {}) {
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: timeoutMs, connectTimeoutMS: timeoutMs, directConnection: true });
  try {
    await client.connect();
    const admin = client.db('admin');
    await admin.command({ ping: 1 });
    const info = await admin.command({ buildInfo: 1 });
    return { version: info.version };
  } finally {
    await client.close().catch(() => {});
  }
}

// Start mongod in the background; returns once it answers a ping. A failed start leaves nothing running.
async function startMongo({ fresh = false, log = (l) => console.log(l) } = {}) {
  const port = mongoPort();
  const uri = mongoUriFor(port);
  if (await portInUse(port)) throw new Error(`port ${port} is already in use: a mongod from an earlier run? Stop it with "node scripts/fork-sim/mongo.js --stop", or set MONGO_PORT.`);
  // The record is only overwritten when the mongod it names is not running as recorded (one that runs
  // but cannot be checked keeps it too).
  const prior = readRecord(INFO_FILE);
  const priorWho = prior && prior.pid && !prior.stoppedAt ? identify(prior.pid, expectMongod({ port: prior.port, dbpath: prior.dbpath || DATA_DIR }), prior.startedAt) : null;
  if (priorWho && (priorWho.state === 'ours' || priorWho.state === 'unknown')) {
    throw new Error(`out/mongo.json names a mongod that may still be running (pid ${prior.pid}${priorWho.state === 'unknown' ? `: running, could not be checked (${priorWho.why})` : ''}): stop it first with "node scripts/fork-sim/mongo.js --stop"`);
  }
  const bin = mongodBin();
  if (!fs.existsSync(bin)) throw new Error(`mongod not found at ${bin}`);
  if (fresh && fs.existsSync(DATA_DIR)) {
    if (path.dirname(DATA_DIR) !== OUT_DIR) throw new Error('refusing to empty a data directory outside out/');
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    log('mongo: emptied out/mongo/ (--fresh)');
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const logFile = outPath('mongod.log');
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(bin, ['--dbpath', DATA_DIR, '--port', String(port), '--bind_ip', '127.0.0.1'], {
    detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
  });
  fs.closeSync(fd);
  // mongod is this process's own child: until its exit is seen here, its pid is still it.
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.once('error', () => { /* seen below: no pid, or not alive */ });
  if (!child.pid) throw new Error(`mongod did not start (${bin})`);
  child.unref();
  // Recorded at once, so a --stop from now on finds it.
  const info = { pid: child.pid, port, uri, dbpath: DATA_DIR, bin: path.basename(bin), logFile, startedAt: nowIso(), ready: false };
  writeJson(INFO_FILE, info);
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < READY_TIMEOUT_MS) {
    if (exited || !pidAlive(child.pid)) {
      writeJson(INFO_FILE, { ...info, pid: null, ready: false, stoppedAt: nowIso() });
      throw new Error(`mongod exited during start. Its log:\n${tail(logFile)}`);
    }
    try {
      const { version } = await ping(uri);
      writeJson(INFO_FILE, { ...info, version, ready: true });
      log(`mongo: mongod ${version} ready at ${uri} (pid ${child.pid}, data in out/mongo/); stop it with "node scripts/fork-sim/mongo.js --stop"`);
      return { ...info, version, ready: true };
    } catch (err) {
      lastErr = err;
      await sleep(500);
    }
  }
  // A mongod that exited during the last ping is not looked for again: its pid may be another's now.
  const gone = exited || (await killPid(child.pid));
  writeJson(INFO_FILE, gone ? { ...info, pid: null, ready: false, stoppedAt: nowIso() } : { ...info, ready: false, stopFailedAt: nowIso() });
  throw new Error(`mongod did not answer at ${uri} within ${READY_TIMEOUT_MS / 1000}s (${lastErr && lastErr.message})${gone ? '' : `; it is STILL RUNNING (pid ${child.pid})`}. Its log:\n${tail(logFile)}`);
}

// The clean way down: a shutdown command, sent only to the server that says it is `pid` with its data
// in `dbpath` (serverStatus.pid, getCmdLineOpts). → whether the command was sent.
async function shutdownIfOurs({ uri, pid, dbpath }, log) {
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000, connectTimeoutMS: 2000, directConnection: true });
  try {
    await client.connect();
    const admin = client.db('admin');
    const status = await admin.command({ serverStatus: 1 });
    const opts = await admin.command({ getCmdLineOpts: 1 });
    const dir = opts && opts.parsed && opts.parsed.storage ? String(opts.parsed.storage.dbPath || '') : '';
    const sameDir = path.resolve(dir).toLowerCase() === path.resolve(dbpath).toLowerCase();
    if (Number(status.pid) !== Number(pid) || !sameDir) {
      log(`mongo: the server at ${uri} is pid ${status.pid} with data in ${dir || '(unknown)'}, not the recorded mongod: no shutdown command sent`);
      return false;
    }
    await admin.command({ shutdown: 1, force: true }).catch(() => { /* the server closes the connection */ });
    return true;
  } catch {
    return false; // not answering: the recorded process is killed instead
  } finally {
    await client.close().catch(() => {});
  }
}

// Shuts the mongod named in out/mongo.json down, only while it is still that process: a clean
// shutdown command, else a kill of that one process. Then the record keeps no pid (and says
// stoppedAt), unless it is left; a record that says stoppedAt is never acted on again. Sets
// process.exitCode = 1, and resolves to false, when the mongod or the port is left.
async function stopMongo({ log = (l) => console.log(l) } = {}) {
  const info = readRecord(INFO_FILE);
  const port = info && Number(info.port) ? Number(info.port) : mongoPort();
  const left = [];
  if (!info) {
    log('mongo: no out/mongo.json: nothing to stop');
  } else if (info.stoppedAt || !info.pid) {
    log(`mongo: ${info.stoppedAt ? `the recorded mongod was stopped at ${info.stoppedAt}` : 'out/mongo.json names no process'}: nothing to stop`);
  } else {
    const dbpath = info.dbpath || DATA_DIR;
    const expect = expectMongod({ port, dbpath });
    const who = identify(info.pid, expect, info.startedAt);
    if (who.state === 'ours') {
      if (await shutdownIfOurs({ uri: info.uri, pid: info.pid, dbpath }, log)) {
        const until = Date.now() + STOP_TIMEOUT_MS;
        while (pidAlive(info.pid) && Date.now() < until) await sleep(250);
      }
    }
    // Whatever is left of it (or a pid that is not ours any more, which stopRecorded leaves alone).
    const r = await stopRecorded({ role: 'mongo: mongod', pid: info.pid, expect, startedAt: info.startedAt, log });
    if (who.state === 'ours' && r.state === 'gone') log(`mongo: mongod: stopped by a shutdown command (pid ${info.pid})`);
    if (r.left) left.push(`mongod (pid ${info.pid})`);
    writeJson(INFO_FILE, r.left
      ? { ...info, ready: false, stopFailedAt: nowIso() }
      : { ...info, pid: null, ready: false, stoppedAt: nowIso() });
  }
  if (await portStillInUse(port)) left.push(`something answers on port ${port}${info && info.pid && !info.stoppedAt ? '' : ' (no process this record names)'}`);
  if (left.length) {
    log(`mongo: NOT everything is stopped: ${left.join('; ')}`);
    process.exitCode = 1;
    return false;
  }
  log(`mongo: stopped; no recorded mongod is running and port ${port} is free`);
  return true;
}

async function main() {
  const { values } = parseArgs({
    options: {
      detach: { type: 'boolean', default: false },
      fresh: { type: 'boolean', default: false },
      stop: { type: 'boolean', default: false },
      status: { type: 'boolean', default: false },
    },
  });
  if (values.stop) { await stopMongo(); return; }
  if (values.status) {
    const uri = mongoUriDefault();
    try {
      const { version } = await ping(uri);
      console.log(`mongo: ${uri} answers: mongod ${version}`);
    } catch (err) {
      console.log(`mongo: ${uri} does not answer (${err.message})`);
      process.exitCode = 1;
    }
    return;
  }
  if (values.detach) { await startMongo({ fresh: values.fresh }); return; }
  console.log('mongo: give --detach [--fresh], --status or --stop');
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { startMongo, stopMongo, mongoUriDefault, mongoUriFor, mongoPort, mongodBin, ping, DEFAULT_MONGO_PORT };
