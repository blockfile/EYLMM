'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLearner, LEASE_MS, LOCK_ID } = require('../learner');
const { LeaseLostError } = require('../src/learn/cycle');
const { acquireLock } = require('../src/db/lock');
const { getState, patchState } = require('../src/db/state');
const { insertCommand, pendingCommands } = require('../src/db/commands');
const { insertCycle, patchCycle, getCycle, CYCLE_STEPS } = require('../src/db/learning');
const { ensureBaseline, insertCandidate, setVersionStatus } = require('../src/strategy/versions');
const { baselineParams, withParam, diffParams } = require('../src/strategy/params');
const { startMongo } = require('./helpers/mongo');
const { testConfig } = require('./helpers/montra');
const { fakeClock } = require('./helpers/clock');
const { quietLog } = require('./helpers/liveWorld');
const { poolInfoFixture } = require('./helpers/poolFixture');
const { fakeCollect, fakeMarkets } = require('./helpers/learnFakes');

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const NOW_SEC = NOW_MS / 1000;
const HOUR_MS = 3_600_000;

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => {
  for (const c of ['learning_cycles', 'counters', 'strategies', 'commands', 'events', 'state', 'locks']) await db.collection(c).deleteMany({});
});

// A learner on the cycle fakes (no version ever beats the baseline: score 1 everywhere). Its
// sleep moves the fake clock; the loop's sleep after a pass (anything longer than the 5 s lock
// poll) stops it, so start() runs exactly one pass.
function learnerFor({ env = {}, collectOpts = {}, onLoad = null, owner = 'learner-test' } = {}) {
  const t = { sleeps: [] };
  t.config = testConfig(env);
  t.clock = fakeClock(NOW_MS);
  t.log = quietLog();
  t.collect = fakeCollect({ nowSec: NOW_SEC, ...collectOpts });
  t.markets = fakeMarkets({ nowSec: NOW_SEC, score: () => 1, onLoad });
  t.learner = createLearner({
    config: t.config, db, rpc: null, researcher: null, now: t.clock.now, log: t.log, owner,
    sleep: async (ms) => {
      t.sleeps.push(ms);
      t.clock.advance(ms);
      if (ms > 5000) t.learner.stop();
    },
    cycleOptions: { poolInfo: poolInfoFixture(), collect: t.collect.collect, loadMarkets: t.markets.loadMarkets },
  });
  return t;
}

const holdLock = (t) => acquireLock(db, t.learner.owner, LEASE_MS, { nowMs: t.clock.now(), id: LOCK_ID });

test('start() waits out a crashed learner\'s lease (plus 5 s) on the learner lock, runs a pass, and releases it on stop; the agent\'s lock is not touched', async () => {
  const t = learnerFor();
  await getState(db, t.config);
  const t0 = t.clock.now();
  await acquireLock(db, 'agent-1', 60_000, { nowMs: t0 + 10 * 60_000 }); // a live agent, renewed far ahead
  await acquireLock(db, 'crashed-learner', 60_000, { nowMs: t0 - 50_000, id: 'learner' }); // its lease ends 10 s from now
  await t.learner.start();
  assert.equal(LOCK_ID, 'learner');
  assert.deepEqual(t.sleeps.filter((ms) => ms <= 5000), [5000, 5000, 5000], 'it polled every 5 s until 5 s after the lease ended');
  assert.ok(t.log.lines.some((l) => /took the learner lock after waiting for crashed-learner/.test(l.message)));
  assert.equal(t.collect.calls.length, 1, 'one pass, which started the first cycle');
  assert.equal((await getCycle(db, 'c1')).status, 'finished');
  assert.ok(await db.collection('strategies').findOne({ _id: 'v1.0' }), 'start() made sure the baseline exists');
  assert.equal(await db.collection('locks').findOne({ _id: 'learner' }), null, 'released on stop');
  assert.equal((await db.collection('locks').findOne({ _id: 'agent' })).owner, 'agent-1');
});

test('a pass takes an operator learning_run at once and marks it applied with its cycle, renewing the lease between long steps; the schedule starts the next cycle LEARN_EVERY_HOURS later', async () => {
  const leaseLeft = [];
  const t = learnerFor({
    collectOpts: { onCall: () => t.clock.advance(50_000) },
    onLoad: async () => {
      t.clock.advance(50_000);
      leaseLeft.push((await db.collection('locks').findOne({ _id: 'learner' })).expiresAt.getTime() - t.clock.now());
    },
  });
  await getState(db, t.config);
  await ensureBaseline(db, t.config);
  const prior = await insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(NOW_MS - HOUR_MS) });
  await patchCycle(db, prior._id, { status: 'finished', finishedAt: new Date(NOW_MS - HOUR_MS / 2), outcome: 'no_winner' });
  const run = await insertCommand(db, { type: 'learning_run', body: {}, by: 'ab12cd34' });
  await holdLock(t);

  await t.learner.pass();
  const c2 = await getCycle(db, 'c2');
  assert.equal(c2.trigger, 'operator');
  assert.equal(c2.status, 'finished');
  const done = await db.collection('commands').findOne({ id: run.id });
  assert.equal(done.status, 'applied');
  assert.deepEqual(done.result, { cycleId: 'c2' });
  assert.ok(leaseLeft[0] > 0, `100 s into the pass the lease still had ${leaseLeft[0]} ms: renewed between steps`);

  t.clock.advance(60_000);
  await t.learner.pass();
  assert.equal(await db.collection('learning_cycles').countDocuments(), 2, 'neither due nor asked for: no cycle');

  t.clock.advance(24 * HOUR_MS);
  await t.learner.pass();
  assert.equal((await getCycle(db, 'c3')).trigger, 'schedule');
});

test('a failed cycle is tried again after an hour; a finished or abandoned one waits LEARN_EVERY_HOURS', async () => {
  for (const [status, retryAfterMs] of [['failed', HOUR_MS], ['finished', 24 * HOUR_MS], ['abandoned', 24 * HOUR_MS]]) {
    for (const c of ['learning_cycles', 'counters', 'events', 'strategies', 'locks']) await db.collection(c).deleteMany({});
    const t = learnerFor();
    await getState(db, t.config);
    await ensureBaseline(db, t.config);
    const last = await insertCycle(db, { trigger: 'schedule', baselineId: 'v1.0', startedAt: new Date(NOW_MS - 10 * 60_000) });
    await patchCycle(db, last._id, { status, finishedAt: new Date(NOW_MS - 5 * 60_000), outcome: status });
    await holdLock(t);
    t.clock.advance(retryAfterMs - 10 * 60_000 - 1000); // just under the interval since it started
    await t.learner.pass();
    assert.equal(await db.collection('learning_cycles').countDocuments(), 1, `${status}: not yet`);
    t.clock.advance(1000);
    await t.learner.pass();
    assert.equal(await db.collection('learning_cycles').countDocuments(), 2, `${status}: the next cycle`);
    assert.equal((await getCycle(db, 'c2')).trigger, 'schedule');
  }
});

test('each pass checks the trials: a proposed version with both auto keys on is queued for activation', async () => {
  const t = learnerFor({ env: { LEARN_AUTO_ALLOWED: 'true' } });
  await getState(db, t.config);
  await ensureBaseline(db, t.config);
  const base = baselineParams(t.config);
  const params = withParam(base, 'edgeBps', 60);
  const v = await insertCandidate(db, { config: t.config, params, parentId: 'v1.0', cycleId: 'c0', changes: diffParams(base, params) });
  await setVersionStatus(db, v._id, 'proposed');
  await patchState(db, { 'switches.learning': true });
  await holdLock(t);
  await t.learner.pass();
  const queued = await pendingCommands(db, { types: ['strategy_activate'] });
  assert.deepEqual(queued.map((c) => [c.body, c.by]), [[{ versionId: v._id }, 'learner']]);
  assert.ok(t.log.lines.some((l) => l.message === `queued strategy_activate {"versionId":"${v._id}"}`));
});

// Final-review item 4: "the learner checks every minute" holds while a cycle runs for hours too.
test('a long cycle checks the trials from its heartbeat: a proposal that comes due mid-cycle is queued before the cycle ends', async () => {
  let v = null;
  const queuedAtLoad = [];
  const t = learnerFor({
    env: { LEARN_AUTO_ALLOWED: 'true' },
    collectOpts: {
      // The pass has checked the trials already; then, during the collect step, a version is proposed.
      onCall: async () => {
        const base = baselineParams(t.config);
        const params = withParam(base, 'edgeBps', 60);
        v = await insertCandidate(db, { config: t.config, params, parentId: 'v1.0', cycleId: 'c0', changes: diffParams(base, params) });
        await setVersionStatus(db, v._id, 'proposed');
        t.clock.advance(61_000);
      },
    },
    onLoad: async () => { queuedAtLoad.push(...(await pendingCommands(db, { types: ['strategy_activate'] }))); },
  });
  await getState(db, t.config);
  await ensureBaseline(db, t.config);
  await patchState(db, { 'switches.learning': true });
  await holdLock(t);
  await t.learner.pass();
  assert.deepEqual(queuedAtLoad.map((c) => [c.body, c.by]), [[{ versionId: v._id }, 'learner']], 'queued by the heartbeat before the search step');
  assert.equal((await getCycle(db, 'c1')).status, 'finished');
  assert.equal((await pendingCommands(db, { types: ['strategy_activate'] })).length, 1, 'once');
});

test('inside a cycle the heartbeat checks the trials at most once a minute, and a failed check never fails the cycle', async () => {
  const checks = [];
  const t = learnerFor({
    collectOpts: {
      // A collect step of 5 minutes whose reads each beat the heartbeat, 10 s apart.
      onCall: async (args) => {
        for (let k = 0; k < 30; k += 1) {
          t.clock.advance(10_000);
          await args.heartbeat();
        }
      },
    },
  });
  t.learner = createLearner({
    config: t.config, db, rpc: null, researcher: null, now: t.clock.now, log: t.log, owner: 'learner-test',
    sleep: async () => {},
    trialCheck: async ({ nowMs }) => {
      checks.push(nowMs);
      if (checks.length === 2) throw new Error('a database blip');
      return [];
    },
    cycleOptions: { poolInfo: poolInfoFixture(), collect: t.collect.collect, loadMarkets: t.markets.loadMarkets },
  });
  await getState(db, t.config);
  await ensureBaseline(db, t.config);
  await holdLock(t);
  await t.learner.pass();
  assert.deepEqual(checks.map((ms) => ms - NOW_MS), [0, 60_000, 120_000, 180_000, 240_000, 300_000], 'the pass\'s own, then one a minute');
  assert.equal((await getCycle(db, 'c1')).status, 'finished', 'the failed check was logged, and the cycle went on');
  assert.ok(t.log.lines.some((l) => l.level === 'error' && l.message === 'checking the trials failed: a database blip'));
});

test('a stop during a cycle finishes the current step and releases the lock; the next learner resumes the cycle at the next step', async () => {
  const t = learnerFor({ collectOpts: { onCall: () => { t.learner.stop(); } } });
  await getState(db, t.config);
  await t.learner.start();
  const c1 = await getCycle(db, 'c1');
  assert.equal(c1.status, 'running');
  assert.deepEqual(Object.keys(c1.steps), ['collect']);
  assert.equal(await db.collection('locks').findOne({ _id: 'learner' }), null);

  const next = learnerFor({ owner: 'learner-next' });
  await next.learner.start();
  const done = await getCycle(db, 'c1');
  assert.equal(done.status, 'finished');
  assert.deepEqual(Object.keys(done.steps), [...CYCLE_STEPS]);
  assert.equal(next.collect.calls.length, 0, 'the collect step was not run again');
  assert.equal(await db.collection('learning_cycles').countDocuments(), 1);
});

test('a lost lease stops the learner: the pass throws before it takes a request or starts a cycle', async () => {
  const t = learnerFor();
  await getState(db, t.config);
  await ensureBaseline(db, t.config);
  await holdLock(t);
  await db.collection('locks').updateOne({ _id: 'learner' }, { $set: { owner: 'someone-else' } });
  await insertCommand(db, { type: 'learning_run', body: {}, by: 'ab12cd34' });
  await assert.rejects(t.learner.pass(), LeaseLostError);
  await assert.rejects(t.learner.pass(), LeaseLostError, 'and every later pass refuses');
  assert.equal(await db.collection('learning_cycles').countDocuments(), 0);
  assert.equal((await pendingCommands(db, { types: ['learning_run'] })).length, 1, 'the request waits for a learner that holds the lock');
  assert.equal(t.collect.calls.length, 0);
});

test('a lease lost in the middle of a cycle stops the learner at its next heartbeat, and the cycle stays to be resumed', async () => {
  const t = learnerFor({
    collectOpts: {
      onCall: async () => {
        t.clock.advance(30_000);
        await db.collection('locks').updateOne({ _id: 'learner' }, { $set: { owner: 'someone-else' } });
      },
    },
  });
  await getState(db, t.config);
  await assert.rejects(t.learner.start(), LeaseLostError);
  const c1 = await getCycle(db, 'c1');
  assert.equal(c1.status, 'running');
  assert.deepEqual(Object.keys(c1.steps), [], 'the step that was running is not recorded (its result is fenced by the heartbeat after it); nothing after it ran');
  assert.equal((await db.collection('locks').findOne({ _id: 'learner' })).owner, 'someone-else', 'the new holder\'s lock is left alone');
});

test('a database used for another token is refused at start, and the lock is let go', async () => {
  const t = learnerFor();
  await getState(db, t.config);
  await patchState(db, { info: { version: '0.1.0', tradingAddress: null, pool: { token: '0x1111111111111111111111111111111111111111', poolId: '0x01' } } });
  await assert.rejects(t.learner.start(), /TOKEN .*MONGODB_DB/);
  assert.equal(await db.collection('locks').findOne({ _id: 'learner' }), null);
  assert.equal(t.collect.calls.length, 0);
  assert.equal(await db.collection('learning_cycles').countDocuments(), 0);
});

// Final review item 8: the learner holds no key and never sends, so it loads no wallet, no sender,
// no funding and no agent command or tick code. From src/agent/, src/exec/ and src/send/ it loads
// exactly these, each pure (no send, no write): the agent's check context (its paper balances and
// loss effects, which the replay runs as the agent does), the paper accounting and paper fills, and
// the guard that refuses every send on its RPC. Anything else showing up there fails this test.
const LEARNER_MAY_LOAD = ['src/agent/checkContext.js', 'src/exec/paper.js', 'src/exec/portfolio.js', 'src/send/dryrun.js'];

test('the learner and every learn module load no wallet, sender, funding, or agent command or tick code', () => {
  const root = path.join(__dirname, '..');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.name.endsWith('.js') && !e.name.endsWith('.test.js') ? [p] : [];
  });
  const modules = ['./learner.js', ...walk(path.join(root, 'src', 'learn')).map((p) => `./${path.relative(root, p).split(path.sep).join('/')}`)];
  const script = `for (const m of ${JSON.stringify(modules)}) require(m); console.log(JSON.stringify(Object.keys(require.cache)))`;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const loaded = JSON.parse(r.stdout).map((p) => path.relative(root, p).split(path.sep).join('/'));
  assert.ok(loaded.includes('src/learn/cycle.js') && loaded.includes('src/learn/trials.js'), 'the learn modules were loaded');
  const outside = loaded.filter((p) => /^src\/(agent|exec|send|funding)\/|^src\/wallets\.js$/.test(p)).sort();
  assert.deepEqual(outside, LEARNER_MAY_LOAD);
});

// M8 (final review): the shared .env puts the wallet keys in the learner's environment too. The
// learner drops them before it loads its config, so its process holds no key material.
test('M8: the learner\'s config has no keys, and the key variables are gone from its environment', () => {
  const { learnerConfig } = require('../learner');
  const { TEST_ENV } = require('./helpers/montra');
  const env = {
    ...TEST_ENV, TRADING_PRIVATE_KEY: `0x${'11'.repeat(32)}`, FEE_PRIVATE_KEY: `0x${'22'.repeat(32)}`,
    TRADING_KEYSTORE: './trading.json', FEE_KEYSTORE: './fee.json', KEYSTORE_PASSPHRASE: 'hunter2 ',
  };
  const config = learnerConfig(env);
  assert.deepEqual({ ...config.keys }, { tradingKeystore: null, tradingPrivateKey: null, feeKeystore: null, feePrivateKey: null, keystorePassphrase: null });
  for (const k of ['TRADING_PRIVATE_KEY', 'FEE_PRIVATE_KEY', 'TRADING_KEYSTORE', 'FEE_KEYSTORE', 'KEYSTORE_PASSPHRASE']) assert.equal(env[k], undefined, k);
  assert.ok(config.token && config.learn, 'the rest of the config loads');
});

// Candle mode: the learner idles until it is stopped. Idle must mean running: a process that
// exits is restarted by pm2 every few seconds (found on the server, 2026-12-06).
test('idleUntilStopped keeps the process running until a signal, then resolves', async () => {
  const { spawn } = require('child_process');
  const { EventEmitter } = require('events');
  const root = path.join(__dirname, '..');
  const child = spawn(process.execPath, ['-e', "require('./learner').idleUntilStopped().then(() => process.exit(0))"], { cwd: root, stdio: 'ignore' });
  const exited = new Promise((r) => child.once('exit', r));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(child.exitCode, null, 'still running after 1.5 s');
  child.kill();
  await exited;

  const proc = new EventEmitter();
  let done = false;
  const idle = require('../learner').idleUntilStopped(proc).then(() => { done = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false);
  proc.emit('SIGTERM');
  await idle;
  assert.equal(done, true);
  assert.equal(proc.listenerCount('SIGINT') + proc.listenerCount('SIGTERM'), 0, 'its listeners are removed');
});
