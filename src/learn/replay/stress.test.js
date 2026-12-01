'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { liveConfig } = require('../../../test/helpers/liveWorld');
const { midFromSqrt, impactBps } = require('../../market/price');
const { stepsFrom, midsOf, POOL_META } = require('../../../test/helpers/replaySteps');
const { baselineParams, strategyOf } = require('../../strategy/params');
const { quoteOut } = require('./impact');
const { prepareMarket, replayVersion } = require('./run');
const { applyStress, selloffFactor, STRESS_KINDS, ABNORMAL } = require('./stress');

const H = 240;
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
// Gently waving prices, so a transform's effect on each step can be told apart.
const wave = (n) => midsOf(n, (i) => 0.001 * (1 + 0.01 * Math.sin(i / 40)));
const QUOTE_IS_0 = Object.freeze({ ...POOL_META, quoteIsCurrency0: true });
const types = (m) => new Set(m.flatMap((s) => (s.anomalies || []).map((a) => a.type)));
// The [first, last] block times of the abnormal trader's swaps: the window the transform chose.
function windowOf(steps) {
  const times = steps.flatMap((s) => s.swaps.filter((w) => w.trader === ABNORMAL.trader).map((w) => w.blockTime));
  return [Math.min(...times), Math.max(...times)];
}

test('the three kinds, and an unknown kind or a missing seed refused', () => {
  assert.deepEqual([...STRESS_KINDS], ['thin', 'selloff', 'abnormal']);
  const steps = stepsFrom(wave(10));
  assert.throws(() => applyStress('crash', steps, 'seg'), /kind must be one of thin, selloff, abnormal/);
  assert.throws(() => applyStress('thin', steps, ''), /seed/);
  assert.throws(() => applyStress('selloff', steps, 'seg'), /poolMeta/);
});

test('fromSec must be a time in seconds within the steps, so a scenario can never silently miss its segment', () => {
  const steps = stepsFrom(wave(3 * H));
  const opts = (fromSec) => ({ fromSec, poolMeta: POOL_META });
  for (const kind of STRESS_KINDS) {
    for (const bad of [NaN, Infinity, '100', {}]) assert.throws(() => applyStress(kind, steps, 'seg', opts(bad)), /fromSec must be a time in seconds/);
    assert.throws(() => applyStress(kind, steps, 'seg', opts(H)), /fromSec \d+ is before the first step/, 'a step index, not a time');
    assert.throws(() => applyStress(kind, steps, 'seg', opts(steps[H].t * 1000)), /fromSec \d+ is after the last step/, 'milliseconds, not seconds');
    assert.doesNotThrow(() => applyStress(kind, steps, 'seg', opts(steps[0].t)));
    assert.doesNotThrow(() => applyStress(kind, steps, 'seg', opts(steps[steps.length - 1].t)));
  }
  assert.deepEqual(applyStress('selloff', [], 'seg', opts(12345)), [], 'no steps, nothing to stress');
});

test('thin: every recorded liquidity halved, in its own type, prices and fees unchanged, so a trade\'s impact doubles', () => {
  const steps = stepsFrom(wave(20), { lpFeePips: 3000 });
  const before = structuredClone(steps);
  const out = applyStress('thin', steps, 'p:2026-11-02');
  assert.deepEqual(steps, before, 'the input is untouched');
  out.forEach((s, i) => {
    assert.equal(s.liquidity, steps[i].liquidity / 2n);
    assert.equal(s.swaps[0].liquidity, (BigInt(steps[i].swaps[0].liquidity) / 2n).toString());
    assert.equal(s.mid, steps[i].mid);
    assert.equal(s.sqrtPriceX96, steps[i].sqrtPriceX96);
    assert.equal(s.feePips, steps[i].feePips);
    assert.equal(s.lpFeePips, 3000);
  });
  const amountInRaw = 10n ** 20n; // 100 quote
  const impact = (s) => impactBps({
    side: 'buy', amountInRaw, mid: s.mid, totalFee: s.feePips + s.lpFeePips, poolInfo: POOL_META,
    amountOutRaw: quoteOut({ sqrtPriceX96: s.sqrtPriceX96, liquidity: s.liquidity, feePips: s.feePips, lpFeePips: s.lpFeePips, side: 'buy', amountInRaw, poolMeta: POOL_META }).amountOutRaw,
  });
  const ratio = impact(out[3]) / impact(steps[3]);
  assert.ok(ratio > 1.95 && ratio < 2.05, `impact ratio ${ratio}`);
});

test('selloff: from a seeded point after fromSec, the mid falls 30 % over 5 min and recovers half of that over 6 h, sqrtPriceX96 with it', () => {
  for (const meta of [POOL_META, QUOTE_IS_0]) {
    const steps = stepsFrom(wave(13 * H), { meta, lpFeePips: 3000 });
    const before = structuredClone(steps);
    const fromSec = steps[H].t;
    const out = applyStress('selloff', steps, 'p:2026-11-02', { fromSec, poolMeta: meta });
    assert.deepEqual(steps, before, 'the input is untouched');
    const ratio = out.map((s, i) => s.mid / steps[i].mid);
    const low = ratio.indexOf(Math.min(...ratio));
    const start = out[low].t - 300;
    assert.ok(start >= fromSec, 'the sell-off starts in the scored part');
    close(ratio[low], 0.7);
    out.forEach((s, i) => {
      close(ratio[i], selloffFactor(s.t - start));
      close(midFromSqrt(s.sqrtPriceX96, meta), s.mid, 1e-9);
      const [w] = s.swaps;
      close(w.priceAfter, steps[i].swaps[0].priceAfter * selloffFactor(w.blockTime - start));
      close(midFromSqrt(BigInt(w.sqrtPriceX96), meta), w.priceAfter, 1e-9);
      assert.equal(typeof w.sqrtPriceX96, 'string', 'a stored sqrtPriceX96 stays a decimal string');
      assert.equal(s.liquidity, steps[i].liquidity);
      assert.equal(s.lpFeePips, 3000);
    });
  }
  close(selloffFactor(0), 1);
  close(selloffFactor(150), 0.85);
  close(selloffFactor(300), 0.7);
  close(selloffFactor(300 + 3 * 3600), 0.775);
  close(selloffFactor(300 + 6 * 3600), 0.85);
  close(selloffFactor(300 + 9 * 3600), 0.85);
});

test('abnormal: in a seeded 2 h window every swap gets a round trip and a sandwich by one trader, so round_trip, concentration and sandwich fire', () => {
  const steps = stepsFrom(wave(5 * H));
  const before = structuredClone(steps);
  const fromSec = steps[H].t;
  const out = applyStress('abnormal', steps, 'p:2026-11-02', { fromSec });
  assert.deepEqual(steps, before, 'the input is untouched');
  const [first, last] = windowOf(out);
  assert.ok(first >= fromSec && last - first < 7200 && last - first >= 7200 - 15, `window ${first}..${last}`);
  out.forEach((s, i) => {
    const original = steps[i].swaps;
    const inWindow = original.filter((w) => w.blockTime >= first && w.blockTime <= last);
    assert.equal(s.swaps.length, original.length + 4 * inWindow.length);
    for (const w of inWindow) {
      // In the swap's block, in log order: a buy before it and a sell after it (the sandwich), then
      // a sell and a buy of its amounts after the block's own swaps (the round trip).
      const block = s.swaps.filter((c) => c.blockNumber === w.blockNumber);
      assert.deepEqual(block.map((c) => (c.trader === ABNORMAL.trader ? c.side : 'recorded')), ['buy', 'recorded', 'sell', 'sell', 'buy']);
      assert.deepEqual(block.map((c) => c.logIndex), [...block.map((c) => c.logIndex)].sort((a, b) => a - b));
      for (const c of block) assert.equal(c.quote, w.quote);
    }
  });
  const stressed = prepareMarket({ steps: out });
  const found = types(stressed);
  for (const type of ['round_trip', 'concentration', 'sandwich']) assert.ok(found.has(type), [...found].join(','));
  assert.equal(stressed.find((s) => s.anomalies.some((a) => a.type === 'sandwich')).anomalies.find((a) => a.type === 'sandwich').severity, 'critical');
  assert.equal(types(prepareMarket({ steps })).size, 0, 'the recorded market alone has no anomaly');
});

test('abnormal through the replay: the rules classify the window manipulated, and nothing is traded there', () => {
  // ±5 % around 0.001 with a 1 h period: the recorded market trades all along.
  const steps = stepsFrom(midsOf(6 * H, (i) => 0.001 * (1 + 0.05 * Math.sin((2 * Math.PI * i) / H))));
  const config = liveConfig();
  const run = (s) => replayVersion({ steps: s, scoredFrom: H, poolMeta: POOL_META, strategy: strategyOf(baselineParams(config)), limits: config.limits, config, capitalQuote: '1000', startTokenPct: baselineParams(config).targetTokenPct, trace: true });
  const out = applyStress('abnormal', steps, 'p:2026-11-02', { fromSec: steps[H].t });
  const [first, last] = windowOf(out);
  const inWindow = (e) => e.t >= first && e.t <= last;
  const traded = (e) => e.action === 'buy' || e.action === 'sell';
  assert.ok(run(steps).trace.filter(inWindow).some(traded), 'the recorded market trades inside the window');
  const r = run(out);
  const window = r.trace.filter(inWindow);
  assert.ok(window.length > 400);
  assert.ok(window.every((e) => e.rulesState === 'manipulated' && e.state === 'manipulated'), 'manipulated throughout the window');
  assert.ok(!window.some(traded), 'nothing traded in the window');
  assert.ok(window.some((e) => e.reason === 'state_manipulated'), 'the engine waits for the state');
  assert.ok(r.trace.filter((e) => e.t < first && e.outcome !== 'warmup').some(traded), 'it trades before the window');
});

test('the same seed gives the same scenario, another seed another one', () => {
  const steps = stepsFrom(wave(13 * H));
  const opts = { fromSec: steps[H].t, poolMeta: POOL_META };
  for (const kind of STRESS_KINDS) assert.deepEqual(applyStress(kind, steps, 'p:2026-11-02', opts), applyStress(kind, steps, 'p:2026-11-02', opts));
  const lowAt = (out) => { const r = out.map((s, i) => s.mid / steps[i].mid); return r.indexOf(Math.min(...r)); };
  assert.notEqual(lowAt(applyStress('selloff', steps, 'p:2026-11-02', opts)), lowAt(applyStress('selloff', steps, 'p:2026-11-03', opts)));
  assert.notDeepEqual(windowOf(applyStress('abnormal', steps, 'p:2026-11-02', opts)), windowOf(applyStress('abnormal', steps, 'p:2026-11-03', opts)));
});
