'use strict';
// The window finder (spec part 4, decision 3): the deepest fall below the rolling 24 h high, the anchor
// on the way down to it, and the 48 h window around it, shifted (never shortened) into the history.
// Made-up swaps; no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');
const W = require('../scripts/backtest/window');
const { seededRandom } = require('../src/learn/random');

const H = 3600;
const T0 = 20428 * 86400; // a UTC midnight
const SETTINGS = { dumpWindowH: 24, dumpTriggerPct: 35, windowH: 48 };

// A swap every 10 minutes for `hours`, at 1.0 unless `at` (index → price) says otherwise.
function history(hours, at = {}, price = () => 1) {
  const out = [];
  for (let k = 0; k <= hours * 6; k += 1) out.push({ block: 1000 + k, logIndex: 0, time: T0 + k * 600, price: k in at ? at[k] : price(k) });
  return out;
}
const close = (a, b) => Math.abs(a - b) < 1e-9;

test('rollingHighs: at each swap, the high rollingHigh reads at that swap\'s time from the swaps up to it', () => {
  const rand = seededRandom('window-test');
  const points = [];
  let t = T0;
  let p = 1;
  for (let i = 0; i < 300; i += 1) {
    t += 1 + Math.floor(rand() * 900);
    p *= 0.9 + rand() * 0.2;
    points.push({ time: t, price: p });
  }
  const highs = W.rollingHighs(points, 24 * H);
  for (let i = 0; i < points.length; i += 1) assert.equal(highs[i], L.rollingHigh(points.slice(0, i + 1), points[i].time, 24 * H).high, `swap ${i}`);
  // A short window forgets an old high.
  const pts = [{ time: T0, price: 5 }, { time: T0 + 120, price: 1 }, { time: T0 + 4000, price: 2 }];
  assert.deepEqual(W.rollingHighs(pts, H), [5, 5, 2]);
});

test('a dip inside the lookback: the deepest point, the anchor where the fall first reached the trigger, the window 12 h before it', () => {
  const swaps = history(144, { 432: 0.9, 433: 0.8, 434: 0.7, 435: 0.6, 436: 0.5, 437: 0.7 });
  const w = W.findWindow(swaps, SETTINGS);
  assert.deepEqual({ time: w.deepest.time, block: w.deepest.block, price: w.deepest.price, high: w.deepest.high }, { time: T0 + 436 * 600, block: 1436, price: 0.5, high: 1 });
  assert.ok(close(w.deepest.drawdownPct, 50));
  assert.equal(w.deepest.highTime, T0 + 436 * 600 - 24 * H + 60, 'the high is the oldest minute still inside the 24 h: its carried close is 1');
  assert.deepEqual({ time: w.anchor.time, block: w.anchor.block, price: w.anchor.price }, { time: T0 + 435 * 600, block: 1435, price: 0.6 });
  assert.ok(close(w.anchor.drawdownPct, 40));
  assert.equal(w.reachedTrigger, true);
  assert.equal(w.from, T0 + 435 * 600 - 12 * H);
  assert.equal(w.to, w.from + 48 * H);
  assert.equal(w.warmFrom, w.from - 24 * H);
  assert.equal(w.shift, 'none');
  assert.deepEqual([w.historyFrom, w.historyTo], [T0, T0 + 144 * H]);
});

test('a dip at the left edge: the window shifts right to start 24 h after the first swap; a crash in the first 24 h is not looked at', () => {
  const swaps = history(144, { 12: 0.1, 156: 0.5 });
  const w = W.findWindow(swaps, SETTINGS);
  assert.equal(w.deepest.time, T0 + 26 * H, 'the 90% crash at 2 h has no 24 h high to fall from');
  assert.equal(w.anchor.time, T0 + 26 * H);
  assert.equal(w.from, T0 + 24 * H);
  assert.equal(w.to, T0 + 72 * H);
  assert.equal(w.warmFrom, T0);
  assert.equal(w.shift, 'right');
});

test('a dip at the right edge: the window shifts left to end at the last swap', () => {
  const swaps = history(144, { 804: 0.5 });
  const w = W.findWindow(swaps, SETTINGS);
  assert.equal(w.anchor.time, T0 + 134 * H);
  assert.equal(w.to, T0 + 144 * H);
  assert.equal(w.from, T0 + 96 * H);
  assert.equal(w.shift, 'left');
});

test('no dip: the deepest point is the first one with a 24 h high to fall from, at 0%, and is the anchor', () => {
  const w = W.findWindow(history(144, {}, (k) => 1 + k * 0.001), SETTINGS);
  assert.equal(w.deepest.drawdownPct, 0);
  assert.equal(w.deepest.time, T0 + 24 * H);
  assert.equal(w.reachedTrigger, false);
  assert.deepEqual(w.anchor, { time: w.deepest.time, block: w.deepest.block, price: w.deepest.price, drawdownPct: 0 });
  assert.equal(w.from, T0 + 24 * H);
  assert.equal(w.shift, 'right');
});

test('a dip that never reaches the trigger: the deepest point itself is the anchor', () => {
  const w = W.findWindow(history(144, { 432: 0.9, 433: 0.8, 434: 0.85 }), SETTINGS);
  assert.equal(w.reachedTrigger, false);
  assert.equal(w.anchor.time, T0 + 433 * 600);
  assert.ok(close(w.anchor.drawdownPct, 20));
  assert.equal(w.from, T0 + 433 * 600 - 12 * H);
});

test('a young token: 72 h of swaps is just enough (24 h warm-up and 48 h); 71 h is refused, never shortened', () => {
  const w = W.findWindow(history(72, { 180: 0.5 }), SETTINGS);
  assert.deepEqual([w.from, w.to, w.warmFrom], [T0 + 24 * H, T0 + 72 * H, T0]);
  assert.throws(() => W.findWindow(history(71, { 180: 0.5 }), SETTINGS), /^Error: findWindow: the history runs 71 h; the window needs 72 h \(a 24 h warm-up and 48 h\)$/);
  assert.throws(() => W.findWindow([], SETTINGS), /findWindow: no swaps/);
});

test('the settings drive it: a 12 h high, a 45% trigger and a 24 h window', () => {
  const swaps = history(144, { 432: 0.9, 433: 0.8, 434: 0.7, 435: 0.6, 436: 0.5, 437: 0.7 });
  const w = W.findWindow(swaps, { dumpWindowH: 12, dumpTriggerPct: 45, windowH: 24 });
  assert.equal(w.anchor.time, T0 + 436 * 600);
  assert.equal(w.from, T0 + 436 * 600 - 12 * H);
  assert.equal(w.to, w.from + 24 * H);
  assert.equal(w.warmFrom, w.from - 12 * H);
});
