'use strict';
const os = require('os');
const crypto = require('crypto');
const { inspect } = require('util');
const { getAddress } = require('ethers');
const { HOOK } = require('../montra/abi');
const { latestBlock, callView } = require('../montra/call');
const { SendError } = require('../send/sender');
const { buildAllowlist, guardAllowlist } = require('../send/allowlist');
const { resolvePool, readPool, readBalances, quoteExactInAt } = require('../market/pool');
const { probeDepth } = require('../market/depth');
const { ingestSwaps } = require('../market/ingest');
const { computeMetrics } = require('../market/metrics');
const { detectAnomalies } = require('../market/anomalies');
const { toNum, toRaw } = require('../market/price');
const { classifyByRules } = require('../intel/rules');
const { mergeStates } = require('../intel/merge');
const { createIntel } = require('../intel/claude');
const { buildSummary } = require('../intel/summary');
const { updateRef } = require('../engine/reference');
const { decideSignal } = require('../engine/signal');
const { buildProposal } = require('../engine/propose');
const { newPortfolio, applyFill, valuation, rollDay, utcDay } = require('../exec/portfolio');
const { paperFill } = require('../exec/paper');
const { liveSwap, resolvePendingTrades, settleStuckTrade, BarredError, STUCK_AFTER } = require('../exec/live');
const { runFunding, fundingDue, checkFundingSetup } = require('../funding/claim');
const { topUpGas, gasRouteFor } = require('../funding/gas');
const { nextSeq } = require('../db/counters');
const { acquireLock, renewLock, releaseLock, LOCK_ID } = require('../db/lock');
const { getState, patchState, activePauses } = require('../db/state');
const { emitEvent } = require('../db/events');
const { insertSnapshot, latestSnapshot, snapshotsSince, insertAnomalies, liveAnomalies } = require('../db/market');
const { swapsSince } = require('../db/swaps');
const { latestIntel } = require('../db/intel');
const { latestTrackRecord } = require('../learn/trackRecord');
const { runningFunding } = require('../db/funding');
const { insertTradeOnce, hasPendingTrade } = require('../db/trades');
const { noteCommand } = require('../db/commands');
const { insertDecision, updateDecision, decisionsPage } = require('../db/decisions');
const { getPortfolio, savePortfolio, upsertDaily } = require('../db/portfolio');
const { applyCommands, modeOf, fundingLive, emitStatus, clampLimits, corruptLimitsPause, applyRollback } = require('./commands');
const { recover } = require('./recover');
const { runShadow, strategyForVersion } = require('./shadow');
const { REPEAT_MS, paperBalances, checkProposal, lossEffects, lossTrips, decisionSig } = require('./checkContext');
const { PARAMS, baselineParams, getParam, validateParams, strategyOf } = require('../strategy/params');
const {
  ensureBaseline, baselineRanges, learnRangesOf, getVersion, versionsWithStatus, setVersionStatus, strategyStateOf, BASELINE_ID,
} = require('../strategy/versions');
const { version: VERSION } = require('../../package.json');

const LEASE_MS = 60_000; // spec 1: a 60 s lease, renewed every tick
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BLOCK_POLL_MS = 500;
const BLOCK_WAIT_MS = 60_000;
const RECIPIENT_CHECK_MS = 10 * 60_000; // the pool's fee recipient is read again at least this often
const LOCK_POLL_MS = 5000; // start(): how often a held lock is looked at again
const LOCK_GRACE_MS = 5000; // start(): a lease is taken over only this long after it ended
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

class LockLostError extends Error {
  constructor(owner) {
    super(`the agent lock is no longer held by ${owner}: stopping`);
    this.name = 'LockLostError';
  }
}

const strip = (doc) => {
  if (!doc) return doc;
  const { _id, ...rest } = doc;
  return rest;
};
// Stage 2 spec 4.3: the rollback a loss limit made due during probation, stored in state.strategy.
const rollbackDueOf = (state) => (state && state.strategy && state.strategy.rollbackDue) || null;
const sameAddress = (a, b) => Boolean(a && b) && getAddress(a) === getAddress(b);
const isBarred = (err) => err instanceof BarredError || (err instanceof SendError && err.code === 'barred');
const publicPool = (p) => ({
  token: p.token, poolId: p.poolId, hook: p.hook, quote: p.quote, quoteIsNative: p.quoteIsNative, quoteIsCurrency0: p.quoteIsCurrency0,
  quoteSymbol: p.quoteSymbol, tokenSymbol: p.tokenSymbol, quoteDecimals: p.quoteDecimals, tokenDecimals: p.tokenDecimals,
});
const defaultOwner = () => `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
// The engine settings Claude is shown: config.engine with the active version's knobs in place of
// the environment's (stage 2 spec 3.2). Same keys as stage 1, so the baseline's input is unchanged.
const engineFor = (engine, view) => ({ ...engine, refHalflifeMin: view.refHalflifeMin, edgeBps: view.edgeBps, targetTokenPct: view.targetTokenPct });
// The stage 1 environment variables that seed v1.0's params (stage 2 spec 3.1).
const STAGE1_ENV = Object.freeze({
  edgeBps: 'EDGE_BPS', refHalflifeMin: 'REF_HALFLIFE_MIN', targetTokenPct: 'TARGET_TOKEN_PCT',
  volHigh: 'VOL_HIGH', thinImpactBps: 'THIN_IMPACT_BPS', trendPct: 'TREND_PCT',
});
// Stage 2 spec 3.1, for init() to log once per start. v1.0 is seeded once from the environment and
// never rewritten: a v1.0 value outside its built-in range widened that range (rangesFor), and a
// stage 1 value changed since has no effect (v1.0's is in force). One warning each.
function baselineWarnings(config, v1Params) {
  const out = [];
  for (const p of PARAMS) {
    if (p.kind !== 'number') continue;
    const v = getParam(v1Params, p.name);
    const [lo, hi] = p.range;
    if (Number.isFinite(v) && (v < lo || v > hi)) {
      out.push(`strategy baseline v1.0: ${p.name} ${v} is outside its built-in range ${lo} to ${hi}; the range is widened to include it`);
    }
  }
  const env = baselineParams(config);
  for (const [name, envName] of Object.entries(STAGE1_ENV)) {
    if (env[name] !== v1Params[name]) {
      out.push(`${envName} is ${env[name]}, but the stored baseline v1.0 has ${name} ${v1Params[name]}: v1.0's value is in force (the environment seeds v1.0 once, at the first start)`);
    }
  }
  return out;
}

// The agent (spec 1, 3-7, 10). tick() is one pass of "The tick" in the plan; start() takes the
// lock, recovers, then ticks every TICK_MS until stop() or a lost lock. `owner` names this
// process in the lock; tests pass their own.
function createAgent({ config, db, readRpc, sendCtxs = {}, wallets = {}, anthropicClient = null, now = Date.now, sleep = defaultSleep, log, owner = defaultOwner() }) {
  const ctxs = { trading: sendCtxs.trading || null, fee: sendCtxs.fee || null };
  const tradingAddress = wallets.trading ? wallets.trading.address : null;
  const feeAddress = wallets.fee ? wallets.fee.address : null;
  const intel = createIntel({ client: anthropicClient, db, config, now, log });
  let poolInfo = null;
  let ticks = 0;
  let depth = null; // the latest depth probe
  let points = []; // { at, blockTime, mid } of the last 24 h, for computeMetrics
  let prevSnapshot = null;
  let lastCapital = null;
  let lastView = null; // inventory and P&L of the last valuation, for Claude's input (numbers only)
  let rebateShare = 0; // our share of the creator part of the fees our own trades pay
  // Spec 5.2: with a trading key and live swaps allowed, the fee recipient must never be the trading wallet.
  const guardRecipient = Boolean(tradingAddress) && config.live.swapsAllowed;
  let lastRecipientCheck = -Infinity;
  let recipientRecheck = false; // a kill was cleared: the recipient is read before anything is sent
  let killSeen = false; // whether the last state a tick read had a kill (noteKill)
  let starting = null; // start()'s way in (startUp), while it runs: stop() waits for it
  let lastWritten = { sig: null, at: 0 };
  let stopping = false;
  let lockLost = false;
  let loop = null;
  let wake = null;
  // The strategy (stage 2 spec 3.1, 3.2). Every stored version is validated against `ranges` when
  // it is read. init() sets `ranges` (baselineRanges: around the stored v1.0) and `baselineStrategy`
  // (the stored v1.0, run until a version loads). `running` is what the last tick ran ({ id, view }),
  // `loaded` the last version that passed validation, `refusedId` the active id refused last
  // (reported once, not every tick).
  let ranges = null;
  let baselineStrategy = null;
  let loaded = null;
  let running = null;
  let refusedId = null;
  let strategyState = strategyStateOf(null);
  // Stage 2 spec 4.2: the shadow version's runtime view, by id (strategy null: refused).
  let shadowCache = { id: null, strategy: null };

  // Once, before the first tick (and retried by the next tick if it failed): the pool, the startup
  // checks of spec 6.1, the send allowlist on both senders, and what the server may show.
  async function init() {
    if (poolInfo) return;
    // One database per token (final review item 8): a database whose stored pool is another
    // token's is refused before anything is read or written for this one.
    const state = await getState(db, config);
    const storedToken = state.info && state.info.pool ? state.info.pool.token : null;
    if (storedToken && String(storedToken).toLowerCase() !== String(config.token).toLowerCase()) {
      throw new Error(`TOKEN ${config.token} is not the token this database was used for (${storedToken}): use a new MONGODB_DB per token (this one is "${config.mongoDb}")`);
    }
    const info = await resolvePool(readRpc, { registry: config.registry, token: config.token });
    // With a quote that is not HYPE, live gas comes only from top-ups (spec 6.2). Left blank, one
    // top-up may spend 1% of the wallet's quote, which a small wallet's 1% may not cover: the
    // wallet would run out of HYPE and stop trading until someone sent it some by hand.
    if (tradingAddress && config.live.swapsAllowed && !info.quoteIsNative && !config.gas.topupMaxQuote) {
      throw new Error(`GAS_TOPUP_MAX_QUOTE is required with LIVE_SWAPS_ALLOWED=true on a ${info.quoteSymbol} quote: left blank, a gas top-up may spend only 1% of the trading wallet's quote, which can leave it without HYPE for gas`);
    }
    // Spec 5.2: never let the fee-recipient wallet trade (final review item 4).
    if (guardRecipient) {
      if (await recipientIsTrading(info)) {
        throw new Error(`the pool's fee recipient is the trading wallet ${tradingAddress}: ELYMM never lets the fee-recipient wallet trade (spec 5.2); make another address the recipient, or use another trading wallet`);
      }
      lastRecipientCheck = now();
    }
    // Spec 6.1's startup checks: with live funding allowed, a bad setup refuses to start. They also
    // give the self-rebate share: FUNDING_AI_PCT in recipient mode, our splitter slot in splitter
    // mode, none with funding off or a setup that does not check out.
    if (config.funding.mode !== 'off') {
      try {
        const setup = await checkFundingSetup({ rpc: readRpc, poolInfo: info, config, tradingAddress, feeAddress });
        for (const w of setup.warnings) log.warn(w);
        rebateShare = config.funding.mode === 'recipient' ? config.funding.aiPct / 100 : setup.tradingShareBps / 10000;
      } catch (err) {
        if (config.live.fundingAllowed) throw err;
        log.warn(`funding setup: ${err.message}; no self-rebate is booked`);
      }
    }
    const gasRoute = tradingAddress ? await gasRouteFor({ rpc: readRpc, poolInfo: info, config }) : null;
    const allowlist = buildAllowlist({
      poolInfo: info, tradingAddress, feeAddress, ownerAddress: config.ownerAddress,
      splitter: config.funding.mode === 'splitter' ? config.funding.splitter : null, gasRoute,
    });
    // Stage 2 spec 3.1, 3.2: the baseline v1.0 exists from the first start, and a stage 1 state
    // document gains its strategy pointers (v1.0 active, no shadow, no probation). v1.0 must exist
    // before any candidate is inserted: one inserted without it would take seq 1, the label v1.0.
    // ensureBaseline throws on an invalid baseline, which refuses the start. v1.0 is seeded once and
    // never rewritten, so every version is validated against ranges built around the stored v1.0
    // (baselineRanges), and v1.0 is what runs until a version loads. A stored v1.0 that fails them
    // leaves no good version to run: the start is refused.
    const v1 = await ensureBaseline(db, config);
    const v1Ranges = await baselineRanges(db, config);
    const v1Check = validateParams(v1.params, v1Ranges);
    if (!v1Check.ok) throw new Error(`the stored baseline v1.0 is invalid: ${v1Check.errors.join('; ')}; no good strategy version to run`);
    // state.learnRanges: these ranges, for the learner to predict what this agent refuses (stage 2
    // parked item 4). Written at every start: the learner's LEARN_RANGE_* may differ from these.
    await patchState(db, {
      info: { version: VERSION, tradingAddress, pool: publicPool(info) }, learnRanges: learnRangesOf(v1Ranges),
      ...(state.strategy ? {} : { strategy: strategyStateOf(state) }),
    });
    await reconcileVersions(strategyStateOf(state).activeId);
    await clampStoredLimits(state);
    prevSnapshot = await latestSnapshot(db);
    points = await snapshotsSince(db, new Date(now() - DAY_MS), { projection: { _id: 0, at: 1, blockTime: 1, mid: 1 } });
    // Last, after everything that can fail (a failed init is retried, and must not wrap twice nor
    // warn twice).
    for (const w of baselineWarnings(config, v1.params)) log.warn(w);
    ranges = v1Ranges;
    baselineStrategy = Object.freeze({ id: BASELINE_ID, view: strategyOf(v1.params) });
    installAllowlist(allowlist);
    poolInfo = info;
  }

  // The send allowlist on both senders (spec 6.3). A context built with a deferred allowlist (as
  // agent.js builds them: its sender is guarded from construction) gets the real list set in it; a
  // context built with no allowlist at all (a dry one) has its sender wrapped here; one built with a
  // fixed allowlist is already guarded and left as it is. Nothing is wrapped twice.
  function installAllowlist(allowlist) {
    for (const c of [ctxs.trading, ctxs.fee]) {
      if (!c) continue;
      if (c.allowlist && typeof c.allowlist.set === 'function') c.allowlist.set(allowlist);
      else if (!c.allowlist) c.sender = guardAllowlist(c.sender, allowlist);
    }
  }

  async function recipientIsTrading(pool) {
    const [recipient] = await callView(readRpc, { to: pool.hook, iface: HOOK, fn: 'recipientOf', args: [pool.poolId] });
    return sameAddress(recipient, tradingAddress);
  }

  // The fee recipient can be changed on chain at any time, so it is read again at least every
  // RECIPIENT_CHECK_MS. Once it is the trading wallet, the agent kills itself (by: 'agent'); a read
  // that fails is retried on the next tick. Once a kill is cleared (recipientRecheck, set by
  // noteKill; stage 1 parked M-2) it is read before any send, rather than up to 10 min later: still
  // the trading wallet, the agent kills itself again. Until that read succeeds the last one stands,
  // so nothing is sent (fail closed). → false while nothing may be sent for that reason.
  async function watchRecipient(nowMs) {
    if (!guardRecipient) return true;
    if (!recipientRecheck && nowMs - lastRecipientCheck < RECIPIENT_CHECK_MS) return true;
    let isTrading;
    try {
      isTrading = await recipientIsTrading(poolInfo);
    } catch (err) {
      log.warn(`reading the pool's fee recipient failed: ${err.message}; tried again next tick${recipientRecheck ? ' (after a resume: nothing is sent until it is read)' : ''}`);
      return !recipientRecheck;
    }
    lastRecipientCheck = nowMs;
    recipientRecheck = false;
    if (!isTrading) return true;
    const s = await getState(db, config);
    if (s.kill) return true;
    const reason = 'the pool\'s fee recipient is now the trading wallet: ELYMM never lets the fee-recipient wallet trade (spec 5.2)';
    await patchState(db, { kill: { reason, at: new Date(nowMs), by: 'agent' } });
    await emitStatus(db, config, { reason: 'recipient_is_trading' });
    log.error(`killed: ${reason}`);
    return true; // the kill itself stops every send
  }

  // M-2, from the state itself: a kill in the last state a tick read that is gone from this one was
  // cleared by a resume, so the fee recipient is read before anything is sent. Not from
  // applyCommands' answer: a resume whose finish, status event or later command threw has already
  // cleared the kill, and the tick it failed never got that answer. The flag stays until a read
  // succeeds. → the state.
  function noteKill(state) {
    if (killSeen && !state.kill) recipientRecheck = true;
    killSeen = Boolean(state.kill);
    return state;
  }

  // A strategy write is the state first, then each version (no transaction), and the agent's own
  // rollback has no saved plan to finish: one cut short leaves version documents that disagree with
  // state.strategy.activeId, such as two `active` ones (final review item 8). At start the document
  // of the active id is made the only `active` one, and the active id's becomes `active` if it is
  // not; each change logged. Any other `active` activated after the active id's version was the
  // version a cut-short rollback to it demoted: it becomes `rolled_back` with the reason, so a later
  // rollback with no target (rollbackTargetOf: the version retired last) never resolves to the
  // version that breached (stage 2 parked item 2). Any other becomes `retired` (an activation cut
  // short, whose saved plan finishes it). Idempotent, so a retried init changes nothing more. The
  // state is what the agent trades by, so it decides.
  async function reconcileVersions(activeId) {
    const why = `state.strategy.activeId is ${activeId}`;
    const doc = await getVersion(db, activeId);
    const activeSince = doc && doc.activatedAt ? new Date(doc.activatedAt).getTime() : null;
    for (const v of await versionsWithStatus(db, ['active'])) {
      if (v._id === activeId) continue;
      const at = new Date(now());
      if (activeSince !== null && v.activatedAt && new Date(v.activatedAt).getTime() > activeSince) {
        const cutShort = `a rollback to ${activeId} was cut short`;
        await setVersionStatus(db, v._id, 'rolled_back', { reason: `reconciled at start: ${cutShort}`, at });
        log.warn(`version ${v._id}: active -> rolled_back at start (${why}: ${cutShort})`);
      } else {
        await setVersionStatus(db, v._id, 'retired', { at });
        log.warn(`version ${v._id}: active -> retired at start (${why})`);
      }
    }
    if (doc && doc.status !== 'active') {
      await setVersionStatus(db, activeId, 'active', { at: new Date(now()) });
      log.warn(`version ${activeId}: ${doc.status} -> active at start (${why})`);
    }
  }

  // The environment only seeds the runtime limits on the first start. On every start the stored
  // ones are re-clamped to this environment's ceilings and floors, and a missing one is filled, so a
  // redeploy that lowers a HARD_ ceiling takes effect at once (final review item 1). A corrupt one
  // (not a finite number of its kind) is never replaced by the environment's value, which may be
  // less careful than the operator's (stage 1 parked M-3): it is left as it is, with an error log,
  // the limits_corrupt pause (kept from an earlier start if one is in force) and a status event. The
  // pause holds until a limits command leaves every limit valid.
  async function clampStoredLimits(state) {
    const { limits, changes, corrupt } = clampLimits(state.limits, config);
    if (changes.length) {
      await patchState(db, { limits });
      log.warn(`runtime limits re-clamped to the environment: ${changes.map((c) => `${c.key} ${c.from} -> ${c.to} (${c.why})`).join('; ')}`);
      await emitStatus(db, config, { reason: 'limits_clamped' });
    }
    if (!corrupt.length) return;
    const held = state.pauses && state.pauses.limits_corrupt;
    await patchState(db, { 'pauses.limits_corrupt': corruptLimitsPause(corrupt.map((c) => c.key), held ? held.at : new Date(now())) });
    const shown = corrupt.map((c) => `${c.key} ${inspect(c.value, { depth: 0, breakLength: Infinity, maxStringLength: 40 })} (${c.why})`);
    log.error(`stored runtime limits are corrupt: ${shown.join('; ')}; none is replaced by the environment's value, and trading is paused until a limits command sets them`);
    await emitStatus(db, config, { reason: 'limits_corrupt' });
  }

  // Each tick, after commands and before the reference price (stage 2 spec 3.2): the version named
  // by state.strategy.activeId, read again only when that id changes (versions are immutable). One
  // that is missing or fails validateParams is refused (spec 3.1, 10): an error log and a status
  // event, once per refusal, and the agent stays on the version it ran last, or on the baseline
  // built from this environment when none has loaded yet. → { id, view }: view is strategyOf(params).
  async function loadStrategy(state) {
    strategyState = strategyStateOf(state);
    const { activeId } = strategyState;
    const keep = loaded || baselineStrategy;
    if (loaded && loaded.id === activeId) {
      refusedId = null;
      running = loaded;
      return running;
    }
    if (activeId === refusedId) {
      running = keep;
      return running;
    }
    const version = await getVersion(db, activeId);
    let check;
    try {
      check = version ? validateParams(version.params, ranges) : { ok: false, errors: ['no such version'] };
    } catch (err) {
      check = { ok: false, errors: [`validation failed: ${err.message}`] };
    }
    if (check.ok) {
      loaded = { id: activeId, view: strategyOf(version.params) };
      refusedId = null;
      running = loaded;
      log.info(`strategy ${activeId} in use`);
      return running;
    }
    refusedId = activeId;
    running = keep;
    log.error(`strategy ${activeId} refused: ${check.errors.join('; ')}; staying on ${keep.id}`);
    await emitStatus(db, config, { reason: 'strategy_invalid' });
    return running;
  }

  // The version this agent ran on its last tick (null before the first), and the shadow and
  // probation it last read from state.strategy. For tests and for Task 5's shadow.
  function strategyView() {
    return { activeId: running ? running.id : null, shadowId: strategyState.shadowId, probation: strategyState.probation };
  }

  // The first block at or after `minTime` (chain seconds), for paperFill.
  async function waitForBlock(minTime) {
    const until = now() + BLOCK_WAIT_MS;
    for (;;) {
      const b = await latestBlock(readRpc);
      if (b.timestamp >= minTime) return b;
      if (now() >= until) throw new Error(`no block at or after ${minTime} within ${BLOCK_WAIT_MS / 1000} s`);
      await sleep(BLOCK_POLL_MS);
    }
  }

  async function setBarred(err, nowMs) {
    await patchState(db, { 'pauses.barred': { reason: `Montra barred the account: ${err.message}`, at: new Date(nowMs), until: new Date(nowMs + HOUR_MS) } });
    await emitStatus(db, config, { reason: 'barred' });
    log.warn(`barred by Montra for an hour: ${err.message}`);
  }

  // The risk checks' effects on the `mode` row (spec 5.2), written as lossTrips says: the daily
  // loss pauses until 00:00 UTC, the drawdown kills, and a pause already in force to that time or a
  // kill already stored is left as it is. During probation (stage 2 spec 4.3) a new pause or kill
  // also makes the rollback due: state.strategy.rollbackDue, with the trigger, goes in the same
  // patch, so a trip is never stored without its rollback; rollbackIfDue acts on it.
  async function applyEffects(effects, { mode, nowMs }) {
    if (!effects.length) return;
    const s = await getState(db, config);
    const trips = lossTrips({ pause: s.pauses && s.pauses.daily_loss, kill: s.kill }, effects, nowMs);
    if (!trips.pause && !trips.kill) return;
    const patch = {};
    if (trips.pause) patch['pauses.daily_loss'] = trips.pause;
    if (trips.kill) patch.kill = { ...trips.kill, by: 'agent' };
    if (strategyStateOf(s).probation && !rollbackDueOf(s)) {
      const limits = [trips.pause && 'daily_loss', trips.kill && 'drawdown'].filter(Boolean).join(' and ');
      patch['strategy.rollbackDue'] = { reason: `loss_limit: ${limits} on the ${mode} row`, at: new Date(nowMs) };
    }
    await patchState(db, patch);
    await emitStatus(db, config, { reason: 'risk' });
    log.warn([trips.pause, trips.kill].filter(Boolean).map((p) => p.reason).join('; '));
  }

  // The loss limits on every tick that has a valuation, whatever the engine proposes, so a loss
  // that builds while it waits still pauses or kills (and so stops funding too).
  async function lossLimits({ state, mode, portfolio, val, nowMs }) {
    await applyEffects(lossEffects({ capitalQuote: val.capitalQuote, portfolio, limits: state.limits, nowMs }), { mode, nowMs });
  }

  // A resume that cleared a kill or the daily-loss pause asked for a re-baseline of each portfolio
  // row there was (commands.js: `modes`). Each row is re-baselined at its own next valuation, here,
  // after rollDay and before the loss limits: its peak (drawdown) and/or day start (daily) become
  // its capital now, so the limit does not trip again on the same numbers. A mode not valued now
  // keeps its place in the flag until it is; the flag clears once every row is done. Each change
  // goes on the command's result under `rebaselined.<mode>` and out in a `status` event.
  // → the portfolio, re-baselined.
  async function rebaseline({ state, mode, portfolio, val, nowMs }) {
    const asked = state.rebaseline || {};
    const kinds = ['drawdown', 'daily'].filter((k) => asked[k] && Array.isArray(asked[k].modes) && asked[k].modes.includes(mode));
    if (!kinds.length || !Number.isFinite(val.capitalQuote)) return portfolio;
    const at = new Date(nowMs);
    const out = { ...portfolio };
    const patch = {};
    const byCommand = new Map();
    for (const k of kinds) {
      const field = k === 'drawdown' ? 'peakCapitalQuote' : 'dayStartCapitalQuote';
      const change = { field, from: portfolio[field], to: val.capitalQuote, at };
      out[field] = val.capitalQuote;
      const rest = asked[k].modes.filter((x) => x !== mode);
      patch[`rebaseline.${k}`] = rest.length ? { ...asked[k], modes: rest } : null;
      const id = asked[k].commandId;
      byCommand.set(id, { ...(byCommand.get(id) || {}), [k]: change });
      log.info(`re-baselined the ${mode} ${field} from ${change.from} to ${change.to} after resume #${id}`);
    }
    await patchState(db, patch);
    for (const [id, changes] of byCommand) {
      const cmd = await noteCommand(db, id, { [`rebaselined.${mode}`]: changes });
      const command = cmd ? { id: cmd.id, type: cmd.type, status: cmd.status, result: cmd.result } : { id, rebaselined: { [mode]: changes } };
      await emitStatus(db, config, { command, reason: 'rebaseline' });
    }
    return out;
  }

  // Held bytes may be re-broadcast only when their own switch is fully on and the agent is not
  // killed: trade and gas rows need mode 'live', funding rows need live funding. Any other row is
  // only observed (receipt, or a confirmed drop), never re-sent; recover() then leaves it unsettled.
  function mayResendFor(state) {
    const killed = Boolean(state.kill);
    const swaps = modeOf({ config, state, tradingAddress }) === 'live';
    const fund = fundingLive({ config, state });
    return (row) => {
      if (killed) return false;
      const kind = String(row.cycle_id || '').split(':')[0];
      if (kind === 'trade' || kind === 'gas') return swaps;
      if (kind === 'funding') return fund;
      return false;
    };
  }

  async function lockOrStop() {
    if (await renewLock(db, owner, LEASE_MS, { nowMs: now() })) return;
    lockLost = true;
    stopping = true;
    throw new LockLostError(owner);
  }

  async function recordAnomalies(found) {
    const inserted = await insertAnomalies(db, found);
    for (const a of inserted) await emitEvent(db, 'anomaly', a);
    return inserted;
  }

  // Paper: the paper portfolio stands in for the wallet; paper trades spend no HYPE (Task 10).
  async function balancesFor(mode, read) {
    if (mode === 'live') return readBalances(readRpc, poolInfo, tradingAddress, { blockTag: read.blockNumber });
    let p = await getPortfolio(db, 'paper');
    if (!p) {
      p = newPortfolio({
        startQuoteRaw: toRaw(config.paper.startQuote, poolInfo.quoteDecimals), startTokenRaw: toRaw(config.paper.startToken, poolInfo.tokenDecimals),
        day: utcDay(now()), avgCost: read.mid,
      });
      await savePortfolio(db, 'paper', p);
    }
    return paperBalances(p, { poolInfo, config });
  }

  // Live: the wallet is the truth for balances; the stored row keeps cost basis and P&L.
  // → { portfolio, stored }: the row to value, and the row as stored (null when there is none).
  async function portfolioFor(mode, balances, nowMs) {
    const found = strip(await getPortfolio(db, mode));
    if (mode === 'paper') return { portfolio: found, stored: found };
    const p = found || newPortfolio({ startQuoteRaw: balances.quoteRaw, startTokenRaw: balances.tokenRaw, day: utcDay(nowMs) });
    return { portfolio: { ...p, quoteRaw: String(balances.quoteRaw), tokenRaw: String(balances.tokenRaw) }, stored: found };
  }

  // A live fill, booked: the fill itself, then our share of its creator fee as self-rebate (spec
  // 5.3), apart from P&L. Paper fills pay no real fee to the pool and book none.
  function bookLive(p, fill) {
    const out = applyFill(p, fill, { poolInfo });
    if (fill.status !== 'filled' || !fill.creatorPartRaw || !(rebateShare > 0)) return out;
    return { ...out, selfRebateQuote: (Number(out.selfRebateQuote) || 0) + toNum(fill.creatorPartRaw, poolInfo.quoteDecimals) * rebateShare };
  }

  // Step 2's second half: live trades whose swap has settled are booked, each once: resolvePendingTrades
  // returns a trade only on its move from pending, as the operator's settle does (settleTrade), and
  // nothing else books it. Without a stored live row yet, bookFinished starts one; step 9 then sets
  // its balances from the wallet.
  // A trade whose fill cannot be read is left pending (trading stays blocked behind it) and warned
  // about until it is marked stuck; then one status event (reason trade_stuck) and a trade event.
  // The operator then settles it with trade_settle.
  async function pendingTradeFailed({ trade, err, attempts, stuck }) {
    const what = `pending live trade #${trade.id} (decision #${trade.decisionId})`;
    if (stuck) {
      log.error(`${what} is stuck: ${trade.error}; trading stays blocked until it is settled`);
      await emitEvent(db, 'trade', strip(trade));
      await emitStatus(db, config, { reason: 'trade_stuck' });
    } else if (trade.stuck) {
      log.debug(`${what} is still stuck (attempt ${attempts}): ${err.message}`);
    } else {
      log.warn(`${what}: its fill could not be read (attempt ${attempts} of ${STUCK_AFTER}): ${err.message}`);
    }
  }

  // Finished live trades ({ trade, outcome, note }: resolvePendingTrades', or the operator's
  // settle), each booked once: the decision's outcome, the fill on the live row, their events.
  async function bookFinished(done) {
    if (!done.length) return;
    let p = strip(await getPortfolio(db, 'live')) || newPortfolio({ startQuoteRaw: 0n, day: utcDay(now()) });
    for (const { trade, outcome, note } of done) {
      const decision = await updateDecision(db, trade.decisionId, { outcome, error: note });
      p = bookLive(p, trade);
      if (decision) await emitEvent(db, 'decision', strip(decision));
      await emitEvent(db, 'trade', strip(trade));
    }
    await savePortfolio(db, 'live', p);
  }

  async function finishPendingTrades() {
    await bookFinished(await resolvePendingTrades({ ctx: ctxs.trading, db, poolInfo, onError: pendingTradeFailed }));
  }

  // trade_settle (applyCommands, hardening Task 3): a stuck live trade, filled with what the
  // operator read its wallet received (settleStuckTrade), and booked as a fill read from its receipt
  // is. It reads the chain through the trading context, as resolvePendingTrades does, so with no
  // trading key there is no settleTrade and the command waits. → { result } (the command's), or
  // { reject } with nothing booked: the trade settled meanwhile, or its swap was not mined.
  async function settleTrade({ tradeId, amountOutRaw, reason }) {
    const done = await settleStuckTrade({ ctx: ctxs.trading, db, poolInfo, tradeId, amountOutRaw, reason });
    if (done.refused) return { reject: done.refused };
    await bookFinished([done]);
    const { trade, note } = done;
    log.info(`live trade #${trade.id} (decision #${trade.decisionId}) ${note}`);
    return { result: { tradeId: trade.id, status: trade.status, amountOutRaw: trade.amountOutRaw, gasWei: trade.gasWei, note } };
  }
  const settleHook = ctxs.trading ? settleTrade : null;

  // A wait, block or error is written when it differs from the last one (another strategy version
  // counts as different), or every REPEAT_MS.
  async function writeDecision(fields, nowMs) {
    const sig = decisionSig(fields);
    if (sig === lastWritten.sig && nowMs - lastWritten.at < REPEAT_MS) return null;
    lastWritten = { sig, at: nowMs };
    const saved = strip(await insertDecision(db, { at: new Date(nowMs), tradeId: null, error: null, checks: [], ...fields }));
    await emitEvent(db, 'decision', saved);
    return saved;
  }

  // Steps 3-10. Returns null when the read failed (no snapshot this tick). `strategy` is
  // loadStrategy's { id, view }: its half-life drives the reference price and its thresholds the rules.
  async function market({ state, mode, nowMs, strategy }) {
    let read;
    let readAt; // when the pool read succeeded (now()): what stale_data measures at check time
    let balances;
    try {
      read = await readPool(readRpc, poolInfo, {});
      readAt = now();
      balances = await balancesFor(mode, read);
    } catch (err) {
      log.warn(`pool read failed: ${err.message}`);
      await recordAnomalies(detectAnomalies({ newSwaps: [], recentSwaps: [], prevSnapshot: null, snapshot: null, lastGoodReadAt: state.lastGoodReadAt, nowMs }));
      return null;
    }

    // 4. The pool's swaps since the cursor. A first start begins at the current block. The cursor
    // stored is only ever the one ingestSwaps returns.
    let newSwaps = [];
    let cursor = state.ingestCursor;
    const fromBlock = cursor === null || cursor === undefined ? read.blockNumber : cursor + 1;
    if (fromBlock <= read.blockNumber) {
      try {
        const ing = await ingestSwaps({ rpc: readRpc, db, poolInfo, ourAddress: tradingAddress, fromBlock, toBlock: read.blockNumber });
        newSwaps = ing.swaps;
        cursor = ing.cursor;
        // Short of fromBlock: block fromBlock has swaps whose trader the node did not return.
        if (ing.cursor < fromBlock) log.warn(`swap ingest: the cursor is stuck at block ${ing.cursor}: block ${fromBlock} has swaps whose trader could not be looked up`);
      } catch (err) {
        log.warn(`swap ingest failed: ${err.message}`);
      }
    }

    // 5. Depth every DEPTH_EVERY_TICKS, probed at the largest trade the limits allow.
    let probed = null;
    if ((ticks - 1) % config.depthEveryTicks === 0) {
      const capital = lastCapital ?? Number(config.paper.startQuote);
      let probeQuote = (capital * state.limits.maxTradePct) / 100;
      if (state.limits.maxTradeQuote !== null && state.limits.maxTradeQuote !== undefined) probeQuote = Math.min(probeQuote, state.limits.maxTradeQuote);
      if (probeQuote > 0) {
        try {
          probed = await probeDepth(readRpc, poolInfo, { probeQuote, mid: read.mid, totalFee: read.totalFee, blockTag: read.blockNumber });
          depth = probed;
        } catch (err) {
          log.warn(`depth probe failed: ${err.message}`);
        }
      }
    }

    // 6. Metrics and anomalies.
    const nowSec = read.blockTime;
    const swaps = await swapsSince(db, nowSec - 86400);
    const current = { at: new Date(nowMs), blockNumber: read.blockNumber, blockTime: read.blockTime, mid: read.mid, tick: read.tick, activeLiquidity: String(read.activeLiquidity) };
    const metrics = computeMetrics({ swaps, snapshots: [...points, current], nowSec, ourAddress: tradingAddress });
    const inserted = await recordAnomalies(detectAnomalies({
      newSwaps, recentSwaps: swaps.filter((s) => s.blockTime >= nowSec - 3600), prevSnapshot, snapshot: current, lastGoodReadAt: state.lastGoodReadAt, nowMs,
    }));

    // 7. The reference price, with the active version's half-life.
    const ref = updateRef(state.ref, read.mid, read.blockTime, strategy.view.refHalflifeMin);

    // 8. The rules' state (the active version's thresholds), Claude's read (never awaited: at most
    // one in flight), the merge.
    const anomalies = await liveAnomalies(db, new Date(nowMs));
    const rules = classifyByRules({ metrics, anomalies, depth, intelConfig: { ...config.intel, ...strategy.view.classifier } });
    if (intel.enabled && !intel.inFlight()) {
      const trigger = state.intelRequested ? 'operator' : inserted.some((a) => a.severity !== 'info') ? 'anomaly' : 'schedule';
      // Claude sees buildSummary's output only: traders as short hashes, no full address. None of
      // metrics, limits, engine or portfolioView is keyed by an address (the sanitizer rewrites
      // values, not keys). portfolioView is the last valuation's inventory and P&L (step 9 comes
      // after this step), numbers only.
      // Claude's own track record from the latest finished learning cycle (read-only; null when
      // there is none, which leaves the input exactly as stage 1 built it).
      let trackRecord = null;
      try {
        trackRecord = await latestTrackRecord(db);
      } catch (err) {
        log.warn(`track record unavailable for the intel read: ${err.message}`);
      }
      const summaryInput = buildSummary({
        poolInfo,
        snapshot: {
          ...current, ref: ref ? ref.value : null, d: ref && ref.value > 0 ? (read.mid - ref.value) / ref.value : null,
          totalFee: read.totalFee, buyFee: read.buyFee, earlyBuyFeeUntil: read.earlyBuyFeeUntil, depth,
        },
        metrics, anomalies, recentSwaps: swaps.slice(-20),
        portfolioView: lastView, decisions: await decisionsPage(db, { limit: 5 }),
        limits: state.limits, engine: engineFor(config.engine, strategy.view), trackRecord,
      });
      const pending = intel.maybeRead({ trigger, summaryInput, rulesState: rules.state, nowMs });
      if (pending) Promise.resolve(pending).catch((err) => log.warn(`intel read failed: ${err.message}`));
      if (trigger === 'operator') await patchState(db, { intelRequested: false });
    }
    const latest = await latestIntel(db);
    const effective = mergeStates({ rules, intel: latest, nowMs, intelConfig: config.intel });
    const pauseMin = effective.suggest.pause_minutes;
    if (pauseMin > 0 && latest) {
      const at = new Date(latest.at);
      const cur = state.pauses && state.pauses.claude;
      if (!cur || new Date(cur.at).getTime() !== at.getTime()) {
        await patchState(db, { 'pauses.claude': { reason: `Claude suggested a ${pauseMin} min pause (read #${latest.id})`, at, until: new Date(at.getTime() + pauseMin * 60_000) } });
        await emitStatus(db, config, { reason: 'claude_pause' });
      }
    }

    // 9. Valuation at liquidation value (never at mid), and the UTC day.
    const found = await portfolioFor(mode, balances, nowMs);
    let portfolio = found.portfolio;
    const tokenRaw = BigInt(portfolio.tokenRaw);
    let liquidationQuoteRaw;
    try {
      liquidationQuoteRaw = tokenRaw > 0n ? await quoteExactInAt(readRpc, poolInfo, { side: 'sell', amountInRaw: tokenRaw, blockTag: read.blockNumber }) : 0n;
    } catch (err) {
      log.warn(`valuation quote failed: ${err.message}`);
      return null;
    }
    const val = valuation(portfolio, { liquidationQuoteRaw, poolInfo });
    const rolled = rollDay(portfolio, { day: utcDay(nowMs), capitalQuote: val.capitalQuote });
    portfolio = rolled.portfolio;
    if (rolled.closedDay) await upsertDaily(db, mode, rolled.closedDay);
    portfolio = await rebaseline({ state, mode, portfolio, val, nowMs });
    // While a live trade is pending, the wallet already shows what its fill will book when it
    // settles: the stored row keeps its own balances, and only rollDay's fields (and a re-baseline)
    // are saved, so the fill is counted once. This is also the row step 12 books onto.
    if (mode === 'live' && found.stored && (await hasPendingTrade(db, 'live'))) {
      portfolio = {
        ...found.stored, day: portfolio.day, dayStartCapitalQuote: portfolio.dayStartCapitalQuote, peakCapitalQuote: portfolio.peakCapitalQuote, today: portfolio.today,
      };
    }
    lastCapital = val.capitalQuote;
    lastView = { mode, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, unrealizedQuote: val.unrealizedQuote, realizedQuote: Number(portfolio.realizedQuote) || 0 };
    // Saved before step 11: runFunding books into the stored live row, and must find this one.
    await savePortfolio(db, mode, portfolio);
    await lossLimits({ state, mode, portfolio, val, nowMs });

    // 10. The snapshot and the tick event. `effective` and `valuation` are kept for the API.
    const snapshot = {
      at: new Date(nowMs), blockNumber: read.blockNumber, blockTime: read.blockTime, mid: read.mid,
      ref: ref ? ref.value : null, d: ref && ref.value > 0 ? (read.mid - ref.value) / ref.value : null,
      totalFee: read.totalFee, buyFee: read.buyFee, earlyBuyFeeUntil: read.earlyBuyFeeUntil, tick: read.tick,
      activeLiquidity: String(read.activeLiquidity), depth: probed, metrics, rulesState: rules.state, effectiveState: effective.state,
      effective: { source: effective.source, reasons: effective.reasons, suggest: effective.suggest, intelId: effective.intelId },
      valuation: { mode, ...val, liquidationQuoteRaw: String(liquidationQuoteRaw) },
    };
    await insertSnapshot(db, snapshot);
    await emitEvent(db, 'tick', snapshot);
    prevSnapshot = snapshot;
    points = points.filter((p) => p.blockTime >= nowSec - 86400);
    points.push({ at: snapshot.at, blockTime: snapshot.blockTime, mid: snapshot.mid });
    await patchState(db, { ref, ingestCursor: cursor, lastGoodReadAt: new Date(readAt) });
    return { read, readAt, balances, portfolio, val, effective, ref, snapshot };
  }

  // Step 11: funding when due, and the gas top-up when live. Pause and kill stop both, and so does
  // any unsettled send or a cycle still running. Funding is booked inside runFunding, never here.
  // The lock is renewed just before each (outside the try: a lost lock stops the tick, it is never
  // a funding failure). Returns true when money may have moved in or out of the trading wallet.
  async function funding({ state, mode, nowMs, m, sendsBlocked }) {
    if (stopping || sendsBlocked || activePauses(state, nowMs).length) return false;
    let moved = false;
    if (fundingLive({ config, state }) && ctxs.trading) {
      let due = null;
      try {
        due = await fundingDue({ rpc: readRpc, poolInfo, config, tradingAddress, state, nowMs });
        if (due.evaluated) await patchState(db, { lastFundingAt: new Date(nowMs), fundingRequested: false });
      } catch (err) {
        log.warn(`funding check failed: ${err.message}`);
      }
      if (due && due.due && (await runningFunding(db)).length) log.warn('funding is due, but a cycle is still running: not starting another');
      else if (due && due.due) {
        await lockOrStop();
        if (stopping) return moved;
        moved = true;
        try {
          await runFunding({ ctxTrading: ctxs.trading, ctxFee: ctxs.fee, db, poolInfo, config, fundingId: await nextSeq(db, 'funding') });
        } catch (err) {
          if (isBarred(err)) await setBarred(err, nowMs);
          else log.warn(`funding failed: ${err.message}`);
        }
      }
    }
    if (mode === 'live' && m && ctxs.trading) {
      await lockOrStop();
      if (stopping) return moved;
      try {
        if (await topUpGas({ ctxTrading: ctxs.trading, poolInfo, config, db, balances: m.balances })) moved = true;
      } catch (err) {
        if (err && err.maybeSent) moved = true;
        if (isBarred(err)) await setBarred(err, nowMs);
        else log.warn(`gas top-up failed: ${err.message}`);
      }
    }
    return moved;
  }

  // Step 12: propose, check, execute. Returns the portfolio to save. Every decision and trade it
  // writes carries the strategy version it ran (stage 2 spec 3.2).
  async function trade({ state, mode, nowMs, m, strategy }) {
    let portfolio = m.portfolio;
    const { read, balances, val, effective, ref } = m;
    const base = { mode, versionId: strategy.id, blockNumber: read.blockNumber, mid: read.mid, ref: ref ? ref.value : null, effective };
    let proposal;
    try {
      const signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits: state.limits, strategy: strategy.view });
      proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
    } catch (err) {
      await writeDecision({ ...base, proposal: null, outcome: 'error', error: err.message }, nowMs);
      return portfolio;
    }
    if (proposal.action === 'wait') {
      await writeDecision({ ...base, proposal, outcome: 'wait' }, nowMs);
      return portfolio;
    }
    // Every check (spec 5.2) on this mode's whole history (every version's trades), the agent's
    // pauses, this row, and the active version's state table.
    const checks = await checkProposal({
      db, config, poolInfo, mode, read, readAt: m.readAt, nowMs, now, proposal, limits: state.limits, state, effective,
      capitalQuote: val.capitalQuote, portfolio, balances, stateTable: strategy.view.table,
    });
    await applyEffects(checks.effects || [], { mode, nowMs });
    if (!checks.ok) {
      await writeDecision({ ...base, proposal, checks: checks.results, outcome: 'blocked' }, nowMs);
      return portfolio;
    }

    // Execute. The lock is checked first: a process that lost it never trades. A live decision is
    // written before the swap, whose ledger key is trade:<decisionId>; a paper one once it is known.
    await lockOrStop();
    if (stopping) return portfolio;
    const fields = { ...base, at: new Date(nowMs), proposal, checks: checks.results, tradeId: null, error: null };
    let decision = mode === 'live' ? strip(await insertDecision(db, { ...fields, outcome: 'live_pending' })) : null;
    let fill = null;
    let error = null;
    try {
      fill = mode === 'live'
        ? await liveSwap({ ctx: ctxs.trading, db, poolInfo, proposal, decisionId: decision.id, config })
        : await paperFill({ rpc: readRpc, poolInfo, proposal, latencySec: config.paper.latencySec, waitForBlock, from: tradingAddress });
    } catch (err) {
      error = err.message;
      if (isBarred(err)) await setBarred(err, nowMs);
      else log.warn(`${mode} fill failed: ${err.message}`);
    }
    const outcome = fill ? `${mode}_${fill.status}` : 'error';
    if (!decision) decision = strip(await insertDecision(db, { ...fields, outcome, error }));
    let saved = null;
    if (fill) {
      // One trade per decision, booked only when this insert stored it (or completed a pending one).
      const once = await insertTradeOnce(db, { ...fill, mode, versionId: strategy.id, decisionId: decision.id });
      saved = strip(once.trade);
      if (once.changed && saved.status !== 'pending') portfolio = mode === 'live' ? bookLive(portfolio, fill) : applyFill(portfolio, fill, { poolInfo });
    }
    decision = strip(await updateDecision(db, decision.id, { outcome, tradeId: saved ? saved.id : null, error }));
    lastWritten = { sig: null, at: nowMs };
    await emitEvent(db, 'decision', decision);
    if (saved) await emitEvent(db, 'trade', saved);
    log.info(`decision #${decision.id}: ${proposal.action} ${outcome}`);
    return portfolio;
  }

  // The shadow version's runtime view (stage 2 spec 4.2), read once per id (a version's params never
  // change) and validated as loadStrategy validates the active one: against `ranges`, built around
  // the stored v1.0 (spec 3.1). A version that is missing or fails is refused once, with an error
  // log and a status event, and no shadow runs for it. → the view, or null.
  async function loadShadow(id) {
    if (shadowCache.id === id) return shadowCache.strategy;
    const out = strategyForVersion(await getVersion(db, id), ranges);
    shadowCache = { id, strategy: out.ok ? out.strategy : null };
    if (!out.ok) {
      log.error(`shadow version ${id} refused: ${out.errors.join('; ')}; no shadow runs`);
      await emitStatus(db, config, { reason: 'strategy_invalid' });
    }
    return shadowCache.strategy;
  }

  // Stage 2 spec 4.2: the shadow's decision on this tick's market read and effective state, on
  // paper. It gets the read RPC only, never a send context. A failure is logged and never stops the
  // tick; a lost lock does. The state is read again: step 12 may have paused the agent. While a
  // rollback is due it is paused as the agent is (final review item 2).
  async function shadowStep({ state, mode, nowMs, m }) {
    if (!strategyStateOf(state).shadowId) return null;
    await lockOrStop();
    if (stopping) return null;
    const current = await getState(db, config);
    const { shadowId, shadowStartedAt } = strategyStateOf(current);
    if (!shadowId) return null;
    try {
      const shadowStrategy = await loadShadow(shadowId);
      if (!shadowStrategy) return null;
      return await runShadow({
        db, config, poolInfo, read: m.read, readAt: m.readAt, effective: m.effective, shadowStrategy, versionId: shadowId, startedAt: shadowStartedAt,
        limits: current.limits, paused: activePauses(current, nowMs).length > 0 || m.effective.suggest.pause_minutes > 0 || Boolean(rollbackDueOf(current)),
        // A new trial starts from the balances of the row the agent trades on (paper, or live when
        // it trades live): the row it will be compared against (final review item 3).
        seedBalances: { quoteRaw: m.portfolio.quoteRaw, tokenRaw: m.portfolio.tokenRaw }, nowMs, now, readRpc, waitForBlock, from: tradingAddress,
      });
    } catch (err) {
      log.warn(`shadow ${shadowId}: ${err.message}`);
      return null;
    }
  }

  // Stage 2 spec 4.3: the rollback a loss limit made due during probation (applyEffects stored
  // state.strategy.rollbackDue with the pause or kill), applied through applyRollback to
  // probation.previousId; the version's reason and the learning `rolled_back` event carry the
  // trigger. It acts on the stored marker: after step 9 and after step 12 for this tick's own
  // trips, and before any command at the start of each tick and of start(), so a rollback that a
  // failure or a crash cut short is tried again before a probation_pass queued meanwhile could end
  // the probation. An applied rollback writes state.strategy whole, without the marker. A previous
  // version that fails the agent's ranges (invalid_params: a LEARN_RANGE_* narrowed during the
  // probation) is replaced by v1.0, which the ranges are built around, unless v1.0 is the version
  // on probation (stage 2 parked item 1). Any other refusal is final (the same state gives the same
  // refusal), and so is a refused fallback and a probation that has ended: the marker is cleared,
  // with an error log. A throw leaves it for the next try. → the state as it now is.
  async function rollbackIfDue({ state = null, nowMs }) {
    const s = state || (await getState(db, config));
    const due = rollbackDueOf(s);
    if (!due) return s;
    const { activeId, probation } = strategyStateOf(s);
    // applyRollback does not check for a probation itself (it would roll back to the version
    // retired last), so it is called only while one is in force.
    if (!probation) {
      log.error(`${due.reason}: a rollback was due, but no probation is in force any more; none is made`);
      return patchState(db, { 'strategy.rollbackDue': null });
    }
    const what = `${due.reason} during ${activeId}'s probation`;
    // One try, to `toId` (null: the probation's previous version). → its outcome, or null when it
    // threw, which leaves the marker for the next tick.
    const attempt = async (toId) => {
      try {
        return await applyRollback({ db, config, nowMs, reason: due.reason, by: 'agent', toId });
      } catch (err) {
        log.error(`${what}: rolling back to ${toId || probation.previousId} failed: ${err.message}; tried again on the next tick`);
        return null;
      }
    };
    let out = await attempt(null);
    if (!out) return getState(db, config);
    const refusal = (to, too = '') => `${what}: the rollback to ${to} was refused${too} (${out.result.code}): ${out.result.message}`;
    if (out.status !== 'applied' && out.result.code === 'invalid_params' && activeId !== BASELINE_ID && probation.previousId !== BASELINE_ID) {
      log.error(`${refusal(probation.previousId)}; rolling back to ${BASELINE_ID} instead`);
      out = await attempt(BASELINE_ID);
      if (!out) return getState(db, config);
      if (out.status !== 'applied') {
        log.error(refusal(BASELINE_ID, ' too'));
        return patchState(db, { 'strategy.rollbackDue': null });
      }
    } else if (out.status !== 'applied') {
      log.error(refusal(probation.previousId));
      return patchState(db, { 'strategy.rollbackDue': null });
    }
    let after = await getState(db, config);
    if (rollbackDueOf(after)) after = await patchState(db, { 'strategy.rollbackDue': null });
    log.warn(`${what}: rolled back to ${strategyStateOf(after).activeId}`);
    return after;
  }

  // One pass of the tick.
  async function tick() {
    if (lockLost) throw new LockLostError(owner);
    // Spec 10: without the lease the agent stops at once, before any command, recovery or send.
    await lockOrStop();
    await init();
    ticks += 1;
    const nowMs = now();
    // Stage 2 spec 4.3: a rollback still due from an earlier tick comes before any command.
    noteKill(await rollbackIfDue({ nowMs }));

    // 1. Operator commands. A kill cleared by one (or by one of a batch that failed on an earlier
    // tick) has the fee recipient read now, before anything is sent (M-2).
    await applyCommands({ db, config, nowMs, settleTrade: settleHook, log });
    noteKill(await getState(db, config));
    const recipientKnown = await watchRecipient(nowMs);
    let state = await getState(db, config);
    const mode = modeOf({ config, state, tradingAddress });
    // The active strategy version (stage 2 spec 3.2): after commands, before the reference price.
    const strategy = await loadStrategy(state);

    // 2. Live: settle anything that may still be on its way; no new trade until it is. Held bytes
    // are re-sent only under their own switch (mayResendFor); the rest are only observed.
    // A failure while booking settled trades never stops the tick (the market is still read and
    // the snapshot written), but this tick does not trade. While the recipient a resume asked to
    // read is not known (M-2), held bytes are only observed, and nothing new is sent either.
    let sendsBlocked = false;
    let settleFailed = false;
    if (mode === 'live' || fundingLive({ config, state })) {
      const r = await recover({ db, ctxs, log, mayResend: recipientKnown ? mayResendFor(state) : () => false });
      sendsBlocked = r.unsettled > 0;
      if (!sendsBlocked && ctxs.trading) {
        try {
          await finishPendingTrades();
        } catch (err) {
          settleFailed = true;
          log.error(`settling pending live trades failed: ${err.message}; no trade this tick`);
        }
      }
    }
    if (!recipientKnown) sendsBlocked = true;

    // 3-10.
    const m = await market({ state, mode, nowMs, strategy });
    // Stage 2 spec 4.3: a loss limit step 9 set during probation rolls the new version back now,
    // before any decision.
    state = await rollbackIfDue({ state: await getState(db, config), nowMs });

    // 11.
    const moved = await funding({ state, mode, nowMs, m, sendsBlocked });

    // 12. Not while paused, killed, stopping or behind an unsettled send. Nor live on a tick whose
    // funding or top-up moved money: step 3's balances are stale, and the stored live row holds what
    // runFunding booked, which saving step 9's copy would undo. Step 9 already saved the portfolio.
    // Nor while a rollback is due (final review item 2): the version it replaces breached a loss
    // limit, and must not trade again (once its daily-loss pause ends, say) before it is rolled back.
    const paused = activePauses(state, nowMs).length > 0 || (m && m.effective.suggest.pause_minutes > 0);
    const canTrade = m && !sendsBlocked && !settleFailed && !paused && !rollbackDueOf(state) && !stopping && !(moved && mode === 'live') && (mode === 'paper' || ctxs.trading);
    if (canTrade) {
      const portfolio = await trade({ state, mode, nowMs, m, strategy });
      if (portfolio !== m.portfolio) await savePortfolio(db, mode, portfolio);
    }

    // A loss limit that step 12's checks set rolls back as well, before the shadow decides; then the
    // shadow (stage 2 spec 4.2), on paper, on this tick's read and effective state.
    if (canTrade) state = await rollbackIfDue({ nowMs });
    if (m && !stopping) await shadowStep({ state, mode, nowMs, m });

    // 13.
    await patchState(db, { lastTickAt: new Date(nowMs) });
    await lockOrStop();
    log.debug(`tick ${ticks} ${mode}${m ? ` mid ${m.read.mid}` : ' (no read)'}`);
  }

  async function run() {
    try {
      while (!stopping) {
        const started = now();
        try {
          await tick();
        } catch (err) {
          if (err instanceof LockLostError) throw err;
          log.error(`tick failed: ${err.message}`);
        }
        if (stopping) break;
        await Promise.race([sleep(Math.max(0, config.tickMs - (now() - started))), new Promise((r) => { wake = r; })]);
      }
    } finally {
      if (!lockLost) await releaseLock(db, owner).catch(() => {});
    }
  }

  // The lock at start (final review item 5). After a hard crash the dead agent's lease is still
  // stored, and pm2 restarts at once: rather than exit (and use up pm2's restarts), wait for that
  // lease to end plus LOCK_GRACE_MS, looking again every LOCK_POLL_MS (a lock released meanwhile is
  // taken at once). Gives up after two leases: an agent that keeps renewing is alive. A stop() is
  // looked for after each await (stage 1 parked M-1): one that came while the lock was being taken
  // gives it straight back. → true once the lock is ours; false when stop() came first (nothing
  // else runs then).
  async function takeLock() {
    const giveUpAt = now() + 2 * LEASE_MS;
    let waitingFor = null;
    const stopped = () => {
      if (waitingFor) log.info('stopped while waiting for the agent lock');
      return false;
    };
    for (;;) {
      if (stopping) return stopped();
      const held = await db.collection('locks').findOne({ _id: LOCK_ID });
      if (stopping) return stopped();
      const readyAt = held && held.expiresAt ? new Date(held.expiresAt).getTime() + LOCK_GRACE_MS : -Infinity;
      if (!held || held.owner === owner || now() >= readyAt) {
        const taken = await acquireLock(db, owner, LEASE_MS, { nowMs: now() });
        if (stopping) {
          if (taken) await releaseLock(db, owner).catch(() => {});
          return stopped();
        }
        if (taken) {
          if (waitingFor) log.info(`took the agent lock after waiting for ${waitingFor}`);
          return true;
        }
      }
      const holder = held ? `${held.owner}, lease to ${held.expiresAt ? new Date(held.expiresAt).toISOString() : 'unknown'}` : 'unknown';
      if (now() >= giveUpAt) throw new Error(`another ELYMM agent holds the lock (${holder}) and kept it for 2 leases (${(2 * LEASE_MS) / 1000} s): stop it first`);
      if (!waitingFor) {
        waitingFor = held ? held.owner : 'the lock';
        log.info(`waiting for the agent lock (${holder}): taken once that lease is over by ${LOCK_GRACE_MS / 1000} s, for at most ${(2 * LEASE_MS) / 1000} s`);
      }
      await sleep(Math.min(LOCK_POLL_MS, Math.max(1, giveUpAt - now())));
    }
  }

  // start()'s way in: the lock (waiting out a crashed agent's lease), init, then recovery (spec 10).
  // A stop() is looked for after each await (stage 1 parked M-1): one that came during a step lets
  // that step finish, and nothing after it runs; the lock is given back. A failure gives it back
  // too, and throws. → true when the tick loop may start.
  async function startUp() {
    if (!(await takeLock())) return false;
    const stopped = async () => {
      await releaseLock(db, owner).catch(() => {});
      log.info('stopped while starting: the lock is given back, and nothing more runs');
      return false;
    };
    try {
      await init();
      if (stopping) return stopped();
      // A rollback left due by a crash (stage 2 spec 4.3) comes before the commands queued meanwhile.
      await rollbackIfDue({ nowMs: now() });
      if (stopping) return stopped();
      // Commands queued while the agent was down (a kill, a switch turned off) are in force before
      // anything is settled. Then the same rule as step 2: re-send only under a switch fully on.
      // A resume among them needs no recipient read of its own: init has just read it.
      await applyCommands({ db, config, nowMs: now(), settleTrade: settleHook, log });
      if (stopping) return stopped();
      const state = await getState(db, config);
      if (stopping) return stopped();
      await recover({ db, ctxs, log, mayResend: mayResendFor(state) });
      if (stopping) return stopped();
      await patchState(db, { startedAt: new Date(now()) });
      await emitStatus(db, config, { reason: 'started' });
    } catch (err) {
      await releaseLock(db, owner).catch(() => {});
      throw err;
    }
    return true;
  }

  // Takes the lock, recovers (startUp), then ticks until stop(). Resolves when stopped; rejects
  // with LockLostError when the lease is lost, or when another agent keeps the lock for two leases.
  async function start() {
    if (loop) return loop;
    starting = startUp();
    let ok;
    try {
      ok = await starting;
    } finally {
      starting = null;
    }
    if (!ok) return undefined;
    loop = run(); // a stop() that came meanwhile ends it before its first tick, and it releases the lock
    return loop;
  }

  // Finishes the current tick (no new send starts once stopping), then releases the lock. While
  // start() is on its way in, it waits for that to come to rest (M-1): start() gives the lock back
  // itself, so it is never released under a step still running.
  async function stop() {
    stopping = true;
    if (wake) wake();
    if (starting) await starting.catch(() => {});
    if (loop) {
      try { await loop; } catch { /* a lost lock is reported by start() */ }
    } else if (!lockLost) {
      await releaseLock(db, owner).catch(() => {});
    }
  }

  return { owner, start, stop, tick, strategyView };
}

module.exports = { createAgent, LockLostError, LEASE_MS };
