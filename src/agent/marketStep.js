'use strict';
const { readPool, readBalances, quoteExactInAt } = require('../market/pool');
const { probeDepth } = require('../market/depth');
const { ingestSwaps } = require('../market/ingest');
const { computeMetrics, withOutsideFlow, keepSince } = require('../market/metrics');
const { detectAnomalies } = require('../market/anomalies');
const { toRaw } = require('../market/price');
const { classifyByRules, depthMaxAgeSec } = require('../intel/rules');
const { mergeStates } = require('../intel/merge');
const { createIntel } = require('../intel/claude');
const { buildSummary } = require('../intel/summary');
const { updateRef } = require('../engine/reference');
const { newPortfolio, valuation, rollDay, utcDay } = require('../exec/portfolio');
const { readSupport, peakBasisQuote } = require('../engine/support');
const { depthSizingOf, fittedProbeQuote } = require('../engine/depthSize');
const { patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { insertSnapshot, latestSnapshot, latestProbe, snapshotsSince, insertAnomalies, liveAnomalies } = require('../db/market');
const { swapsSince, lastSwapUpTo } = require('../db/swaps');
const { createAnchorSeeder } = require('../market/anchor');
const { latestIntel } = require('../db/intel');
const { latestTrackRecord } = require('../learn/trackRecord');
const { hasPendingTrade, hasUnbookedTrade } = require('../db/trades');
const { decisionsPage } = require('../db/decisions');
const { getPortfolio, savePortfolio, upsertDaily } = require('../db/portfolio');
const { createSendsRepo } = require('../db/sends');
const { runtimeLimitsOf } = require('../risk/limits');
const { emitStatus } = require('./commands');
const { paperBalances } = require('./checkContext');
const { managedLiquidityHoldings } = require('./managedLiquidityStep');

// Steps 3-10 of the tick, for tick.js: the pool read and balances, the swaps since the cursor,
// depth, metrics and anomalies, the reference price, Claude's read and the merge, the valuation
// with the loss limits, and the snapshot. What one tick leaves for the next is kept here.

const DAY_MS = 86_400_000;
const MANAGED_ANCHOR_SEC = 300;

const { strip } = require('./strip');
// The engine settings Claude is shown: config.engine with the active version's knobs in place of
// the environment's (stage 2 spec 3.2). Same keys as stage 1, so the baseline's input is unchanged.
const engineFor = (engine, view) => ({ ...engine, refHalflifeMin: view.refHalflifeMin, edgeBps: view.edgeBps, targetTokenPct: view.targetTokenPct });

// One per agent. init() seeds the history (seedHistory) and gives it the pool (setPool); tick()
// passes its tick count to market(). → the functions tick.js calls. `excluded`: the owner's wallets
// and the fee wallet (tick.js excludedWallets), left out of the stored snapshot's outside flow.
function createMarketStep({ config, db, readRpc, anthropicClient, now, log, tradingAddress, rebaseline, lossLimits, excluded = config.excludedWallets }) {
  const intel = createIntel({ client: anthropicClient, db, config, now, log });
  let poolInfo = null;
  let reread = new Set(); // the swaps (txHash:logIndex) of the block the cursor stopped short of (M12)
  let newestRead = -1; // the newest block a pool read of this run gave
  let bareMid = null; // with no swap stored yet: the price of this run's first read, which a read must still show for the cursor to move
  let depth = null; // the latest depth probe
  let depthAt = null; // when it was made (ms): one too old reads as unknown (final review M5)
  let depthProbeQuote = null; // the 1x amount it was taken at (depth sizing spec 5.2)
  // With SIZE_TO_DEPTH on: the newest probe a run before this one stored ({ depth, at, probeQuote }),
  // read by seedHistory. It sizes this run's first probe and nothing else: the rules and the
  // decisions read only this run's own probes, as they always have. Dropped at this run's first probe.
  let storedProbe = null;
  const sizeToDepth = Boolean(config.depthSizing && config.depthSizing.on === true);
  const managedOn = Boolean(config.managed && config.managed.mode !== 'off');
  // Managed trading on a fresh database: finds and stores the pool's newest swap, the price anchor
  // the completeness check below needs (src/market/anchor.js). Without it a pool nobody trades
  // would keep the swaps incomplete, and Module B in RISK, until an outside swap came.
  const anchorSeeder = managedOn ? createAnchorSeeder({ rpc: readRpc, db, ourAddress: tradingAddress }) : null;
  const historySec = 86400 + (managedOn ? MANAGED_ANCHOR_SEC : 0);
  let points = []; // { at, blockTime, mid } of the last 24 h (and the one before), for computeMetrics
  let prevSnapshot = null;
  let lastCapital = null;
  let lastView = null; // inventory and P&L of the last valuation, for Claude's input (numbers only)
  let paperLiquidityRead = null;

  function setPool(info) {
    poolInfo = info;
  }

  // init(): the last snapshot, and the mids of the last 24 h for computeMetrics.
  // The last snapshot is kept as a point even when older than a day: a restart after a longer gap
  // then still counts the gap (final review M5), rather than read as a fresh start.
  async function seedHistory() {
    prevSnapshot = await latestSnapshot(db);
    const extraMs = managedOn ? MANAGED_ANCHOR_SEC * 1000 : 0;
    points = await snapshotsSince(db, new Date(now() - DAY_MS - extraMs), { projection: { _id: 0, at: 1, blockNumber: 1, blockTime: 1, mid: 1 } });
    if (!points.length && prevSnapshot) points = [{ at: prevSnapshot.at, blockNumber: prevSnapshot.blockNumber, blockTime: prevSnapshot.blockTime, mid: prevSnapshot.mid }];
    if (sizeToDepth) {
      const p = await latestProbe(db);
      storedProbe = p ? { depth: p.depth, at: p.at instanceof Date ? p.at.getTime() : NaN, probeQuote: p.probeQuote ?? null } : null;
    }
  }

  // Depth sizing (spec 5.2): the cap the last probe gives for sizing the next one: this run's latest,
  // or before its first the one a restart found stored. One older than the depth age limit (or with
  // no time) gives none, and so does one stored without its amount. → depthSizingOf's cap.
  function lastCap({ nowMs, limits, strategy }) {
    const last = depth !== null ? { depth, at: depthAt, probeQuote: depthProbeQuote } : storedProbe;
    if (!last) return null;
    const stale = !((nowMs - last.at) / 1000 <= depthMaxAgeSec(config.depthEveryTicks, config.tickMs / 1000));
    const sizing = depthSizingOf({
      settings: config.depthSizing, depth: last.depth, probeQuote: last.probeQuote, stale,
      maxImpactBps: limits.maxImpactBps, thinImpactBps: { ...config.intel, ...strategy.view.classifier }.thinImpactBps,
    });
    return sizing ? sizing.cap : null;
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
    paperLiquidityRead = null;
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
    let newSwaps = [];
    let cursor = state.ingestCursor;
    // A fresh start's cursor is stored before its first ingest (review 2026-12-08, F2): should that
    // ingest fail, or the tick end early, the next tick still reads from here, and skips no block.
    if (cursor === null || cursor === undefined) {
      cursor = read.blockNumber - 1;
      await patchState(db, { ingestCursor: cursor, ...(managedOn || state.managedCoverage ? { managedCoverage: null } : {}) });
    }
    const fromBlock = cursor + 1;
    // Whether every swap up to the read's block is stored (`complete`): the candle strategy reads the
    // owner's trades from these. Not when the read is older than a block already read (a node behind:
    // what came since is not confirmed), nor when the ingest stops short of the read's block or
    // fails, nor when the read's price is not the one the stored swaps left (below). `short` says why
    // for the log, unless a warning below already does.
    const seen = Math.max(newestRead, fromBlock);
    newestRead = Math.max(newestRead, read.blockNumber);
    let complete = read.blockNumber >= seen;
    let short = complete ? null : `the read is older than block ${seen}, already read: a node behind`;
    // Nor is such a read ingested to: it has no price check (below), so a log node behind it would
    // let the cursor pass the blocks it left out (review 2026-12-08, F1).
    if (complete) {
      try {
        const ing = await ingestSwaps({ rpc: readRpc, db, poolInfo, ourAddress: tradingAddress, fromBlock, toBlock: read.blockNumber });
        const keyOf = (s) => `${s.txHash}:${s.logIndex}`;
        newSwaps = ing.swaps.filter((s) => !reread.has(keyOf(s)));
        cursor = Math.min(ing.cursor, read.blockNumber - 1);
        reread = new Set(ing.swaps.filter((s) => s.blockNumber > cursor).map(keyOf));
        // Short of fromBlock: block fromBlock has swaps whose trader the node did not return.
        if (ing.cursor < fromBlock) log.warn(`swap ingest: the cursor is stuck at block ${ing.cursor}: block ${fromBlock} has swaps whose trader could not be looked up: ${ing.stuck ? ing.stuck.reason : 'unknown'}`);
        else if (ing.cursor < read.blockNumber) {
          short = ing.stuck
            ? `block ${ing.stuck.block} has swaps whose trader could not be looked up: ${ing.stuck.reason}`
            : `the trader lookups ran out at block ${ing.cursor + 1}; the rest are read next tick`;
        }
        if (ing.cursor < read.blockNumber) complete = false;
      } catch (err) {
        log.warn(`swap ingest failed: ${err.message}`);
        complete = false;
      }
    }
    // Only a swap moves a v4 pool's price, and its Swap log carries the price after it. A read whose
    // price is not the one the newest stored swap up to its block left shows swaps the log node did
    // not return: it answered from a head behind the read's, with no error (M12; two or more blocks
    // behind is N4). They may be the owner's (review 2026-12-08, F1): not complete, and the ingest
    // reads again from that swap's block on. With no swap stored yet (a fresh database) there is no
    // outside flow for a trade, and no swap's price to check: the price of this run's first such
    // read stands in for it. A read whose price moved from it shows the pool's first swaps left out,
    // and the cursor stays; so it does on that first read, which has nothing to compare.
    let unchecked = false; // no swap stored yet, and the read's price is still this run's first: nothing it disagrees with
    if (complete) {
      const last = await lastSwapUpTo(db, read.blockNumber);
      if (!last) {
        complete = false;
        if (bareMid !== String(read.sqrtPriceX96)) {
          cursor = Math.min(cursor, fromBlock - 1);
          if (bareMid === null) bareMid = String(read.sqrtPriceX96);
          else short = `its price moved, and no swap that moved it is stored yet: the swaps from block ${fromBlock} on are read again`;
        }
        unchecked = short === null;
        if (anchorSeeder && !anchorSeeder.done) {
          try {
            const anchor = await anchorSeeder.step(poolInfo, read);
            if (anchor && anchor.seeded) log.info(`price anchor: the pool's newest swap (block ${anchor.block}) is stored`);
            else if (anchor && anchor.gaveUp) log.warn(`price anchor: no swap of the pool found back to block ${anchor.lowest}: the swaps stay incomplete until one is made`);
          } catch (err) {
            log.warn(`price anchor: ${err.message}; tried again next tick`);
          }
        }
      } else if (last.sqrtPriceX96 !== String(read.sqrtPriceX96)) {
        complete = false;
        cursor = Math.min(cursor, last.blockNumber);
        short = `its price is not the one the newest stored swap (block ${last.blockNumber}) left: the swaps after it are read again`;
      }
    }
    if (short) log.warn(`swaps behind the pool read at block ${read.blockNumber}: ${short}`);

    // 5. Depth every DEPTH_EVERY_TICKS, probed at the largest trade the limits allow. With
    // SIZE_TO_DEPTH on, at the size the last probe says the pool takes at the target, within that
    // and never under MIN_TRADE_QUOTE (depth sizing spec 5.2); today's amount until there is a cap.
    // Only from a read that agrees with the stored swaps (rehearsal E, 2026-12-08): on the fork, a
    // probe pinned to the block of a read that failed the check above read another block's state,
    // and the caps it gave were about 3 times and a tenth of normal. Such a tick takes no probe and
    // keeps the last, as a tick off the schedule does (the warning above names it); the next
    // scheduled tick whose read agrees probes. A last probe goes stale only after depthMaxAgeSec.
    // With no swap stored yet (a fresh database), a read still at this run's first price probes
    // (`unchecked`): nothing stored disagrees with it, a fresh start has no last probe to keep, and
    // probeDepth still refuses quotes that beat its mid. One whose price moved takes none.
    let probed = null;
    let probedQuote = null;
    if ((complete || unchecked) && (ticks - 1) % config.depthEveryTicks === 0) {
      const capital = lastCapital ?? Number(config.paper.startQuote);
      let probeQuote = (capital * limits.maxTradePct) / 100;
      if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) probeQuote = Math.min(probeQuote, limits.maxTradeQuote);
      if (sizeToDepth) probeQuote = fittedProbeQuote({ capitalCap: probeQuote, cap: lastCap({ nowMs, limits, strategy }), minTradeQuote: Number(config.engine.minTradeQuote) });
      if (probeQuote > 0) {
        try {
          probed = await probeDepth(readRpc, poolInfo, { probeQuote, mid: read.mid, totalFee: read.totalFee, buyFee: read.buyFee, blockTag: read.blockNumber });
          depth = probed;
          depthAt = nowMs;
          depthProbeQuote = probeQuote;
          probedQuote = probeQuote;
          storedProbe = null;
        } catch (err) {
          log.warn(`depth probe failed: ${err.message}`);
        }
      }
    }

    // 6. Metrics and anomalies.
    const nowSec = read.blockTime;
    const swaps = await swapsSince(db, nowSec - historySec);
    const storedCoverage = state.managedCoverage;
    const managedCoverage = managedOn && Number.isSafeInteger(state.ingestCursor) && storedCoverage?.poolId === poolInfo.poolId
      ? storedCoverage
      : complete && managedOn ? { poolId: poolInfo.poolId, fromSec: nowSec } : null;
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
        managed: managedOn ? state.managedTrading?.summary : undefined,
      });
      const pending = intel.maybeRead({ trigger, summaryInput, rulesState: rules.state, nowMs });
      if (pending) Promise.resolve(pending).catch((err) => log.warn(`intel read failed: ${err.message}`));
      if (trigger === 'operator') await patchState(db, { intelRequested: false });
    }
    const latest = await latestIntel(db);
    const effective = mergeStates({ rules, intel: latest, nowMs, intelConfig: config.intel });
    // Closing a paper position needs a pinned pool read and swap path even if a full liquidation
    // quote is unavailable. This input never allows a new placement or a swap on its own.
    paperLiquidityRead = { read, tape: { swaps, complete }, effective };
    const pauseMin = effective.suggest.pause_minutes;
    if (!managedOn && pauseMin > 0 && latest) {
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
    let marked = portfolio;
    const position = mode === 'paper' ? portfolio.managedLiquidity?.position : null;
    if (position) {
      const holdings = managedLiquidityHoldings(position, read.sqrtPriceX96);
      if (!holdings) return null;
      marked = {
        ...portfolio,
        quoteRaw: (BigInt(portfolio.quoteRaw) + holdings.quoteRaw).toString(),
        tokenRaw: (BigInt(portfolio.tokenRaw) + holdings.tokenRaw).toString(),
      };
    }
    const tokenRaw = BigInt(marked.tokenRaw);
    let liquidationQuoteRaw;
    try {
      liquidationQuoteRaw = tokenRaw > 0n ? await quoteExactInAt(readRpc, poolInfo, { side: 'sell', amountInRaw: tokenRaw, blockTag: read.blockNumber }) : 0n;
    } catch (err) {
      log.warn(`valuation quote failed: ${err.message}`);
      return null;
    }
    const val = valuation(marked, { liquidationQuoteRaw, poolInfo });
    // A funding send step 2 left unsettled may have landed before step 3 read the wallet: the
    // capital can then hold money funding has not booked yet (a collect, a to-trading) or lack money
    // that has left (a to-owner). Until a later tick's recovery books it, the live row's day, day
    // start and peak stay as stored (no roll, no re-baseline), and its loss limits wait: the
    // unsettled send stops every new trade and send meanwhile (step 2's sendsBlocked).
    const holdBaselines = mode === 'live' && (await fundingSendUnsettled());
    let rb = null;
    if (!holdBaselines) {
      // Support mode on the live row leaves the fees it was given out of the peak (support spec 6.3).
      const peakBasis = peakBasisQuote({ support: readSupport(state.support), mode, capitalQuote: val.capitalQuote });
      const rolled = rollDay(portfolio, { day: utcDay(nowMs), capitalQuote: val.capitalQuote, peakBasisQuote: peakBasis });
      portfolio = rolled.portfolio;
      if (rolled.closedDay) await upsertDaily(db, mode, rolled.closedDay);
      rb = await rebaseline({ state, mode, portfolio, val, nowMs });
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
      };
    }
    lastCapital = val.capitalQuote;
    lastView = { mode, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, unrealizedQuote: val.unrealizedQuote, realizedQuote: Number(portfolio.realizedQuote) || 0 };
    // Saved before step 11: runFunding books into the stored live row, and must find this one.
    await savePortfolio(db, mode, portfolio);
    // The flag clears and the status goes out only now the re-baselined row is stored: a crash
    // before this leaves the flag, and the next tick re-baselines again.
    if (rb) await rb.commit();
    if (!holdBaselines) await lossLimits({ state, mode, portfolio, val, nowMs });

    // 10. The snapshot and the tick event. `effective` and `valuation` are kept for the API. With
    // SIZE_TO_DEPTH on, the depth probe is stored with the 1x amount it was taken at (`probeQuote`,
    // null on a tick that did not probe), so a restart does not lose it (depth sizing spec 5.2).
    // Its metrics add each window's outside flow, for the API only: the rules and Claude read
    // `metrics` above, which is unchanged.
    const snapshot = {
      at: new Date(nowMs), blockNumber: read.blockNumber, blockTime: read.blockTime, mid: read.mid,
      ref: ref ? ref.value : null, d: ref && ref.value > 0 ? (read.mid - ref.value) / ref.value : null,
      totalFee: read.totalFee, buyFee: read.buyFee, earlyBuyFeeUntil: read.earlyBuyFeeUntil, tick: read.tick,
      activeLiquidity: String(read.activeLiquidity), depth: probed, ...(sizeToDepth ? { probeQuote: probedQuote } : {}),
      metrics: withOutsideFlow(metrics, { swaps, nowSec, ourAddress: tradingAddress, excluded }), rulesState: rules.state, effectiveState: effective.state,
      effective: { source: effective.source, reasons: effective.reasons, suggest: effective.suggest, intelId: effective.intelId },
      valuation: { mode, ...val, liquidationQuoteRaw: String(liquidationQuoteRaw) },
    };
    await insertSnapshot(db, snapshot);
    await emitEvent(db, 'tick', snapshot);
    prevSnapshot = snapshot;
    points = keepSince(points, nowSec - historySec);
    points.push({ at: snapshot.at, blockNumber: snapshot.blockNumber, blockTime: snapshot.blockTime, mid: snapshot.mid });
    const coveragePatch = managedOn && managedCoverage !== storedCoverage ? { managedCoverage } : {};
    await patchState(db, { ref, ingestCursor: cursor, lastGoodReadAt: new Date(readAt), ...coveragePatch });
    // `probe`: the depth the rules read this tick, the amount it was taken at and whether it is
    // stale, for depth sizing's cap (tick.js, depth sizing spec 5.3).
    // `tape`: the day's price points and swaps, for the candle strategy's candles (tick.js), and
    // whether the swaps are all stored up to the read's block (`complete`).
    return {
      read, readAt, balances, portfolio, val, effective, ref, snapshot, probe: { depth, probeQuote: depthProbeQuote, stale: depthStale },
      tape: { points: points.slice(), swaps, complete, ...(managedOn ? { coveredFromSec: managedCoverage?.fromSec ?? null } : {}) },
      anomalies,
    };
  }

  return { setPool, seedHistory, market, paperLiquidityRead: () => paperLiquidityRead };
}

module.exports = { createMarketStep };
