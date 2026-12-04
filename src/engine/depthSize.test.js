'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { depthCapQuote, depthTargetBps, depthSizingOf, fittedProbeQuote } = require('./depthSize');

const close = (a, b, why = '') => assert.ok(Math.abs(a - b) < 1e-9, `${why} ${a} is not ${b}`);
// A probe in probeDepth's shape: buy and sell impacts at 0.25, 1 and 4 times the 1x amount.
const depthOf = (buy, sell = buy) => [0.25, 1, 4].map((mult, k) => ({ mult, buyImpactBps: buy[k], sellImpactBps: sell[k] }));
const cap = (buy, sell, { probeQuote = 100, targetBps = 70 } = {}) => depthCapQuote({ depth: depthOf(buy, sell), probeQuote, targetBps });

test('rule 4: between two probes, the cap is the straight line from the last one at or under the target to the next', () => {
  // P 100: 25 at 10 bps, 100 at 50 bps, 400 at 200 bps. 70 bps is 20/150 of the way from 100 to 400.
  close(cap([10, 50, 200]).buy, 100 + (20 / 150) * 300);
  // P 50: 12.5 at 50 bps, 50 at 200 bps. 70 bps is 20/150 of the way from 12.5 to 50.
  close(cap([50, 200, 800], undefined, { probeQuote: 50 }).buy, 17.5);
});

test('rule 4: a probe exactly at the target is under it, and the cap is that probe\'s size', () => {
  close(cap([10, 70, 200]).buy, 100);
  close(cap([70, 200, 800]).buy, 25);
});

test('rule 4: every probe at or under the target caps at the largest probe, never above what was measured', () => {
  assert.equal(cap([5, 20, 60]).buy, 400);
  assert.equal(cap([5, 20, 70]).buy, 400);
  assert.equal(cap([0, 0, 0]).buy, 400);
});

test('rule 3: the smallest probe already above the target gives a straight line through the origin', () => {
  close(cap([140, 300, 900]).buy, 25 * (70 / 140));
  close(cap([700, 2000, 5000], undefined, { probeQuote: 250 }).buy, 62.5 * (70 / 700));
});

test('rule 2: an impact below 0 counts as 0', () => {
  close(cap([-20, 50, 200]).buy, cap([0, 50, 200]).buy);
  assert.equal(cap([-5, -3, -1]).buy, 400);
  close(cap([-5, 300, 900]).buy, 25 + (70 / 300) * 75, 'from 0 bps at 25 to 300 bps at 100');
});

test('rule 5: a refused probe is 10000 bps and needs no special case', () => {
  close(cap([50, 10_000, 10_000], undefined, { probeQuote: 50 }).buy, 12.5 + (20 / 9950) * 37.5);
  close(cap([10_000, 10_000, 10_000]).buy, 25 * (70 / 10_000));
  close(cap([10, 50, 10_000]).buy, 100 + (20 / 9950) * 300);
});

test('the two sides are independent', () => {
  const both = cap([10, 50, 200], [140, 300, 900]);
  close(both.buy, 140);
  close(both.sell, 12.5);
  assert.deepEqual(Object.keys(both), ['buy', 'sell']);
});

test('rule 1: an impact that is not a finite number makes its side unknown (null), and only that side', () => {
  for (const bad of [NaN, Infinity, -Infinity, null, undefined, '50', true, {}]) {
    for (const k of [0, 1, 2]) {
      const sell = [10, 50, 200];
      sell[k] = bad;
      const r = cap([10, 50, 200], sell);
      assert.equal(r.sell, null, `sell impact ${String(bad)} at probe ${k}`);
      close(r.buy, 140, 'the buy side is still read');
    }
  }
  assert.deepEqual(cap([NaN, 50, 200], [10, null, 200]), { buy: null, sell: null });
});

test('non-monotonic probes never give more than the first crossing of the target', () => {
  // The 1x probe is far past the target, the 4x one under it: the cap stays where the impact first
  // crosses the target, between the 0.25x and the 1x probe, not at 4x.
  close(cap([50, 200, 60], undefined, { probeQuote: 50 }).buy, 17.5);
  // Smaller impact at 1x than at 0.25x, both under the target: the line runs from the 1x probe.
  close(cap([30, 20, 200]).buy, 100 + (50 / 180) * 300);
  // The smallest probe already above the target: rule 3, whatever the larger ones say.
  close(cap([80, 60, 10]).buy, 25 * (70 / 80));
});

test('the probes are read by their mult, in any order, and extra entries are ignored', () => {
  const depth = [
    { mult: 4, buyImpactBps: 200, sellImpactBps: 900 },
    { mult: 2, buyImpactBps: 1, sellImpactBps: 1 },
    { mult: 0.25, buyImpactBps: 10, sellImpactBps: 140 },
    { mult: 1, buyImpactBps: 50, sellImpactBps: 300 },
  ];
  const r = depthCapQuote({ depth, probeQuote: 100, targetBps: 70 });
  close(r.buy, 140);
  close(r.sell, 12.5);
});

test('null when it cannot say: depth not a list of all three mults, or a probe amount or target that is not a finite number above 0', () => {
  const good = { depth: depthOf([10, 50, 200]), probeQuote: 100, targetBps: 70 };
  assert.ok(depthCapQuote(good) !== null, 'the good input gives a cap');
  for (const depth of [null, undefined, {}, 'depth', 42, [], depthOf([10, 50, 200]).slice(0, 2), depthOf([10, 50, 200]).slice(1),
    [null, ...depthOf([10, 50, 200]).slice(1)], depthOf([10, 50, 200]).map((p) => (p.mult === 4 ? { ...p, mult: 2 } : p)),
    depthOf([10, 50, 200]).map((p) => (p.mult === 1 ? { ...p, mult: '1' } : p))]) {
    assert.equal(depthCapQuote({ ...good, depth }), null, `depth ${JSON.stringify(depth)}`);
  }
  for (const probeQuote of [0, -100, NaN, Infinity, null, undefined, '100', 100n]) {
    assert.equal(depthCapQuote({ ...good, probeQuote }), null, `probeQuote ${String(probeQuote)}`);
  }
  for (const targetBps of [0, -70, NaN, Infinity, null, undefined, '70']) {
    assert.equal(depthCapQuote({ ...good, targetBps }), null, `targetBps ${String(targetBps)}`);
  }
  assert.equal(depthCapQuote(), null, 'no argument at all');
  assert.equal(depthCapQuote(null), null);
});

test('the cap is never above 4 times the probe amount, and is above 0 whenever a side is known', () => {
  for (const imp of [[0, 0, 0], [10, 50, 200], [140, 300, 900], [10_000, 10_000, 10_000], [69.9, 69.99, 70], [70.01, 71, 72]]) {
    for (const probeQuote of [0.001, 1, 250, 1e6]) {
      for (const targetBps of [1, 70, 90, 10_000]) {
        const r = depthCapQuote({ depth: depthOf(imp), probeQuote, targetBps });
        assert.ok(r.buy > 0 && r.buy <= 4 * probeQuote, JSON.stringify({ imp, probeQuote, targetBps, r }));
      }
    }
  }
});

// ---- The target, the tick's view, the next probe (spec 3, 5.2, 5.3) ----

test('depthTargetBps: DEPTH_TARGET_PCT of the smaller of the effective MAX_IMPACT_BPS and the classifier\'s THIN_IMPACT_BPS', () => {
  assert.equal(depthTargetBps({ targetPct: 70, maxImpactBps: 100, thinImpactBps: 100 }), 70);
  assert.equal(depthTargetBps({ targetPct: 70, maxImpactBps: 200, thinImpactBps: 100 }), 70);
  assert.equal(depthTargetBps({ targetPct: 70, maxImpactBps: 50, thinImpactBps: 100 }), 35);
  assert.equal(depthTargetBps({ targetPct: 90, maxImpactBps: 100, thinImpactBps: 150 }), 90);
  close(depthTargetBps({ targetPct: 0.5, maxImpactBps: 100, thinImpactBps: 60 }), 0.3);
});

test('depthTargetBps: an input that is not a finite number, or a target that is not above 0, is no target (null)', () => {
  const good = { targetPct: 70, maxImpactBps: 100, thinImpactBps: 100 };
  for (const [k, v] of [['maxImpactBps', undefined], ['maxImpactBps', null], ['maxImpactBps', NaN], ['maxImpactBps', '100'], ['maxImpactBps', 0], ['maxImpactBps', -5],
    ['thinImpactBps', undefined], ['thinImpactBps', Infinity], ['thinImpactBps', 0], ['targetPct', undefined], ['targetPct', 0], ['targetPct', NaN]]) {
    assert.equal(depthTargetBps({ ...good, [k]: v }), null, `${k} ${String(v)}`);
  }
  assert.equal(depthTargetBps(), null);
});

// What tick.js and the status read: null while the setting is off, else the target, the probe's
// 1x amount and the cap, each null when it is not known.
const PROBE = Object.freeze({ depth: depthOf([10, 50, 200], [140, 300, 900]), probeQuote: 100, stale: false, maxImpactBps: 100, thinImpactBps: 100 });
const ON = Object.freeze({ on: true, targetPct: 70 });

test('depthSizingOf: off (or no settings) is null, whatever the probe says', () => {
  for (const settings of [undefined, null, { on: false, targetPct: 70 }, { on: 'true', targetPct: 70 }, { targetPct: 70 }]) {
    assert.equal(depthSizingOf({ settings, ...PROBE }), null, JSON.stringify(settings));
  }
});

test('depthSizingOf: on, a fresh probe gives the target, its 1x amount and the cap per side', () => {
  const v = depthSizingOf({ settings: ON, ...PROBE });
  assert.deepEqual(Object.keys(v), ['targetBps', 'probeQuote', 'cap']);
  assert.deepEqual([v.targetBps, v.probeQuote], [70, 100]);
  close(v.cap.buy, 140);
  close(v.cap.sell, 12.5);
});

test('depthSizingOf: on, a stale probe, no probe, a probe without its amount or no target trusts no cap (both sides null)', () => {
  const none = { buy: null, sell: null };
  assert.deepEqual(depthSizingOf({ settings: ON, ...PROBE, stale: true }), { targetBps: 70, probeQuote: 100, cap: none });
  assert.deepEqual(depthSizingOf({ settings: ON, ...PROBE, depth: null, probeQuote: null }), { targetBps: 70, probeQuote: null, cap: none });
  assert.deepEqual(depthSizingOf({ settings: ON, ...PROBE, probeQuote: undefined }), { targetBps: 70, probeQuote: null, cap: none });
  assert.deepEqual(depthSizingOf({ settings: ON, ...PROBE, maxImpactBps: undefined }), { targetBps: null, probeQuote: 100, cap: none });
  assert.deepEqual(depthSizingOf({ settings: ON, ...PROBE, maxImpactBps: 0 }), { targetBps: null, probeQuote: 100, cap: none });
  assert.deepEqual(depthSizingOf({ settings: ON, ...PROBE, stale: 'no' }).cap, none, 'a staleness that is not false is stale');
  assert.deepEqual(depthSizingOf({ settings: ON, ...PROBE, depth: depthOf([10, 50, 200], [NaN, 300, 900]) }).cap.sell, null, 'a side it cannot read stays null');
});

test('fittedProbeQuote: with a cap on both sides, the smaller cap within today\'s amount, never under MIN_TRADE_QUOTE', () => {
  assert.equal(fittedProbeQuote({ capitalCap: 50, cap: { buy: 7, sell: 9 }, minTradeQuote: 1 }), 7);
  assert.equal(fittedProbeQuote({ capitalCap: 50, cap: { buy: 200, sell: 300 }, minTradeQuote: 1 }), 50, 'today\'s amount bounds it');
  assert.equal(fittedProbeQuote({ capitalCap: 50, cap: { buy: 0.35, sell: 0.5 }, minTradeQuote: 1 }), 1, 'the floor');
  assert.equal(fittedProbeQuote({ capitalCap: 50, cap: { buy: 0, sell: 3 }, minTradeQuote: 1 }), 1);
});

test('fittedProbeQuote: no cap yet, or a side without one, is today\'s amount; so is an amount that is not above 0 (no probe, as today)', () => {
  for (const cap of [null, undefined, { buy: null, sell: 7 }, { buy: 7, sell: null }, { buy: NaN, sell: 7 }, { buy: 7 }, { buy: -1, sell: 7 }, 'cap']) {
    assert.equal(fittedProbeQuote({ capitalCap: 50, cap, minTradeQuote: 1 }), 50, JSON.stringify(cap));
  }
  for (const capitalCap of [0, -5]) assert.equal(fittedProbeQuote({ capitalCap, cap: { buy: 7, sell: 7 }, minTradeQuote: 1 }), capitalCap);
  assert.ok(Number.isNaN(fittedProbeQuote({ capitalCap: NaN, cap: { buy: 7, sell: 7 }, minTradeQuote: 1 })));
});
