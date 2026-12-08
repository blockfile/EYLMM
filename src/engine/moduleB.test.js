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
