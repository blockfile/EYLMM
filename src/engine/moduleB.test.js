'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MODES, MARKET_MODES, STOP_MODES, marketModeOf } = require('./moduleB');

// Module B's modes (Module B plan, Tasks 4 and 5; V2.0 8.2, 8.3, 8.9, 14.1, 16).
// The design's values, with the owner's two defaults (no LOW buys, no HIGH trades).
const SB = Object.freeze({
  on: true, warmupAgeH: 6, warmupScalePct: 50, holdMin: 5, selloffNetSellX: 3, selloffMinSellers: 4, selloffMinRedRuns: 3,
  selloffDropPct: 20, selloffImbalance: -0.5, selloffExitMin: 30, highVolumeX: 2, highMaxImbalance: 0.2, highSells: false,
  lowVolumeX: 0.8, lowHoldMin: 30, lowMinSwaps: 3, lowShareScalePct: 0, metricMinSwaps: 3, baselineLookbackH: 72,
  baselineSkipH: 6, baselineMinSamples: 24, baselineFloorQuote: 1, staleRiskSec: 300,
});
const DAY = 29_160_000; // 2025-06-11 00:00 UTC, in minutes
const at = (hhmm) => DAY + Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)); // a minute of that day
// The inputs of the minute at('10:00') in a calm pool trading near its base of 2.
const inp = (over = {}) => ({
  minute: at('10:00'), v30: 3, b30: 1.5, s30: 1.5, ns30: 0, n30: 10, sellers30: 1, i30: 0, runs30: 0, hi30: 100, p: 100, closes: [], ...over,
});
// A token 10 days old, its baseline ready at 2, and L1 false.
const CTX = { base: 2, baselineReady: true, ageSec: 10 * 86400, l1: false, episode: null, settings: SB };
const mode = (over = {}, ctx = {}) => marketModeOf({ ...CTX, inputs: inp(over), ...ctx }).mode;
const S1 = Object.freeze({ ns30: 6, v30: 8, b30: 1, s30: 7, i30: -0.75, sellers30: 4, runs30: 3 });

test('the modes, in priority order; the market\'s own; the ones a trade must start after', () => {
  assert.deepEqual([...MODES], ['emergency', 'risk', 'sell_off', 'warmup', 'high', 'low', 'normal']);
  assert.deepEqual([...MARKET_MODES], ['sell_off', 'warmup', 'high', 'low', 'normal']);
  assert.deepEqual([...STOP_MODES], ['emergency', 'risk', 'sell_off']);
  assert.ok([MODES, MARKET_MODES, STOP_MODES].every((l) => Object.isFrozen(l)));
});

test('SELL-OFF by S1: net selling of 3 x base from 4 sellers in 3 red runs, each at its edge (14.1)', () => {
  assert.equal(mode(S1), 'sell_off');
  assert.equal(mode({ ...S1, ns30: 5.99 }), 'normal');
  assert.equal(mode({ ...S1, sellers30: 3, p: 90 }), 'normal', '3 net sellers, the close 10% under the high');
  assert.equal(mode({ ...S1, runs30: 2 }), 'normal');
  assert.equal(mode({ ...S1, ns30: null }), 'normal', 'an unknown input is not met');
  assert.equal(mode(S1, { base: 1, baselineReady: false, ageSec: 3600 }), 'sell_off', 'before the baseline is ready, S1 reads the floor');
});

test('SELL-OFF by S2: the close 20% under the 30-minute high with the imbalance at -0.5; unknown is not met (14.1)', () => {
  const S2 = { p: 80, hi30: 100, v30: 4, b30: 1, s30: 3, ns30: 2, i30: -0.5, sellers30: 1, runs30: 1 };
  assert.equal(mode(S2), 'sell_off');
  assert.equal(mode({ ...S2, p: 80.01 }), 'normal');
  assert.equal(mode({ ...S2, i30: -0.49 }), 'normal');
  assert.equal(mode({ ...S2, i30: null, n30: 2 }), 'low', 'I30 unknown under 3 swaps: not S2, and L2 makes it LOW');
  assert.equal(mode({ ...S2, p: null }), 'normal');
  assert.equal(mode({ ...S2, hi30: null }), 'normal');
});

test('HIGH: organic volume of 2 x base with the imbalance within 0.2; one large trade never makes HIGH (14.1)', () => {
  assert.equal(mode({ v30: 4, i30: 0.2 }), 'high');
  assert.equal(mode({ v30: 4, i30: -0.2 }), 'high');
  assert.equal(mode({ v30: 3.99, i30: 0 }), 'normal');
  assert.equal(mode({ v30: 4, i30: 0.21 }), 'normal');
  assert.equal(mode({ v30: 4, i30: 0 }, { base: null }), 'normal', 'an unknown base is not met');
  assert.equal(mode({ v30: 50, b30: 50, s30: 0, ns30: -50, n30: 1, i30: null }), 'low', 'one buy of 50: I30 unknown, and L2');
});

test('LOW: L1 held over B_LOW_HOLD_MIN, under 3 qualifying swaps, no organic flow, or an L1 not yet known (14.1, 16.2)', () => {
  assert.equal(mode({}, { l1: true }), 'low');
  assert.equal(mode({ n30: 2, i30: null }), 'low', '16.2: two swaps in 30 minutes');
  assert.equal(mode({ v30: 0, b30: 0, s30: 0, n30: 0, i30: null, sellers30: 0 }), 'low', 'only the owner\'s or our own swaps: no organic flow');
  assert.equal(mode({ n30: null }), 'low', 'an unknown count is not 3 swaps');
  assert.equal(mode({}, { l1: null }), 'low', 'an L1 not yet known reads as LOW, never NORMAL');
  assert.equal(mode({ n30: 3, v30: 1.6 }), 'normal', '16.2: trading returns');
});

test('WARMUP: under B_WARMUP_AGE_H or before the baseline is ready; it outranks HIGH and LOW and carries them as `below`; SELL-OFF outranks it (14.1)', () => {
  assert.equal(mode({}, { ageSec: 2 * 3600 }), 'warmup');
  assert.equal(mode({}, { ageSec: 6 * 3600 - 1 }), 'warmup');
  assert.equal(mode({}, { ageSec: 6 * 3600 }), 'normal');
  assert.equal(mode({}, { ageSec: 12 * 3600, baselineReady: false }), 'warmup', '12 h with 12 samples: not ready');
  assert.equal(mode({}, { ageSec: NaN }), 'warmup');
  // `below`: the mode under WARMUP, which WARMUP never trades more than (Module B plan, "Spec points" 14).
  const under = (over, ctx) => {
    const r = marketModeOf({ ...CTX, inputs: inp(over), ...ctx });
    return [r.mode, r.below];
  };
  assert.deepEqual(under({ v30: 4 }, { ageSec: 3600 }), ['warmup', 'high'], 'HIGH under it');
  assert.deepEqual(under({ n30: 2, i30: null }, { baselineReady: false }), ['warmup', 'low'], 'L2 under it');
  assert.deepEqual(under({}, { ageSec: 3600, l1: null }), ['warmup', 'low'], 'an L1 not yet known reads as LOW under it too');
  assert.deepEqual(under({}, { ageSec: 3600 }), ['warmup', null], 'NORMAL under it');
  assert.deepEqual(under({ v30: 4 }, {}), ['high', 'high']);
  assert.deepEqual(under({}, { l1: true }), ['low', 'low']);
  assert.deepEqual(under({}, {}), ['normal', null]);
  assert.equal(mode(S1, { base: 1, baselineReady: false }), 'sell_off');
});

test('16.3: one wallet dumping is not a sell-off; 16.4: a broad sell-off ends 30 minutes after its lowest close', () => {
  assert.equal(mode({ ns30: 6.6, v30: 7, b30: 0.2, s30: 6.8, i30: -0.94, n30: 4, sellers30: 1, runs30: 1, p: 87, hi30: 100 }, { base: 3 }), 'normal');

  // 16.4: base 2. Broad selling from 10:50 to 11:30; the close falls from 120 to its low, 96, at 11:28, then holds at 98.
  const closeAt = (k) => {
    if (k < at('10:50')) return 120;
    return k <= at('11:28') ? 120 - ((k - at('10:50')) * 24) / 38 : 98;
  };
  const selling = { ns30: 7.2, v30: 9, b30: 0.9, s30: 8.1, i30: -0.8, n30: 12, sellers30: 7, runs30: 4 };
  const calm = { ns30: 0, v30: 3, b30: 1.5, s30: 1.5, i30: 0, n30: 10, sellers30: 1, runs30: 0 };
  let episode = null;
  const modes = new Map();
  for (let k = at('10:49'); k <= at('12:00'); k += 1) {
    const hi30 = Math.max(...Array.from({ length: 30 }, (_, j) => closeAt(k - j)));
    const flow = k >= at('10:50') && k <= at('11:30') ? selling : calm;
    const inputs = inp({ ...flow, minute: k, p: closeAt(k), hi30, closes: [{ minute: k, close: closeAt(k) }] });
    const r = marketModeOf({ ...CTX, ageSec: 20 * 86400, inputs, episode });
    episode = r.episode;
    modes.set(k, r.mode);
  }
  assert.equal(modes.get(at('10:49')), 'normal');
  for (let k = at('10:50'); k <= at('11:56'); k += 1) assert.equal(modes.get(k), 'sell_off', `minute ${k - DAY}`);
  assert.equal(modes.get(at('11:57')), 'normal', 'the minute read at 11:58, 30 minutes after the 11:28 low');
  assert.equal(episode, null);
});

test('a SELL-OFF episode starts at the minute S1 or S2 first holds; each new low restarts its 30 minutes', () => {
  const k0 = at('09:00');
  const first = marketModeOf({ ...CTX, inputs: inp({ ...S1, minute: k0 }) });
  assert.deepEqual(first, { mode: 'sell_off', episode: { startSec: k0 * 60, low: 100, lowSec: k0 * 60, lastMinute: k0 }, below: null });
  // Calm minutes after it, closing at 101, but at k0 + lowAt, closing at lowClose. → minutes from k0 to the first that is not SELL-OFF.
  const after = (lowAt, lowClose) => {
    let episode = first.episode;
    for (let k = k0 + 1; k <= k0 + 120; k += 1) {
      const close = k === k0 + lowAt ? lowClose : 101;
      const r = marketModeOf({ ...CTX, inputs: inp({ minute: k, p: close, hi30: 101, closes: [{ minute: k, close }] }), episode });
      if (r.mode !== 'sell_off') return k - k0;
      episode = r.episode;
    }
    return null;
  };
  assert.equal(after(0, 101), 29, 'no new low: read at 09:30, the 09:00 low is 30 minutes old');
  assert.equal(after(20, 95), 49, 'a low of 95 at 09:20');
  assert.equal(after(20, 100), 29, 'a close equal to the low is not a new low');
  const late = marketModeOf({ ...CTX, inputs: inp({ minute: k0 + 10, closes: [{ minute: k0 + 5, close: 50 }] }), episode: first.episode });
  assert.equal(late.episode.low, 50, 'every close after the last one read counts, the minutes a failed read skipped too');
  assert.equal(late.episode.lastMinute, k0 + 5);
});

// ---- The hold, RISK, the trade-from time and the actions (Module B plan, Task 5) ----
const { CAUSES, riskGroupOf, desiredMode, nextMode, tradeFromOf, actionsOf } = require('./moduleB');

test('RISK\'s group: Stop for any Stop cause, Reduce-only only when every cause is one; none without a cause (V2.0 8.2)', () => {
  assert.equal(CAUSES.length, 10);
  assert.ok(Object.isFrozen(CAUSES));
  assert.equal(riskGroupOf([]), null);
  assert.equal(riskGroupOf(null), null);
  assert.equal(riskGroupOf(['daily_loss']), 'reduce_only');
  assert.equal(riskGroupOf(['paused', 'daily_loss']), 'stop', 'Stop wins');
  for (const c of CAUSES.filter((x) => x !== 'daily_loss')) assert.equal(riskGroupOf([c]), 'stop', c);
  assert.equal(riskGroupOf(['something new']), 'stop', 'an unknown cause stops');
});

test('desiredMode: EMERGENCY while killed; RISK while a cause holds and B_MODE_HOLD_MIN after the last; else the market\'s', () => {
  const D = { killed: false, causes: [], prevMode: 'normal', clearSinceMs: null, marketMode: 'normal', nowMs: 1_000_000, holdMs: 300_000 };
  const want = (over) => desiredMode({ ...D, ...over });
  assert.equal(want({ killed: true, causes: ['paused'] }), 'emergency');
  assert.equal(want({ causes: ['anti_snipe'] }), 'risk');
  assert.equal(want({ prevMode: 'risk', clearSinceMs: 1_000_000 - 299_999 }), 'risk');
  assert.equal(want({ prevMode: 'risk', clearSinceMs: 1_000_000 - 300_000 }), 'normal');
  assert.equal(want({ prevMode: 'risk', clearSinceMs: null }), 'risk', 'no clear time known');
  assert.equal(want({ marketMode: 'low' }), 'low');
  assert.equal(want({ marketMode: null }), 'risk', 'no market mode yet');
  assert.equal(want({ marketMode: 'risk' }), 'risk', 'not a market mode');
});

// Final review, Important 1: a confirmed resume clears the kill and the pauses in one write
// (commands.js 'resume'), so EMERGENCY's exit must run RISK's tail as RISK's own exit does.
test('desiredMode: after EMERGENCY, RISK until B_MODE_HOLD_MIN after the causes last cleared; a kill with no cause gets no extra hold (V2.0 8.9 rule 1)', () => {
  const D = { killed: false, causes: [], prevMode: 'emergency', clearSinceMs: null, marketMode: 'normal', nowMs: 1_000_000, holdMs: 300_000 };
  const want = (over) => desiredMode({ ...D, ...over });
  assert.equal(want({ clearSinceMs: 1_000_000 }), 'risk', 'a cause cleared with the kill: the hold starts now');
  assert.equal(want({ clearSinceMs: 1_000_000 - 299_999 }), 'risk', 'a cause cleared under B_MODE_HOLD_MIN before the kill');
  assert.equal(want({ clearSinceMs: 1_000_000 - 300_000 }), 'normal', 'no cause for B_MODE_HOLD_MIN: the market\'s mode');
  assert.equal(want({ clearSinceMs: null }), 'risk', 'no clear time known');
  assert.equal(want({ killed: true, clearSinceMs: 1_000_000 }), 'emergency', 'still killed');
});

test('nextMode: a higher mode replaces at once, a lower one waits B_MODE_HOLD_MIN (14.1: NORMAL 2 minutes into LOW)', () => {
  const holdMs = 300_000;
  const low = { mode: 'low', sinceMs: 1_000_000 };
  assert.deepEqual(nextMode({ prev: low, desired: 'normal', nowMs: 1_120_000, holdMs }), low, 'still LOW after 2 minutes');
  assert.deepEqual(nextMode({ prev: low, desired: 'normal', nowMs: 1_300_000, holdMs }), { mode: 'normal', sinceMs: 1_300_000 });
  assert.deepEqual(nextMode({ prev: low, desired: 'risk', nowMs: 1_000_001, holdMs }), { mode: 'risk', sinceMs: 1_000_001 }, 'RISK at once');
  assert.deepEqual(nextMode({ prev: low, desired: 'low', nowMs: 2_000_000, holdMs }), low, 'the same mode keeps its start');
  assert.deepEqual(nextMode({ prev: null, desired: 'risk', nowMs: 5, holdMs }), { mode: 'risk', sinceMs: 5 });
  assert.deepEqual(nextMode({ prev: { mode: 'bogus', sinceMs: 1 }, desired: 'warmup', nowMs: 5, holdMs }), { mode: 'warmup', sinceMs: 5 });
  assert.deepEqual(nextMode({ prev: low, desired: 'bogus', nowMs: 1_000_001, holdMs }), { mode: 'risk', sinceMs: 1_000_001 }, 'an unknown mode is RISK');
});

test('tradeFromOf: the next minute start after EMERGENCY, RISK or SELL-OFF ends; it never moves back (V2.0 8.9 rule 3)', () => {
  const t = 1_800_000_000; // a minute start
  assert.equal(tradeFromOf({ from: 'risk', to: 'warmup', nowSec: t, tradeFromSec: null }), t);
  assert.equal(tradeFromOf({ from: 'sell_off', to: 'normal', nowSec: t + 5, tradeFromSec: null }), t + 60);
  assert.equal(tradeFromOf({ from: 'emergency', to: 'low', nowSec: t + 59, tradeFromSec: t - 600 }), t + 60);
  assert.equal(tradeFromOf({ from: 'risk', to: 'normal', nowSec: t + 5, tradeFromSec: t + 120 }), t + 120);
  assert.equal(tradeFromOf({ from: 'risk', to: 'sell_off', nowSec: t, tradeFromSec: null }), null, 'into another stop mode');
  assert.equal(tradeFromOf({ from: 'normal', to: 'low', nowSec: t, tradeFromSec: t - 60 }), t - 60);
  assert.equal(tradeFromOf({ from: null, to: 'risk', nowSec: t, tradeFromSec: null }), null);
});

test('16.6: paused at 14:19 and resumed at 15:25: RISK until 15:30, then NORMAL, on candles from 15:30 only', () => {
  // A tick at each minute's start; the market says NORMAL throughout.
  const holdMs = 5 * 60_000;
  let cur = { mode: 'normal', sinceMs: at('14:00') * 60_000 };
  let clearSinceMs = at('14:00') * 60_000;
  let tradeFromSec = null;
  const seen = new Map();
  for (let k = at('14:18'); k <= at('15:31'); k += 1) {
    const nowMs = k * 60_000;
    const causes = k >= at('14:19') && k < at('15:25') ? ['paused'] : [];
    clearSinceMs = causes.length ? null : clearSinceMs ?? nowMs;
    const desired = desiredMode({ killed: false, causes, prevMode: cur.mode, clearSinceMs, marketMode: 'normal', nowMs, holdMs });
    const next = nextMode({ prev: cur, desired, nowMs, holdMs });
    tradeFromSec = tradeFromOf({ from: cur.mode, to: next.mode, nowSec: nowMs / 1000, tradeFromSec });
    cur = next;
    seen.set(k, cur.mode);
  }
  assert.deepEqual(['14:18', '14:19', '15:29', '15:30'].map((x) => seen.get(at(x))), ['normal', 'risk', 'risk', 'normal']);
  assert.equal(tradeFromSec, at('15:30') * 60, 'a trade needs candles from 15:30 on: the first at 15:31 or later');
});

test('actionsOf, the owner\'s defaults: no LOW buys, no HIGH trades, nothing in SELL-OFF, RISK Stop or EMERGENCY (V2.0 8.3)', () => {
  const act = (mode, group = null, extra = {}) => actionsOf({ mode, group, settings: SB, ...extra });
  assert.deepEqual(act('normal'), { buyFactor: 1, sellFactor: 1 });
  assert.deepEqual(act('warmup', null, { below: null }), { buyFactor: 0.5, sellFactor: 0.5 });
  // WARMUP never trades more than the mode under it (Module B plan, "Spec points" 14).
  assert.deepEqual(act('warmup', null, { below: 'low' }), { buyFactor: 0, sellFactor: 0 }, 'LOW under it: no buys, and no sells under the heavy edge');
  assert.deepEqual(act('warmup', null, { below: 'low', heavyTokenPct: 60, tokenValueShare: 0.7 }), { buyFactor: 0, sellFactor: 0.5 }, 'at the heavy edge: sells at half size');
  assert.deepEqual(act('warmup', null, { below: 'high' }), { buyFactor: 0, sellFactor: 0 }, 'HIGH under it: no trade');
  assert.deepEqual(act('warmup'), { buyFactor: 0, sellFactor: 0 }, 'nothing known under it: off');
  assert.deepEqual(act('warmup', null, { below: 'normal' }), { buyFactor: 0, sellFactor: 0 }, 'not one of the three: off');
  assert.deepEqual(act('high'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('low'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('low', null, { heavyTokenPct: 60, tokenValueShare: 0.7 }), { buyFactor: 0, sellFactor: 1 }, 'LOW sells at the heavy edge');
  assert.deepEqual(act('sell_off'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('risk', 'stop'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('risk', 'reduce_only'), { buyFactor: 0, sellFactor: 1 });
  assert.deepEqual(act('risk'), { buyFactor: 0, sellFactor: 0 }, 'RISK with no group known stops');
  assert.deepEqual(act('emergency'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('nonsense'), { buyFactor: 0, sellFactor: 0 });
});

test('actionsOf, V2.0\'s values: LOW buys at B_LOW_SHARE_SCALE_PCT and sells only at the heavy edge; HIGH sells with B_HIGH_SELLS', () => {
  const V2 = { ...SB, lowShareScalePct: 50, highSells: true };
  const low = (heavyTokenPct, tokenValueShare) => actionsOf({ mode: 'low', settings: V2, heavyTokenPct, tokenValueShare });
  assert.deepEqual(low(60, 0.59), { buyFactor: 0.5, sellFactor: 0 });
  assert.deepEqual(low(60, 0.6), { buyFactor: 0.5, sellFactor: 1 });
  assert.deepEqual(low(100, 1), { buyFactor: 0.5, sellFactor: 0 }, 'CANDLE_HEAVY_TOKEN_PCT 100: never');
  assert.deepEqual(low(60, NaN), { buyFactor: 0.5, sellFactor: 0 });
  assert.deepEqual(low(60, null), { buyFactor: 0.5, sellFactor: 0 });
  assert.deepEqual(actionsOf({ mode: 'high', settings: V2 }), { buyFactor: 0, sellFactor: 1 });
  assert.deepEqual(actionsOf({ mode: 'sell_off', settings: V2 }), { buyFactor: 0, sellFactor: 0 }, 'SELL-OFF never trades');
  const warm = (below, extra = {}) => actionsOf({ mode: 'warmup', settings: V2, below, ...extra });
  assert.deepEqual(warm(null), { buyFactor: 0.5, sellFactor: 0.5 });
  assert.deepEqual(warm('low'), { buyFactor: 0.5, sellFactor: 0 }, 'LOW under it: buys at 50%, sells only at the heavy edge');
  assert.deepEqual(warm('low', { heavyTokenPct: 60, tokenValueShare: 0.6 }), { buyFactor: 0.5, sellFactor: 0.5 });
  assert.deepEqual(warm('high'), { buyFactor: 0, sellFactor: 0.5 }, 'HIGH under it: sells at half size, never buys');
  assert.deepEqual(actionsOf({ mode: 'warmup', settings: { ...V2, lowShareScalePct: 20 }, below: 'low' }), { buyFactor: 0.2, sellFactor: 0 });
  assert.deepEqual(actionsOf({ mode: 'warmup', settings: { ...SB, warmupScalePct: 250 }, below: null }), { buyFactor: 1, sellFactor: 1 }, 'never above 1');
  assert.deepEqual(actionsOf({ mode: 'warmup', settings: { ...SB, warmupScalePct: 'x' }, below: null }), { buyFactor: 0, sellFactor: 0 });
});
