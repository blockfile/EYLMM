'use strict';
const { swapsSince } = require('../db/swaps');
const { patchState, activePauses } = require('../db/state');
const { CHECKS } = require('../risk/checks');
const { emitStatus } = require('./commands');
const { windowInputs, v30History, baselineOf, known, WINDOW_SEC, BUCKET_SEC } = require('../engine/moduleBMetrics');
const { MINUTE } = require('../engine/candles');
const { MODES, CAUSES, marketModeOf, riskGroupOf, desiredMode, nextMode, tradeFromOf, actionsOf } = require('../engine/moduleB');

// Module B's step (Module B plan; V2.0 7.5, 8.2, 8.3, 8.9). It runs on every tick, after the support
// step and before any decision, whatever else the tick does (a pause or a failed read included). It
// keeps the chain coverage, the RISK causes, the market's mode (read once a minute, for the minute
// that just closed, at the first covered tick of the next) and the mode with its hold. They live in
// memory and are stored in state.moduleB when they change; the first read, the trade-from time and
// a SELL-OFF episode are restored at start. Module B starts in RISK (cause: restart) on every start,
// until the 30-minute window is covered again (V2.0 8.9 rule 5).
// → { state, moduleB }: moduleB is a frozen { mode, group, causes, buyFactor, sellFactor,
// tradeFromSec }. With B_MODES off it is null, and nothing is read, written, logged or emitted.

const DAY_SEC = 86400; // the tape holds the last day of swaps (marketStep.js)
const msOf = (d) => (d === null || d === undefined ? NaN : new Date(d).getTime());

// A stored SELL-OFF episode as it was, or null when it is not one.
function episodeOf(e) {
  if (!e || typeof e !== 'object') return null;
  const ok = Number.isInteger(e.startSec) && Number.isInteger(e.lowSec) && Number.isInteger(e.lastMinute) && (e.low === null || known(e.low));
  return ok ? { startSec: e.startSec, low: e.low, lowSec: e.lowSec, lastMinute: e.lastMinute } : null;
}

// The stored market's mode, kept only while it is SELL-OFF (V2.0 8.9 rule 5: its episode low
// survives a restart). An episode that cannot be read starts again now: SELL-OFF then lasts at least
// B_SELLOFF_EXIT_MIN more (fail closed).
function restoreMarket(stored, nowSec) {
  if (!stored || typeof stored !== 'object' || stored.mode !== 'sell_off') return null;
  const lastMinute = Math.floor(nowSec / MINUTE) - 1;
  const sec = (lastMinute + 1) * MINUTE;
  const episode = episodeOf(stored.episode) || { startSec: sec, low: null, lowSec: sec, lastMinute };
  return { mode: 'sell_off', minute: Number.isInteger(stored.minute) ? stored.minute : lastMinute, episode, below: null, failed: false };
}

// Organic flow leaves out the trading wallet, the wallets `excluded` names (the tick's: the fee
// wallet, EXCLUDED_WALLETS and OWNER_ADDRESS) and, whatever it names, the owner's
// (config.excludedWallets). Neither has a default: a caller that leaves one out is refused (fail
// closed), so the owner's or the fee wallet's volume never counts as organic by omission.
function createModuleBStep({ db, config, log, tradingAddress, excluded: named }) {
  if (tradingAddress === undefined) throw new TypeError('createModuleBStep: tradingAddress is required (null with no trading wallet)');
  if (!Array.isArray(named)) throw new TypeError('createModuleBStep: excluded must list the wallets organic flow leaves out');
  const excluded = Object.freeze([...new Set([...config.excludedWallets, ...named])]);
  const s = config.moduleB;
  const holdMs = s.holdMin * 60_000;
  const staleMs = s.staleRiskSec * 1000;
  let loaded = false;
  let restart = true; // V2.0 8.9 rule 5: from the start until the window is covered again
  let stoppedIn = null; // the mode stored before this start, for the first log line
  let coveredFrom = null; // the first pool read's block time + 1 (seconds) with B_MODES=true, stored once
  let coveredTo = null; // the block time of the latest tick whose tape was complete
  let incompleteSinceMs = null; // since when the tape has been incomplete, without a break
  let clearSinceMs = null; // since when no cause has held
  let cur = null; // { mode, sinceMs }
  let group = null;
  let market = null; // { mode, minute, episode, below, failed }: the market's mode for `minute`
  let inputs = null; // windowInputs' answer for that minute
  let baseline = null;
  let tradeFromSec = null;
  let readCauses = []; // the causes the last read showed: kept while there is no read
  let written = null; // the JSON of the last state.moduleB written

  // The market's mode for `minute`, the minute that just closed (V2.0 8.2). The baseline is read
  // again from the stored swaps when its last closed bucket changes. L1 is unknown until the V30 of
  // each of its B_LOW_HOLD_MIN minutes is covered.
  async function evaluate(m, minute, nowSec) {
    if (!baseline || baseline.bucketEnd !== Math.floor(nowSec / BUCKET_SEC) * BUCKET_SEC) {
      const swaps = await swapsSince(db, nowSec - s.baselineLookbackH * 3600 - BUCKET_SEC);
      baseline = baselineOf({ swaps, nowSec, coveredFrom, coveredTo, launchSec: coveredFrom, ourAddress: tradingAddress, excluded, settings: s });
    }
    const got = windowInputs({
      swaps: m.tape.swaps, points: m.tape.points, nowSec, ourAddress: tradingAddress, excluded, minSwapQuote: config.outsideSwapMinQuote, metricMinSwaps: s.metricMinSwaps,
    });
    if (!got) {
      market = { mode: market ? market.mode : null, minute, episode: market ? market.episode : null, below: market ? market.below : null, failed: true };
      return;
    }
    const historyFrom = (minute + 2 - s.lowHoldMin) * MINUTE - WINDOW_SEC; // the oldest window L1 reads starts here
    let l1 = null;
    if (historyFrom >= coveredFrom) {
      const swaps = historyFrom >= nowSec - DAY_SEC ? m.tape.swaps : await swapsSince(db, historyFrom);
      const history = v30History({ swaps, nowSec, minutes: s.lowHoldMin, ourAddress: tradingAddress, excluded });
      l1 = history ? history.every((v) => v < s.lowVolumeX * baseline.base) : null;
    }
    const r = marketModeOf({
      inputs: got, base: baseline.base, baselineReady: baseline.ready, ageSec: nowSec - coveredFrom, l1, episode: market ? market.episode : null, settings: s,
    });
    market = { mode: r.mode, minute, episode: r.episode, below: r.below, failed: false };
    inputs = got;
  }

  // The RISK causes on this tick (Module B plan, "Spec points" 10), in CAUSES' order. A kill is not
  // one: it is EMERGENCY.
  function causesOf({ state, nowMs, m }) {
    const on = new Set();
    if (restart) on.add('restart');
    if (!(nowMs - (m ? nowMs : msOf(state.lastGoodReadAt)) <= staleMs)) on.add('stale_data');
    if (m && !(nowMs - m.read.blockTime * 1000 <= staleMs)) on.add('stale_data'); // the chain's head stands still
    if (incompleteSinceMs !== null && !(nowMs - incompleteSinceMs <= staleMs)) on.add('swaps_behind');
    if (!restart && (!market || market.failed)) on.add('window_incomplete');
    for (const p of activePauses(state, nowMs)) {
      if (p.by === 'kill') continue;
      on.add(p.by === 'claude' ? 'claude_pause' : 'paused');
      if (p.by === 'daily_loss') on.add('daily_loss');
    }
    if (m) {
      const eff = m.effective || {};
      readCauses = [];
      if (!CHECKS.anti_snipe({ proposal: { action: 'buy' }, poolRead: m.read }).ok) readCauses.push('anti_snipe');
      if (eff.suggest && eff.suggest.pause_minutes > 0) readCauses.push('claude_pause');
      if (eff.state === 'manipulated') readCauses.push('state_manipulated');
      if (eff.state === 'unknown' || !eff.state) readCauses.push('state_unknown');
    }
    for (const c of readCauses) on.add(c);
    return CAUSES.filter((c) => on.has(c));
  }

  return async function moduleBStep({ state, nowMs, m }) {
    if (!s.on) return { state, moduleB: null };
    const read = m ? m.read : null;
    const nowSec = read && known(read.blockTime) ? read.blockTime : Math.floor(nowMs / 1000);
    if (!loaded) {
      loaded = true;
      const was = state.moduleB && typeof state.moduleB === 'object' ? state.moduleB : {};
      if (Number.isInteger(was.coveredFrom)) coveredFrom = was.coveredFrom;
      if (known(was.tradeFromSec)) tradeFromSec = was.tradeFromSec;
      market = restoreMarket(was.market, nowSec);
      stoppedIn = MODES.includes(was.mode) ? was.mode : null;
    }
    const first = cur === null;

    // Coverage (Module B plan, "Spec points" 9): the window [m*60 - 1800, m*60) is covered when this
    // tick's tape is complete and the window starts at or after the first read with B_MODES=true.
    const complete = Boolean(m && m.tape && m.tape.complete === true && read && known(read.blockTime));
    if (coveredFrom === null && read && known(read.blockTime)) coveredFrom = read.blockTime + 1;
    if (complete) {
      coveredTo = read.blockTime;
      incompleteSinceMs = null;
    } else if (incompleteSinceMs === null) incompleteSinceMs = nowMs;
    const minuteNow = Math.floor(nowSec / MINUTE);
    const covered = complete && coveredFrom !== null && minuteNow * MINUTE - WINDOW_SEC >= coveredFrom;
    if (covered && !first) restart = false;
    if (covered && !restart && (!market || market.failed || market.minute !== minuteNow - 1)) await evaluate(m, minuteNow - 1, nowSec);

    // The mode (V2.0 8.2, 8.9): the causes, the hold, the trade-from time, RISK's group, the actions.
    const causes = causesOf({ state, nowMs, m });
    clearSinceMs = causes.length ? null : clearSinceMs ?? nowMs;
    const prev = cur;
    const prevGroup = group;
    const desired = desiredMode({
      killed: Boolean(state.kill), causes, prevMode: prev ? prev.mode : null, clearSinceMs, marketMode: market ? market.mode : null, nowMs, holdMs,
    });
    cur = nextMode({ prev, desired, nowMs, holdMs });
    tradeFromSec = tradeFromOf({ from: prev ? prev.mode : null, to: cur.mode, nowSec, tradeFromSec });
    group = cur.mode === 'risk' ? riskGroupOf(causes) || group || 'stop' : null;
    // In WARMUP the mode under it caps each side ("Spec points" 14); with no market read yet, off.
    const acts = actionsOf({
      mode: cur.mode, group, settings: s, heavyTokenPct: config.candle.heavyTokenPct, tokenValueShare: m && m.val ? m.val.tokenValueShare : null,
      below: market ? market.below : undefined,
    });
    const moduleB = Object.freeze({ mode: cur.mode, group, causes: Object.freeze([...causes]), buyFactor: acts.buyFactor, sellFactor: acts.sellFactor, tradeFromSec });

    // Stored when it changed; a change of mode or group is logged and sent as a status event.
    const doc = {
      coveredFrom, mode: cur.mode, since: new Date(cur.sinceMs), group, causes: [...causes], tradeFromSec,
      market: market ? { mode: market.mode, minute: market.minute, episode: market.episode, below: market.below } : null,
      baseline: baseline ? { ready: baseline.ready, samples: baseline.samples, median: baseline.median, mad: baseline.mad, base: baseline.base, bucketEnd: baseline.bucketEnd } : null,
      inputs: inputs ? {
        at: (inputs.minute + 1) * MINUTE, v30: inputs.v30, ns30: inputs.ns30, i30: inputs.i30, n30: inputs.n30, sellers30: inputs.sellers30, runs30: inputs.runs30, hi30: inputs.hi30, p: inputs.p,
      } : null,
    };
    const json = JSON.stringify(doc);
    if (json !== written) {
      await patchState(db, { moduleB: doc });
      written = json;
    }
    if (!prev || prev.mode !== cur.mode || prevGroup !== group) {
      const from = prev ? prev.mode : `start${stoppedIn ? ` (stopped in ${stoppedIn})` : ''}`;
      const why = cur.mode === 'risk' ? ` (${group}: ${causes.length ? causes.join(', ') : 'holding'})` : '';
      log.info(`module B: ${from} -> ${cur.mode}${why}`);
      await emitStatus(db, config, { reason: 'module_b' });
    }
    return { state: { ...state, moduleB: doc }, moduleB };
  };
}

module.exports = { createModuleBStep };
