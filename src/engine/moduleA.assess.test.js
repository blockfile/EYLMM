'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assess, assessSteps, restore, CLOSE_MINUTES, MAX_SWAPS, PASSES } = require('./moduleA');
const { loadConfig } = require('../config');

// One minute of Module A end to end on pure inputs (Module A plan, Task 6; V2.0 9.2-9.7). The pool
// has one swap a minute, `minutes` of them up to minute M: trader A buys 1 on odd minutes ago, B
// sells 1 on even ones, at `price(ago)`. The evaluation is at T, the end of minute M; the tick is 2 s
// later; the read is in minute M + 1.
const ENV = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7e57000000000000000000000000000000007e57', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1', A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
const CONFIG = loadConfig(ENV);
const WAIT_CONFIG = loadConfig({ ...ENV, A_FLOOR_MISS_WAIT: 'true' });
const US = '0x00000000000000000000000000000000000000d4';
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const OWNER = '0x00000000000000000000000000000000000000e0';
const M = 29_000_169;
const T = (M + 1) * 60;
const NOW = T * 1000 + 2000;
const READ = Object.freeze({ blockNumber: 7_000_000, blockTime: T + 1, mid: 1, totalFee: 30000, buyFee: 30000, earlyBuyFeeUntil: 0 });
const PROBE = { probeQuote: 2.5, stale: false, depth: [{ mult: 0.25, buyImpactBps: 20, sellImpactBps: 20 }, { mult: 1, buyImpactBps: 100, sellImpactBps: 100 }, { mult: 4, buyImpactBps: 300, sellImpactBps: 300 }] };
const CALM = Object.freeze({ paused: false, antiSnipe: false, manipulated: false });
function pool(minutes, price = () => 1) {
  const out = [];
  for (let ago = minutes - 1; ago >= 0; ago -= 1) {
    const minute = M - ago;
    out.push({
      txHash: `0x${minute.toString(16)}`, blockNumber: minute, logIndex: 0, blockTime: minute * 60 + 30, trader: ago % 2 ? A : B, side: ago % 2 ? 'buy' : 'sell',
      quote: 1, ours: false, priceAfter: price(ago),
    });
  }
  return out;
}
function input(over = {}) {
  const { minutes = 8 * 1440, price, ...rest } = over;
  return {
    M, nowMs: NOW, read: READ, readAt: NOW, tapeComplete: true, probe: PROBE, capitalQuote: 40, removable: 0, swaps: pool(minutes, price), prevPrice: null,
    coveredFrom: (M - minutes + 1) * 60, flags: CALM, mode: 'paper', stored: restore(null), config: CONFIG, ourAddress: US, excluded: [OWNER], maxImpactBps: 100, ...rest,
  };
}
const pointsAndReasons = (h) => Object.fromEntries(Object.entries(h.metrics).map(([k, x]) => [k, [x.points, x.reason]]));
const FALL = Object.freeze({ price: (ago) => (ago === 0 ? 0.7 : 1), read: { ...READ, mid: 0.7 } });

test('a flat pool 8 days old: one scored row, Health 50 and Timeframe 90 with a reason for each 0, no candidate (V2.0 9.3, 9.4, 9.6)', () => {
  assert.equal(CLOSE_MINUTES, 10141);
  const { row, next } = assess(input());
  assert.deepEqual(Object.keys(row), [
    'at', 'minute', 't', 'mode', 'scoreVersion', 'outcome', 'reason', 'ageSec', 'young', 'mark', 'trigger', 'episode', 'change', 'health', 'timeframe',
    'cost', 'sizing', 'ownShare', 'blocks', 'vetoes', 'verdict', 'unchecked',
  ]);
  assert.deepEqual([row.at, row.minute, row.t, row.mode, row.scoreVersion, row.outcome, row.reason, row.ageSec, row.young, row.mark], [new Date(NOW), M, T, 'paper', 'a1.0', 'scored', null, 8 * 86400, false, 80]);
  assert.deepEqual(pointsAndReasons(row.health), {
    h1: [0, 'band'], h2: [10, null], h3: [10, null], h4: [0, 'band'], h5: [10, null], h6: [5, null], h7: [15, null], h8: [0, 'sample'],
    h9: [0, 'missing'], h10: [0, 'missing'], h11: [0, 'missing'],
  });
  assert.equal(row.health.total, 50);
  assert.deepEqual([row.health.metrics.h3.value, row.health.metrics.h4.value, row.health.metrics.h6.value], [1, 2, 1]);
  assert.deepEqual(Object.values(row.timeframe.segments).map((x) => x.points), [10, 20, 20, 25, 15, 0], 'the high is the last close: S6 holds it');
  assert.equal(row.timeframe.total, 90);
  assert.deepEqual([row.trigger.reasons, row.trigger.highMinute, row.verdict, row.episode, row.change, row.ownShare], [['drawdown_under_trigger'], M, 'none', null, null, null]);
  assert.deepEqual([row.cost.f, row.cost.iBuy, row.cost.iBuySource, row.cost.rtc.toFixed(4), row.cost.block, row.cost.qPlan], [0.03, 0.01, 'probe', '0.0700', READ.blockNumber, 2.5]);
  assert.deepEqual(row.sizing, { capitalQuote: 40, ceiling: 10, position: 10, n1: 2.5, n2: 2.5, W: 5, qPlan: 2.5 });
  assert.deepEqual([row.blocks, row.vetoes, row.unchecked], [[], [], []]);
  assert.deepEqual(next, restore(null));
});

test('our swaps and the owner\'s are never organic: adding them changes neither score (hard line; V2.0 7.3)', () => {
  const plain = assess(input()).row;
  const base = input();
  const extra = [];
  for (let ago = 0; ago < 400; ago += 3) {
    const minute = M - ago;
    extra.push({ txHash: `0xa${minute}`, blockNumber: minute, logIndex: 1, blockTime: minute * 60 + 40, trader: US, side: 'buy', quote: 50, ours: true, priceAfter: 1 });
    extra.push({ txHash: `0xb${minute}`, blockNumber: minute, logIndex: 2, blockTime: minute * 60 + 50, trader: OWNER, side: 'sell', quote: 30, ours: false, priceAfter: 1 });
  }
  const swaps = [...base.swaps, ...extra].sort((x, y) => x.blockNumber - y.blockNumber || x.logIndex - y.logIndex);
  const mixed = assess({ ...base, swaps }).row;
  assert.deepEqual(mixed.health, plain.health);
  assert.deepEqual(mixed.timeframe, plain.timeframe);
});

test('the owner\'s sells since the high are our own (V2.0 7.1, 9.2 rule 5): half of the sells blocks the trigger', () => {
  const base = input(FALL);
  const owner = { txHash: '0xowner', blockNumber: M, logIndex: 1, blockTime: M * 60 + 40, trader: OWNER, side: 'sell', quote: 1, ours: false, priceAfter: 0.7 };
  const { row, next } = assess({ ...base, swaps: [...base.swaps, owner] });
  assert.deepEqual([row.ownShare, row.trigger.reasons, row.trigger.opened, row.verdict, row.episode], [0.5, ['own_sells'], false, 'none', null]);
  assert.deepEqual(next, restore(null));
});

test('the data gates: a read 31 s old, a head 32 s behind or swaps behind give no score, and the clocks still run (V2.0 9.3, 9.6)', () => {
  const stale = assess(input({ readAt: NOW - 31_000 })).row;
  assert.deepEqual([stale.outcome, stale.reason, stale.health, stale.timeframe, stale.trigger, stale.verdict], ['no_score', 'stale_read', null, null, null, 'none']);
  assert.equal(assess(input({ readAt: NOW - 30_000 })).row.outcome, 'scored');
  assert.equal(assess(input({ read: { ...READ, blockTime: T - 30 } })).row.reason, 'stale_read');
  const behind = assess(input({ tapeComplete: false })).row;
  assert.deepEqual([behind.outcome, behind.reason], ['no_score', 'swaps_behind']);
  const episode = {
    id: 3, state: 'wait', triggerSec: T - 6 * 3600, triggerMinute: M - 360, high: 1.5, highMinute: M - 400, low: 1, d: 0.33, dmax: 0.33, severe: false, severeSec: null,
    approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  const { row, next } = assess(input({ tapeComplete: false, stored: { episodeCount: 3, episode, lastEnded: null } }));
  assert.deepEqual([row.outcome, row.verdict, row.change], ['no_score', 'expired', { from: 'wait', to: 'expired', reason: 'window_over' }]);
  assert.deepEqual(next, { episodeCount: 3, episode: null, lastEnded: { id: 3, endedSec: T, endMinute: M, low: 1, triggerMinute: M - 360, lowFinal: false } });
});

test('the first 10 minutes: every window short and marked, Timeframe 16.7 (S5\'s 15 of 90), too young to trigger (V2.0 9.7)', () => {
  const { row } = assess(input({ minutes: 10 }));
  assert.deepEqual(pointsAndReasons(row.health), {
    h1: [0, 'short'], h2: [10, null], h3: [0, 'short'], h4: [0, 'short'], h5: [0, 'short'], h6: [0, 'short'], h7: [0, 'short'], h8: [0, 'sample'],
    h9: [0, 'missing'], h10: [0, 'missing'], h11: [0, 'missing'],
  });
  assert.equal(row.timeframe.total, (15 * 100) / 90);
  assert.equal(row.timeframe.total.toFixed(1), '16.7');
  assert.deepEqual(Object.entries(row.timeframe.segments).filter(([, s]) => s.dropped).map(([k]) => k), ['s1']);
  assert.deepEqual(['s2', 's3', 's4'].map((k) => [row.timeframe.segments[k].points, row.timeframe.segments[k].reason]), [[0, 'short'], [0, 'short'], [0, 'short']]);
  assert.deepEqual([row.ageSec, row.young, row.mark, row.trigger.reasons], [600, true, 85, ['drawdown_under_trigger', 'too_young']]);
});

test('a 30% fall in the last minute opens a candidate that its first evaluation rejects for a floor miss; with A_FLOOR_MISS_WAIT it waits (V2.0 9.2, 9.6)', () => {
  const { row, next } = assess(input(FALL));
  assert.deepEqual([row.trigger.high, row.trigger.highMinute, row.trigger.close, row.trigger.opened], [1, M - 1, 0.7, true]);
  assert.deepEqual([row.health.total, row.health.metrics.h7.points, row.health.metrics.h8.reason, row.timeframe.total], [40, 5, 'sample', 90], 'one sell since the high is under METRIC_MIN_SWAPS');
  assert.deepEqual([row.verdict, row.change, row.episode.id, row.ownShare], ['rejected', { from: 'candidate', to: 'rejected', reason: 'floor_miss' }, 1, 0]);
  assert.deepEqual(next.lastEnded, { id: 1, endedSec: T, endMinute: M, low: 0.7, triggerMinute: M, lowFinal: true });
  const waiting = assess({ ...input(FALL), config: WAIT_CONFIG }).row;
  assert.deepEqual([waiting.verdict, waiting.blocks, waiting.unchecked], ['wait', ['s6_failed'], []]);
});

// Final review F4: a 55% fall in the last minute from a 24 h high of 1 (Dmax over A_SEVERE_PCT, 50%).
// One green minute, M - 101 (0.99 to 1, organic net buying 24), gives F = 1 an hour, and 13 more
// buyers in the last 6 h give H4 its 10 points. H1 is 20 points at W = N1 (5 h to exit) and 12 at
// W = N1 + N2 (10 h), so Health is 65 or 57: either side of the 60-point floor.
function severeInput(over = {}) {
  const base = input({ price: (ago) => (ago === 0 ? 0.45 : ago <= 101 ? 1 : 0.99), read: { ...READ, mid: 0.45 }, ...over });
  const extra = [{ txHash: '0x9e', blockNumber: M - 101, logIndex: 1, blockTime: (M - 101) * 60 + 40, trader: A, side: 'buy', quote: 23, ours: false, priceAfter: 1 }];
  for (let ago = 200; ago <= 212; ago += 1) {
    const trader = `0x${(0xc0 + ago - 200).toString(16).padStart(40, '0')}`;
    extra.push({ txHash: `0xc${ago}`, blockNumber: M - ago, logIndex: 1, blockTime: (M - ago) * 60 + 40, trader, side: 'buy', quote: 1, ours: false, priceAfter: 0.99 });
  }
  return { ...base, swaps: [...base.swaps, ...extra].sort((x, y) => x.blockNumber - y.blockNumber || x.logIndex - y.logIndex) };
}

test('a trigger with Dmax over A_SEVERE_PCT sizes W as N1 in its own minute, so it takes the severe route, not a floor miss (spec point 10; V2.0 9.2, 9.8)', () => {
  const { row, next } = assess(severeInput());
  assert.deepEqual([row.trigger.opened, row.trigger.dmax > 0.5, row.episode.severe], [true, true, true]);
  assert.deepEqual([row.sizing.n1, row.sizing.W], [2.5, 2.5], 'a severe episode never buys tranche 2');
  assert.deepEqual([row.health.metrics.h1.value, row.health.metrics.h1.points, row.health.total, row.timeframe.total], [5, 20, 65, 90]);
  assert.deepEqual([row.verdict, row.change], ['severe', { from: 'candidate', to: 'severe', reason: null }]);
  assert.equal(next.episode.severeSec, T);
});

test('an open episode whose Dmax first crosses A_SEVERE_PCT sizes W as N1 in that minute: SEVERE, not a floor miss (spec point 10; V2.0 9.2, 9.8)', () => {
  const episode = { // waiting, its high frozen at the trigger
    id: 1, state: 'wait', triggerSec: (M - 9) * 60, triggerMinute: M - 10, high: 1, highMinute: M - 400, low: 0.69, d: 0.31, dmax: 0.31, severe: false, severeSec: null,
    approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  const { row, next } = assess(severeInput({ stored: { episodeCount: 1, episode, lastEnded: null } }));
  assert.deepEqual([row.trigger, row.episode.dmax > 0.5, row.sizing.W, row.health.total, row.timeframe.total], [null, true, 2.5, 65, 80]);
  assert.deepEqual([row.verdict, row.change, next.episode.severeSec], ['severe', { from: 'wait', to: 'severe', reason: null }, T]);
});

test('a planned W of 0 gives H1 no points, whatever made it 0: no capital, A_CEILING_PCT=0 or A_POSITION_CEILING_PCT=0 (final review F5; fails closed, V2.0 9.3)', () => {
  assert.equal(assess(severeInput()).row.health.metrics.h1.points, 20, 'F is 1 an hour here: W alone decides H1');
  for (const [why, over] of [['no capital', { capitalQuote: 0 }], ['A_CEILING_PCT=0', { config: loadConfig({ ...ENV, A_CEILING_PCT: '0' }) }], ['A_POSITION_CEILING_PCT=0', { config: loadConfig({ ...ENV, A_POSITION_CEILING_PCT: '0' }) }]]) {
    const { row } = assess(severeInput(over));
    assert.deepEqual([row.sizing.W, row.health.metrics.h1], [0, { value: null, points: 0, reason: 'band' }], why);
  }
});

test('the cost is bounded per pass: 7 days at 20 swaps a minute is five passes, none near a second; past MAX_SWAPS no pass runs', () => {
  const swaps = [];
  for (let ago = CLOSE_MINUTES - 1; ago >= 0; ago -= 1) {
    const minute = M - ago;
    for (let k = 0; k < 20; k += 1) {
      swaps.push({
        txHash: `0x${minute.toString(16)}${k.toString(16).padStart(2, '0')}`, blockNumber: minute, logIndex: k, blockTime: minute * 60 + k, trader: k % 2 ? A : B,
        side: k % 2 ? 'buy' : 'sell', quote: 1, ours: false, priceAfter: 1 + (k % 3) / 100,
      });
    }
  }
  assert.equal(swaps.length, 202_820);
  const it = assessSteps(input({ swaps, coveredFrom: (M - CLOSE_MINUTES + 1) * 60 }));
  const passes = [];
  let longest = 0;
  for (;;) {
    const t0 = process.hrtime.bigint();
    const r = it.next();
    longest = Math.max(longest, Number(process.hrtime.bigint() - t0) / 1e6);
    if (r.done) {
      assert.equal(r.value.row.outcome, 'scored');
      break;
    }
    passes.push(r.value);
  }
  assert.deepEqual(passes, ['closes', 'p_out', 'baseline', 'flows', 'since_high']);
  assert.deepEqual(passes, [...PASSES]);
  assert.ok(longest < 1000, `the longest stretch between yields took ${longest} ms`);
  const tooMany = assess(input({ swaps: new Array(MAX_SWAPS + 1) }));
  assert.deepEqual([tooMany.row.outcome, tooMany.row.reason, tooMany.row.health, tooMany.row.verdict], ['unknown', 'too_many_swaps', null, 'none']);
});
