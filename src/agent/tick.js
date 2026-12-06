'use strict';
const os = require('os');
const crypto = require('crypto');
const { HOOK } = require('../montra/abi');
const { latestBlock, callView } = require('../montra/call');
const { sameAddress } = require('../montra/address');
const { SendError } = require('../send/sender');
const { buildAllowlist, guardAllowlist } = require('../send/allowlist');
const { resolvePool } = require('../market/pool');
const { decideSignal } = require('../engine/signal');
const { decideCandle } = require('../engine/candleSignal');
const { ownTradesOf, counterTraders, buildCandles, jitterFor, MINUTE } = require('../engine/candles');
const { filledTradesSince } = require('../db/trades');
const { quietPlan, lastActivityOf, decideQuiet, REASON: QUIET_REASON } = require('../engine/quietBuy');
const { unwindPlan, lastBuyOf, decideUnwind } = require('../engine/unwind');
const { readSupport, supportOverlay, supportTable } = require('../engine/support');
const { depthSizingOf } = require('../engine/depthSize');
const { buildProposal } = require('../engine/propose');
const { paperFill } = require('../exec/paper');
const { liveSwap, BarredError } = require('../exec/live');
const { runFunding, fundingDue, checkFundingSetup } = require('../funding/claim');
const { topUpGas, gasRouteFor } = require('../funding/gas');
const { nextSeq } = require('../db/counters');
const { acquireLock, renewLock, releaseLock, LOCK_ID } = require('../db/lock');
const { getState, patchState, activePauses } = require('../db/state');
const { emitEvent } = require('../db/events');
const { runningFunding } = require('../db/funding');
const { insertDecision } = require('../db/decisions');
const { runtimeLimitsOf } = require('../risk/limits');
const { applyCommands, modeOf, fundingLive, emitStatus } = require('./commands');
const { recover } = require('./recover');
const { runShadow } = require('./shadow');
const { REPEAT_MS, checkProposal, decisionSig } = require('./checkContext');
const { createStrategyRuntime, baselineWarnings } = require('./strategyRuntime');
const { rollbackDueOf } = require('./commandShared');
const { createLimitEffects } = require('./limitEffects');
const { createPendingTrades } = require('./pendingTrades');
const { createMarketStep } = require('./marketStep');
const { createSupportStep } = require('./supportStep');
const { supportOffPatch, emitSupport } = require('./supportCommands');
const { validateParams } = require('../strategy/params');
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
  // The candle strategy (candle strategy spec 5): on, and the secret this process draws for its
  // jitter. Never stored and never logged: the delays and sizes cannot be worked out from outside.
  const candleMode = config.strategyMode === 'candle';
  const jitterSalt = crypto.randomBytes(32);

  // The parts of the agent kept in their own files: the strategy versions (strategyRuntime.js),
  // the writes its runtime limits make (limitEffects.js), the live trades it books
  // (pendingTrades.js), and steps 3-10 (marketStep.js). init() hands them what it learns at start:
  // v1.0 and its ranges (setBaseline), the last day of snapshots (seedHistory), and the pool (with
  // the self-rebate share, for booking).
  const { setBaseline, reconcileVersions, loadStrategy, strategyView, loadShadow, rollbackIfDue } = createStrategyRuntime({ db, config, log, now });
  const { clampStoredLimits, applyEffects, lossLimits, rebaseline } = createLimitEffects({ db, config, log, now });
  const { setPool: setBookingPool, finishPendingTrades, finishUnbooked, recordStep12, settleHook } = createPendingTrades({ db, config, log, now, ctxs });
  const { setPool: setMarketPool, seedHistory, market } = createMarketStep({
    config, db, readRpc, anthropicClient, now, log, tradingAddress, rebaseline, lossLimits,
  });
  // Support mode (supportStep.js): its start and its end, on each tick's valuation.
  const supportStep = createSupportStep({ db, config, log });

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
    // The kill turns support mode off in the same write (support spec 3).
    const off = supportOffPatch(s, 'kill', new Date(nowMs));
    await patchState(db, { kill: { reason, at: new Date(nowMs), by: 'agent' }, ...off });
    await emitStatus(db, config, { reason: 'recipient_is_trading' });
    if (Object.keys(off).length) await emitSupport(db);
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

  // The candle strategy's decision on this tick (candle strategy spec 3): our own filled trades of
  // this mode (a paper trade is not on the chain), the traders who trade against them, the closed
  // 1-minute candles of the tape, this minute's jitter, then decideCandle. → decideSignal's shape.
  async function candleSignal({ state, mode, m, strategy, depthCap }) {
    const c = config.candle;
    const nowSec = m.read.blockTime;
    const memorySec = Math.max(c.memoryMin, c.counterLookbackMin) * 60;
    const rows = await filledTradesSince(db, { mode, sinceSec: nowSec - memorySec, quoteDecimals: poolInfo.quoteDecimals });
    const decisionIds = rows.map((t) => t.decisionId).filter((id) => Number.isSafeInteger(id));
    if (decisionIds.length) {
      const decisions = await db.collection('decisions').find(
        { id: { $in: decisionIds } },
        { projection: { _id: 0, id: 1, 'proposal.reason': 1 } },
      ).toArray();
      const reasons = new Map(decisions.map((d) => [d.id, d.proposal && d.proposal.reason]));
      for (const row of rows) {
        const reason = reasons.get(row.decisionId);
        if (reason) row.reason = reason;
      }
    }
    const ownTrades = ownTradesOf(rows, { quoteOf: (t) => t.quote, sinceSec: nowSec - memorySec });
    const counters = counterTraders({
      swaps: m.tape.swaps, ownTrades, nowSec, reactSec: c.counterReactSec, minHits: c.counterMinHits, lookbackSec: c.counterLookbackMin * 60, ourAddress: tradingAddress,
    });
    const candles = buildCandles({
      points: m.tape.points, swaps: m.tape.swaps, ownTrades, nowSec, count: Math.max(c.dropCandles, c.upCandles), ourAddress: tradingAddress, counters,
    });
    const signal = decideCandle({
      candles, mid: m.read.mid, nowSec, ownTrades, jitter: jitterFor(Math.floor(nowSec / MINUTE), jitterSalt, { delayMaxSec: c.delayMaxSec, sizePct: c.sizeJitterPct }),
      settings: c, capitalQuote: m.val.capitalQuote, tokenValueShare: m.val.tokenValueShare, effective: m.effective, engine: config.engine,
      limits: runtimeLimitsOf(state), strategy: strategy.view, depthCap,
    });
    // Quiet-period buys (quietBuy.js) and the inventory unwind (unwind.js) share the no-move path.
    // When both are enabled, an actionable unwind sell wins; if there is no unwind to do, quiet
    // buys can still run. Never return one feature's wait before giving the other a chance.
    if (signal.action !== 'wait' || signal.reason !== 'no_move') return signal;
    if (!config.quiet.enabled && !(config.unwind && config.unwind.enabled)) return signal;
    const lastActivitySec = lastActivityOf({ swaps: m.tape.swaps, ownTrades, fallbackSec: m.tape.points.length ? m.tape.points[0].blockTime : nowSec });
    let unwind = null;
    if (config.unwind && config.unwind.enabled) {
      unwind = decideUnwind({
        settings: config.unwind, nowSec, lastActivitySec, lastBuySec: lastBuyOf(ownTrades), ownTrades, plan: unwindPlan(lastActivitySec, jitterSalt, config.unwind), mid: m.read.mid,
        capitalQuote: m.val.capitalQuote, tokenValueShare: m.val.tokenValueShare, effective: m.effective, engine: config.engine, limits: runtimeLimitsOf(state), depthCap,
      });
      if (unwind && unwind.action !== 'wait') return unwind;
    }
    if (config.quiet.enabled) {
      const plan = quietPlan(lastActivitySec, jitterSalt, config.quiet);
      if (nowSec - lastActivitySec >= plan.waitSec) {
        const quiet = decideQuiet({
          settings: config.quiet, nowSec, lastActivitySec, plan, spent24hQuote: await quietSpent(mode, nowMsOf(m)), mid: m.read.mid, ownTrades, candle: c,
          capitalQuote: m.val.capitalQuote, tokenValueShare: m.val.tokenValueShare, effective: m.effective, engine: config.engine,
          limits: runtimeLimitsOf(state), strategy: strategy.view, depthCap,
        });
        if (quiet && quiet.action !== 'wait') return quiet;
      }
    }
    return signal;
  }

  // What quiet-period buys of this mode spent over the last 24 h: the decisions that carry their
  // reason and filled, or are still on their way (a pending one counts: fail closed).
  const nowMsOf = (m) => m.read.blockTime * 1000;
  async function quietSpent(mode, nowMs) {
    const rows = await db.collection('decisions').find({
      mode, at: { $gte: new Date(nowMs - 24 * HOUR_MS) }, outcome: { $in: [`${mode}_filled`, 'live_pending'] }, 'proposal.reason': { $regex: `^${QUIET_REASON}` },
    }, { projection: { _id: 0, 'proposal.amountInQuote': 1 } }).toArray();
    return rows.reduce((a, d) => a + (Number(d.proposal && d.proposal.amountInQuote) || 0), 0);
  }

  // Step 12: propose, check, execute. With STRATEGY_MODE=candle the decision is the candle
  // strategy's (candleSignal), read with support mode's state table (trending_down buys at half
  // size), and support mode's own overlay is not applied; everything after the decision is the same. A fill is booked and saved as it is recorded (recordStep12).
  // Every decision and trade it writes carries the strategy version it ran (stage 2 spec 3.2).
  // `depthCap` is depth sizing's cap for this tick (null while SIZE_TO_DEPTH is off). A decision
  // that applied one records it as depthCapQuote (depth sizing spec 6).
  async function trade({ state, mode, nowMs, m, strategy, depthCap = null }) {
    const { read, balances, val, effective, ref, portfolio } = m;
    let base = { mode, versionId: strategy.id, blockNumber: read.blockNumber, mid: read.mid, ref: ref ? ref.value : null, effective };
    // Support mode's overlay (support spec 4): null while it is off or not started, and then the
    // decision and the checks are today's. Its table goes to the `state` check as well.
    const support = candleMode ? null : supportOverlay(readSupport(state.support), config);
    const stateTable = support || candleMode ? supportTable(strategy.view.table) : strategy.view.table;
    let proposal;
    try {
      const signal = candleMode ? await candleSignal({ state, mode, m, strategy, depthCap }) : decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits: runtimeLimitsOf(state), strategy: strategy.view, support, depthCap });
      if (signal.depthCapQuote !== undefined) base = { ...base, depthCapQuote: signal.depthCapQuote };
      proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
    } catch (err) {
      await writeDecision({ ...base, proposal: null, outcome: 'error', error: err.message }, nowMs);
      return;
    }
    if (proposal.action === 'wait') {
      await writeDecision({ ...base, proposal, outcome: 'wait' }, nowMs);
      return;
    }
    // Every check (spec 5.2) on this mode's whole history (every version's trades), the agent's
    // pauses, this row, and the active version's state table.
    const checks = await checkProposal({
      db, config, poolInfo, mode, read, readAt: m.readAt, now, proposal, limits: runtimeLimitsOf(state), state, effective,
      capitalQuote: val.capitalQuote, portfolio, balances, stateTable, support,
    });
    await applyEffects(checks.effects || [], { mode, nowMs });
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
        : await paperFill({ rpc: readRpc, poolInfo, proposal, latencySec: config.paper.latencySec, waitForBlock, from: tradingAddress });
    } catch (err) {
      error = err.message;
      if (isBarred(err)) await setBarred(err, nowMs);
      else log.warn(`${mode} fill failed: ${err.message}`);
    }
    const outcome = fill ? `${mode}_${fill.status}` : 'error';
    if (!decision) decision = strip(await insertDecision(db, { ...fields, outcome, error }));
    lastWritten = { sig: null, at: nowMs };
    await recordStep12({ mode, decision, fill, outcome, error, versionId: strategy.id });
    log.info(`decision #${decision.id}: ${proposal.action} ${outcome}`);
  }

  // Stage 2 spec 4.2: the shadow's decision on this tick's market read and effective state, on
  // paper. It gets the read RPC only, never a send context. A failure is logged and never stops the
  // tick; a lost lock does. The state is read again: step 12 may have paused the agent. While a
  // rollback is due it is paused as the agent is (final review item 2).
  // `depthCap` is the main decision's depth sizing cap: the shadow gets the same (depth sizing spec 5.1).
  async function shadowStep({ state, mode, nowMs, m, depthCap = null }) {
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
        limits: runtimeLimitsOf(current), paused: activePauses(current, nowMs).length > 0 || m.effective.suggest.pause_minutes > 0 || Boolean(rollbackDueOf(current)),
        // A new trial starts from the balances of the row the agent trades on (paper, or live when
        // it trades live): the row it will be compared against (final review item 3).
        seedBalances: { quoteRaw: m.portfolio.quoteRaw, tokenRaw: m.portfolio.tokenRaw }, nowMs, now, readRpc, waitForBlock, from: tradingAddress, depthCap,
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

    // 3-10.
    const m = await market({ state, mode, nowMs, strategy, ticks });
    // Stage 2 spec 4.3: a loss limit step 9 set during probation rolls the new version back now,
    // before any decision.
    state = await rollbackIfDue({ state: await getState(db, config), nowMs });
    // Support mode (support spec 6.2): its start, or its end (a kill, the budget spent), on this
    // tick's valuation, before funding counts on it and before any decision.
    state = await supportStep({ state, mode, nowMs, m, settled: !sendsBlocked && !settleFailed });

    // 11.
    const moved = await funding({ state, mode, nowMs, m, sendsBlocked });

    // Depth sizing (depth sizing spec 5.3): the cap, once per tick, from the depth the rules read, the
    // amount it was taken at, the effective MAX_IMPACT_BPS and the active version's THIN_IMPACT_BPS.
    // Null while SIZE_TO_DEPTH is off (every decision is today's); on, a stale or missing probe gives
    // { buy: null, sell: null }, and a decision then waits no_depth. The shadow gets the same cap.
    // A tick whose market read failed has no probe: no cap (and no decision either).
    const sizing = depthSizingOf({
      settings: config.depthSizing, ...(m ? m.probe : {}),
      maxImpactBps: runtimeLimitsOf(state).maxImpactBps, thinImpactBps: { ...config.intel, ...strategy.view.classifier }.thinImpactBps,
    });
    const depthCap = sizing ? sizing.cap : null;

    // 12. Not while paused, killed, stopping or behind an unsettled send. Nor live on a tick whose
    // funding or top-up moved money: step 3's balances are stale. Step 9 already saved the portfolio;
    // a fill is booked onto the row as stored (recordStep12).
    // Nor while a rollback is due (final review item 2): the version it replaces breached a loss
    // limit, and must not trade again (once its daily-loss pause ends, say) before it is rolled back.
    const paused = activePauses(state, nowMs).length > 0 || (m && m.effective.suggest.pause_minutes > 0);
    const canTrade = m && !sendsBlocked && !settleFailed && !paused && !rollbackDueOf(state) && !stopping && !(moved && mode === 'live') && (mode === 'paper' || ctxs.trading);
    if (canTrade) await trade({ state, mode, nowMs, m, strategy, depthCap });

    // A loss limit that step 12's checks set rolls back as well, before the shadow decides; then the
    // shadow (stage 2 spec 4.2), on paper, on this tick's read and effective state.
    if (canTrade) state = await rollbackIfDue({ nowMs });
    // The shadow replays the band strategy: it does not run beside the candle strategy.
    if (m && !stopping && !candleMode) await shadowStep({ state, mode, nowMs, m, depthCap });

    // 13. With SIZE_TO_DEPTH on, what this tick's cap came from, for the status (depth sizing spec 6);
    // with it off the state gets nothing new.
    const shown = sizing ? { depthSizing: { targetBps: sizing.targetBps, probeQuote: sizing.probeQuote, buyCapQuote: sizing.cap.buy, sellCapQuote: sizing.cap.sell } } : {};
    await patchState(db, { lastTickAt: new Date(nowMs), ...shown });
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
