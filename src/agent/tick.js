'use strict';
const os = require('os');
const crypto = require('crypto');
const { HOOK } = require('../montra/abi');
const { latestBlock, callView } = require('../montra/call');
const { sameAddress } = require('../montra/address');
const { SendError } = require('../send/sender');
const { buildAllowlist, guardAllowlist } = require('../send/allowlist');
const { resolvePool } = require('../market/pool');
const { toNum, toRaw } = require('../market/price');
const { codeKind } = require('../market/outside');
const { decideSignal } = require('../engine/signal');
const { decideCandle } = require('../engine/candleSignal');
const { ownTradesOf, excludedTradesOf, counterTraders, buildCandles, jitterFor, MINUTE } = require('../engine/candles');
const { filledTradesSince, hasPendingTrade, hasUnbookedTrade } = require('../db/trades');
const { quietPlan, lastActivityOf, decideQuiet, REASON: QUIET_REASON } = require('../engine/quietBuy');
const { unwindPlan, lastBuyOf, decideUnwind } = require('../engine/unwind');
const { readSupport, supportOverlay, supportTable } = require('../engine/support');
const { depthSizingOf } = require('../engine/depthSize');
const { buildProposal, waitProposal } = require('../engine/propose');
const { managedSignal, profitFloorRaw } = require('../engine/managedSignal');
const { paperFill } = require('../exec/paper');
const { liveSwap, BarredError } = require('../exec/live');
const { runFunding, fundingDue, checkFundingSetup, fundingFailure } = require('../funding/claim');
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
const { REPEAT_MS, checkProposal, decisionSig } = require('./checkContext');
const { createStrategyRuntime, baselineWarnings } = require('./strategyRuntime');
const { rollbackDueOf } = require('./commandShared');
const { createLimitEffects } = require('./limitEffects');
const { createPendingTrades } = require('./pendingTrades');
const { createMarketStep } = require('./marketStep');
const { createSupportStep } = require('./supportStep');
const { createModuleBStep } = require('./moduleBStep');
const { createModuleAStep } = require('./moduleAStep');
const { prepareManagedTrading } = require('./managedTrading');
const { runManagedLiquidity } = require('./paperLiquidityRuntime');
const { managedQuietSignal } = require('../engine/managedQuiet');
const { supportOffPatch, emitSupport } = require('./supportCommands');
const { createBurnStep } = require('../burn/step');
const { bpsOf } = require('../burn/book');
const { checkBurnStart } = require('../burn/guard');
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
function createAgent({ config, db, readRpc, sendCtxs = {}, wallets = {}, anthropicClient = null, paperHypeQuote = null,
  now = Date.now, sleep = defaultSleep, log, owner = defaultOwner() }) {
  const ctxs = { trading: sendCtxs.trading || null, fee: sendCtxs.fee || null };
  const tradingAddress = wallets.trading ? wallets.trading.address : null;
  const feeAddress = wallets.fee ? wallets.fee.address : null;
  // The wallets that are never outside flow: the owner's (config.excludedWallets, OWNER_ADDRESS
  // among them) and the fee wallet, whose key this agent holds, so its swaps are never the market's.
  const excludedWallets = Object.freeze([...new Set([...config.excludedWallets, ...(feeAddress ? [feeAddress.toLowerCase()] : [])])]);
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
  const managedOn = Boolean(config.managed && config.managed.mode !== 'off');
  const jitterSalt = crypto.randomBytes(32);
  // Keep the quiet interval, side, and sell size draws fixed while retrying after the same fill.
  const quietRolls = (lastFillSec) => {
    const h = crypto.createHmac('sha256', jitterSalt).update(`managed-quiet:${lastFillSec ?? 0}`).digest();
    const { quietIntervalMinSec, quietIntervalMaxSec } = config.managed;
    const span = quietIntervalMaxSec - quietIntervalMinSec;
    const intervalSec = quietIntervalMinSec + Math.round(span * (h.readUInt32BE(0) / 0xffffffff));
    return { intervalSec, size: h.readUInt32BE(4) / 0xffffffff, side: h.readUInt32BE(8) / 0x100000000 };
  };

  // The parts of the agent kept in their own files: the strategy versions (strategyRuntime.js),
  // the writes its runtime limits make (limitEffects.js), the live trades it books
  // (pendingTrades.js), and steps 3-10 (marketStep.js). init() hands them what it learns at start:
  // v1.0 and its ranges (setBaseline), the last day of snapshots (seedHistory), and the pool (with
  // the self-rebate share, for booking).
  const { setBaseline, reconcileVersions, loadStrategy, strategyView, loadShadow, rollbackIfDue } = createStrategyRuntime({ db, config, log, now });
  const { clampStoredLimits, applyEffects, lossLimits, rebaseline } = createLimitEffects({ db, config, log, now });
  const { setPool: setBookingPool, adoptOrphans, finishPendingTrades, finishUnbooked, recordStep12, settleHook } = createPendingTrades({ db, config, log, now, ctxs });
  const { setPool: setMarketPool, seedHistory, market, paperLiquidityRead } = createMarketStep({
    config, db, readRpc, anthropicClient, now, log, tradingAddress, rebaseline, lossLimits, excluded: excludedWallets,
  });
  // Support mode (supportStep.js): its start and its end, on each tick's valuation.
  const supportStep = createSupportStep({ db, config, log });
  // Module B's modes (moduleBStep.js; V2.0 8.2): the mode on each tick, before any decision. With
  // B_MODES off it answers null, and every decision is today's.
  const moduleBStep = createModuleBStep({ db, config, log, tradingAddress, excluded: excludedWallets });
  // Module A's scores, watch-only (moduleAStep.js; V2.0 9.2-9.7): a job once per closed chain minute
  // that the tick starts last and never waits for. It sends nothing, makes no RPC call and changes
  // no decision; without the lease it writes nothing. With A_SCORES off it does nothing.
  const moduleAStep = createModuleAStep({ db, config, log, now, tradingAddress, excluded: excludedWallets, canWrite: () => !lockLost });
  // The live burn (src/burn/step.js, step 12b): what live fills owe, burned from the trading wallet.
  const burnStep = createBurnStep({ db, config, log, readRpc, ctx: ctxs.trading, tradingAddress });
  // Live burns are on: LIVE_BURNS_ALLOWED with a BURN_PCT above 0 (held burn bytes need it to be
  // re-sent, and the send allowlist has its burn rule only then).
  const burnsOn = !managedOn && Boolean(config.burn && config.burn.liveAllowed) && bpsOf(config) > 0;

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
    const ledgerWallet = (await getPortfolio(db, 'live'))?.managed?.wallet;
    if (ledgerWallet && tradingAddress && !sameAddress(ledgerWallet, tradingAddress)) {
      throw new Error('the managed creator-fee ledger belongs to a different trading wallet; use a separate database for the new wallet');
    }
    const codeWarnings = await excludedWalletCode();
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
    // The burn's start checks (src/burn/guard.js): never the dev wallet with BURN_PCT above 0, and
    // never another trading wallet while the live burns owe for the last one's trades.
    await checkBurnStart({ db, readRpc, config, poolInfo: info, tradingAddress, storedInfo: state.info });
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
        // With live fee claims off, wallets.js loads no fee key on purpose, so recipient mode has no
        // fee wallet to check: say that, not a missing key (rehearsal 2026-12-08). Anything else as before.
        if (config.funding.mode === 'recipient' && !feeAddress) log.warn('funding setup: live fee claims are off in the environment (LIVE_FUNDING_ALLOWED=false), so the fee key is not loaded; no self-rebate is booked until they are on');
        else log.warn(`funding setup: ${err.message}; no self-rebate is booked`);
      }
    }
    const gasRoute = tradingAddress ? await gasRouteFor({ rpc: readRpc, poolInfo: info, config }) : null;
    const allowlist = buildAllowlist({
      poolInfo: info, tradingAddress, feeAddress, ownerAddress: config.ownerAddress,
      splitter: config.funding.mode === 'splitter' ? config.funding.splitter : null, gasRoute, burn: burnsOn,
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
    // `feeAddress` (null with no fee key loaded): the server marks its swaps as the owner's (GET /api/swaps).
    await patchState(db, {
      info: { version: VERSION, tradingAddress, feeAddress, pool: publicPool(info) }, learnRanges: learnRangesOf(v1Ranges),
      ...(state.strategy ? {} : { strategy: strategyStateOf(state) }),
    });
    await reconcileVersions(strategyStateOf(state).activeId);
    await clampStoredLimits(state);
    await seedHistory();
    // Last, after everything that can fail (a failed init is retried, and must not wrap twice nor
    // warn twice).
    for (const w of [...codeWarnings, ...baselineWarnings(config, v1.params)]) log.warn(w);
    setBaseline(v1Ranges, v1);
    installAllowlist(allowlist);
    // Each module keeps its own copy of poolInfo (and the booking module the rebate share): set here
    // once, in one synchronous run, and never reassigned. Keep it that way, or the copies drift.
    setBookingPool(info, rebateShare);
    setMarketPool(info);
    burnStep.setPool(info);
    poolInfo = info;
  }

  // init()'s look at each excluded wallet's code (review 2026-12-08, failclosed-4). Ingest names a
  // swap's trader by its transaction's sender, which a contract (a Safe, a smart account) never is:
  // a contract in EXCLUDED_WALLETS would never match its own swaps, and its trading would count as
  // outside flow. The start is refused for one, and for code that cannot be read; an EIP-7702
  // delegated account still sends its own transactions. OWNER_ADDRESS is excluded whether listed or
  // not, and was never refused for being a contract: it only warns. → the warnings, for init to log.
  async function excludedWalletCode() {
    const warnings = [];
    for (const address of config.excludedWallets) {
      const code = await readRpc.call('eth_getCode', [address, 'latest']);
      const kind = codeKind(code);
      if (kind === 'account' || kind === 'delegated') continue;
      const owner = address === config.ownerAddress;
      if (kind === null) {
        const why = `the code at ${address} could not be read (${JSON.stringify(code)}): whether its own swaps are left out is unknown`;
        if (owner) warnings.push(`OWNER_ADDRESS: ${why}`);
        else throw new Error(`EXCLUDED_WALLETS: ${why}`);
        continue;
      }
      const why = `${address} holds contract code: a swap's trader is its transaction's sender, never a contract, so its own swaps are never matched`;
      if (owner) warnings.push(`OWNER_ADDRESS ${why}; list the accounts that send its transactions in EXCLUDED_WALLETS`);
      else throw new Error(`EXCLUDED_WALLETS: ${why}; list the accounts that send its transactions instead`);
    }
    return warnings;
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
  // killed: trade and gas rows need mode 'live', funding rows need live funding, burn rows mode
  // 'live' with live burns on. Any other row is only observed (receipt, or a confirmed drop), never
  // re-sent; recover() then leaves it unsettled.
  function mayResendFor(state) {
    const killed = Boolean(state.kill);
    const swaps = modeOf({ config, state, tradingAddress }) === 'live';
    const fund = fundingLive({ config, state });
    return (row) => {
      if (killed) return false;
      const kind = String(row.cycle_id || '').split(':')[0];
      if (kind === 'trade') return swaps && (!managedOn || (row.leg === 'swap' && row.step === 'approve'));
      if (kind === 'gas') return swaps;
      if (kind === 'funding') return fund;
      if (kind === 'burn') return swaps && burnsOn;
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
          const doc = await runFunding({ ctxTrading: ctxs.trading, ctxFee: ctxs.fee, db, poolInfo, config, fundingId: await nextSeq(db, 'funding') });
          // A failed cycle is in the funding record only: the log says so once too (rehearsal 2026-12-08).
          if (doc && doc.status === 'failed') log.warn(fundingFailure(doc));
        } catch (err) {
          if (isBarred(err)) await setBarred(err, nowMs);
          else log.warn(`funding failed: ${err.message}`);
        }
      }
    }
    if (mode === 'live' && m && ctxs.trading && (!managedOn || !moved)) {
      await lockOrStop();
      if (stopping) return moved;
      try {
        const reservedQuoteRaw = BigInt(m.portfolio.managed?.availableQuoteRaw ?? 0);
        if (await topUpGas({ ctxTrading: ctxs.trading, poolInfo, config, db, balances: m.balances, reservedQuoteRaw })) moved = true;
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
  // 1-minute candles of the tape, this minute's jitter, then decideCandle. The owner's wallets and
  // the fee wallet (excludedWallets) are never outside flow nor counter-traders, and their own trades
  // in the tape go to decideCandle, which never trades against them (owner_move); while the tape's
  // swaps stop short of the read's block, one of theirs may be missing: null, and no trade
  // (swaps_behind). → { signal:
  // decideSignal's shape, counters }: the counter-traders go on to the checks, whose
  // OUTSIDE_TRADES_BETWEEN leaves them out too. `moduleB` is Module B's actions for this tick (null
  // with B_MODES off): with them decideCandle only takes a trade away or makes it smaller (V2.0 8.3),
  // and neither quiet buys nor the unwind run.
  async function candleSignal({ state, mode, m, strategy, depthCap, moduleB = null }) {
    const c = config.candle;
    const nowSec = m.read.blockTime;
    const memorySec = Math.max(c.memoryMin, c.counterLookbackMin) * 60;
    const rows = await filledTradesSince(db, { mode, sinceSec: nowSec - memorySec, quoteDecimals: poolInfo.quoteDecimals });
    const ownTrades = ownTradesOf(rows, { quoteOf: (t) => t.quote, sinceSec: nowSec - memorySec });
    const excluded = excludedWallets;
    const counters = counterTraders({
      swaps: m.tape.swaps, ownTrades, nowSec, reactSec: c.counterReactSec, minHits: c.counterMinHits, lookbackSec: c.counterLookbackMin * 60, ourAddress: tradingAddress, excluded,
    });
    const candles = buildCandles({
      points: m.tape.points, swaps: m.tape.swaps, ownTrades, nowSec, count: Math.max(c.dropCandles, c.upCandles), ourAddress: tradingAddress, counters, excluded,
    });
    const signal = decideCandle({
      candles, mid: m.read.mid, nowSec, ownTrades, ownerTrades: m.tape.complete === true ? excludedTradesOf({ swaps: m.tape.swaps, excluded }) : null,
      jitter: jitterFor(Math.floor(nowSec / MINUTE), jitterSalt, { delayMaxSec: c.delayMaxSec, sizePct: c.sizeJitterPct }),
      settings: c, capitalQuote: m.val.capitalQuote, tokenValueShare: m.val.tokenValueShare, effective: m.effective, engine: config.engine,
      limits: runtimeLimitsOf(state), strategy: strategy.view, depthCap, moduleB,
    });
    // Quiet-period buys (quietBuy.js) and the inventory unwind (unwind.js), at most one of them on:
    // only when the candles show no move, and nobody has traded for the drawn wait.
    const out = (s) => ({ signal: s, counters });
    if (signal.action !== 'wait' || signal.reason !== 'no_move') return out(signal);
    if (moduleB) return out(signal); // B_MODES refuses QUIET_BUYS and UNWIND (config.js): held here too
    if (!config.quiet.enabled && !(config.unwind && config.unwind.enabled)) return out(signal);
    const lastActivitySec = lastActivityOf({ swaps: m.tape.swaps, ownTrades, fallbackSec: m.tape.points.length ? m.tape.points[0].blockTime : nowSec });
    if (config.unwind && config.unwind.enabled) {
      const unwind = decideUnwind({
        settings: config.unwind, nowSec, lastActivitySec, lastBuySec: lastBuyOf(ownTrades), plan: unwindPlan(lastActivitySec, jitterSalt, config.unwind), mid: m.read.mid,
        capitalQuote: m.val.capitalQuote, tokenValueShare: m.val.tokenValueShare, effective: m.effective, engine: config.engine, limits: runtimeLimitsOf(state), depthCap,
      });
      return out(unwind || signal);
    }
    const plan = quietPlan(lastActivitySec, jitterSalt, config.quiet);
    if (!(nowSec - lastActivitySec >= plan.waitSec)) return out(signal);
    const quiet = decideQuiet({
      settings: config.quiet, nowSec, lastActivitySec, plan, spent24hQuote: await quietSpent(mode, nowMsOf(m)), mid: m.read.mid, ownTrades, candle: c,
      capitalQuote: m.val.capitalQuote, tokenValueShare: m.val.tokenValueShare, effective: m.effective, engine: config.engine,
      limits: runtimeLimitsOf(state), strategy: strategy.view, depthCap,
    });
    return out(quiet || signal);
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
  // `moduleB` is Module B's actions for this tick (null with B_MODES off): the candle strategy and the
  // `state` check read them, and each decision carries the mode it was made in (V2.0 8.2).
  // → true once it executed (a swap or a paper fill was tried, whatever came of it).
  async function trade({ state, mode, nowMs, m, strategy, depthCap = null, moduleB = null, managed = null }) {
    const { read, balances, val, effective, ref, portfolio } = m;
    let base = { mode, versionId: strategy.id, blockNumber: read.blockNumber, mid: read.mid, ref: ref ? ref.value : null, effective };
    if (moduleB) base = { ...base, moduleB: { mode: moduleB.mode, group: moduleB.group, causes: [...moduleB.causes] } };
    if (managed) base.managed = managed.summary;
    // Support mode's overlay (support spec 4): null while it is off or not started, and then the
    // decision and the checks are today's. Its table goes to the `state` check as well.
    const support = candleMode ? null : supportOverlay(readSupport(state.support), config);
    const stateTable = support || candleMode ? supportTable(strategy.view.table) : strategy.view.table;
    const rolls = managed ? quietRolls(managed.ledger?.quiet?.lastFillSec) : null;
    let proposal;
    let paperQuoteCapRaw = null;
    let limits = runtimeLimitsOf(state);
    let fullProposal = null; // a trade Module B shrank, at the size the candle strategy chose
    let counters = null; // the candle strategy's counter-traders; none are known to the band one
    try {
      let signal;
      if (managed) {
        counters = managed.counters;
        // The quiet swap's HYPE cap in quote units, on a quote that is not HYPE: on paper and live alike,
        // wherever the agent was given a reader. A read that fails makes no trade this tick.
        if (paperHypeQuote && !poolInfo.quoteIsNative && config.managed.quietSwapQuote > 0) {
          const hype = config.managed.quietSwapQuote;
          paperQuoteCapRaw = await paperHypeQuote({ poolInfo, blockNumber: read.blockNumber, hypeRaw: toRaw(hype, 18) });
          if (!(typeof paperQuoteCapRaw === 'bigint' && paperQuoteCapRaw > 0n)) throw new Error('paper HYPE quote cap unavailable');
          const cap = toNum(paperQuoteCapRaw, poolInfo.quoteDecimals);
          limits = { ...limits, maxTradeQuote: Math.min(limits.maxTradeQuote ?? Infinity, cap) };
          base = { ...base, paperQuoteCapRaw: paperQuoteCapRaw.toString() };
        }
        const inputs = {
          ledger: managed.ledger, funds: managed.funds, market: managed.market, effective, engine: config.engine,
          limits, strategy: strategy.view, stateTable, depthCap, capitalQuote: val.capitalQuote,
          tokenValueShare: val.tokenValueShare, maxTokenPct: config.candle.maxTokenPct, read, poolInfo,
        };
        const ordinary = managedSignal(inputs);
        const sizeFactor = jitterFor(Math.floor(read.blockTime / MINUTE), jitterSalt, { delayMaxSec: 0, sizePct: config.managed.quietSizeJitterPct }).size;
        const quiet = managedQuietSignal({ ...inputs, maxQuote: config.managed.quietSwapQuote, paperQuoteCapRaw, tape: m.tape, ourAddress: tradingAddress, sizeFactor,
          sizeRange: config.managed.quietSizeRange, feeCapPct: config.managed.quietFeeCapPct, ladder: config.managed.quietLadder, rolls });
        const candidate = ordinary.action !== 'wait' || !quiet || quiet.reason === 'managed_quiet_activity' ||
          quiet.reason === 'managed_quiet_history' ? ordinary : quiet;
        const waitReason = config.managed.mode === 'observe' ? 'managed_observe' : managed.liquidityOpen ? 'managed_liquidity_open' : null;
        managed.summary.candidate = candidate.action;
        managed.summary.candidateReason = candidate.reason;
        await patchState(db, { 'managedTrading.summary.candidate': candidate.action, 'managedTrading.summary.candidateReason': candidate.reason });
        signal = waitReason ? { ...candidate, action: 'wait', reason: waitReason, managed: null } : candidate;
      } else if (candleMode) ({ signal, counters } = await candleSignal({ state, mode, m, strategy, depthCap, moduleB }));
      else signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits: runtimeLimitsOf(state), strategy: strategy.view, support, depthCap });
      if (signal.depthCapQuote !== undefined) base = { ...base, depthCapQuote: signal.depthCapQuote };
      proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
      if (paperQuoteCapRaw && proposal.action !== 'wait' &&
          (proposal.action === 'buy' ? proposal.amountInRaw : proposal.expectedOutRaw) > paperQuoteCapRaw) {
        proposal = waitProposal(signal, read, 'managed_paper_quote_cap');
      }
      if (signal.managed && proposal.action !== 'wait') {
        if (signal.managed.kind === 'profit') {
          const floor = profitFloorRaw(portfolio.managed, proposal.amountInRaw);
          if (proposal.expectedOutRaw < floor) proposal = waitProposal(signal, read, 'managed_profit_below_2x');
          else if (proposal.minOutRaw < floor) proposal.minOutRaw = floor;
        }
        if (proposal.action !== 'wait') proposal.managed = signal.managed;
      }
      if (signal.full && proposal.action !== 'wait') {
        fullProposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal: { ...signal, ...signal.full }, balances, engine: config.engine });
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
    // pauses, this row, and the active version's state table. Our own swaps, the excluded wallets'
    // and the counter-traders' are not the outside trades opposite_side_gap waits for.
    const checkArgs = {
      db, config, poolInfo, mode, read, readAt: m.readAt, now, limits, state, effective,
      capitalQuote: val.capitalQuote, portfolio, balances, stateTable, support, ourAddress: tradingAddress, counters, excluded: excludedWallets,
      moduleB: managed ? null : moduleB, tape: m.tape, managedMarket: managed?.market ?? null, paperQuoteCapRaw,
      quietRolls: rolls, tokenValueShare: val.tokenValueShare,
    };
    // Module B only ever takes a trade away or shrinks it (V2.0 8.3; Module B plan, "Spec points" 24).
    // A trade it shrank must first pass every check at its full size: the size checks refuse more as
    // a trade grows, so a smaller one could pass a check the full one fails. A refusal at the full
    // size is the decision, and nothing trades. Only a failing check carries an effect.
    if (fullProposal) {
      if (fullProposal.action === 'wait') {
        await writeDecision({ ...base, proposal: fullProposal, outcome: 'wait' }, nowMs);
        return;
      }
      const full = await checkProposal({ ...checkArgs, proposal: fullProposal });
      if (!full.ok) {
        await applyEffects(full.effects || [], { mode, nowMs });
        await writeDecision({ ...base, proposal: fullProposal, checks: full.results, outcome: 'blocked' }, nowMs);
        return;
      }
    }
    const checks = await checkProposal({ ...checkArgs, proposal });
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
    let wait = null;
    try {
      fill = mode === 'live'
        ? await liveSwap({ ctx: ctxs.trading, db, poolInfo, proposal, decisionId: decision.id, config })
        : await paperFill({ rpc: readRpc, poolInfo, proposal, latencySec: config.paper.latencySec, waitForBlock, from: tradingAddress });
      if (fill?.approvalOnly) {
        fill = null;
        wait = waitProposal(proposal, read, 'managed_approval_recheck');
      }
    } catch (err) {
      error = err.message;
      if (isBarred(err)) await setBarred(err, nowMs);
      else log.warn(`${mode} fill failed: ${err.message}`);
    }
    const outcome = fill ? `${mode}_${fill.status}` : wait ? 'wait' : 'error';
    if (!decision) decision = strip(await insertDecision(db, { ...fields, outcome, error }));
    lastWritten = { sig: null, at: nowMs };
    await recordStep12({ mode, decision, fill, outcome, error, versionId: strategy.id, wait });
    log.info(`decision #${decision.id}: ${proposal.action} ${outcome}`);
    return true; // it executed: no burn this tick (step 12b)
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
        excluded: excludedWallets,
      });
    } catch (err) {
      log.warn(`shadow ${shadowId}: ${err.message}`);
      return null;
    }
  }

  // Step 12b: the live burn (src/burn/step.js). A failure is logged and never stops the tick; a lost
  // lock does, and a bar pauses the agent as any send's does. The lock is renewed just before the send.
  async function burn({ mode, nowMs, ready }) {
    try {
      await burnStep.run({ mode, nowMs, ready, beforeSend: async () => { await lockOrStop(); return !stopping; } });
    } catch (err) {
      if (err instanceof LockLostError) throw err;
      if (isBarred(err)) await setBarred(err, nowMs);
      else log.warn(`burn step failed: ${err.message}`);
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
    // A live decision a crash or a failed write left with no trade gets its pending trade first
    // (adoptOrphans), even behind an unsettled send: until then no check sees its swap.
    let sendsBlocked = false;
    let settleFailed = false;
    if (mode === 'live' || fundingLive({ config, state })) {
      const r = await recover({ db, ctxs, log, mayResend: recipientKnown ? mayResendFor(state) : () => false, poolInfo, now, config, read: readRpc });
      sendsBlocked = r.unsettled > 0;
      if (ctxs.trading) {
        try {
          await adoptOrphans();
          if (!sendsBlocked) await finishPendingTrades();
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
    if (managedOn && !sendsBlocked && !settleFailed) {
      settleFailed = (await hasPendingTrade(db, mode)) || (await hasUnbookedTrade(db, mode));
    }

    // 3-10.
    const m = await market({ state, mode, nowMs, strategy, ticks });
    // Stage 2 spec 4.3: a loss limit step 9 set during probation rolls the new version back now,
    // before any decision.
    state = await rollbackIfDue({ state: await getState(db, config), nowMs });
    // Support mode (support spec 6.2): its start, or its end (a kill, the budget spent), on this
    // tick's valuation, before funding counts on it and before any decision.
    state = await supportStep({ state, mode, nowMs, m, settled: !sendsBlocked && !settleFailed });
    // Module B's mode (V2.0 8.2, 8.9) on every tick, a paused one and one whose read failed too: its
    // causes and its hold run on. null with B_MODES off.
    let moduleB = null;
    ({ state, moduleB } = await moduleBStep({ state, nowMs, m }));

    const managed = managedOn ? await prepareManagedTrading({
      db, config, state, mode, moduleB, m, poolInfo, ourAddress: tradingAddress, excluded: excludedWallets, nowMs,
      settled: !sendsBlocked && !settleFailed, fundLive: fundingLive({ config, state }), lockOrStop,
    }) : null;

    // 11.
    const moved = await funding({ state, mode, nowMs, m, sendsBlocked: sendsBlocked || (managedOn && settleFailed) });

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
    const paused = activePauses(state, nowMs).length > 0 || (!managedOn && m && m.effective.suggest.pause_minutes > 0);
    const settled = !sendsBlocked && !settleFailed && !paused && !rollbackDueOf(state) && !stopping && !(moved && mode === 'live');
    const canTrade = m && settled && (mode === 'paper' || ctxs.trading);
    let liquidity = null;
    if (managedOn || m?.portfolio.managedLiquidity?.position || state.managedTrading?.summary?.liquidity?.open) {
      liquidity = await runManagedLiquidity({
        db, config, mode, m, observation: paperLiquidityRead(), market: managed?.market, poolInfo,
        placementAllowed: Boolean(canTrade), settled: !sendsBlocked && !settleFailed && !stopping,
        excluded: excludedWallets, tradingAddress, lockOrStop,
      });
      if (managed) {
        managed.liquidityOpen = mode === 'paper' && liquidity.open;
        managed.summary.liquidity = liquidity;
        await patchState(db, { 'managedTrading.summary.liquidity': liquidity });
      }
    }
    const traded = canTrade && !liquidity?.moved && (managed || !liquidity?.open)
      ? await trade({ state, mode, nowMs, m, strategy, depthCap, moduleB, managed }) : false;

    // A loss limit that step 12's checks set rolls back as well, before the shadow decides; then the
    // shadow (stage 2 spec 4.2), on paper, on this tick's read and effective state.
    if (canTrade) state = await rollbackIfDue({ nowMs });
    // The shadow replays the band strategy: it does not run beside the candle strategy.
    if (m && !stopping && !candleMode) await shadowStep({ state, mode, nowMs, m, depthCap });

    // 12b. The live burn, only on a tick that neither traded nor moved money, with nothing unsettled,
    // no pause, kill or rollback due, and not stopping (the step checks the rest itself).
    if (!managedOn) await burn({ mode, nowMs, ready: Boolean(m) && !sendsBlocked && !settleFailed && !paused && !rollbackDueOf(state) && !stopping && !moved && !traded });

    // 13. With SIZE_TO_DEPTH on, what this tick's cap came from, for the status (depth sizing spec 6);
    // with it off the state gets nothing new.
    const shown = sizing ? { depthSizing: { targetBps: sizing.targetBps, probeQuote: sizing.probeQuote, buyCapQuote: sizing.cap.buy, sellCapQuote: sizing.cap.sell } } : {};
    await patchState(db, { lastTickAt: new Date(nowMs), ...shown });
    await lockOrStop();
    log.debug(`tick ${ticks} ${mode}${m ? ` mid ${m.read.mid}` : ' (no read)'}`);
    // 14. Module A (V2.0 9.2-9.7): starts the closed minute's evaluation and returns at once; its
    // work runs beside the next ticks. It never throws. Not once the agent is stopping.
    if (!stopping) moduleAStep.maybeRun({ nowMs, m, state, mode, poolInfo });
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
      if (!lockLost) await moduleAStep.settled(); // the minute in flight, at most its budgets more
      moduleAStep.close(); // nothing more starts or is written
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
      await recover({ db, ctxs, log, mayResend: mayResendFor(state), poolInfo, now, config, read: readRpc });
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

  return { owner, start, stop, tick, strategyView, moduleASettled: moduleAStep.settled };
}

module.exports = { createAgent, LockLostError, LEASE_MS };
