'use strict';
// The support sim's decisions (README.md, "supportSim.js"), as pure functions: no network, no file,
// no clock. supportSim.js feeds them the swaps it sent and the head's time and price, and sends what
// they decide from the throwaway bot wallet, on the local fork only.
//
// TESTNET ONLY: test data for the owner's manipulation detector. ELYMM never loads this file
// (test/forkSimIsolation.test.js), and its quiet round trips are never to be ported to ELYMM.

const { seededRandom } = require('../../src/learn/random');
const { formatEther } = require('ethers');

const WEI_PER_MICRO = 10n ** 12n;
const MINUTE = 60;
const LABELS = Object.freeze({ quiet: 'quiet_round_trip', ladder: 'dump_support_ladder', organic: 'organic' });

// [environment name, key, default, kind]. kind: 'num' a number, 'int' a whole number, 'str' text.
const SETTINGS = Object.freeze([
  // Behaviour 1's switch: it activates after SIM_QUIET_MIN with no outside swap, or on a low-volume chart
  // (under SIM_LOW_VOLUME_HYPE of outside swaps in SIM_LOW_VOLUME_WINDOW_MIN, the last one at least
  // SIM_LOW_VOLUME_GAP_MIN ago); the first outside swap stops it.
  ['SIM_QUIET_MIN', 'quietMin', 10, 'num'],
  ['SIM_LOW_VOLUME_WINDOW_MIN', 'lowVolumeWindowMin', 30, 'num'],
  ['SIM_LOW_VOLUME_HYPE', 'lowVolumeHype', 0.5, 'num'],
  ['SIM_LOW_VOLUME_GAP_MIN', 'lowVolumeGapMin', 5, 'num'],
  ['SIM_QUIET_EVERY_MIN', 'quietEveryMin', 5, 'num'],
  ['SIM_QUIET_BUY_MIN_HYPE', 'quietBuyMinHype', 0.05, 'num'],
  ['SIM_QUIET_BUY_MAX_HYPE', 'quietBuyMaxHype', 0.2, 'num'],
  ['SIM_QUIET_HOLD_MIN_SEC', 'quietHoldMinSec', 60, 'int'],
  ['SIM_QUIET_HOLD_MAX_SEC', 'quietHoldMaxSec', 180, 'int'],
  // traders.js DUST_HYPE, ELYMM's OUTSIDE_SWAP_MIN_QUOTE: measured on the pool side.
  ['SIM_OUTSIDE_MIN_HYPE', 'outsideMinHype', 0.015, 'num'],
  ['SIM_DUMP_WINDOW_H', 'dumpWindowH', 24, 'num'],
  ['SIM_DUMP_TRIGGER_PCT', 'dumpTriggerPct', 35, 'num'],
  ['SIM_LADDER_FIRST_HYPE', 'ladderFirstHype', 0.1, 'num'],
  ['SIM_LADDER_STEP_HYPE', 'ladderStepHype', 0.1, 'num'],
  ['SIM_FOLLOW_WAIT_MIN', 'followWaitMin', 5, 'num'],
  ['SIM_LADDER_MAX_HYPE', 'ladderMaxHype', 2, 'num'],
  ['SIM_LADDER_MAX_BUYS', 'ladderMaxBuys', 10, 'int'],
  ['SIM_LADDER_STOP_BELOW_PCT', 'ladderStopBelowPct', 0, 'num'],
  ['SIM_SEED', 'seed', 'support-sim', 'str'],
].map((t) => Object.freeze(t)));
const NAMES = new Set(SETTINGS.map(([name]) => name));

// HYPE (a number, at most 6 decimals count) → wei.
const toWei = (hype) => BigInt(Math.round(hype * 1e6)) * WEI_PER_MICRO;

// The SIM_* variables of an environment, and nothing else.
const simEnvOf = (env = {}) => Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('SIM_')));

// The settings from SIM_* values (strings or numbers; blank = the default). Refuses an unknown SIM_*
// name and any value out of its range, naming the setting. → a frozen object keyed as SETTINGS says.
function readSettings(env = {}) {
  for (const name of Object.keys(env)) if (name.startsWith('SIM_') && !NAMES.has(name)) throw new Error(`${name}: not a support sim setting`);
  const s = {};
  for (const [name, key, def, kind] of SETTINGS) {
    const raw = env[name] === undefined || env[name] === null ? '' : String(env[name]).trim();
    if (raw === '') { s[key] = def; continue; }
    if (kind === 'str') { s[key] = raw; continue; }
    // A number is taken as it is: a scenario file's, or a run's settings read back (checkKey), where
    // 0.0000001 prints as 1e-7. A string must be a plain decimal: Number() would also take 0x10, 0b11,
    // 1e1 and Infinity.
    const n = typeof env[name] === 'number' ? env[name] : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isFinite(n)) throw new Error(`${name}: not a number: "${raw}"`);
    if (kind === 'int' && !Number.isInteger(n)) throw new Error(`${name}: must be a whole number, got ${raw}`);
    s[key] = n;
  }
  const need = (ok, name, why) => { if (!ok) throw new Error(`${name}: ${why}`); };
  need(s.quietMin > 0, 'SIM_QUIET_MIN', `must be above 0, got ${s.quietMin}`);
  need(s.lowVolumeWindowMin > 0, 'SIM_LOW_VOLUME_WINDOW_MIN', `must be above 0, got ${s.lowVolumeWindowMin}`);
  need(s.lowVolumeHype > 0, 'SIM_LOW_VOLUME_HYPE', `must be above 0, got ${s.lowVolumeHype}`);
  // Under SIM_QUIET_MIN: at SIM_QUIET_MIN the quiet rule activates the bot anyway.
  need(s.lowVolumeGapMin >= 0 && s.lowVolumeGapMin < s.quietMin, 'SIM_LOW_VOLUME_GAP_MIN', `must be 0 or more and under SIM_QUIET_MIN (${s.quietMin}), got ${s.lowVolumeGapMin}`);
  need(s.quietEveryMin > 0, 'SIM_QUIET_EVERY_MIN', `must be above 0, got ${s.quietEveryMin}`);
  need(s.quietBuyMinHype >= 0.000001, 'SIM_QUIET_BUY_MIN_HYPE', `must be at least 0.000001, got ${s.quietBuyMinHype}`);
  need(s.quietBuyMaxHype >= s.quietBuyMinHype, 'SIM_QUIET_BUY_MAX_HYPE', `must be at least SIM_QUIET_BUY_MIN_HYPE (${s.quietBuyMinHype}), got ${s.quietBuyMaxHype}`);
  need(s.quietHoldMinSec >= 1, 'SIM_QUIET_HOLD_MIN_SEC', `must be at least 1, got ${s.quietHoldMinSec}`);
  need(s.quietHoldMaxSec >= s.quietHoldMinSec, 'SIM_QUIET_HOLD_MAX_SEC', `must be at least SIM_QUIET_HOLD_MIN_SEC (${s.quietHoldMinSec}), got ${s.quietHoldMaxSec}`);
  need(s.outsideMinHype >= 0, 'SIM_OUTSIDE_MIN_HYPE', `must be 0 or more, got ${s.outsideMinHype}`);
  need(s.dumpWindowH > 0, 'SIM_DUMP_WINDOW_H', `must be above 0, got ${s.dumpWindowH}`);
  need(s.dumpTriggerPct > 0 && s.dumpTriggerPct < 100, 'SIM_DUMP_TRIGGER_PCT', `must be above 0 and below 100, got ${s.dumpTriggerPct}`);
  need(s.ladderFirstHype >= 0.000001, 'SIM_LADDER_FIRST_HYPE', `must be at least 0.000001, got ${s.ladderFirstHype}`);
  need(s.ladderStepHype >= 0.000001, 'SIM_LADDER_STEP_HYPE', `must be at least 0.000001, got ${s.ladderStepHype}`);
  need(s.followWaitMin > 0, 'SIM_FOLLOW_WAIT_MIN', `must be above 0, got ${s.followWaitMin}`);
  need(s.ladderMaxHype >= s.ladderFirstHype, 'SIM_LADDER_MAX_HYPE', `must be at least SIM_LADDER_FIRST_HYPE (${s.ladderFirstHype}), got ${s.ladderMaxHype}`);
  need(s.ladderMaxBuys >= 1, 'SIM_LADDER_MAX_BUYS', `must be at least 1, got ${s.ladderMaxBuys}`);
  need(s.ladderStopBelowPct === 0 || (s.ladderStopBelowPct > s.dumpTriggerPct && s.ladderStopBelowPct < 100), 'SIM_LADDER_STOP_BELOW_PCT',
    `must be 0 (off), or above SIM_DUMP_TRIGGER_PCT (${s.dumpTriggerPct}) and below 100, got ${s.ladderStopBelowPct}`);
  return Object.freeze(s);
}

// ---- The rolling high (Task 3) ----

// The close of each minute from `fromMinute` to `toMinute` (minute = floor(time / 60)): the price after
// the last swap before the minute's end. A minute with no swap carries the close before it; a minute
// before the first swap has none. points: [{ time, price }], in chain order. → [{ minute, close }].
function minuteCloses(points, fromMinute, toMinute) {
  const out = [];
  let i = 0;
  let close = null;
  for (let m = fromMinute; m <= toMinute; m += 1) {
    const end = (m + 1) * MINUTE;
    while (i < points.length && points[i].time < end) { close = points[i].price; i += 1; }
    if (close !== null) out.push({ minute: m, close });
  }
  return out;
}

// The highest 1-minute close of the last `windowSec` at chain time `now`, rolling: the minutes from
// floor((now - windowSec) / 60) + 1 to floor(now / 60), that is the minutes that began less than
// windowSec before now (the last 1440 closes at 24 h). The minute now runs in is included: its close so
// far is the current price. A minute leaves the window windowSec after it began. Swaps after `now`
// are not seen. → { high, minute, minuteTime } or null.
function rollingHigh(points, now, windowSec) {
  const seen = points.filter((p) => p.time <= now);
  let best = null;
  for (const c of minuteCloses(seen, Math.floor((now - windowSec) / MINUTE) + 1, Math.floor(now / MINUTE))) {
    if (best === null || c.close > best.close) best = c;
  }
  return best && { high: best.close, minute: best.minute, minuteTime: best.minute * MINUTE };
}

// ---- Outside swaps, the bot's switch and quiet round trips (Task 4) ----

// An outside swap: a buy or a sell by a wallet that is not a sim bot wallet, of at least
// SIM_OUTSIDE_MIN_HYPE on the pool side (the HYPE the pool's Swap moved, after the fee; ELYMM's dust
// rule is measured there). The owner and fee wallets count: the sim's rule is "not a bot wallet".
function isOutsideSwap(swap, { bots, outsideMinHype }) {
  return !bots.map((a) => String(a).toLowerCase()).includes(String(swap.trader).toLowerCase()) && swap.poolQuoteHype >= outsideMinHype;
}

// An outside buy: an outside swap that buys. Only an outside buy follows a ladder buy (Task 5).
function isOutsideBuy(swap, o) {
  return swap.side === 'buy' && isOutsideSwap(swap, o);
}

const outsideOf = (state, settings) => (w) => isOutsideSwap(w, { bots: state.bots, outsideMinHype: settings.outsideMinHype });

// The quiet clock: the chain time of the last outside swap, a buy or a sell, even one from before the
// sim's start (the launch's first buy is one); with no outside swap yet, the sim's start.
function quietSince(state, swaps, settings) {
  const outside = outsideOf(state, settings);
  let last = null;
  for (const w of swaps) if (outside(w) && (last === null || w.block > last.block)) last = w;
  return { since: last ? last.time : state.startAt, lastOutsideSwap: last };
}

// The outside volume at chain time `now`: the pool-side HYPE of the outside swaps, buys and sells, of the
// last SIM_LOW_VOLUME_WINDOW_MIN (time + window > now, time <= now: a swap leaves the window that long after it; the same sum activationDueAt uses).
function outsideVolume(state, swaps, now, settings) {
  const outside = outsideOf(state, settings);
  let sum = 0;
  for (const w of swaps) if (w.time + settings.lowVolumeWindowMin * MINUTE > now && w.time <= now && outside(w)) sum += w.poolQuoteHype;
  return sum;
}

// A round trip's size and hold, drawn from SIM_SEED and its id alone: the same seed draws the same.
// → { buyWei, holdSec }: the size in micro-HYPE steps, the hold in whole seconds, both bounds included.
function drawRoundTrip(seed, id, settings) {
  const rand = seededRandom(`${seed}:${id}`);
  const lo = Math.round(settings.quietBuyMinHype * 1e6);
  const hi = Math.round(settings.quietBuyMaxHype * 1e6);
  const micro = lo + Math.floor(rand() * (hi - lo + 1));
  const holdSec = settings.quietHoldMinSec + Math.floor(rand() * (settings.quietHoldMaxSec - settings.quietHoldMinSec + 1));
  return { buyWei: BigInt(micro) * WEI_PER_MICRO, holdSec };
}

// The sim's state at its start, behaviour 1 STOPPED (active: null). startAt: the chain time it may
// first act (after the anti-snipe window).
function newState({ startAt, bots }) {
  return {
    startAt, bots: bots.map((a) => String(a).toLowerCase()), armed: true, closing: false,
    episode: null, episodeCount: 0, roundTrip: null, roundTripCount: 0, active: null, activationCount: 0,
  };
}

// What the bot sees at a decision: the time, block and price, the rolling high, the swap whose close
// made it (h24Tx: the last swap up to the end of the high's minute; the bot's own swaps count), and
// how far below the high the price is.
function viewOf({ now, block, price, swaps, settings }) {
  const hi = rollingHigh(swaps, now, settings.dumpWindowH * 3600);
  let source = null;
  if (hi) for (const w of swaps) if (w.time < (hi.minute + 1) * MINUTE && w.time <= now) source = w;
  return {
    now, block, price,
    h24: hi ? hi.high : null,
    h24MinuteTime: hi ? hi.minuteTime : null,
    h24Tx: source ? source.tx : null,
    triggerLevel: hi ? hi.high * (1 - settings.dumpTriggerPct / 100) : null,
    drawdownPct: hi ? (1 - price / hi.high) * 100 : 0,
  };
}

// Whether the stopped bot activates at `now`, and the values that decide it. 'quiet': SIM_QUIET_MIN
// since the quiet clock started. Else 'low_volume': SIM_LOW_VOLUME_GAP_MIN since then, and under
// SIM_LOW_VOLUME_HYPE of outside volume. Else null. Both: 'quiet'.
function activationCheck(state, swaps, now, settings) {
  const q = quietSince(state, swaps, settings);
  const quietSec = now - q.since;
  const volume = outsideVolume(state, swaps, now, settings);
  let reason = null;
  // Times are compared with the same sums activationDueAt computes (since + minutes * 60), never a difference.
  if (now >= q.since + settings.quietMin * MINUTE) reason = 'quiet';
  else if (now >= q.since + settings.lowVolumeGapMin * MINUTE && volume < settings.lowVolumeHype) reason = 'low_volume';
  return {
    reason, quietSince: q.since, quietForMin: quietSec / MINUTE, lastOutsideSwapTx: q.lastOutsideSwap ? q.lastOutsideSwap.tx : null,
    outsideVolumeHype: volume, quietMinSetting: settings.quietMin, lowVolumeWindowMin: settings.lowVolumeWindowMin,
    lowVolumeHype: settings.lowVolumeHype, lowVolumeGapMin: settings.lowVolumeGapMin, outsideMinHype: settings.outsideMinHype,
  };
}

// The first chain time the stopped bot may activate, from the swaps so far: the quiet time, or before it
// the first time from the gap's end that the volume is under the bar. With no new swap the volume only
// falls, one step as each swap leaves the window, so those times are the only ones to try.
function activationDueAt(state, swaps, settings) {
  const { since } = quietSince(state, swaps, settings);
  const quietAt = since + settings.quietMin * MINUTE;
  const gapAt = since + settings.lowVolumeGapMin * MINUTE;
  const leaves = swaps.filter(outsideOf(state, settings)).map((w) => w.time + settings.lowVolumeWindowMin * MINUTE).filter((t) => t > gapAt);
  for (const t of [gapAt, ...leaves.sort((a, b) => a - b)]) {
    if (t >= quietAt) break;
    if (outsideVolume(state, swaps, t, settings) < settings.lowVolumeHype) return t;
  }
  return quietAt;
}

// Behaviour 1's switch. STOPPED, the bot activates when activationCheck says so (never once the run is
// closing). ACTIVE, the first outside swap in a block after the activation's stops it, a buy or a sell;
// the round trip holding then still sells (roundTripStep). Each activation and each stop is an event
// with the values that decided it.
function activeStep(state, view, { swaps, settings }) {
  let s = state;
  const events = [];
  if (s.active) {
    const a = s.active;
    const outside = outsideOf(s, settings);
    const stop = swaps.find((w) => w.block > a.block && w.time <= view.now && outside(w)) || null;
    if (stop) {
      events.push({
        event: 'quiet_stop', label: LABELS.quiet, id: a.id, ...view, activatedAt: a.at, activateReason: a.reason,
        stoppedBy: { tx: stop.tx, wallet: stop.wallet === undefined ? null : stop.wallet, address: String(stop.trader).toLowerCase(), side: stop.side, hype: stop.poolQuoteHype, block: stop.block, time: stop.time },
        holding: s.roundTrip ? s.roundTrip.id : null,
      });
      s = { ...s, active: null };
    }
  }
  if (!s.active && !s.closing) {
    const c = activationCheck(s, swaps, view.now, settings);
    if (c.reason) {
      const n = s.activationCount + 1;
      s = { ...s, activationCount: n, active: { id: `A${n}`, at: view.now, block: view.block, reason: c.reason, lastRoundTripAt: null } };
      events.push({ event: 'quiet_activate', label: LABELS.quiet, id: `A${n}`, ...view, ...c });
    }
  }
  return { state: s, events };
}

// While active, a round trip starts at the activation, and the next SIM_QUIET_EVERY_MIN after the last
// one's buy in the same activation.
const roundTripStartAt = (active, settings) => (active.lastRoundTripAt === null ? active.at : active.lastRoundTripAt + settings.quietEveryMin * MINUTE);

// Behaviour 1's round trips: while the bot is active, buy a drawn size, hold a drawn time, sell exactly
// that. A round trip whose buy filled sells at its hold's end even when the bot stopped meanwhile. No
// round trip starts while a ladder episode is open or the run is closing, and a sell due during an
// episode waits for its end.
function roundTripStep(s, view, { swaps, settings }) {
  const none = (state) => ({ state, events: [], action: null });
  if (s.roundTrip) {
    const rt = s.roundTrip;
    if (view.now < rt.sellDueAt) return none(s);
    if (s.episode) return none(rt.deferredBy ? s : { ...s, roundTrip: { ...rt, deferredBy: s.episode.id } });
    return { state: s, events: [], action: {
      label: LABELS.quiet, id: rt.id, step: 'quiet_sell', side: 'sell', tokensRaw: rt.tokensRaw,
      trigger: {
        ...view, activationId: rt.activationId, afterStop: !s.active || s.active.id !== rt.activationId,
        buyTx: rt.buyTx, holdSec: rt.holdSec, heldSec: view.now - rt.boughtAt, deferredBy: rt.deferredBy,
      },
    } };
  }
  if (!s.active || s.episode || s.closing) return none(s);
  if (view.now < roundTripStartAt(s.active, settings)) return none(s);
  const id = `RT${s.roundTripCount + 1}`;
  const draw = drawRoundTrip(settings.seed, id, settings);
  const q = quietSince(s, swaps, settings);
  return { state: s, events: [], action: {
    label: LABELS.quiet, id, step: 'quiet_buy', side: 'buy', hypeWei: draw.buyWei, holdSec: draw.holdSec,
    // activationId: the active span it belongs to; quietForMin: how long since the last outside swap.
    trigger: {
      ...view, activationId: s.active.id, activateReason: s.active.reason, activatedAt: s.active.at,
      quietSince: q.since, quietForMin: (view.now - q.since) / MINUTE, lastOutsideSwapTx: q.lastOutsideSwap ? q.lastOutsideSwap.tx : null,
      everyMin: settings.quietEveryMin, holdSec: draw.holdSec,
    },
  } };
}

// ---- The dump-support ladder (Task 5) ----

// The next ladder buy is due at the opening, then SIM_FOLLOW_WAIT_MIN after the last one; it is
// SIM_LADDER_FIRST_HYPE, then SIM_LADDER_STEP_HYPE.
const ladderDueAt = (ep, settings) => (ep.buys === 0 ? ep.openedAt : ep.lastBuyAt + settings.followWaitMin * MINUTE);
const ladderNextWei = (ep, settings) => toWei(ep.buys === 0 ? settings.ladderFirstHype : settings.ladderStepHype);
// The deepest-drop stop: on (above 0), and the price that far below H24 or further.
const pastStop = (view, settings) => settings.ladderStopBelowPct > 0 && view.drawdownPct >= settings.ladderStopBelowPct;

// A round trip's sell that is due while an episode is open waits for it: mark the episode that held it
// back. Spec point 7: the mark must not depend on when the runner decides, so it is set wherever the
// episode acts (a ladder action, an end), not only where the sell is turned away. A sell due before the
// episode opened never gets here (nextEventAt sells it first).
function markDeferred(s, view) {
  const rt = s.roundTrip;
  if (!s.episode || !rt || rt.deferredBy || view.now < rt.sellDueAt) return s;
  return { ...s, roundTrip: { ...rt, deferredBy: s.episode.id } };
}

function endEpisode(s0, view, reason, follower = null) {
  const s = markDeferred(s0, view);
  const ep = s.episode;
  const event = { event: 'episode_end', label: LABELS.ladder, id: ep.id, reason, ...view, openedAt: ep.openedAt, buys: ep.buys, spentWei: ep.spentWei, followerTx: follower ? follower.tx : null };
  return { state: { ...s, episode: null, armed: view.triggerLevel !== null && view.price > view.triggerLevel }, event };
}

// Behaviour 2: when the price is SIM_DUMP_TRIGGER_PCT or more below the rolling high (H24), buy a
// little, and again every SIM_FOLLOW_WAIT_MIN while no outside buyer follows. An open episode ends, the
// first of these: an outside buy after its opening ('followed'); the price back above the trigger level
// ('recovered'); the deepest-drop stop ('stop_below', off by default); SIM_LADDER_MAX_BUYS made
// ('max_buys'); the next full buy past SIM_LADDER_MAX_HYPE ('budget'). The caps end it on the decision
// right after the buy that reaches them. One episode at a time; after an end, a new one needs the price
// back above the trigger level first. The ladder never buys at or past the stop: a price that far below
// H24 opens nothing, and the ladder stays armed for a bounce back into the band.
function ladderStep(state, view, { swaps, settings }) {
  let s = state;
  const events = [];
  if (s.episode) {
    const ep = s.episode;
    const follower = swaps.find((w) => w.block > ep.openBlock && isOutsideBuy(w, { bots: s.bots, outsideMinHype: settings.outsideMinHype })) || null;
    let reason = null;
    if (follower) reason = 'followed';
    else if (view.price > view.triggerLevel) reason = 'recovered';
    else if (pastStop(view, settings)) reason = 'stop_below';
    else if (ep.buys >= settings.ladderMaxBuys) reason = 'max_buys';
    else if (ep.spentWei + ladderNextWei(ep, settings) > toWei(settings.ladderMaxHype)) reason = 'budget';
    if (reason) {
      const end = endEpisode(s, view, reason, follower);
      s = end.state;
      events.push(end.event);
    }
  }
  if (!s.episode && !s.armed && view.triggerLevel !== null && view.price > view.triggerLevel) s = { ...s, armed: true };
  if (!s.episode && !s.closing && s.armed && view.triggerLevel !== null && view.price <= view.triggerLevel && !pastStop(view, settings)) {
    const n = s.episodeCount + 1;
    const ep = {
      id: `E${n}`, openedAt: view.now, openBlock: view.block, h24: view.h24, h24MinuteTime: view.h24MinuteTime, triggerLevel: view.triggerLevel,
      drawdownPctAtOpen: view.drawdownPct, buys: 0, spentWei: 0n, lastBuyAt: null,
    };
    s = { ...s, episode: ep, episodeCount: n, armed: false };
    events.push({ event: 'episode_open', label: LABELS.ladder, id: ep.id, ...view });
  }
  if (s.episode && view.now >= ladderDueAt(s.episode, settings)) {
    const ep = s.episode;
    return { state: markDeferred(s, view), events, action: {
      label: LABELS.ladder, id: ep.id, step: `ladder_buy_${ep.buys + 1}`, side: 'buy', hypeWei: ladderNextWei(ep, settings),
      trigger: {
        ...view, h24AtOpen: ep.h24, buyN: ep.buys + 1, spentHypeBefore: formatEther(ep.spentWei), followWaitMin: settings.followWaitMin,
        waitedSec: ep.lastBuyAt === null ? 0 : view.now - ep.lastBuyAt, stopBelowPct: settings.ladderStopBelowPct,
      },
    } };
  }
  return { state: s, events, action: null };
}

// One decision at chain time `now` (the head block's timestamp), with the head's `block` and pool
// `price` (HYPE per token), over every swap so far (`swaps`: { block, time, price, trader, wallet, side,
// poolQuoteHype, tx } in chain order, the bot's own included), under `settings`. Behaviour 1's switch
// goes first (it activates and stops while an episode is open too), then the ladder, then the round
// trips. → { state, events, action }: at most one action ({ label, id, step, side, hypeWei | tokensRaw,
// trigger }); the runner sends it, hands the fill to recordFill, and asks again.
function decide(state, ctx) {
  if (ctx.now < state.startAt) return { state, events: [], action: null };
  const view = viewOf(ctx);
  const sw = activeStep(state, view, ctx);
  const ladder = ladderStep(sw.state, view, ctx);
  if (ladder.action) return { state: ladder.state, events: [...sw.events, ...ladder.events], action: ladder.action };
  const rt = roundTripStep(ladder.state, view, ctx);
  return { state: rt.state, events: [...sw.events, ...ladder.events, ...rt.events], action: rt.action };
}

// The state after the runner sent `action`. fill: { tx, block, time, hypeRaw, tokensRaw } (raw amounts).
function recordFill(state, action, fill) {
  if (action.label === LABELS.ladder) {
    const ep = state.episode;
    if (!ep || ep.id !== action.id) throw new Error(`recordFill: ladder episode ${action.id} is not open`);
    return { ...state, episode: { ...ep, buys: ep.buys + 1, spentWei: ep.spentWei + BigInt(fill.hypeRaw), lastBuyAt: fill.time } };
  }
  if (action.step === 'quiet_buy') {
    const a = state.active;
    if (!a || a.id !== action.trigger.activationId) throw new Error(`recordFill: round trip ${action.id} belongs to ${action.trigger.activationId}, which is not active`);
    return {
      ...state, roundTripCount: state.roundTripCount + 1, active: { ...a, lastRoundTripAt: fill.time },
      roundTrip: { id: action.id, activationId: a.id, buyTx: fill.tx, boughtAt: fill.time, holdSec: action.holdSec, sellDueAt: fill.time + action.holdSec, tokensRaw: BigInt(fill.tokensRaw), deferredBy: null },
    };
  }
  if (action.step === 'quiet_sell') {
    if (!state.roundTrip || state.roundTrip.id !== action.id) throw new Error(`recordFill: round trip ${action.id} is not open`);
    return { ...state, roundTrip: null };
  }
  throw new Error(`recordFill: unknown step ${action.step}`);
}

// The chain time of the bot's next own event (a sell due, an activation, a round trip due, a ladder buy
// due), whole seconds, never before startAt; null: nothing is scheduled. Swaps can stop the bot or open
// an episode at any time: the runner decides again after every scenario step.
function nextEventAt(state, { swaps, settings }) {
  const s = state;
  const times = [];
  if (s.episode) times.push(ladderDueAt(s.episode, settings));
  if (s.roundTrip && !s.episode) times.push(s.roundTrip.sellDueAt);
  if (!s.active && !s.closing) times.push(activationDueAt(s, swaps, settings));
  if (s.active && !s.roundTrip && !s.episode && !s.closing) times.push(roundTripStartAt(s.active, settings));
  if (!times.length) return null;
  return Math.ceil(Math.max(s.startAt, Math.min(...times)));
}

// The run's end: an open episode ends ('run_end'), nothing new starts (no activation, no round trip),
// and an open round trip still sells at its time. ctx: as decide's.
function closeRun(state, ctx) {
  const s = { ...state, closing: true };
  if (!s.episode) return { state: s, events: [] };
  const end = endEpisode(s, viewOf(ctx), 'run_end');
  return { state: end.state, events: [end.event] };
}

// ---- Sizing a dump or a recovery (Task 6) ----
// HYPE is currency0 of every HYPE-quoted Montra pool (the zero address sorts first), so the pool price
// P = sqrtPriceX96^2 / 2^192 is tokens per HYPE and the mid (HYPE per token) is 1/P. Inside one
// liquidity range: tokens in move sqrt(P) by tokens / L; HYPE in moves 1/sqrt(P) by HYPE / L.

const Q96 = 2n ** 96n;
const SCALE = 10n ** 12n;
const scaledSqrt = (ratio) => BigInt(Math.round(Math.sqrt(ratio) * 1e12));

// Tokens to sell to take the mid from `mid` down to `targetMid`: L x (sqrtP_target - sqrtP_now). A sell's
// fee comes out of the HYPE it gets, so all of it reaches the pool. → raw tokens.
function tokensToSell({ sqrtPriceX96, liquidity, mid, targetMid }) {
  if (!(targetMid > 0 && targetMid < mid)) throw new Error(`tokensToSell: the target mid must be above 0 and below the mid (${mid}), got ${targetMid}`);
  const now = BigInt(sqrtPriceX96);
  const next = (now * scaledSqrt(mid / targetMid)) / SCALE;
  return (BigInt(liquidity) * (next - now)) / Q96;
}

// HYPE to pay to take the mid from `mid` up to `targetMid`: the pool side is L x (1/sqrtP_target -
// 1/sqrtP_now), and a buy's fee (feePips, the pool's buy fee) comes off the HYPE paid in, so the payment
// is the pool side / (1 - fee), rounded up. → raw HYPE.
function hypeToBuy({ sqrtPriceX96, liquidity, mid, targetMid, feePips }) {
  if (!(targetMid > mid)) throw new Error(`hypeToBuy: the target mid must be above the mid (${mid}), got ${targetMid}`);
  if (!(Number.isInteger(feePips) && feePips >= 0 && feePips < 1000000)) throw new Error(`hypeToBuy: feePips must be a whole number from 0 to 999999, got ${feePips}`);
  const now = BigInt(sqrtPriceX96);
  const next = (now * scaledSqrt(mid / targetMid)) / SCALE;
  const pool = (BigInt(liquidity) * Q96 * (now - next)) / (now * next);
  const keep = 1000000n - BigInt(feePips);
  return (pool * 1000000n + keep - 1n) / keep;
}

module.exports = {
  SETTINGS, LABELS, MINUTE, readSettings, simEnvOf, toWei, minuteCloses, rollingHigh,
  isOutsideSwap, isOutsideBuy, quietSince, outsideVolume, drawRoundTrip, newState, decide, recordFill, nextEventAt, closeRun, tokensToSell, hypeToBuy,
  viewOf, ladderStep,
};
