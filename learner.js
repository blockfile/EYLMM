'use strict';
// ELYMM's learner (stage 2 spec 1, 10): no keys (their variables are dropped at start), no wallet,
// no send context, a read-only RPC.
// config → db → the `learner` lock → a pass every 60 s: renew the lease → take the operator's
// learning_run requests → check due trials → resume or start a learning cycle. Inside a long cycle
// its heartbeat renews the lease and checks the trials once a minute. It writes its own
// collections and asks the agent for every other change through `commands`; it never writes `state`.
const os = require('os');
const crypto = require('crypto');
const { acquireLock, renewLock, releaseLock } = require('./src/db/lock');
const { pendingCommands, finishCommand } = require('./src/db/commands');
const { ensureBaseline } = require('./src/strategy/versions');
const { stateForLearner, latestCycle } = require('./src/db/learning');
const { createCycleRunner, LeaseLostError } = require('./src/learn/cycle');
const { checkTrials } = require('./src/learn/trials');

const LOCK_ID = 'learner';
const LEASE_MS = 60_000; // spec 1: the agent lock's mechanics, a 60 s lease
const LOOP_MS = 60_000; // a pass every minute; the lease is renewed at its start
const RENEW_MS = 20_000; // inside a long cycle, the heartbeat renews at most this often
const TRIALS_MS = 60_000; // and checks the due trials at most this often (final review item 4)
const LOCK_POLL_MS = 5000; // start(): how often a held lock is looked at again
const LOCK_GRACE_MS = 5000; // start(): a lease is taken over only this long after it ended
const HOUR_MS = 3_600_000;
const RETRY_FAILED_MS = HOUR_MS; // a cycle failed (an RPC outage, say) is tried again this soon, not a whole interval later
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultOwner = () => `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;

// The learner process. pass() is one pass of the loop; start() takes the lock (waiting out a
// crashed learner's lease) and runs passes until stop() or a lost lease. cycleOptions go to
// createCycleRunner (tests pass fakes for the collect step and the replay markets); trialCheck is
// checkTrials unless a test passes its own.
function createLearner({
  config, db, rpc, researcher = null, now = Date.now, sleep = defaultSleep, log, owner = defaultOwner(), cycleOptions = {}, trialCheck = checkTrials,
}) {
  let stopping = false;
  let lockLost = false;
  let loop = null;
  let wake = null;
  let lastRenew = -Infinity;
  let lastTrials = -Infinity;
  let trialsRunning = null;

  async function renew() {
    if (await renewLock(db, owner, LEASE_MS, { nowMs: now(), id: LOCK_ID })) {
      lastRenew = now();
      return;
    }
    lockLost = true;
    stopping = true;
    throw new LeaseLostError(owner);
  }
  // The due trials and probations (spec 4.3, 8.4): checked at the start of every pass, and from a
  // running cycle's heartbeat at most every TRIALS_MS, so one comes due and is judged within about
  // a minute even while a cycle runs for hours (final review item 4). A failed check is logged and
  // never thrown: it must not fail the step whose heartbeat ran it. One check at a time (a Claude
  // call's timer beats the heartbeat beside the cycle's own); a second caller waits for it.
  function checkDueTrials() {
    if (trialsRunning) return trialsRunning;
    lastTrials = now();
    trialsRunning = (async () => {
      try {
        for (const a of await trialCheck({ db, config, nowMs: now(), log })) log.info(`queued ${a.type} ${JSON.stringify(a.body)}`);
      } catch (err) {
        log.error(`checking the trials failed: ${err.message}`);
      } finally {
        trialsRunning = null;
      }
    })();
    return trialsRunning;
  }

  // Between the steps of a cycle, its replays and its chain reads: a long step never outlives the
  // lease, and never holds up a trial that comes due.
  async function heartbeat() {
    if (lockLost) throw new LeaseLostError(owner);
    if (now() - lastRenew >= RENEW_MS) await renew();
    if (now() - lastTrials >= TRIALS_MS) await checkDueTrials();
  }

  const runner = createCycleRunner({ db, rpc, config, researcher, now, log, heartbeat, shouldStop: () => stopping, ...cycleOptions });

  // A cycle is due LEARN_EVERY_HOURS after the last one started, or an hour after it when that one
  // failed (never later than the interval).
  async function cycleDue() {
    const last = await latestCycle(db);
    if (!last) return true;
    const everyMs = config.learn.everyHours * HOUR_MS;
    const waitMs = last.status === 'failed' ? Math.min(RETRY_FAILED_MS, everyMs) : everyMs;
    return now() - new Date(last.startedAt).getTime() >= waitMs;
  }

  async function pass() {
    if (lockLost) throw new LeaseLostError(owner);
    await renew();
    const requests = await pendingCommands(db, { types: ['learning_run'] });
    await checkDueTrials();
    if (stopping) return;
    const resumed = await runner.resume();
    if (stopping || (resumed && resumed.status === 'running')) return;
    if (!requests.length && !(await cycleDue())) return;
    await runner.runCycle({
      trigger: requests.length ? 'operator' : 'schedule',
      onStart: async (cycle) => {
        for (const r of requests) await finishCommand(db, r.id, { status: 'applied', result: { cycleId: cycle._id } });
      },
    });
  }

  async function run() {
    try {
      while (!stopping) {
        const started = now();
        try {
          await pass();
        } catch (err) {
          if (err instanceof LeaseLostError) throw err;
          log.error(`learner pass failed: ${err.message}`);
        }
        if (stopping) break;
        await Promise.race([sleep(Math.max(0, LOOP_MS - (now() - started))), new Promise((r) => { wake = r; })]);
      }
    } finally {
      if (!lockLost) await releaseLock(db, owner, { id: LOCK_ID }).catch(() => {});
    }
  }

  // As the agent's start (final review item 5): after a hard crash the dead learner's lease is
  // still stored; wait for it to end plus LOCK_GRACE_MS, looking again every LOCK_POLL_MS, and
  // give up after two leases. → true once the lock is ours; false when stop() came while waiting.
  async function takeLock() {
    const giveUpAt = now() + 2 * LEASE_MS;
    let waitingFor = null;
    for (;;) {
      if (stopping) {
        if (waitingFor) log.info('stopped while waiting for the learner lock');
        return false;
      }
      const held = await db.collection('locks').findOne({ _id: LOCK_ID });
      const readyAt = held && held.expiresAt ? new Date(held.expiresAt).getTime() + LOCK_GRACE_MS : -Infinity;
      if (!held || held.owner === owner || now() >= readyAt) {
        if (await acquireLock(db, owner, LEASE_MS, { nowMs: now(), id: LOCK_ID })) {
          lastRenew = now();
          if (waitingFor) log.info(`took the learner lock after waiting for ${waitingFor}`);
          return true;
        }
      }
      const holder = held ? `${held.owner}, lease to ${held.expiresAt ? new Date(held.expiresAt).toISOString() : 'unknown'}` : 'unknown';
      if (now() >= giveUpAt) throw new Error(`another ELYMM learner holds the lock (${holder}) and kept it for 2 leases (${(2 * LEASE_MS) / 1000} s): stop it first`);
      if (!waitingFor) {
        waitingFor = held ? held.owner : 'the lock';
        log.info(`waiting for the learner lock (${holder}): taken once that lease is over by ${LOCK_GRACE_MS / 1000} s, for at most ${(2 * LEASE_MS) / 1000} s`);
      }
      await sleep(Math.min(LOCK_POLL_MS, Math.max(1, giveUpAt - now())));
    }
  }

  // Takes the lock, refuses a database used for another token (as the agent does), makes sure the
  // baseline version exists, then runs passes until stop(). Resolves when stopped; rejects with
  // LeaseLostError when the lease is lost.
  async function start() {
    if (loop) return loop;
    if (!(await takeLock())) return undefined;
    try {
      const state = await stateForLearner(db);
      const stored = state && state.info && state.info.pool ? state.info.pool.token : null;
      if (stored && String(stored).toLowerCase() !== String(config.token).toLowerCase()) {
        throw new Error(`TOKEN ${config.token} is not the token this database was used for (${stored}): use a new MONGODB_DB per token (this one is "${config.mongoDb}")`);
      }
      await ensureBaseline(db, config);
    } catch (err) {
      await releaseLock(db, owner, { id: LOCK_ID }).catch(() => {});
      throw err;
    }
    loop = run();
    return loop;
  }

  // Finishes the current step (the cycle runner checks between steps), then releases the lock.
  async function stop() {
    stopping = true;
    if (wake) wake();
    if (loop) {
      try { await loop; } catch { /* a lost lease is reported by start() */ }
    } else if (!lockLost) {
      await releaseLock(db, owner, { id: LOCK_ID }).catch(() => {});
    }
  }

  return { owner, start, stop, pass };
}

// The wallet variables the shared .env also gives the learner (final review M8). It never uses
// them: they are dropped from its environment before its config is loaded, so the process holds no
// key material and config.keys is empty.
const KEY_VARS = Object.freeze(['TRADING_KEYSTORE', 'TRADING_PRIVATE_KEY', 'FEE_KEYSTORE', 'FEE_PRIVATE_KEY', 'KEYSTORE_PASSPHRASE']);
function learnerConfig(env) {
  for (const k of KEY_VARS) delete env[k];
  const { loadConfig } = require('./src/config');
  return loadConfig(env);
}

// Resolves on SIGINT or SIGTERM (pm2 stop sends SIGINT). The timer is what keeps Node running: a
// promise waiting on signal listeners alone holds nothing open, so the process would exit at once,
// and pm2 would restart it every few seconds.
function idleUntilStopped(proc = process) {
  return new Promise((resolve) => {
    const keep = setInterval(() => {}, 60_000);
    const done = () => {
      clearInterval(keep);
      proc.off('SIGINT', done);
      proc.off('SIGTERM', done);
      resolve();
    };
    proc.once('SIGINT', done);
    proc.once('SIGTERM', done);
  });
}

async function main() {
  require('dotenv').config();
  const Anthropic = require('@anthropic-ai/sdk');
  const { createLog } = require('./src/log');
  const { connect, ensureIndexes } = require('./src/db');
  const { createLearnerRpc } = require('./src/learn/rpc');
  const { createResearcher } = require('./src/learn/researcher');

  const config = learnerConfig(process.env);
  const log = createLog({ name: 'learner', level: process.env.LOG_LEVEL || 'info' });
  // The learner tunes the band strategy by replaying it: with the candle strategy it has nothing to
  // learn from. It stays up (pm2 would restart an exit) and does nothing until it is stopped.
  if (config.strategyMode === 'candle') {
    log.warn('STRATEGY_MODE=candle: the learner tunes the band strategy only; idle until stopped (set STRATEGY_MODE=band to use it)');
    await idleUntilStopped();
    return;
  }
  const { client, db } = await connect(config.mongoUri, config.mongoDb);
  try {
    await ensureIndexes(db);
    // Read-only: allowSend false and guardSends dry-run inside createLearnerRpc. No wallet is loaded.
    const rpc = createLearnerRpc(config);
    const anthropic = config.anthropicApiKey ? new Anthropic({ apiKey: config.anthropicApiKey }) : null;
    const researcher = anthropic ? createResearcher({ client: anthropic, db, config, now: Date.now, log }) : null;
    const learner = createLearner({ config, db, rpc, researcher, log });
    let stopping = false;
    const shutdown = (signal) => {
      if (stopping) return;
      stopping = true;
      log.info(`${signal}: finishing the current step, then stopping`);
      learner.stop();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    log.info(`ELYMM learner for ${config.token}: a cycle every ${config.learn.everyHours} h, Claude ${anthropic ? config.learn.model : 'off (numeric search only)'}, auto mode ${config.learn.autoAllowed ? 'allowed (runtime switch)' : 'off'}`);
    if (!anthropic) log.warn('no ANTHROPIC_API_KEY: candidates come from the numeric search only, and explanations from the template');
    await learner.start(); // resolves on stop(); rejects when the lease is lost
  } finally {
    await client.close().catch(() => {});
  }
}

if (require.main === module) {
  const { exitOnFailure } = require('./src/log');
  main().then(() => process.exit(0), exitOnFailure('learner')); // pm2 restarts it on a failure
}

module.exports = { createLearner, learnerConfig, idleUntilStopped, LEASE_MS, LOOP_MS, RENEW_MS, TRIALS_MS, LOCK_ID };
