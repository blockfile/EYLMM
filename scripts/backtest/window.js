'use strict';
// The window finder (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 4 and decision
// 3). Pure: no file, no network, no clock.
//   - The deepest fall: the swap furthest below its rolling high (1-minute closes over BT_DUMP_WINDOW_H,
//     as supportLogic's rollingHigh reads them), among the swaps with that much history before them
//     (a swap in the first BT_DUMP_WINDOW_H hours has no full rolling high to fall from).
//   - The anchor: on the way down to that point, the first swap at or past the trigger level
//     (BT_DUMP_TRIGGER_PCT below the rolling high), the swaps from it to the deepest one all at or past
//     it. If the fall never got that far, the deepest point itself.
//   - The window: from LEAD_H hours before the anchor, BT_WINDOW_H hours long, shifted (never
//     shortened) to start no earlier than BT_DUMP_WINDOW_H hours after the first swap and to end no
//     later than the last swap. The warm-up is the BT_DUMP_WINDOW_H hours before it.
const { MINUTE, rollingHigh } = require('../fork-sim/supportLogic');
const { LEAD_H } = require('./settings');

const HOUR = 3600;
const hours = (sec) => Math.round((sec / HOUR) * 10) / 10;

// The rolling high at each point (points: [{ time, price }] in chain order), as rollingHigh(points up to
// it, its time, windowSec) reads it: the highest 1-minute close of the minutes that began less than
// windowSec before, the current minute's close so far being the point's own price. One pass, with a
// sliding maximum over the minute closes. → [high] by index.
function rollingHighs(points, windowSec) {
  const n = points.length;
  if (!n) return [];
  const first = Math.floor(points[0].time / MINUTE);
  const last = Math.floor(points[n - 1].time / MINUTE);
  // closes[m - first]: the price after the last point before minute m's end (carried through a quiet minute).
  const closes = new Array(last - first + 1);
  let j = 0;
  let close = null;
  for (let m = first; m <= last; m += 1) {
    while (j < n && points[j].time < (m + 1) * MINUTE) { close = points[j].price; j += 1; }
    closes[m - first] = close;
  }
  const out = new Array(n);
  const dq = []; // minutes whose closes fall from front to back
  let head = 0;
  let pushed = first - 1; // the last minute pushed
  for (let i = 0; i < n; i += 1) {
    const now = points[i].time;
    const current = Math.floor(now / MINUTE);
    const oldest = Math.floor((now - windowSec) / MINUTE) + 1;
    while (pushed < current - 1) {
      pushed += 1;
      const c = closes[pushed - first];
      while (dq.length > head && closes[dq[dq.length - 1] - first] <= c) dq.pop();
      dq.push(pushed);
    }
    while (dq.length > head && dq[head] < oldest) head += 1;
    const before = dq.length > head ? closes[dq[head] - first] : -Infinity;
    out[i] = Math.max(points[i].price, before);
  }
  return out;
}

// swaps: [{ time, price, block }] (any order; sorted here by time, block, logIndex). settings:
// { dumpWindowH, dumpTriggerPct, windowH }. → { from, to, warmFrom (unix seconds), anchor: { time,
// block, price, drawdownPct }, deepest: { time, block, price, high, highTime, drawdownPct },
// reachedTrigger, shift: 'none' | 'left' | 'right', historyFrom, historyTo }. Throws when the history is
// shorter than the warm-up and the window together.
function findWindow(swaps, { dumpWindowH, dumpTriggerPct, windowH }) {
  const pts = swaps.filter((s) => Number.isFinite(s.time) && s.price > 0)
    .sort((a, b) => a.time - b.time || (a.block || 0) - (b.block || 0) || (a.logIndex || 0) - (b.logIndex || 0));
  if (!pts.length) throw new Error('findWindow: no swaps');
  const warmSec = Math.round(dumpWindowH * HOUR);
  const span = Math.round(windowH * HOUR);
  const first = pts[0].time;
  const last = pts[pts.length - 1].time;
  const earliest = first + warmSec;
  if (last - earliest < span) {
    throw new Error(`findWindow: the history runs ${hours(last - first)} h; the window needs ${hours(warmSec + span)} h (a ${hours(warmSec)} h warm-up and ${hours(span)} h)`);
  }
  const highs = rollingHighs(pts, warmSec);
  const fall = (i) => (1 - pts[i].price / highs[i]) * 100;
  let d = -1;
  for (let i = 0; i < pts.length; i += 1) if (pts[i].time >= earliest && (d < 0 || fall(i) > fall(d))) d = i;
  const reachedTrigger = fall(d) >= dumpTriggerPct;
  let a = d;
  if (reachedTrigger) while (a > 0 && pts[a - 1].time >= earliest && fall(a - 1) >= dumpTriggerPct) a -= 1;
  let from = pts[a].time - LEAD_H * HOUR;
  let shift = 'none';
  if (from + span > last) { from = last - span; shift = 'left'; }
  if (from < earliest) { from = earliest; shift = 'right'; }
  const point = (i) => ({ time: pts[i].time, block: pts[i].block, price: pts[i].price, drawdownPct: fall(i) });
  const hi = rollingHigh(pts.slice(0, d + 1), pts[d].time, warmSec);
  return {
    from, to: from + span, warmFrom: from - warmSec,
    anchor: point(a),
    deepest: { ...point(d), high: highs[d], highTime: hi.minuteTime },
    reachedTrigger, shift, historyFrom: first, historyTo: last,
  };
}

module.exports = { rollingHighs, findWindow };
