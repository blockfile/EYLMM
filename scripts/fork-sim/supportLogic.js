'use strict';
// The support sim's decisions (README.md, "supportSim.js"), as pure functions: no network, no file,
// no clock. supportSim.js feeds them the swaps it sent and the head's time and price, and sends what
// they decide from the throwaway bot wallet, on the local fork only.
//
// TESTNET ONLY: test data for the owner's manipulation detector. ELYMM never loads this file
// (test/forkSimIsolation.test.js), and its quiet round trips are never to be ported to ELYMM.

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
    // A plain decimal only: Number() would also take 0x10, 0b11, 1e1 and Infinity.
    const n = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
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

module.exports = { SETTINGS, LABELS, MINUTE, readSettings, simEnvOf, toWei, minuteCloses, rollingHigh };
