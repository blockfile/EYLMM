'use strict';
const { readPool, readBalances, quoteExactInAt } = require('../market/pool');
const { probeDepth } = require('../market/depth');
const { ingestSwaps } = require('../market/ingest');
const { computeMetrics, keepSince, OURS_BY } = require('../market/metrics');
const { detectAnomalies } = require('../market/anomalies');
const { toRaw } = require('../market/price');
const { classifyByRules, depthMaxAgeSec } = require('../intel/rules');
const { mergeStates } = require('../intel/merge');
const { createIntel } = require('../intel/claude');
const { buildSummary } = require('../intel/summary');
const { updateRef } = require('../engine/reference');
const { newPortfolio, valuation, rollDay, rollTrading, utcDay } = require('../exec/portfolio');
const { openingTickOf } = require('../bands/ladder');
const { NO_USABLE_PRICE } = require('../bands/valueBook');
const { patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { insertSnapshot, latestSnapshot, snapshotsSince, insertAnomalies, liveAnomalies } = require('../db/market');
const { swapsSince } = require('../db/swaps');
const { latestIntel } = require('../db/intel');
const { latestTrackRecord } = require('../learn/trackRecord');
const { hasPendingTrade, hasUnbookedTrade } = require('../db/trades');
const { decisionsPage } = require('../db/decisions');
const { getPortfolio, savePortfolio, upsertDaily } = require('../db/portfolio');
const { createSendsRepo } = require('../db/sends');
const { runtimeLimitsOf } = require('../risk/limits');
const { emitStatus } = require('./commands');
const { paperBalances } = require('./checkContext');

// Steps 3-10 of the tick, for tick.js: the pool read and balances, the swaps since the cursor,
// depth, metrics and anomalies, the reference price, Claude's read and the merge, the valuation
// with the loss limits, and the snapshot. What one tick leaves for the next is kept here.

const DAY_MS = 86_400_000;

const { strip } = require('./strip');
// The engine settings Claude is shown: config.engine with the active version's knobs in place of
// the environment's (stage 2 spec 3.2). Same keys as stage 1, so the baseline's input is unchanged.
const engineFor = (engine, view) => ({ ...engine, refHalflifeMin: view.refHalflifeMin, edgeBps: view.edgeBps, targetTokenPct: view.targetTokenPct });

// The band book on the snapshot (stage 3 spec §A6 step 10), strings for amounts.
const bandsSnapshot = (valued, val, capPct) => ({
  valueQuote: val.bandBookQuote, capPct: Number.isFinite(capPct) ? capPct : null, rho: val.rho,
  idleQuoteRaw: String(valued.book.idle.quoteRaw), idleTokenRaw: String(valued.book.idle.tokenRaw),
  positionsQuoteRaw: String(valued.book.positions.quoteRaw), positionsTokenRaw: String(valued.book.positions.tokenRaw),
  uncollectedQuoteRaw: String(valued.book.uncollected.quoteRaw), uncollectedTokenRaw: String(valued.book.uncollected.tokenRaw),
  degraded: Boolean(valued.degraded),
});

// One per agent. init() seeds the history (seedHistory) and gives it the pool (setPool); tick()
// passes its tick count to market(). `bands` is the band runtime (src/bands/runtime.js): step 4's
// detection, step 6's own liquidity and step 9's band book. → the functions tick.js calls.
function createMarketStep({ config, db, readRpc, anthropicClient, now, log, tradingAddress, rebaseline, lossLimits, bands }) {
  const intel = createIntel({ client: anthropicClient, db, config, now, log });
  let poolInfo = null;
  let reread = new Set(); // the swaps (txHash:logIndex) of the block the cursor stopped short of (M12)
  let depth = null; // the latest depth probe
  let depthAt = null; // when it was made (ms): one too old reads as unknown (final review M5)
  let points = []; // { at, blockTime, mid } of the last 24 h (and the one before), for computeMetrics
  let prevSnapshot = null;
  let lastCapital = null;
  let lastView = null; // inventory and P&L of the last valuation, for Claude's input (numbers only)
  let unvaluedWhy = null; // why the band book could not be valued, as last logged (null while it values)

  function setPool(info) {
    poolInfo = info;
  }

  // The pool's LP stage and line and the opening, for GET /api/bands (the server has no RPC). The
  // opening is the seed tick openingTickOf reads (the upper one when the quote is currency0, else the
  // lower one), and null unless that tick is a whole number.
  function lpOf(read) {
    const opening = openingTickOf(read, poolInfo);
    return {
      stage: read.stage ?? null, poolLpFee: read.poolLpFee ?? null, lpFee: read.lpFee ?? null, lpLineTick: read.lpLineTick ?? null,
      lpLineHeldSeconds: read.lpLineHeldSeconds ?? null, lpLineHoldSeconds: read.lpLineHoldSeconds ?? null,
      openingTick: Number.isInteger(opening) ? opening : null,
      seedLiquidity: read.seedLiquidity === undefined || read.seedLiquidity === null ? null : String(read.seedLiquidity),
    };
  }

  // Step 9's band book (stage 3 spec §A8.6). valueBook answers a book it cannot value ({ ok: false,
  // why }: its 60 s alert and 600 s removal run inside it). Its one throw, a read with no usable price
  // (NO_USABLE_PRICE: nothing can be valued without one), is an unvalued book here too, never a failed
  // tick. Anything else that escapes it (its own state write failing, say) is unvalued as well, but
  // no 600 s rule reaches it: it is logged as an error on every tick.
  async function bookOf(args) {
    try {
      return await bands.valueBook(args);
    } catch (err) {
      const why = `the band book could not be valued: ${err.message}`;
      if (!err || err.code !== NO_USABLE_PRICE) log.error(`${why}; the ${args.mode} row is not valued, and no 600 s rule reaches this failure`);
      return { ok: false, why };
    }
  }

  // A walk failure is not logged inside valueBook: the reason is logged here at the start of each
  // episode of unvalued ticks, and again when it changes.
  function noteUnvalued(mode, why) {
    if (why === unvaluedWhy) return;
    unvaluedWhy = why;
    log.warn(`the ${mode} row is not valued this tick: ${why}; no loss limits, trading or placement on it until it is (stage 3 spec §A8.6)`);
  }

  // init(): the last snapshot, and the mids of the last 24 h for computeMetrics.
  // The last snapshot is kept as a point even when older than a day: a restart after a longer gap
  // then still counts the gap (final review M5), rather than read as a fresh start.
  async function seedHistory() {
    prevSnapshot = await latestSnapshot(db);
    points = await snapshotsSince(db, new Date(now() - DAY_MS), { projection: { _id: 0, at: 1, blockTime: 1, mid: 1 } });
    if (!points.length && prevSnapshot) points = [{ at: prevSnapshot.at, blockTime: prevSnapshot.blockTime, mid: prevSnapshot.mid }];
  }

  // Whether a funding send is signed or sent but not settled (step 2 left it so).
  async function fundingSendUnsettled() {
    return (await createSendsRepo(db).getUnsettledSends()).some((r) => String(r.cycle_id || '').startsWith('funding:'));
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

  // Steps 3-10. Returns null when the read failed (no snapshot this tick). `strategy` is
  // loadStrategy's { id, view }: its half-life drives the reference price and its thresholds the rules.
  async function market({ state, mode, nowMs, strategy, ticks }) {
    const limits = runtimeLimitsOf(state);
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
    // stored is the one ingestSwaps returns, but never past the block before the pool read's (final
    // review M12): reads come from nodes a block apart (docs 2026-12-03 2505), and a node that
    // clamps a log range past its own head with no error would let the cursor pass a block it never
    // read. So the head block is read again on the next tick; its swaps already seen are not new
    // again (`reread`), and a swap stored twice is stored once (insertSwaps).
    // Stage 3 (re-review N8, Plan ruling 18): a key-less paper instance may name the live trading
    // wallet (OURS_ADDRESS), so its swaps are marked ours (their fees are left out of paper bands,
    // their crosses reported only). Only at ingest, and the mark says how (oursBy): metrics, Claude's
    // input and the public API count as ours only the trading address's swaps.
    const ourAddress = tradingAddress || config.bands.oursAddress;
    const oursBy = tradingAddress ? OURS_BY.trading : OURS_BY.oursAddress;
    let newSwaps = [];
    let cursor = state.ingestCursor;
    const fromBlock = cursor === null || cursor === undefined ? read.blockNumber : cursor + 1;
    if (fromBlock <= read.blockNumber) {
      try {
        const ing = await ingestSwaps({ rpc: readRpc, db, poolInfo, ourAddress, oursBy, fromBlock, toBlock: read.blockNumber });
        const keyOf = (s) => `${s.txHash}:${s.logIndex}`;
        newSwaps = ing.swaps.filter((s) => !reread.has(keyOf(s)));
        cursor = Math.min(ing.cursor, read.blockNumber - 1);
        reread = new Set(ing.swaps.filter((s) => s.blockNumber > cursor).map(keyOf));
        // Short of fromBlock: block fromBlock has swaps whose trader the node did not return.
        if (ing.cursor < fromBlock) log.warn(`swap ingest: the cursor is stuck at block ${ing.cursor}: block ${fromBlock} has swaps whose trader could not be looked up: ${ing.stuck ? ing.stuck.reason : 'unknown'}`);
      } catch (err) {
        log.warn(`swap ingest failed: ${err.message}`);
      }
    }
    // Step 4's detection (spec §A5.8): each new ours swap's path against own bands. ingestSwaps has
    // stored them first: detection reads each one's predecessor from the database.
    if (newSwaps.some((x) => x.ours)) {
      try {
        await bands.detectSwaps({ swaps: newSwaps, tradingKey: Boolean(tradingAddress), nowMs });
      } catch (err) {
        log.warn(`band detection of the new swaps failed: ${err.message}`);
      }
    }

    // 5. Depth every DEPTH_EVERY_TICKS, probed at the largest trade the limits allow.
    let probed = null;
    if ((ticks - 1) % config.depthEveryTicks === 0) {
      const capital = lastCapital ?? Number(config.paper.startQuote);
      let probeQuote = (capital * limits.maxTradePct) / 100;
      if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) probeQuote = Math.min(probeQuote, limits.maxTradeQuote);
      if (probeQuote > 0) {
        try {
          probed = await probeDepth(readRpc, poolInfo, { probeQuote, mid: read.mid, totalFee: read.totalFee, buyFee: read.buyFee, blockTag: read.blockNumber });
          depth = probed;
          depthAt = nowMs;
        } catch (err) {
          log.warn(`depth probe failed: ${err.message}`);
        }
      }
    }

    // 6. Metrics and anomalies.
    const nowSec = read.blockTime;
    const swaps = await swapsSince(db, nowSec - 86400);
    // Own live bands in range (none in Part A) are left out of liquidity_change (spec §A6, review M18).
    let ownActiveLiquidity = 0n;
    try {
      ownActiveLiquidity = await bands.ownActiveLiquidity(read);
    } catch (err) {
      log.warn(`own active liquidity could not be read: ${err.message}`);
    }
    const current = {
      at: new Date(nowMs), blockNumber: read.blockNumber, blockTime: read.blockTime, mid: read.mid, tick: read.tick, activeLiquidity: String(read.activeLiquidity),
      ownActiveLiquidity: String(ownActiveLiquidity),
    };
    const metrics = computeMetrics({ swaps, snapshots: [...points, current], nowSec, ourAddress: tradingAddress });
    const inserted = await recordAnomalies(detectAnomalies({
      newSwaps, recentSwaps: swaps.filter((s) => s.blockTime >= nowSec - 3600), prevSnapshot, snapshot: current, lastGoodReadAt: state.lastGoodReadAt, nowMs,
    }));

    // 7. The reference price, with the active version's half-life.
    const ref = updateRef(state.ref, read.mid, read.blockTime, strategy.view.refHalflifeMin);

    // 8. The rules' state (the active version's thresholds), Claude's read (never awaited: at most
    // one in flight), the merge.
    const anomalies = await liveAnomalies(db, new Date(nowMs));
    const depthStale = depth !== null && (nowMs - depthAt) / 1000 > depthMaxAgeSec(config.depthEveryTicks, config.tickMs / 1000);
    const rules = classifyByRules({ metrics, anomalies, depth, depthStale, intelConfig: { ...config.intel, ...strategy.view.classifier } });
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
        limits, engine: engineFor(config.engine, strategy.view), trackRecord,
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

    // 9. The band book first (stage 3 spec §A6 step 9: posts due land, fills, fees), then the
    // valuation at liquidation value (never at mid) of every token the row holds, the trading part's
    // measure and its baselines, and the UTC day. valueBook gets step 4's cursor this tick (`cursor`,
    // the last block whose swaps are all recorded): a post lands only once the swaps up to its landing
    // time are. A book that cannot be valued leaves the row unvalued for up to 600 s: no loss limits,
    // nothing saved, and the snapshot's valuation null (spec §A8.6, Plan ruling 16).
    const found = await portfolioFor(mode, balances, nowMs);
    let portfolio = found.portfolio;
    const valued = await bookOf({ mode, read, portfolio, state, nowMs, ingestCursor: cursor });
    let val = null;
    let liquidationQuoteRaw = null;
    let tradingLiquidationQuoteRaw = null;
    let rollbackEffects = null;
    if (!valued.ok) noteUnvalued(mode, valued.why);
    else {
      unvaluedWhy = null;
      portfolio = valued.portfolio;
      // One liquidation figure for every token (spec §A8.1), and with a book the trading tokens' own
      // (the trading measure, §A8.5): both by the router's quote at the read's block, as the band
      // step's moves value them, so the baselines' after/before ratios never mix two methods.
      const tradingTokens = BigInt(portfolio.tokenRaw);
      const sell = async (amountInRaw) => (amountInRaw > 0n ? quoteExactInAt(readRpc, poolInfo, { side: 'sell', amountInRaw, blockTag: read.blockNumber }) : 0n);
      try {
        liquidationQuoteRaw = await sell(tradingTokens + valued.book.tokenRaw);
        tradingLiquidationQuoteRaw = valued.hasBook ? await sell(tradingTokens) : liquidationQuoteRaw;
      } catch (err) {
        log.warn(`valuation quote failed: ${err.message}`);
        return null;
      }
      val = valuation(portfolio, { liquidationQuoteRaw, poolInfo, book: valued.hasBook ? valued.book : null, tradingLiquidationQuoteRaw });
      // A funding send step 2 left unsettled may have landed before step 3 read the wallet: the
      // capital can then hold money funding has not booked yet (a collect, a to-trading) or lack money
      // that has left (a to-owner). Until a later tick's recovery books it, the live row's day, day
      // start and peak stay as stored (no roll, no re-baseline), and its loss limits wait: the
      // unsettled send stops every new trade and send meanwhile (step 2's sendsBlocked).
      const holdBaselines = mode === 'live' && (await fundingSendUnsettled());
      let rb = null;
      if (!holdBaselines) {
        const rolled = rollDay(portfolio, { day: utcDay(nowMs), capitalQuote: val.capitalQuote });
        portfolio = rolled.portfolio;
        if (rolled.closedDay) await upsertDaily(db, mode, rolled.closedDay);
        // The trading part's measure and baselines, on every valuation (R1): after valueBook (whose
        // landings' band gas this scales out), before the re-baselines (a resume's, a probation's
        // start: they set the measure exactly) and the loss limits.
        portfolio = rollTrading(portfolio, { day: utcDay(nowMs), measureQuote: val.tradingMeasureQuote, hasBook: valued.hasBook });
        rb = await rebaseline({ state, mode, portfolio, val, nowMs, hasBook: valued.hasBook });
        portfolio = rb.portfolio;
      }
      // While a live trade is pending, the wallet already shows what its fill will book when it
      // settles: the stored row keeps its own balances, and only rollDay's fields (and a re-baseline)
      // are saved, so the fill is counted once. This is also the row step 12 books onto. The same
      // while a finished trade is not yet booked (its booking failed, or step 2 could not run): step 2
      // books it onto this row on a later tick.
      if (mode === 'live' && found.stored && ((await hasPendingTrade(db, 'live')) || (await hasUnbookedTrade(db, 'live')))) {
        portfolio = {
          ...found.stored, day: portfolio.day, dayStartCapitalQuote: portfolio.dayStartCapitalQuote, peakCapitalQuote: portfolio.peakCapitalQuote, today: portfolio.today,
          ...(portfolio.trading ? { trading: portfolio.trading } : {}),
        };
      }
      lastCapital = val.capitalQuote;
      lastView = { mode, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, unrealizedQuote: val.unrealizedQuote, realizedQuote: Number(portfolio.realizedQuote) || 0 };
      // Saved before step 11: runFunding books into the stored live row, and must find this one.
      await savePortfolio(db, mode, portfolio);
      // The flag clears and the status goes out only now the re-baselined row is stored: a crash
      // before this leaves the flag, and the next tick re-baselines again. The band documents are
      // written only now too (Plan ruling 5); the row is their ledger of record, so a write that fails
      // is logged and the next valuation writes them again.
      if (rb) await rb.commit();
      try {
        await valued.commit();
      } catch (err) {
        log.error(`the band book's documents could not be written (the row is saved; the next valuation writes them again): ${err.message}`);
      }
      // The loss limits keep the trading part's new trips on the row, saving it again: `portfolio` is
      // then the row as stored, which the band step books onto.
      if (!holdBaselines) ({ rollbackEffects, portfolio } = await lossLimits({ state, mode, portfolio, val, nowMs, hasBook: valued.hasBook }));
    }

    // 10. The snapshot and the tick event. `effective` and `valuation` are kept for the API.
    const snapshot = {
      at: new Date(nowMs), blockNumber: read.blockNumber, blockTime: read.blockTime, mid: read.mid,
      ref: ref ? ref.value : null, d: ref && ref.value > 0 ? (read.mid - ref.value) / ref.value : null,
      totalFee: read.totalFee, buyFee: read.buyFee, earlyBuyFeeUntil: read.earlyBuyFeeUntil, tick: read.tick,
      activeLiquidity: String(read.activeLiquidity), depth: probed, metrics, rulesState: rules.state, effectiveState: effective.state,
      effective: { source: effective.source, reasons: effective.reasons, suggest: effective.suggest, intelId: effective.intelId },
      valuation: val ? { mode, ...val, liquidationQuoteRaw: String(liquidationQuoteRaw), bands: valued.hasBook ? bandsSnapshot(valued, val, limits.bandsMaxPct) : null } : null,
      ownActiveLiquidity: String(ownActiveLiquidity),
      lp: lpOf(read),
    };
    await insertSnapshot(db, snapshot);
    await emitEvent(db, 'tick', snapshot);
    prevSnapshot = snapshot;
    points = keepSince(points, nowSec - 86400);
    points.push({ at: snapshot.at, blockTime: snapshot.blockTime, mid: snapshot.mid });
    await patchState(db, { ref, ingestCursor: cursor, lastGoodReadAt: new Date(readAt) });
    return {
      read, readAt, balances, portfolio, val, effective, ref, snapshot,
      book: valued.ok ? valued.book : null, hasBook: Boolean(valued.ok && valued.hasBook), tradingLiquidationQuoteRaw, rollbackEffects, bandsUnvalued: !valued.ok,
    };
  }

  return { setPool, seedHistory, market };
}

module.exports = { createMarketStep };
