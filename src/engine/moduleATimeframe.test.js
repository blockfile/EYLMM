'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { timeframeScore, SEGMENTS } = require('./moduleAScores');
const { pOutOf } = require('./moduleAMetrics');

// The Timeframe Score (Module A plan, Task 4; V2.0 9.4, 9.5, 9.7). M is the evaluation minute;
// M % 60 = 9, so the evaluation closes at hh:10 and hourly closes are 10, 70, 130, ... minutes ago.
// A series holds 10,141 closes, the oldest 10,140 minutes ago. series(base, marks): every close is
// `base`, then each [fromAgo, toAgo, value or (ago) => value] sets the minutes it spans.
const M = 29_000_169;
const N = 10_141;
const FIRST = M - N + 1;
function series(base, marks = []) {
  const out = new Array(N).fill(base);
  for (const [from, to, v] of marks) for (let ago = from; ago >= to; ago -= 1) out[N - 1 - ago] = typeof v === 'function' ? v(ago) : v;
  return out;
}
const one = (ago, v) => [ago, ago, v];
const score = (pOut, hAgo, more = {}) => timeframeScore({ pOut, firstMinute: FIRST, M, hMinute: M - hAgo, coverMinute: FIRST, rtc: 0.07, k: 1, young: false, ...more });
const points = (r, keys = ['s3', 's4', 's5', 's6']) => keys.map((k) => r.segments[k].points);
// V2.0 9.4's scenario rows. Each assumes S1 10 and S2 20 (a flat 100 before the high), RTC 7%.
const ROWS = {
  highUnder5: [series(100, [one(3, 120), [2, 0, 110]]), 3],
  high5to15Held: [series(100, [one(10, 120), [9, 0, 110]]), 10],
  high15to60Held: [series(100, [one(30, 120), [29, 0, 110]]), 30],
  high15to60NewLows: [series(100, [one(30, 120), [29, 0, (ago) => 90 + ago / 10]]), 30],
  high1to6hBounce: [series(100, [one(120, 120), one(60, 90), [59, 0, 96.3]]), 120],
  high1to6hHeld: [series(100, [one(120, 120), one(60, 90), [59, 0, 92]]), 120],
  high6to24hHeld: [series(100, [one(600, 120)]), 600],
  newLowsEverywhere: [series(100, [one(600, 120), [359, 0, (ago) => 50 + ago / 20]]), 600],
};

test('V2.0 16.4 at 17:10: S1 10, S2 20, S3 10 (new low 93.7, bounce to 101.6), S4 15, S5 15, S6 10: 80', () => {
  const pOut = series(100, [
    one(10090, 125), one(5050, 70), one(1450, 115), [1439, 361, 120], one(490, 150), [489, 361, 110], one(370, 104), one(365, 102.5), one(360, 105),
    one(342, 93.7), one(60, 101.6), one(30, 98.7),
  ]);
  const r = score(pOut, 490);
  assert.deepEqual(points(r, ['s1', 's2', 's3', 's4', 's5', 's6']), [10, 20, 10, 15, 15, 10]);
  assert.equal(r.total, 80);
  assert.equal(r.segments.s1.value.toFixed(2), '-0.08');
  assert.deepEqual([r.segments.s2.value, r.segments.s2.ref], [104, 70], 'L2 104 against L1 70');
  assert.deepEqual([r.segments.s3.low, r.segments.s3.ref, r.segments.s3.value], [93.7, 102.5, 101.6]);
  assert.deepEqual([r.segments.s4.low, r.segments.s4.ref], [98.7, 93.7]);
  assert.deepEqual([r.s5Held, r.s6Held, r.young], [true, true, false]);
  assert.deepEqual(SEGMENTS.map((s) => s.weight), [10, 20, 20, 25, 15, 10]);
});

test('V2.0 9.4\'s eight scenario rows', () => {
  for (const [name, want, total] of [
    ['highUnder5', [20, 25, 15, 0], 90], ['high5to15Held', [20, 25, 0, 10], 85], ['high15to60Held', [20, 0, 15, 10], 75],
    ['high15to60NewLows', [20, 0, 0, 0], 50], ['high1to6hBounce', [0, 25, 15, 10], 80], ['high1to6hHeld', [0, 15, 15, 10], 70],
    ['high6to24hHeld', [20, 15, 15, 10], 90], ['newLowsEverywhere', [0, 0, 0, 0], 30],
  ]) {
    const r = score(...ROWS[name]);
    assert.deepEqual(points(r), want, name);
    assert.equal(r.total, total, name);
    assert.deepEqual(points(r, ['s1', 's2']), [10, 20], name);
  }
  const s6 = score(...ROWS.highUnder5);
  assert.deepEqual([s6.s6Held, s6.segments.s6.reason], [false, 'band'], 'the segment holding the high is the dump itself');
});

test('a high in a segment\'s last minute makes that segment a new low; the segments before it score full (spec point 6)', () => {
  const r = score(series(100, [one(5, 120), [4, 0, 110]]), 5);
  assert.deepEqual(points(r), [20, 25, 0, 0], 'S5 holds minutes M-14 to M-5, so it holds t_H');
  assert.deepEqual([r.s5Held, r.s6Held, r.segments.s5.reason, r.segments.s6.ref], [false, false, 'band', 120]);
});

test('V2.0 9.4: Version 1.0\'s example re-scored on disjoint segments is 50', () => {
  const pOut = series(92, [
    [10140, 10080, 100], [1450, 1440, 84.6], one(1439, 84.6), [1438, 371, 70], [370, 360, 59.8], [359, 61, 57], one(60, 54.4),
    [59, 15, 54.62], [14, 5, 54.89], [4, 0, 55.06],
  ]);
  const r = score(pOut, 1439);
  assert.deepEqual(points(r, ['s1', 's2', 's3', 's4', 's5', 's6']), [10, 0, 0, 15, 15, 10]);
  assert.equal(r.total, 50);
  assert.equal(r.segments.s1.value.toFixed(3), '-0.154');
});

test('a bounce counts only past k × RTC (V2.0 9.5): 7.5% makes S4 15; an unknown RTC counts no bounce; k 2 at 3.5% is 7%', () => {
  assert.equal(score(...ROWS.high1to6hBounce, { rtc: 0.075 }).total, 70);
  const blind = score(series(100, [one(490, 150), one(342, 93.7), one(60, 101.6)]), 490, { rtc: null });
  assert.deepEqual(points(blind), [0, 15, 15, 10], 'no RTC: S3 no bounce, S4 held only');
  assert.equal(score(...ROWS.high1to6hBounce, { rtc: 0.035, k: 2 }).total, 80);
  const fourPct = series(100, [one(120, 120), one(60, 90), [59, 0, 93.6]]);
  assert.deepEqual(points(score(fourPct, 120, { rtc: 0.065 })), [0, 15, 15, 10], 'V2.0 14.1: a 4% higher low against a 6.5% round trip is held (15), not a bounce (25)');
});

test('S5 must pass: a new low 8 minutes ago fails it, whatever the total (V2.0 9.4, 9.6)', () => {
  const r = score(series(100, [one(120, 120), one(60, 90), [59, 0, 96.3], one(8, 89)]), 120);
  assert.deepEqual(points(r), [0, 25, 0, 10]);
  assert.deepEqual([r.total, r.s5Held, r.s6Held], [65, false, true]);
});

test('p_out, not the raw close: Module B\'s buys after the high lift the raw series, and only p_out shows the fall (V2.0 9.4)', () => {
  const raw = series(100, [one(490, 150), one(342, 93.7), [300, 61, 105], one(60, 101.6), [59, 0, 104]]);
  const lifts = [{ minute: M - 300, lift: Math.log(1.1) }];
  const pOut = pOutOf({ closes: raw, firstMinute: FIRST, hMinute: M - 490, lifts });
  assert.deepEqual(points(score(raw, 490)), [10, 25, 15, 10], 'raw: a bounce and a 7% higher low');
  assert.deepEqual(points(score(pOut, 490)), [0, 15, 15, 10], 'p_out: a new low at S3\'s end, no bounce, S4 only held');
});

test('young tokens (V2.0 9.7): S1 dropped, S2 to S6 × 100 ÷ 90: 77.8 and 88.9, compared unrounded', () => {
  const young = { young: true, coverMinute: M - 3 * 1440 };
  const a = score(...ROWS.high1to6hBounce, young);
  assert.deepEqual([a.total.toFixed(1), a.segments.s1.dropped, a.segments.s1.reason, a.young], ['77.8', true, 'short', true]);
  assert.equal(a.total, (70 * 100) / 90, 'the unrounded value, as V2.0 9.7 compares it');
  assert.equal(score(...ROWS.high6to24hHeld, young).total.toFixed(1), '88.9');
  // Every covered S1 hourly close (ago 2000 down to 1440) is unknown: S1 has no known close at all
  // (spec point 8), so L1 is the first known close, a stand-in (V2.0 9.4 gives the opening price),
  // and S2 is marked short.
  const standIn = score(series(100, [[2000, 1440, null]]), 600, { young: true, coverMinute: M - 2000 });
  assert.deepEqual([standIn.segments.s1.low, standIn.segments.s2.points, standIn.segments.s2.ref, standIn.segments.s2.short], [null, 20, 100, true]);
});

test('the first minutes: an uncovered segment scores 0 and the total is still out of 90, so 20 minutes with a high 10 minutes ago and new lows since score 27.8 (V2.0 9.7)', () => {
  const pOut = series(1, [one(10, 1.5), [9, 0, (ago) => 1.4 - (9 - ago) / 100]]);
  const r = timeframeScore({ pOut, firstMinute: FIRST, M, hMinute: M - 10, coverMinute: M - 19, rtc: 0.07, k: 1, young: true });
  assert.deepEqual(['s1', 's2', 's3'].map((k) => [r.segments[k].dropped, r.segments[k].points, r.segments[k].reason]), [[true, 0, 'short'], [false, 0, 'short'], [false, 0, 'short']]);
  assert.deepEqual([r.segments.s4.points, r.segments.s4.short, r.segments.s5.points, r.segments.s6.points], [25, true, 0, 0], 'a partly covered segment is still scored, and marked short');
  assert.equal(r.total, (25 * 100) / 90);
  assert.equal(r.total.toFixed(1), '27.8');
});

test('from A_FULL_AGE_DAYS on, a missing S1 scores 0 and nothing is re-normalized: 80 (V2.0 9.7)', () => {
  const r = score(...ROWS.high6to24hHeld, { coverMinute: M - 2880 });
  assert.deepEqual([r.segments.s1.points, r.segments.s1.reason, r.segments.s1.short, r.segments.s1.dropped], [0, 'missing', true, false]);
  assert.equal(r.total, 80);
});

test('a segment holding t_H measures its low from t_H on: pre-high minutes never make a bounce (V2.0 9.4, spec points 6 and 7)', () => {
  const pump = series(100, [[359, 121, 80], one(120, 120), one(60, 90), [59, 0, 92]]);
  const r = score(pump, 120);
  assert.deepEqual(points(r), [0, 15, 15, 10], 'the pre-high base at 80 is not the low of S3: the post-high low 90 is the last close of S3, no bounce');
  assert.equal(r.total, 70);
  assert.deepEqual([r.segments.s3.low, r.segments.s3.value], [90, 90]);
  const atEnd = score(series(100, [[359, 61, 80], one(60, 120), [59, 0, 110]]), 60);
  assert.equal(atEnd.segments.s3.points, 0, 'a high in the last minute of S3 gives no bounce');
  assert.deepEqual([atEnd.segments.s3.low, atEnd.segments.s3.value, atEnd.segments.s3.reason], [120, 120, 'band']);
});

test('held is a boolean only on s5 and s6, null on every other segment', () => {
  const r = score(...ROWS.highUnder5);
  assert.deepEqual(['s1', 's2', 's3', 's4'].map((x) => r.segments[x].held), [null, null, null, null]);
  assert.deepEqual([r.segments.s5.held, r.segments.s6.held], [true, false], 'S5 ends before the high, so it is held; S6 holds the high');
});

test('S1 bands: -30% is 5 points, -50% is 0', () => {
  assert.equal(score(series(100, [one(1450, 70)]), 600).segments.s1.points, 5);
  assert.equal(score(series(100, [one(1450, 50)]), 600).segments.s1.points, 0);
});

test('S2 10-point band: L2 within 10% below L1', () => {
  const r = score(series(100, [one(370, 95)]), 600);
  assert.deepEqual([r.segments.s2.points, r.segments.s2.value, r.segments.s2.ref], [10, 95, 100]);
});

test('with no high, S3 to S6 are missing and S5 and S6 are not held', () => {
  const r = timeframeScore({ pOut: series(100), firstMinute: FIRST, M, hMinute: null, coverMinute: FIRST, rtc: 0.07, k: 1, young: false });
  assert.deepEqual(['s3', 's4', 's5', 's6'].map((x) => [r.segments[x].points, r.segments[x].reason]), Array(4).fill([0, 'missing']));
  assert.deepEqual([r.s5Held, r.s6Held, r.segments.s5.held, r.segments.s6.held, r.segments.s3.held], [false, false, false, false, null]);
  assert.equal(r.total, 30);
});

test('S1 with one known and one unknown covered close: S2 reads L1 from the known one (spec point 8)', () => {
  const pOut = series(100, [one(2050, 80), one(1450, null)]);
  for (const more of [{}, { young: true, coverMinute: FIRST }]) {
    const r = score(pOut, 600, more);
    assert.deepEqual([r.segments.s1.low, r.segments.s2.ref, r.segments.s2.points, r.segments.s2.short], [null, 80, 20, false], JSON.stringify(more));
  }
});
