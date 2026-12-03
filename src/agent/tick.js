'use strict';
const os = require('os');
const crypto = require('crypto');
const { HOOK } = require('../montra/abi');
const { latestBlock, callView } = require('../montra/call');
const { sameAddress } = require('../montra/address');
const { SendError } = require('../send/sender');
const { buildAllowlist, guardAllowlist } = require('../send/allowlist');
const { resolvePool, readPool } = require('../market/pool');
const { decideSignal } = require('../engine/signal');
const { buildProposal } = require('../engine/propose');
const { paperFill } = require('../exec/paper');
const { fillPath } = require('../bands/paper');
const { liveSwap, BarredError } = require('../exec/live');
const { runFunding, fundingDue, checkFundingSetup } = require('../funding/claim');
const { topUpGas, gasRouteFor } = require('../funding/gas');
const { nextSeq } = require('../db/counters');
const { acquireLock, renewLock, releaseLock, LOCK_ID } = require('../db/lock');
const { getState, patchState, activePauses } = require('../db/state');
const { emitEvent } = require('../db/events');
const { runningFunding } = require('../db/funding');
const { insertDecision } = require('../db/decisions');
const { getPortfolio } = require('../db/portfolio');
const { runtimeLimitsOf } = require('../risk/limits');
const { applyCommands, modeOf, fundingLive, emitStatus } = require('./commands');
const { recover } = require('./recover');
const { runShadow } = require('./shadow');
const { REPEAT_MS, fitProposal, checkProposal, decisionSig } = require('./checkContext');
const { createStrategyRuntime, baselineWarnings } = require('./strategyRuntime');
const { rollbackDueOf } = require('./commandShared');
const { createLimitEffects } = require('./limitEffects');
const { createPendingTrades } = require('./pendingTrades');
const { createMarketStep } = require('./marketStep');
const { validateParams, strategyOf } = require('../strategy/params');
const { createBandRuntime } = require('../bands/runtime');
const { ensureBaseline, baselineRanges, learnRangesOf, strategyStateOf } = require('../strategy/versions');
const { version: VERSION } = require('../../package.json');

const LEASE_MS = 60_000; // spec 1: a 60 s lease, renewed every tick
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

const { strip } = require('./strip');
const isBarred = (err) => err instanceof BarredError || (err instanceof SendError && err.code === 'barred');
const publicPool = (p) => ({
  token: p.token, poolId: p.poolId, hook: p.hook, quote: p.quote, quoteIsNative: p.quoteIsNative, quoteIsCurrency0: p.quoteIsCurrency0,
  quoteSymbol: p.quoteSymbol, tokenSymbol: p.tokenSymbol, quoteDecimals: p.quoteDecimals, tokenDecimals: p.tokenDecimals,
});
// The guard handed to a shadow that makes no decision this tick (paused, or its row unvalued): not
// read, and fail closed should it ever be used.
const UNREAD_GUARD = Object.freeze({ known: false, why: 'not read: the shadow makes no decision this tick', bands: Object.freeze([]) });
const defaultOwner = () => `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;

// The agent (spec 1, 3-7, 10). tick() is one pass of "The tick" in the plan; start() takes the
// lock, recovers, then ticks every TICK_MS until stop() or a lost lock. `owner` names this
// process in the lock; tests pass their own.
function createAgent({ config, db, readRpc, sendCtxs = {}, wallets = {}, anthropicClient = null, now = Date.now, sleep = defaultSleep, log, owner = defaultOwner() }) {
  const ctxs = { trading: sendCtxs.trading || null, fee: sendCtxs.fee || null };
  const tradingAddress = wallets.trading ? wallets.trading.address : null;
  const feeAddress = wallets.fee ? wallets.fee.address : null;
  let poolInfo = null;
  let ticks = 0;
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

  // The parts of the agent kept in their own files: the strategy versions (strategyRuntime.js),
  // the writes its runtime limits make (limitEffects.js), the live trades it books
  // (pendingTrades.js), and steps 3-10 (marketStep.js). init() hands them what it learns at start:
  // v1.0 and its ranges (setBaseline), the last day of snapshots (seedHistory), and the pool (with
  // the self-rebate share, for booking).
  const { setBaseline, reconcileVersions, loadStrategy, strategyView, loadShadow, rollbackIfDue } = createStrategyRuntime({ db, config, log, now });
  const { clampStoredLimits, applyEffects, lossLimits, rebaseline } = createLimitEffects({ db, config, log, now });
  const { setPool: setBookingPool, finishPendingTrades, finishUnbooked, recordStep12, settleHook } = createPendingTrades({ db, config, log, now, ctxs });
  // The band runtime (stage 3 spec §A6): step 9's book, step 4's detection and step 6's own
  // liquidity through the market step; here steps 2b, 11's housekeeping, 12a (the band step), the
  // guard and the fit of 12b, and its detection of a paper fill.
  const bands = createBandRuntime({ config, db, readRpc, now, log });
  // An operator removal (bands_off, bands_remove_all, a pause with removeBands), already in removeDue,
  // posted from applyCommands (Plan ruling 12). → 'posted', 'due' or 'nothing_to_remove'.
  const bandRemoval = (reason) => bands.removeNow({ reason, nowMs: now() });
  const { setPool: setMarketPool, seedHistory, market } = createMarketStep({
    config, db, readRpc, anthropicClient, now, log, tradingAddress, rebaseline, lossLimits, bands,
  });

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
    await seedHistory();
    // The band state can be read (stage 3 spec §A6 step 0). It can fail, so it comes before the part
    // below that must run once; a retried init loads it again with the same pool.
    await bands.init(info, { v1Table: strategyOf(v1.params).table });
    // Last, after everything that can fail (a failed init is retried, and must not wrap twice nor
    // warn twice).
    for (const w of baselineWarnings(config, v1.params)) log.warn(w);
    setBaseline(v1Ranges, v1);
    installAllowlist(allowlist);
    // Each module keeps its own copy of poolInfo (and the booking module the rebate share): set here
    // once, in one synchronous run, and never reassigned. Keep it that way, or the copies drift.
    setBookingPool(info, rebateShare);
    setMarketPool(info);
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

  // Step 11: funding when due, and the gas top-up when live. Pause and kill stop both, and so does
  // any unsettled send or a cycle still running. Funding is booked inside runFunding (a step that
  // landed after its cycle stopped, by step 2's recovery), never here.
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
      // Read only when a cycle is due. A read that fails counts as a cycle running: none starts on it.
      let running = false;
      if (due && due.due) {
        try {
          running = (await runningFunding(db)).length > 0;
        } catch (err) {
          running = true; // unknown is running: fail closed
          log.warn(`reading the running funding cycles failed: ${err.message}; no funding this tick`);
        }
      }
      if (due && due.due && running) log.warn('funding is due, but a cycle is still running (or could not be read): not starting another');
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

  // Step 12b: propose, fit to own bands, check, execute. A fill is booked and saved as it is recorded
  // (recordStep12). Every decision and trade it writes carries the strategy version it ran (stage 2
  // spec 3.2).
  async function trade({ state, mode, nowMs, m, strategy }) {
    const { read, balances, val, effective, ref, portfolio } = m;
    const base = { mode, versionId: strategy.id, blockNumber: read.blockNumber, mid: read.mid, ref: ref ? ref.value : null, effective };
    let proposal;
    let guard = null;
    try {
      // The swap engine runs on the trading part (stage 3 spec §A8.2, re-review N1).
      const signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.tradingCapitalQuote, tokenValueShare: val.tradingTokenValueShare, effective, engine: config.engine, limits: runtimeLimitsOf(state), strategy: strategy.view });
      proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
      if (proposal.action !== 'wait') {
        // Shrink or skip against own bands (spec §A5.6) on a guard read now, after step 12a, so it
        // counts every band decided this tick (spec §A5.2). The checks read the same guard.
        guard = await bands.guardFor(mode);
        proposal = await fitProposal({ config, poolInfo, readRpc, read, proposal, guard });
      }
    } catch (err) {
      await writeDecision({ ...base, proposal: null, outcome: 'error', error: err.message }, nowMs);
      return;
    }
    if (proposal.action === 'wait') {
      await writeDecision({ ...base, proposal, outcome: 'wait' }, nowMs);
      return;
    }
    // Every check (spec 5.2) on this mode's whole history (every version's trades), the agent's
    // pauses, this row, the active version's state table, and own bands (the guard). The trading
    // part sizes the trade; the total's loss limits read the whole capital (stage 3 spec §A8.2).
    const checks = await checkProposal({
      db, config, poolInfo, mode, read, readAt: m.readAt, now, proposal, limits: runtimeLimitsOf(state), state, effective,
      capitalQuote: val.capitalQuote, tradingCapitalQuote: val.tradingCapitalQuote, portfolio, balances, stateTable: strategy.view.table, guard,
    });
    // When step 9 judged the rollback on the trading part's measure (a band book, or a book closed
    // during the probation that re-baselined it: `m.rollbackEffects` is then an array), a trip here,
    // on the total, pauses or kills but never makes it due (stage 3 spec §A8.5).
    await applyEffects(checks.effects || [], { mode, nowMs, rollbackEffects: m.hasBook || Array.isArray(m.rollbackEffects) ? [] : null });
    if (!checks.ok) {
      await writeDecision({ ...base, proposal, checks: checks.results, outcome: 'blocked' }, nowMs);
      return;
    }

    // Execute. The lock is checked first: a process that lost it never trades. A live decision is
    // written before the swap, whose ledger key is trade:<decisionId>; a paper one once it is known.
    await lockOrStop();
    if (stopping) return;
    const fields = { ...base, at: new Date(nowMs), proposal, checks: checks.results, tradeId: null, error: null };
    let decision = mode === 'live' ? strip(await insertDecision(db, { ...fields, outcome: 'live_pending' })) : null;
    let fill = null;
    let error = null;
    try {
      fill = mode === 'live'
        ? await liveSwap({ ctx: ctxs.trading, db, poolInfo, proposal, decisionId: decision.id, config })
        : await paperFill({
          rpc: readRpc, poolInfo, proposal, latencySec: config.paper.latencySec, waitForBlock, from: tradingAddress,
          readPathAt: (n) => readPool(readRpc, poolInfo, { blockTag: n }), fillPath, // its path, for detection (spec §A5.8)
        });
    } catch (err) {
      error = err.message;
      if (isBarred(err)) await setBarred(err, nowMs);
      else log.warn(`${mode} fill failed: ${err.message}`);
    }
    // A filled paper fill is stored for one self-cross check (spec §A5.8): 12b's below, or step 2's on
    // a later tick when this one fails before it (bands.detectUnchecked).
    if (mode === 'paper' && fill && fill.status === 'filled') fill = { ...fill, crossChecked: false };
    const outcome = fill ? `${mode}_${fill.status}` : 'error';
    if (!decision) decision = strip(await insertDecision(db, { ...fields, outcome, error }));
    lastWritten = { sig: null, at: nowMs };
    const saved = await recordStep12({ mode, decision, fill, outcome, error, versionId: strategy.id });
    log.info(`decision #${decision.id}: ${proposal.action} ${outcome}`);
    // Step 12b's detection (spec §A5.8): a paper fill's stored path against own bands, on the trade
    // as stored, which it then marks checked. A live fill is checked at step 4, from the pool's own
    // swaps.
    if (saved && mode === 'paper') {
      try {
        await bands.detectFill({ mode, trade: saved, nowMs });
      } catch (err) {
        log.warn(`checking trade #${saved.id} for a self-cross failed: ${err.message}`);
      }
    }
  }

  // Stage 2 spec 4.2: the shadow's decision on this tick's market read and effective state, on
  // paper. It gets the read RPC only, never a send context. A failure is logged and never stops the
  // tick; a lost lock does. The state is read again: step 12 may have paused the agent. While a
  // rollback is due it is paused as the agent is (final review item 2), and so on a tick whose row
  // step 9 could not value (`m.val` null), on which the active version makes no decision either.
  // It is fitted and checked against the active row's guard (stage 3 spec §A5.2, re-review N11),
  // read only when it may decide. A new trial starts from the row the agent trades on; on a tick
  // whose band step moved capital, step 9's copy is stale, so the row is read again.
  async function shadowStep({ state, mode, nowMs, m, bandMoved }) {
    if (!strategyStateOf(state).shadowId) return null;
    await lockOrStop();
    if (stopping) return null;
    const current = await getState(db, config);
    const { shadowId, shadowStartedAt } = strategyStateOf(current);
    if (!shadowId) return null;
    try {
      const shadowStrategy = await loadShadow(shadowId);
      if (!shadowStrategy) return null;
      const paused = activePauses(current, nowMs).length > 0 || m.effective.suggest.pause_minutes > 0 || Boolean(rollbackDueOf(current)) || !m.val;
      const row = (bandMoved && strip(await getPortfolio(db, mode))) || m.portfolio;
      return await runShadow({
        db, config, poolInfo, read: m.read, readAt: m.readAt, effective: m.effective, shadowStrategy, versionId: shadowId, startedAt: shadowStartedAt,
        limits: runtimeLimitsOf(current), paused,
        // A new trial starts from the balances of the row the agent trades on (paper, or live when
        // it trades live): the row it will be compared against (final review item 3).
        seedBalances: { quoteRaw: row.quoteRaw, tokenRaw: row.tokenRaw }, nowMs, now, readRpc, waitForBlock, from: tradingAddress,
        guard: paused ? UNREAD_GUARD : await bands.guardFor(mode),
      });
    } catch (err) {
      log.warn(`shadow ${shadowId}: ${err.message}`);
      return null;
    }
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
    // tick) has the fee recipient read now, before anything is sent (M-2). A band removal one asks
    // for is posted at once when it can be (stage 3 Plan ruling 12).
    await applyCommands({ db, config, nowMs, settleTrade: settleHook, log, bandRemoval });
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
      const r = await recover({ db, ctxs, log, mayResend: recipientKnown ? mayResendFor(state) : () => false, poolInfo, now, config });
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
    // Step 12's paper fills a crash or a throw left unbooked (C1), whatever the mode: before step 9
    // values the paper row. A failure here also means no trade this tick.
    try {
      await finishUnbooked('paper');
    } catch (err) {
      settleFailed = true;
      log.error(`booking paper trades failed: ${err.message}; no trade this tick`);
    }
    // Step 12b's detection for the paper fills a throw or a crash kept from it (spec §A5.8): each
    // filled paper fill is checked once, booked or not. A failure is logged; the next tick tries again.
    try {
      await bands.detectUnchecked({ mode: 'paper', nowMs });
    } catch (err) {
      log.warn(`checking stored paper fills for a self-cross failed: ${err.message}`);
    }
    // 2b. Part B books band posts whose sends settled here; a no-op in Part A. A failure is logged and
    // never stops the tick (12a's removals still run), but band capital may be left unbooked: no
    // placement and no swap this tick.
    try {
      await bands.settle({ nowMs });
    } catch (err) {
      if (err instanceof LockLostError) throw err;
      settleFailed = true;
      log.error(`settling band posts failed: ${err.message}; no swap and no placement this tick`);
    }

    // 3-10.
    const m = await market({ state, mode, nowMs, strategy, ticks });
    // Stage 2 spec 4.3: a loss limit step 9 set during probation rolls the new version back now,
    // before any decision.
    state = await rollbackIfDue({ state: await getState(db, config), nowMs });

    // 11.
    const moved = await funding({ state, mode, nowMs, m, sendsBlocked });
    // Part B's Elysium gas for the band wallet, also under pause and kill; a no-op in Part A. A failure
    // is logged and never stops the tick.
    try {
      await bands.housekeeping();
    } catch (err) {
      if (err instanceof LockLostError) throw err;
      log.error(`band housekeeping failed: ${err.message}`);
    }

    // 12a. The band step (stage 3 spec §A6): removals even with no read, at most one post. A failure
    // is logged and never stops the tick (a lost lock does). The step says whether it moved capital
    // before it threw (err.bandMoved): then no swap follows, since step 9's row and balances are
    // stale; a step that moved nothing leaves the swap its tick. Not told, it counts as moved.
    let bandOut = { moved: false };
    if (!stopping) {
      try {
        bandOut = await bands.step({ state, swapMode: mode, m, nowMs, blocked: sendsBlocked || settleFailed, lockOrStop });
      } catch (err) {
        if (err instanceof LockLostError) throw err;
        bandOut = { moved: err.bandMoved !== false };
        log.error(`band step failed: ${err.message}; ${bandOut.moved ? 'it may have moved capital, so no swap this tick' : 'nothing moved'}`);
      }
    }

    // 12b. Not while paused, killed, stopping or behind an unsettled send. Nor live on a tick whose
    // funding or top-up moved money: step 3's balances are stale. Nor on a tick whose band step moved
    // capital (stage 3 review I11): step 9's balances and valuation, which size the swap, are stale
    // too. Step 9 already saved the portfolio; a fill is booked onto the row as stored (recordStep12).
    // Nor while the band book cannot be valued (stage 3 spec §A8.6: `m.val` null).
    // Nor while a rollback is due (final review item 2): the version it replaces breached a loss
    // limit, and must not trade again (once its daily-loss pause ends, say) before it is rolled back.
    const paused = activePauses(state, nowMs).length > 0 || (m && m.effective.suggest.pause_minutes > 0);
    const canTrade = m && m.val && !bandOut.moved && !sendsBlocked && !settleFailed && !paused && !rollbackDueOf(state) && !stopping && !(moved && mode === 'live') && (mode === 'paper' || ctxs.trading);
    if (canTrade) await trade({ state, mode, nowMs, m, strategy });

    // A loss limit that step 12's checks set rolls back as well, before the shadow decides; then the
    // shadow (stage 2 spec 4.2), on paper, on this tick's read and effective state.
    if (canTrade) state = await rollbackIfDue({ nowMs });
    if (m && !stopping) await shadowStep({ state, mode, nowMs, m, bandMoved: bandOut.moved });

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
      await applyCommands({ db, config, nowMs: now(), settleTrade: settleHook, log, bandRemoval });
      if (stopping) return stopped();
      const state = await getState(db, config);
      if (stopping) return stopped();
      await recover({ db, ctxs, log, mayResend: mayResendFor(state), poolInfo, now, config });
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
