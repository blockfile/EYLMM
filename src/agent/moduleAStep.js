'use strict';
const { swapFlowsBetween, priceBefore, firstSwapTime } = require('../db/swaps');
const { ownBackfill } = require('../db/corpus');
const { patchState, activePauses } = require('../db/state');
const { emitEvent } = require('../db/events');
const { insertScore } = require('../db/moduleA');
const { CHECKS } = require('../risk/checks');
const { runtimeLimitsOf } = require('../risk/limits');
const { known } = require('../engine/moduleBMetrics');
const { removableShare } = require('../engine/moduleAMetrics');
const { assessSteps, unscored, gateOf, restore, CLOSE_MINUTES, STALE_MS } = require('../engine/moduleA');

// Module A's step (Module A plan, Task 8; V2.0 9.2-9.7), watch-only. Its own interval: once per
// closed chain minute, the tick starts a job and never waits for it (hard line). One job at a time,
// and its slot stays busy until its computation and its record have both settled: a minute that
// closes meanwhile is skipped, logged once. The computation is five passes (assessSteps), and the
// job hands the event loop back once the swaps are read and merged and after each pass, so the tick
// waits at most one pass; its reads and its passes have `budgetMs`, its record `recordBudgetMs`. It
// reads the stored swaps once (7 days), and again once the own backfill is done, then extends them
// from each tick's tape, and makes no RPC call. It sends nothing, writes no decision and changes no
// state but state.moduleA. With A_SCORES off it does nothing.

const DAY_SEC = 86400; // the tape holds the last day of swaps (marketStep.js)
const SETTLE_SLACK_MS = 5000; // settled() waits the two budgets and this
const timeout = () => Object.assign(new Error('module A: over budget'), { code: 'module_a_timeout' });
const REAL_TIMERS = Object.freeze({
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t.unref) t.unref();
    return t;
  },
  clearTimeout: (t) => clearTimeout(t),
});
const nextTurn = () => new Promise((resolve) => { setImmediate(resolve); });

// A pause holds the episode (V2.0 9.2): any active pause but Claude's, the kill included. A
// manipulated market vetoes only when the rules say so: Claude's view alone never changes a state
// (V2.0 9.6, "AI never changes a state"). The rules' 'manipulated' always wins the merge, so its
// source is 'rules' (src/intel/merge.js). The anti-snipe fee blocks.
function flagsOf(state, nowMs, m) {
  return {
    paused: activePauses(state, nowMs).some((p) => p.by !== 'claude'),
    antiSnipe: !CHECKS.anti_snipe({ proposal: { action: 'buy' }, poolRead: m.read }).ok,
    manipulated: Boolean(m.effective && m.effective.state === 'manipulated' && m.effective.source === 'rules'),
  };
}

// H2's input (V2.0 9.3) from the tick's own read: the seed range poolView returned at its block.
function removableOf(read) {
  return removableShare({
    seedLiquidity: read.seedLiquidity, seedTickLower: read.seedTickLower, seedTickUpper: read.seedTickUpper, activeLiquidity: read.activeLiquidity, tick: read.tick,
  });
}

function createModuleAStep({
  db, config, log, now, tradingAddress, excluded: named, canWrite = () => true, budgetMs = 20_000, recordBudgetMs = 20_000,
  timers = REAL_TIMERS, yieldNow = nextTurn, monotonic = () => performance.now(),
}) {
  if (typeof now !== 'function') throw new TypeError('createModuleAStep: now is required (the agent\'s clock)');
  if (tradingAddress === undefined) throw new TypeError('createModuleAStep: tradingAddress is required (null with no trading wallet)');
  if (!Array.isArray(named)) throw new TypeError('createModuleAStep: excluded must list the wallets organic flow leaves out');
  // Organic flow never counts the owner's wallets or the fee wallet (hard line).
  const excluded = Object.freeze([...new Set([...config.excludedWallets, ...named])]);
  const s = config.moduleA;
  let loaded = false;
  let closed = false;
  let stored = restore(null); // { episodeCount, episode, lastEnded }
  let lastMinute = null;
  let lastReadMs = null; // the block time of the newest fresh read (now() at the first tick, before any)
  let seenFresh = false; // a fresh read has set lastReadMs since the start
  let coveredFrom = null;
  let provisional = false; // coveredFrom is a stand-in: the own backfill runs
  let basis = null; // the own backfill at the last settle: 'none', 'running' or 'done'; null before one
  let job = null;
  let cache = null; // { swaps, prevPrice, fromSec, key: { blockNumber, logIndex }, toSec }
  const writable = () => !closed && canWrite();

  // `p` raced against a timer of `ms`: past it, onLate() runs and the race rejects with a timeout.
  // `p` itself runs on; the job waits for it before it frees the slot.
  function within(p, ms, onLate = () => {}) {
    let timer;
    const late = new Promise((_, reject) => {
      timer = timers.setTimeout(() => { onLate(); reject(timeout()); }, ms);
    });
    return Promise.race([p, late]).finally(() => timers.clearTimeout(timer));
  }

  // Where the stored swaps are whole from: the oldest stored swap, when the own token's backfill
  // (src/learn/corpus.js backfillOwn) is absent, for another token, or done; with none stored, this
  // read's next second. The learner, a separate process, makes the backfill's job only once its
  // launch scan finds the launch, maybe after this step's first minutes, so the job is read on
  // every minute that passes the early gate, one findOne by _id (final review F3):
  // - while it runs, the start is a stand-in (the one there was, else this read's next second),
  //   marked provisional, and the swap cache is dropped: older swaps are being added. No minute is
  //   scored on a provisional start (compute), so no cache is built while it runs.
  // - once it is done, a start not settled with it done is read again from the stored swaps, and
  //   the cache is dropped, so the next swaps are read from the database: also when the backfill
  //   started and finished between two minutes, or while the agent was stopped.
  // - with none for the own token, a provisional start (or none yet) is read from the stored swaps.
  async function settleCoverage(read, poolInfo) {
    const b = await ownBackfill(db);
    const mine = Boolean(b && poolInfo && typeof b.token === 'string' && b.token === String(poolInfo.token || '').toLowerCase());
    const done = mine && known(Number(b.cursor)) && known(Number(b.until)) && Number(b.cursor) >= Number(b.until);
    const seen = mine ? (done ? 'done' : 'running') : 'none';
    if (seen === 'running') {
      if (coveredFrom === null) coveredFrom = read.blockTime + 1;
      provisional = true;
      basis = seen;
      cache = null;
      return;
    }
    if (coveredFrom !== null && !provisional && (seen === 'none' || basis === 'done')) return;
    const first = await firstSwapTime(db);
    coveredFrom = known(first) ? first : read.blockTime + 1;
    provisional = false;
    basis = seen;
    cache = null;
  }

  const after = (x, k) => x.blockNumber > k.blockNumber || (x.blockNumber === k.blockNumber && x.logIndex > k.logIndex);
  const keyOf = (list, k) => (list.length ? { blockNumber: list[list.length - 1].blockNumber, logIndex: list[list.length - 1].logIndex } : k);

  // 7 days of swaps up to the read, in chain order, and the price before them. Read from the
  // database on the first minute, after a gap longer than the tape and once the own backfill is
  // done (settleCoverage drops the cache); else from the tape. One job runs at a time, so only it
  // writes the cache.
  async function swapsFor(read, tape, M) {
    const fromSec = (M - CLOSE_MINUTES + 1) * 60;
    let c = cache;
    if (!c || read.blockTime - c.toSec > DAY_SEC - 60) {
      const swaps = await swapFlowsBetween(db, fromSec, read.blockTime + 1);
      c = { swaps, prevPrice: await priceBefore(db, fromSec), fromSec, key: keyOf(swaps, { blockNumber: -1, logIndex: -1 }), toSec: read.blockTime };
    } else {
      const fresh = (Array.isArray(tape.swaps) ? tape.swaps : [])
        .filter((x) => x && Number.isInteger(x.blockNumber) && Number.isInteger(x.logIndex) && known(x.blockTime) && x.blockTime <= read.blockTime && after(x, c.key))
        .sort((x, y) => x.blockNumber - y.blockNumber || x.logIndex - y.logIndex);
      let prevPrice = c.prevPrice;
      const kept = [];
      for (const x of [...c.swaps, ...fresh]) {
        if (x.blockTime < fromSec) prevPrice = known(x.priceAfter) && x.priceAfter > 0 ? x.priceAfter : null;
        else kept.push(x);
      }
      c = { swaps: kept, prevPrice, fromSec, key: keyOf(fresh, c.key), toSec: read.blockTime };
    }
    cache = c;
    return c;
  }

  // The minute's computation. The evaluation time is `clock()`, the kick's now() plus the job's age,
  // taken after the reads: a read that aged past STALE_MS meanwhile is stale, no_score. Then it
  // yields, after the swaps are read and merged and between passes, and stops when the job is over
  // budget or has been timed out: no pass runs in the turn of the merge, or after the budget.
  async function compute(input, clock, overdue) {
    const { M, m, mode, state } = input;
    const read = m ? m.read : null;
    const readAt = m ? m.readAt : null;
    const tapeComplete = Boolean(m && m.tape && m.tape.complete === true);
    const early = gateOf({ nowMs: clock(), readAt, read, tapeComplete });
    if (early) return unscored({ M, nowMs: clock(), mode, outcome: 'no_score', reason: early, stored, coveredFrom, settings: s }); // no swap is read
    await settleCoverage(read, input.poolInfo);
    // A stand-in start can lift a score (a young token's re-normalised Timeframe, a high the 24 h
    // window has not covered yet): no score until the backfill is done (V2.0 9.3, fails closed).
    if (provisional) return unscored({ M, nowMs: clock(), mode, outcome: 'no_score', reason: 'backfill_running', stored, coveredFrom, settings: s }); // no swap is read
    const { swaps, prevPrice } = await swapsFor(read, m.tape, M);
    const nowMs = clock();
    const gate = gateOf({ nowMs, readAt, read, tapeComplete });
    if (gate) return unscored({ M, nowMs, mode, outcome: 'no_score', reason: gate, stored, coveredFrom, settings: s }); // no pass runs
    await yieldNow(); // the tick runs between the merge and the first pass (hard line)
    if (overdue()) throw timeout();
    const limit = runtimeLimitsOf(state).maxImpactBps;
    const it = assessSteps({
      M, nowMs, read, readAt, tapeComplete, probe: m.probe, capitalQuote: m.val ? m.val.capitalQuote : null, removable: removableOf(read), swaps, prevPrice,
      coveredFrom, flags: flagsOf(state, input.nowMs, m), mode, stored, config, ourAddress: tradingAddress, excluded,
      maxImpactBps: known(limit) ? limit : config.limits.maxImpactBps,
    });
    let r = it.next();
    while (!r.done) {
      await yieldNow(); // the tick runs between passes (hard line: never delayed)
      if (overdue()) throw timeout();
      r = it.next();
    }
    return r.value;
  }

  async function record(row, next) {
    if (!writable()) return;
    const saved = await insertScore(db, row);
    if (next) stored = next;
    if (!writable()) return;
    await patchState(db, {
      moduleA: {
        lastMinute: row.minute, coveredFrom, coverageProvisional: provisional, episodeCount: stored.episodeCount, episode: stored.episode, lastEnded: stored.lastEnded,
        last: {
          id: saved.id, t: row.t, outcome: row.outcome, reason: row.reason, verdict: row.verdict, health: row.health ? row.health.total : null,
          timeframe: row.timeframe ? row.timeframe.total : null, mark: row.mark, young: row.young,
        },
      },
    });
    if (!writable()) return;
    await emitEvent(db, 'module_a', saved);
    if (row.change) log.info(`module A: episode ${row.episode.id} ${row.change.from || 'start'} -> ${row.change.to}${row.change.reason ? ` (${row.change.reason})` : ''}`);
  }

  async function run(input) {
    const started = monotonic();
    const clock = () => input.kickedAt + (monotonic() - started);
    let timedOut = false;
    const work = compute(input, clock, () => timedOut || monotonic() - started > budgetMs);
    let out;
    try {
      out = await within(work, budgetMs, () => { timedOut = true; });
    } catch (err) {
      timedOut = true; // a late computation stops at its next pass
      const reason = err && err.code === 'module_a_timeout' ? 'timeout' : 'error';
      out = unscored({ M: input.M, nowMs: clock(), mode: input.mode, outcome: 'unknown', reason, stored, coveredFrom, settings: s });
    }
    if (out.row.outcome === 'unknown') log.warn(`module A: minute ${input.M} unknown (${out.row.reason})`);
    const saving = record(out.row, out.next).catch(() => { log.error(`module A: minute ${input.M} could not be recorded`); });
    try {
      await within(saving, recordBudgetMs);
    } catch {
      log.error(`module A: minute ${input.M} recording late (timeout)`);
    }
    await Promise.allSettled([work, saving]); // the slot stays busy until both have settled
  }

  // Starts the evaluation of the minute that just closed, when it is new and the slot is free.
  // Never throws; never waits. A read is fresh when its block is at most STALE_MS behind the clock;
  // a fresh read names the minute by its block. A tick with no fresh read (none, or a node stuck on
  // an old head) starts the wall-clock minute once the newest fresh read's block is over STALE_MS
  // old (with none since the start, STALE_MS after the first tick): the read, if any, is handed on,
  // the gate records the minute as no_score (stale_read), and the episode clocks run (V2.0 9.2
  // "Clocks"). The grace runs from the head's own time, not from the tick that read it, so a head
  // that stops gets the grace a node that stops answering gets, and a head that stops late in a
  // minute still has that minute recorded (final review G1). It runs from the newest head seen, so
  // a fresh but older head from another backend does not shorten it (final review H1).
  function maybeRun({ nowMs, m, state, mode, poolInfo }) {
    if (!s.on || closed) return { job: null };
    try {
      const at = now();
      if (!loaded) {
        loaded = true;
        lastReadMs = at;
        const was = state && state.moduleA && typeof state.moduleA === 'object' ? state.moduleA : {};
        stored = restore(was);
        if (Number.isInteger(was.lastMinute)) lastMinute = was.lastMinute;
        if (known(was.coveredFrom)) {
          coveredFrom = was.coveredFrom;
          provisional = was.coverageProvisional !== false; // stored before the mark: a stand-in, kept while the backfill runs, else read again
          // basis stays null: a final start is read again if the backfill is done (it may have run while the agent was stopped)
        }
      }
      const hasRead = Boolean(m && m.read && known(m.read.blockTime));
      const fresh = hasRead && at - m.read.blockTime * 1000 <= STALE_MS; // a stuck head is no fresh read (V2.0 7.5)
      if (fresh) {
        // The newest head seen: a fresh but older one (another RPC backend) does not move it back (final review H1).
        lastReadMs = seenFresh ? Math.max(lastReadMs, m.read.blockTime * 1000) : m.read.blockTime * 1000;
        seenFresh = true;
      } else if (at - lastReadMs <= STALE_MS) return { job: null };
      const M = fresh ? Math.floor(m.read.blockTime / 60) - 1 : Math.floor(at / 60_000) - 1;
      if (lastMinute !== null && M <= lastMinute) return { job: null };
      lastMinute = M;
      if (job) {
        log.warn(`module A: minute ${M} skipped (busy)`);
        return { job: null };
      }
      const input = { M, nowMs, kickedAt: at, m: hasRead ? m : null, state, mode, poolInfo };
      job = Promise.resolve()
        .then(() => run(input))
        .catch(() => { log.error(`module A: minute ${M} could not be recorded`); })
        .finally(() => { job = null; });
      return { job };
    } catch {
      log.error('module A: the step failed');
      return { job: null };
    }
  }

  // The minute in flight, waited for at most both budgets and SETTLE_SLACK_MS: stop() releases the
  // lock after it.
  function settled() {
    if (!job) return Promise.resolve();
    let timer;
    const cap = new Promise((resolve) => { timer = timers.setTimeout(resolve, budgetMs + recordBudgetMs + SETTLE_SLACK_MS); });
    return Promise.race([job, cap]).finally(() => timers.clearTimeout(timer));
  }

  // The agent has stopped: nothing more starts, and nothing more is written.
  function close() {
    closed = true;
  }

  return { maybeRun, settled, close };
}

module.exports = { createModuleAStep, flagsOf };
