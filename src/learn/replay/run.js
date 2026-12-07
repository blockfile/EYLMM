'use strict';
const { updateRef } = require('../../engine/reference');
const { decideSignal } = require('../../engine/signal');
const { computeMetrics, keepSince } = require('../../market/metrics');
const { detectAnomalies } = require('../../market/anomalies');
const { big, toNum, toRaw, impactBps } = require('../../market/price');
const { REFUSED_BPS } = require('../../market/depth');
const { classifyByRules, depthMaxAgeSec } = require('../../intel/rules');
const { mergeStates } = require('../../intel/merge');
const { waitProposal, orderSize, tradeProposal } = require('../../engine/propose');
const { runChecks } = require('../../risk');
const { paperBalances, lossEffects, lossTrips } = require('../../agent/checkContext');
const { newPortfolio, applyFill, valuation, rollDay, utcDay } = require('../../exec/portfolio');
const { paperLegs, paperReverts } = require('../../exec/paper');
const { addressSet, outsideSwapsSince } = require('../../market/outside');
const { quoteOut, MIN_SQRT_PRICE, MAX_SQRT_PRICE } = require('./impact');

// Spec 7.3 and 7.4: one strategy version over one recorded segment, through the agent's own pure
// functions, called in the order of the agent's tick (src/agent/tick.js, steps 5 to 12).
const HOUR = 3600;
const DAY = 86400;
const PIPS = 1_000_000n;
const NONE = Object.freeze([]);
const NO_PAUSES = Object.freeze({ pauses: Object.freeze({ operator: null, daily_loss: null, barred: null, claude: null }), kill: null });
// Each prepareMarket output, the steps array it was built from and the wallets it left out of the
// pool's volume, so a replay never runs one segment's (or stress variant's) market under another's
// steps, nor under other EXCLUDED_WALLETS than its config's.
const PREPARED_FROM = new WeakMap();

const present = (x) => x !== null && x !== undefined;
const lower = (a) => String(a || '').toLowerCase();
// The owner's wallets (EXCLUDED_WALLETS) as a Set, and as a key that does not depend on their order
// or case. A list that is not one throws.
function excludedSet(list, fn) {
  const set = addressSet(list);
  if (!set) throw new Error(`${fn}: excludedWallets must be a list of addresses`);
  return set;
}
const excludedKey = (set) => [...set].sort().join(',');
const isPips = (x) => Number.isInteger(x) && x >= 0 && x < 1e6;
const approx = (raw, decimals) => Number(raw) / 10 ** decimals; // the score's marks only, never a booked amount
// The pool's whole fee, as poolView's totalFee reads it: the hook's fee plus the LP fee (Task 10). A
// segment never overlaps an anti-snipe window, so a buy's fee (buyFee) is the same.
const totalFeeOf = (step) => step.feePips + step.lpFeePips;
// A step the agent could have read and priced: a mid, the pool's price (inside v4's range) and
// liquidity, the hook's fee and the pool's LP fee (Task 10: every step carries both).
function usable(s) {
  if (!(Number.isFinite(s.mid) && s.mid > 0) || !present(s.sqrtPriceX96) || !present(s.liquidity)) return false;
  const sqrtP = big(s.sqrtPriceX96);
  if (sqrtP < MIN_SQRT_PRICE || sqrtP >= MAX_SQRT_PRICE || big(s.liquidity) <= 0n) return false;
  return isPips(s.feePips) && isPips(s.lpFeePips) && s.feePips + s.lpFeePips < 1e6;
}

// What no version changes, computed once per segment (and stress variant) and shared by every
// version replayed on it: per step, the metrics the rules read, the anomalies in force and the
// pool's 60 min volume. They come from stage 1's computeMetrics and detectAnomalies, fed as the
// agent's tick feeds them: the swaps since the last good read as new (a step that could not be
// read leaves its swaps to the next one, as the agent's ingest cursor does), the last hour's as
// recent, one point per earlier step, the previous step as the previous snapshot. A stored anomaly
// lives until it expires, and a key seen before is a no-op, as insertAnomalies. Only the last hour
// is fed: the rules read w15m.volatility and w1h.priceChangePct, and each window's points and gapSec (M5), which it covers exactly (the last price before the hour is kept, so a gap in the steps counts as the agent's would). A replay
// has no stale read (lastGoodReadAt null). The pool's volume leaves out `excludedWallets` (the
// owner's, config.excludedWallets), as the agent's poolVolumeSince does, and the swaps flagged
// ours: the live agent's own trades, which are not the replayed version's (statsOf holds those), so
// they never make room in volume_share for its trades (review 2026-12-08, integrity-4).
// → [{ t, usable, mid, sqrtPriceX96, liquidity, feePips, lpFeePips, metrics, anomalies, poolVol60mQuote }]
function prepareMarket({ steps, excludedWallets = [] }) {
  if (!Array.isArray(steps)) throw new Error('prepareMarket: steps must be an array');
  const excluded = excludedSet(excludedWallets, 'prepareMarket');
  const out = [];
  let recent = [];
  let fresh = [];
  let points = [];
  const seen = new Set();
  let live = [];
  let prev = null;
  let tick = null;
  let blockNumber = 0;
  for (const step of steps) {
    const { t } = step;
    const nowMs = t * 1000;
    const newSwaps = Array.isArray(step.swaps) ? step.swaps : NONE;
    for (const s of newSwaps) {
      if (Number.isInteger(s.tick)) tick = s.tick;
      if (Number.isInteger(s.blockNumber) && s.blockNumber > blockNumber) blockNumber = s.blockNumber;
    }
    if (newSwaps.length) {
      recent = recent.concat(newSwaps);
      fresh = fresh.concat(newSwaps);
    }
    recent = recent.filter((s) => s.blockTime >= t - HOUR);
    if (!usable(step)) {
      out.push({ t, usable: false });
      continue;
    }
    const snapshot = {
      at: new Date(nowMs), blockNumber: Number.isInteger(step.blockNumber) ? step.blockNumber : blockNumber, blockTime: t, mid: step.mid,
      tick: Number.isInteger(step.tick) ? step.tick : tick, activeLiquidity: big(step.liquidity).toString(),
    };
    const metrics = computeMetrics({ swaps: recent, snapshots: [...points, snapshot], nowSec: t });
    for (const a of detectAnomalies({ newSwaps: fresh, recentSwaps: recent, prevSnapshot: prev, snapshot, lastGoodReadAt: null, nowMs })) {
      if (seen.has(a.key)) continue;
      seen.add(a.key);
      live.push(a);
    }
    live = live.filter((a) => a.expiresAt.getTime() > nowMs);
    out.push({
      t,
      usable: true,
      mid: step.mid,
      sqrtPriceX96: step.sqrtPriceX96,
      liquidity: step.liquidity,
      feePips: step.feePips,
      lpFeePips: step.lpFeePips,
      metrics: {
        w15m: { volatility: metrics.w15m.volatility, points: metrics.w15m.points, gapSec: metrics.w15m.gapSec, returns: metrics.w15m.returns },
        w1h: { priceChangePct: metrics.w1h.priceChangePct, points: metrics.w1h.points, gapSec: metrics.w1h.gapSec },
      },
      anomalies: live.length ? live.slice() : NONE,
      poolVol60mQuote: recent.reduce((sum, s) => sum + (s.ours === true || excluded.has(lower(s.trader)) ? 0 : Number(s.quote) || 0), 0),
    });
    fresh = [];
    prev = snapshot;
    points = keepSince(points, t - HOUR);
    points.push({ blockTime: t, mid: step.mid });
  }
  PREPARED_FROM.set(out, { steps, excluded: excludedKey(excluded) });
  return out;
}

// opposite_side_gap's OUTSIDE_TRADES_BETWEEN, counted as the agent's check context counts it
// (src/agent/checkContext.js): outsideSwapsSince on the recorded swaps of steps up to `i` since our
// last trade of the other side (`opposite`, statsOf's Date). A step holds swaps at or before its
// own time, so the steps counted are those after that trade. → (i, opposite) => the count, null
// with no such trade. The replay goes forward, so each step is counted once per trade of the other
// side and added to the steps before it: a long segment proposing on every step stays linear.
// The replay has no trading address (a recorded swap's `ours` says ours) and no counter-traders.
function outsideCounter(steps, config) {
  let sinceSec = null;
  let upTo = -1; // the last step counted
  let n = 0;
  const countOf = (swaps) => outsideSwapsSince({ swaps, sinceSec, minQuote: config.outsideSwapMinQuote, excluded: config.excludedWallets });
  return (i, opposite) => {
    if (opposite === null) return null;
    const since = opposite.getTime() / 1000;
    if (since !== sinceSec || i < upTo) {
      sinceSec = since;
      n = countOf(NONE); // 0, or NaN for an unknown time or setting: it blocks, as the agent's does
      for (upTo = i; upTo >= 0 && steps[upTo].t > sinceSec; upTo -= 1);
    }
    for (; upTo < i; upTo += 1) n += countOf(Array.isArray(steps[upTo + 1].swaps) ? steps[upTo + 1].swaps : NONE);
    return n;
  };
}

// Spec 7.4.
function scoreOf({ returnPct, maxDrawdownPct, inventoryDevPct }, config) {
  return returnPct - config.learn.ddWeight * maxDrawdownPct - config.learn.invWeight * inventoryDevPct;
}

// The integrity checks' inputs from the replay's own trades, as tradeStats (src/db/trades.js)
// reads them from `trades`: a reverted trade counts only as an attempt (tradesLastHour,
// lastTradeAt). Each trade is { side, status: 'filled' | 'reverted', blockTime, quote, impactBps }.
function statsOf(trades, nowSec) {
  let lastBuy = null;
  let lastSell = null;
  let lastTrade = null;
  let tradesLastHour = 0;
  let ourImpact60mBps = 0;
  let ourVol60mQuote = 0;
  let netBuy24hQuote = 0;
  const later = (a, b) => (a === null || b > a ? b : a);
  for (const tr of trades) {
    lastTrade = later(lastTrade, tr.blockTime);
    if (tr.status === 'filled' && tr.side === 'buy') lastBuy = later(lastBuy, tr.blockTime);
    if (tr.status === 'filled' && tr.side === 'sell') lastSell = later(lastSell, tr.blockTime);
    if (!(tr.blockTime > nowSec - DAY)) continue;
    const inHour = tr.blockTime > nowSec - HOUR;
    if (inHour) tradesLastHour += 1;
    if (tr.status === 'reverted') continue;
    if (inHour) {
      ourImpact60mBps += Math.max(0, Number(tr.impactBps) || 0);
      ourVol60mQuote += tr.quote;
    }
    netBuy24hQuote += tr.side === 'buy' ? tr.quote : -tr.quote;
  }
  const at = (sec) => (sec === null ? null : new Date(sec * 1000));
  return { lastBuyAt: at(lastBuy), lastSellAt: at(lastSell), lastTradeAt: at(lastTrade), tradesLastHour, ourImpact60mBps, ourVol60mQuote, netBuy24hQuote };
}

// Spec 7.3: one version over one segment.
// - steps, scoredFrom: buildSteps' output (Task 10); scoredFrom is the index of the first scored
//   step. prepared: prepareMarket({ steps }), passed when several versions replay the same steps
//   (computed here when absent). It must be prepareMarket's output for this very steps array: one
//   built from other steps (another segment, or the unstressed ones) is refused.
// - poolMeta: poolMetaOf's output, plus quoteIsNative: true when the quote is HYPE (the balance
//   check's gas reserve); absent means an ERC-20 quote.
// - strategy: a runtime view (strategyOf). limits: the operator's runtime limits (state.limits).
// - capitalQuote (number or decimal string), split at startTokenPct (0 to 100) at the first scored
//   step's mid. Every version replayed on a segment starts from the same split, the baseline's
//   targetTokenPct (final review item 3): a version with another target trades toward it through
//   the engine, at the replay's real cost, rather than being handed it for free at mid, which
//   scored price direction (a lower target won in falling markets on the same fills). The
//   inventory deviation is still measured against the version's own target. Warm-up steps (before
//   scoredFrom) move the reference price, the metric
//   windows and the anomaly TTLs; they neither trade nor score. Depth is probed every
//   DEPTH_EVERY_TICKS steps, counted from the first, as the agent counts its ticks (a step that could
//   not be read uses its turn, as a tick whose read failed does), and the last probe holds between.
// - trace: also return one entry per usable step: { t, mid, ref, rulesState, state, outcome,
//   d?, action?, reason?, failing?, amountInRaw?, fill? }. Trace-only outcomes: warmup, paused,
//   pending (a paper fill on its way), killed, unpriced (v4 would refuse the valuation's sale).
// → { score, returnPct, maxDrawdownPct, inventoryDevPct, breached, dailyLossTrips, fills,
//     outcomes: { [outcome]: n }, scoredSteps, startCapitalQuote, endCapitalQuote, trace? }.
//     breached: the drawdown kill tripped (spec 7.4); dailyLossTrips: how many times the daily
//     loss paused trading (once per UTC day at most), which is no breach. outcomes counts wait,
//     blocked, paper_filled, paper_reverted, unfilled (decided too near the end to land) and error
//     (a quote v4 would refuse).
function replayVersion({ steps = null, scoredFrom, poolMeta, strategy, limits, config, capitalQuote, startTokenPct, prepared = null, trace = false }) {
  const from = prepared !== null ? PREPARED_FROM.get(prepared) : null;
  if (prepared !== null && (!from || from.steps !== steps)) {
    throw new Error('replayVersion: the prepared market was not built from these steps (pass prepareMarket({ steps }) with the same steps array)');
  }
  if (prepared !== null && from.excluded !== excludedKey(excludedSet(config.excludedWallets, 'replayVersion'))) {
    throw new Error('replayVersion: the prepared market was not built with config.excludedWallets (pass prepareMarket({ steps, excludedWallets: config.excludedWallets }))');
  }
  const market = prepared || prepareMarket({ steps, excludedWallets: config.excludedWallets });
  if (!Number.isInteger(scoredFrom) || scoredFrom < 0 || scoredFrom > market.length) {
    throw new Error(`replayVersion: scoredFrom must be a step index from 0 to ${market.length}, got ${scoredFrom}`);
  }
  const startQuote = Number(capitalQuote);
  if (!(startQuote > 0)) throw new Error(`replayVersion: capitalQuote must be above 0, got ${capitalQuote}`);
  if (!(typeof startTokenPct === 'number' && startTokenPct >= 0 && startTokenPct <= 100)) {
    throw new Error(`replayVersion: startTokenPct (the baseline's targetTokenPct, 0 to 100) is required, got ${startTokenPct}`);
  }
  const startShare = startTokenPct / 100;
  const qd = poolMeta.quoteDecimals;
  const td = poolMeta.tokenDecimals;
  const quoteIsNative = poolMeta.quoteIsNative === true;
  const intelConfig = { ...config.intel, ...strategy.classifier };
  const latencySec = Number(config.paper.latencySec) || 0;
  const decaySec = (Number(config.learn.impactDecayMin) || 0) * 60;
  const target = strategy.targetTokenPct / 100;
  const depthEvery = config.depthEveryTicks;
  if (!(Number.isInteger(depthEvery) && depthEvery >= 1)) throw new Error(`replayVersion: config.depthEveryTicks must be a whole number >= 1, got ${depthEvery}`);

  const ours = []; // our trades, as statsOf reads them, plus each fill's own model impact
  const outsideSince = outsideCounter(steps, config);
  const outcomes = {};
  const count = (o) => { outcomes[o] = (outcomes[o] || 0) + 1; };
  const traced = trace ? [] : null;
  let ref = null;
  let depth = null;
  let depthT = null; // the step time of the last probe: one too old reads as unknown, as the agent's (M5)
  let lastCapital = null;
  let portfolio = null;
  let pending = null; // { landSec, proposal, entry }: a paper fill on its way
  let pausedUntilMs = -Infinity;
  let killed = false;
  let dailyLossTrips = 0;
  let fills = 0;
  const sc = { start: null, end: null, peak: null, maxDd: 0, n: 0 };
  // Spec 7.4's time-weighted inventory deviation: each scored step holds the last valued share for
  // its span (until the next step; the last step, as long as the one before it), so a step that
  // could not be read or valued carries the share before it.
  const inv = { dev: null, sum: 0, time: 0 };
  const spanOf = (i) => (i + 1 < market.length ? market[i + 1].t - market[i].t : i > 0 ? market[i].t - market[i - 1].t : 1);
  function holdInventory(i) {
    if (inv.dev === null) return;
    const span = spanOf(i);
    inv.sum += inv.dev * span;
    inv.time += span;
  }

  // What the replayed pool delivers for amountInRaw: Task 10's quoteOut at the step's price,
  // liquidity, hook fee and LP fee. null when v4 would refuse the trade (the price would run past
  // its limit), as the router's quote reverts in production.
  function outAt(step, side, amountInRaw) {
    try {
      return quoteOut({ sqrtPriceX96: step.sqrtPriceX96, liquidity: step.liquidity, feePips: step.feePips, lpFeePips: step.lpFeePips, side, amountInRaw, poolMeta }).amountOutRaw;
    } catch (err) {
      if (err.refused) return null;
      throw err;
    }
  }
  // Spec 7.2: our own impact over the last 60 min is carried into later fills of the same side,
  // decaying linearly to zero over LEARN_IMPACT_DECAY_MIN, so repeated buys into a dip pay for
  // each other.
  function carryBps(side, t) {
    if (!(decaySec > 0)) return 0;
    let sum = 0;
    for (const f of ours) {
      if (f.side !== side || f.status !== 'filled') continue;
      const age = t - f.blockTime;
      if (age < 0 || age >= HOUR || age >= decaySec) continue;
      sum += Math.max(0, f.modelImpactBps) * (1 - age / decaySec);
    }
    return sum;
  }
  const carried = (out, carry) => (carry > 0 ? (out * BigInt(Math.max(0, Math.round((1e4 - carry) * 100)))) / PIPS : out);
  // Stage 1's impact (beyond the pool's whole fee, against mid), as buildProposal and probeDepth
  // compute it against poolView's totalFee.
  const bpsOf = (step, side, amountInRaw, amountOutRaw) => impactBps({ side, amountInRaw, amountOutRaw, mid: step.mid, totalFee: totalFeeOf(step), poolInfo: poolMeta });

  // probeDepth's 1x probe, the one the rules read (`thin`), at the largest trade the limits allow.
  // A probe v4 would refuse is REFUSED_BPS, as a reverted probe is in stage 1.
  function probe(step, probeQuote) {
    const at = (side, amountInRaw) => {
      if (amountInRaw <= 0n) return 0;
      const out = outAt(step, side, amountInRaw);
      return out === null ? REFUSED_BPS : bpsOf(step, side, amountInRaw, out);
    };
    return [{ mult: 1, buyImpactBps: at('buy', toRaw(probeQuote, qd)), sellImpactBps: at('sell', toRaw(probeQuote / step.mid, td)) }];
  }

  // buildProposal (src/engine/propose.js) through its own pure parts, the quote priced on the
  // replayed pool (less our carried impact) in place of quoteExactIn. → the proposal, or null when
  // v4 would refuse the quote (the agent's decision is then an error).
  function proposalAt(signal, step, poolRead) {
    if (signal.action !== 'buy' && signal.action !== 'sell') return waitProposal(signal, poolRead);
    const order = orderSize({ signal, mid: step.mid, tokenRaw: portfolio.tokenRaw, poolInfo: poolMeta, engine: config.engine });
    if (order.wait) return waitProposal(signal, poolRead, order.wait);
    const model = outAt(step, signal.action, order.amountInRaw);
    if (model === null) return null;
    const expectedOutRaw = carried(model, carryBps(signal.action, step.t));
    return tradeProposal({ signal, poolRead, poolInfo: poolMeta, order, expectedOutRaw, engine: config.engine });
  }

  // paperFill (src/exec/paper.js) on the step the order lands on, through its own pure parts: its
  // revert rule (v4 would refuse the swap, or it delivers under minOut) and its legs, with the
  // hook's fee on the quote leg. A replay pays no gas.
  function land(order, step) {
    const { proposal } = order;
    const side = proposal.action;
    const amountInRaw = big(proposal.amountInRaw);
    const model = outAt(step, side, amountInRaw);
    const outRaw = model === null ? null : carried(model, carryBps(side, step.t));
    const common = { side, blockTime: step.t, amountInRaw: amountInRaw.toString(), expectedOutRaw: big(proposal.expectedOutRaw).toString(), impactBps: proposal.impactBps, gasWei: '0' };
    let trade;
    if (paperReverts(outRaw, proposal.minOutRaw)) {
      trade = { ...common, status: 'reverted', amountOutRaw: '0', quoteRaw: '0', tokenRaw: '0', feeRaw: '0', quote: 0, modelImpactBps: 0 };
    } else {
      const { quoteRaw, tokenRaw, feeRaw } = paperLegs({ side, amountInRaw, outRaw, feePips: proposal.feePips });
      trade = {
        ...common, status: 'filled', amountOutRaw: outRaw.toString(), quoteRaw: quoteRaw.toString(), tokenRaw: tokenRaw.toString(), feeRaw: feeRaw.toString(),
        quote: toNum(quoteRaw, qd), modelImpactBps: bpsOf(step, side, amountInRaw, model),
      };
      fills += 1;
    }
    portfolio = applyFill(portfolio, trade, { poolInfo: poolMeta });
    ours.push(trade);
    count(`paper_${trade.status}`);
    if (order.entry) {
      order.entry.outcome = `paper_${trade.status}`;
      order.entry.fill = { side, blockTime: step.t, amountInRaw: trade.amountInRaw, amountOutRaw: trade.amountOutRaw, modelImpactBps: trade.modelImpactBps };
    }
  }

  // The loss limits' effects, as the agent applies them: lossTrips is the agent's own rule for what
  // is newly tripped (a daily-loss pause until 00:00 UTC, left as it is when one is already in force
  // to that time so each is counted once; a kill, written once). -> true when the drawdown kill tripped.
  function trip(effects, nowMs) {
    const trips = lossTrips({ pause: Number.isFinite(pausedUntilMs) ? { until: new Date(pausedUntilMs) } : null, kill: killed ? {} : null }, effects, nowMs);
    if (trips.pause) {
      pausedUntilMs = trips.pause.until.getTime();
      dailyLossTrips += 1;
    }
    if (trips.kill) killed = true;
    return killed;
  }

  for (let i = 0; i < market.length; i += 1) {
    const step = market[i];
    if (!step.usable) {
      if (i >= scoredFrom) holdInventory(i);
      continue;
    }
    const { t } = step;
    const nowMs = t * 1000;

    // 5. Depth every DEPTH_EVERY_TICKS steps, from the last valued capital, capped as the agent
    // caps its probe; the last probe holds in between, as the agent's does.
    if (i % depthEvery === 0) {
      let probeQuote = ((lastCapital ?? startQuote) * limits.maxTradePct) / 100;
      if (present(limits.maxTradeQuote)) probeQuote = Math.min(probeQuote, Number(limits.maxTradeQuote));
      if (probeQuote > 0) {
        depth = probe(step, probeQuote);
        depthT = t;
      }
    }
    // 7. The reference price, with the version's half-life; kept only once the step is valued (the
    // agent stores it with the snapshot, after step 9).
    const nextRef = updateRef(ref, step.mid, t, strategy.refHalflifeMin);
    // 8. The rules with the version's thresholds. A replay has no Claude: the effective state is
    // the rules' state (spec, "Decisions"), merged by the agent's own function.
    const depthStale = depth !== null && t - depthT > depthMaxAgeSec(depthEvery, Number(config.learn.stepSec) || 0);
    const rules = classifyByRules({ metrics: step.metrics, anomalies: step.anomalies, depth, depthStale, intelConfig });
    const effective = mergeStates({ rules, intel: null, nowMs, intelConfig: config.intel });
    const entry = traced ? { t, mid: step.mid, ref: nextRef ? nextRef.value : null, rulesState: rules.state, state: effective.state, outcome: null } : null;
    if (traced) traced.push(entry);
    if (i < scoredFrom) {
      ref = nextRef;
      if (entry) entry.outcome = 'warmup';
      continue;
    }

    if (!portfolio) {
      portfolio = newPortfolio({
        startQuoteRaw: toRaw(startQuote * (1 - startShare), qd), startTokenRaw: toRaw((startQuote * startShare) / step.mid, td),
        day: utcDay(nowMs), avgCost: step.mid,
      });
    }
    // Spec 7.3 step 7: a paper fill lands on the first step at or after its decision + PAPER_LATENCY_SEC.
    if (pending && pending.landSec <= t) {
      land(pending, step);
      pending = null;
    }

    // 9. Valuation at liquidation value, and the UTC day. A sale v4 would refuse leaves the step
    // unvalued, as a failed valuation quote ends the agent's tick before its snapshot.
    const tokenRaw = big(portfolio.tokenRaw);
    const liquidationQuoteRaw = tokenRaw > 0n ? outAt(step, 'sell', tokenRaw) : 0n;
    if (liquidationQuoteRaw === null) {
      holdInventory(i);
      if (entry) Object.assign(entry, { ref: ref ? ref.value : null, outcome: 'unpriced' });
      continue;
    }
    ref = nextRef;
    const val = valuation(portfolio, { liquidationQuoteRaw, poolInfo: poolMeta });
    portfolio = rollDay(portfolio, { day: utcDay(nowMs), capitalQuote: val.capitalQuote }).portfolio;
    lastCapital = val.capitalQuote;
    // The score marks at mid (spec 7.4).
    const capMid = approx(big(portfolio.quoteRaw), qd) + approx(tokenRaw, td) * step.mid;
    if (sc.start === null) sc.start = capMid;
    sc.peak = Math.max(sc.peak ?? capMid, capMid);
    sc.maxDd = Math.max(sc.maxDd, ((sc.peak - capMid) / sc.start) * 100);
    inv.dev = Math.abs(val.tokenValueShare - target) * 100;
    holdInventory(i);
    sc.n += 1;
    sc.end = capMid;

    // The loss limits on every valued step, as the agent's lossLimits: the drawdown kill ends the
    // segment, valued there; the daily loss stops its trading until 00:00 UTC.
    if (trip(lossEffects({ capitalQuote: val.capitalQuote, portfolio, limits, nowMs }), nowMs)) {
      if (entry) entry.outcome = 'killed';
      break;
    }
    if (nowMs < pausedUntilMs) {
      if (entry) entry.outcome = 'paused';
      continue;
    }
    if (pending) { // the agent's tick is still waiting for its paper fill: no decision meanwhile
      if (entry) entry.outcome = 'pending';
      continue;
    }

    // 12. Propose, check, and send the paper fill on its way. The pool read the proposal and the
    // checks see: stale_data, anti_snipe and band_in_range pass by construction (spec 7.3 step 6).
    const poolRead = { blockNumber: i, blockTime: t, mid: step.mid, totalFee: totalFeeOf(step), buyFee: totalFeeOf(step), earlyBuyFeeUntil: 0 };
    const signal = decideSignal({
      mid: step.mid, ref, totalFee: totalFeeOf(step), capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare,
      effective, engine: config.engine, limits, strategy,
    });
    const proposal = proposalAt(signal, step, poolRead);
    if (proposal === null) {
      count('error');
      if (entry) Object.assign(entry, { d: signal.d, action: signal.action, reason: 'quote refused', failing: [], outcome: 'error' });
      continue;
    }
    if (entry) Object.assign(entry, { d: signal.d, action: proposal.action, reason: proposal.reason, failing: [], amountInRaw: big(proposal.amountInRaw).toString() });
    if (proposal.action === 'wait') {
      count('wait');
      if (entry) entry.outcome = 'wait';
      continue;
    }
    const stats = statsOf(ours, t);
    const checks = runChecks({
      now: nowMs,
      poolRead,
      snapshotAt: new Date(nowMs),
      proposal,
      limits,
      state: NO_PAUSES,
      effective,
      ...stats,
      outsideTradesBetween: config.outsideTradesBetween,
      outsideSwapsSinceOpposite: outsideSince(i, proposal.action === 'buy' ? stats.lastSellAt : stats.lastBuyAt),
      poolVol60mQuote: step.poolVol60mQuote,
      capitalQuote: val.capitalQuote,
      peakCapitalQuote: portfolio.peakCapitalQuote,
      dayStartCapitalQuote: portfolio.dayStartCapitalQuote,
      balances: paperBalances(portfolio, { poolInfo: { quoteIsNative }, config }),
      gasReserveHype: config.gas.reserveHype,
      quoteIsNative,
      bandInRange: false,
      stateTable: strategy.table,
    });
    trip(checks.effects, nowMs);
    if (!checks.ok) {
      count('blocked');
      if (entry) Object.assign(entry, { outcome: 'blocked', failing: checks.results.filter((r) => !r.ok).map((r) => r.code) });
      if (killed) break;
      continue;
    }
    pending = { landSec: Math.ceil(t + latencySec), proposal, entry };
    if (entry) entry.outcome = 'unfilled'; // until it lands
    if (pending.landSec <= t) {
      land(pending, step);
      pending = null;
    }
  }
  if (pending) count('unfilled'); // decided too near the segment's end to land in it

  const returnPct = sc.n ? ((sc.end - sc.start) / sc.start) * 100 : 0;
  const maxDrawdownPct = sc.maxDd;
  const inventoryDevPct = inv.time > 0 ? inv.sum / inv.time : 0;
  const out = {
    score: scoreOf({ returnPct, maxDrawdownPct, inventoryDevPct }, config),
    returnPct,
    maxDrawdownPct,
    inventoryDevPct,
    breached: killed,
    dailyLossTrips,
    fills,
    outcomes,
    scoredSteps: sc.n,
    startCapitalQuote: sc.start,
    endCapitalQuote: sc.end,
  };
  if (traced) out.trace = traced;
  return out;
}

module.exports = { replayVersion, prepareMarket, scoreOf, statsOf };
