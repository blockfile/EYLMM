'use strict';
// The support sim's scenario format and its two scenarios (testnet-patterns plan, Task 7). Reads the
// files; starts nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readSettings } = require('../scripts/fork-sim/supportLogic');
const { checkScenario, loadSupportScenario, DEFAULT_SUPPORT_SCENARIO, WINDOW_SUPPORT_SCENARIO } = require('../scripts/fork-sim/supportScenario');

const one = (phase) => ({ name: 't', phases: [{ name: 'p', ...phase }] });
const trade = (t) => one({ trades: [{ wallet: 'trader1', side: 'buy', hype: 1, role: 'pump', ...t }] });
const expecting = (expect) => ({ name: 't', expect, phases: [{ name: 'p', quietMin: 1 }] });

test('the scenario format refuses what it cannot run, naming the phase and the trade', () => {
  for (const [s, re] of [
    [{ name: 't', phases: [] }, /^scenario: a scenario needs a non-empty "phases" list$/],
    [{ name: 't', phases: [{ quietMin: 1 }] }, /^scenario: phase 1 \(unnamed\): no name$/],
    [one({ quietMin: 1, waitFor: 'episode-end' }), /^scenario: phase 1 \(p\): give exactly one of trades, quietMin, waitFor, set$/],
    [one({ trades: [] }), /^scenario: phase 1 \(p\): trades must be a non-empty list$/],
    [one({ quietMin: 0 }), /^scenario: phase 1 \(p\): quietMin must be above 0$/],
    [one({ waitFor: 'dawn' }), /^scenario: phase 1 \(p\): waitFor must be one of window-end, ladder-buys, episode-end, round-trip-holding$/],
    [one({ waitFor: 'ladder-buys' }), /^scenario: phase 1 \(p\): waitFor "ladder-buys" needs a whole count of at least 1$/],
    [one({ set: { SIM_QUIET_MIN: '0' } }), /^scenario: phase 1 \(p\): set: SIM_QUIET_MIN: must be above 0, got 0$/],
    [one({ set: { QUIET_MIN: '3' } }), /^scenario: phase 1 \(p\): set: QUIET_MIN is not a SIM_\* setting$/],
    [one({ set: { SIM_OUTSIDE_MIN_HYPE: '0.1' } }), /^scenario: phase 1 \(p\): set: SIM_OUTSIDE_MIN_HYPE is set once, in settings or the environment$/],
    [{ name: 't', settings: { SIM_NOPE: 1 }, phases: [{ name: 'p', quietMin: 1 }] }, /^scenario: settings: SIM_NOPE: not a support sim setting$/],
    [trade({ side: 'hold' }), /^scenario: phase 1 \(p\), trade 1: side must be buy or sell$/],
    [trade({ role: 'whale' }), /^scenario: phase 1 \(p\), trade 1: role must be one of pump, dump, follower, recovery, noise$/],
    [trade({ wallet: 'bot' }), /^scenario: phase 1 \(p\), trade 1: wallet must be owner, fee or traderN \(the bot wallet is the sim's own\)$/],
    [trade({ pct: 5 }), /^scenario: phase 1 \(p\), trade 1: give exactly one of hype, pct, toDrawdownPct$/],
    [trade({ wallet: ['trader1', 'trader2'] }), /^scenario: phase 1 \(p\), trade 1: a list of wallets is for a toDrawdownPct trade only$/],
    [trade({ side: 'sell', hype: undefined, pct: 5 }), /^scenario: phase 1 \(p\), trade 1: a pump is a buy$/],
    [trade({ role: 'dump' }), /^scenario: phase 1 \(p\), trade 1: a dump is a sell$/],
    [trade({ role: 'noise', side: 'sell' }), /^scenario: phase 1 \(p\), trade 1: hype is what a buy spends, above 0$/],
    [trade({ role: 'noise', side: 'sell', hype: undefined, pct: 101 }), /^scenario: phase 1 \(p\), trade 1: pct is the share of its tokens a sell spends, above 0 and at most 100$/],
    [trade({ role: 'dump', side: 'sell', hype: undefined, toDrawdownPct: 100 }), /^scenario: phase 1 \(p\), trade 1: toDrawdownPct must be above 0 and below 100$/],
    [trade({ role: 'noise', hype: undefined, toDrawdownPct: 40 }), /^scenario: phase 1 \(p\), trade 1: toDrawdownPct is for a dump or a recovery$/],
    [expecting([]), /^scenario: expect: must be an object$/],
    [expecting({ swaps: 3 }), /^scenario: expect: swaps is not labels, endReasons, episodes, activateReasons, stopSides or stopWhileHolding$/],
    [expecting({ labels: ['wash'] }), /^scenario: expect: labels must be a list of quiet_round_trip, dump_support_ladder, organic$/],
    [expecting({ endReasons: ['gone'] }), /^scenario: expect: endReasons must be a list of followed, recovered, stop_below, max_buys, budget, run_end$/],
    [expecting({ episodes: 1.5 }), /^scenario: expect: episodes must be a whole number$/],
    [expecting({ activateReasons: ['bored'] }), /^scenario: expect: activateReasons must be a list of quiet, low_volume$/],
    [expecting({ stopSides: ['both'] }), /^scenario: expect: stopSides must be a list of buy, sell$/],
    [expecting({ stopWhileHolding: 'yes' }), /^scenario: expect: stopWhileHolding must be true or false$/],
  ]) assert.throws(() => checkScenario(s), (err) => re.test(err.message), re.source);
  // A set is checked together with the settings before it.
  assert.throws(() => checkScenario({ name: 't', settings: { SIM_LADDER_MAX_HYPE: '1' }, phases: [{ name: 'p', set: { SIM_LADDER_FIRST_HYPE: '1.5' } }] }),
    /^Error: scenario: phase 1 \(p\): set: SIM_LADDER_MAX_HYPE: must be at least SIM_LADDER_FIRST_HYPE \(1.5\), got 1$/);
  assert.throws(() => checkScenario({ name: 't', settings: { SIM_LOW_VOLUME_GAP_MIN: '8' }, phases: [{ name: 'p', set: { SIM_QUIET_MIN: '6' } }] }),
    /^Error: scenario: phase 1 \(p\): set: SIM_LOW_VOLUME_GAP_MIN: must be 0 or more and under SIM_QUIET_MIN \(6\), got 8$/);
  assert.equal(checkScenario(trade({ wallet: ['trader1', 'trader2'], role: 'dump', side: 'sell', hype: undefined, toDrawdownPct: 40 })).name, 't');
  assert.equal(checkScenario(expecting({ labels: ['organic'], endReasons: [], episodes: 0, activateReasons: [], stopSides: ['sell'], stopWhileHolding: false })).name, 't');
});

test('the default scenario loads, and drives both behaviours in one run: the bot activating on a quiet pool and on low volume, stopped by an outside sell and by an outside buy during a hold, a deferred round-trip sell, background noise and the ladder\'s three end paths', () => {
  const s = loadSupportScenario(DEFAULT_SUPPORT_SCENARIO);
  const S = readSettings(s.settings || {});
  const phases = s.phases;
  const at = (name) => phases.findIndex((p) => p.name === name);
  const phase = (name) => phases[at(name)];
  assert.equal(phases[0].waitFor, 'window-end', 'the bot never trades inside the anti-snipe window');
  const trades = phases.filter((p) => p.trades).flatMap((p) => p.trades.map((t) => ({ ...t, phase: p.name, at: phases.indexOf(p) })));
  // Big enough for a 50% drawdown: the pool's floor is the opening price, so the high must be 2x or more
  // (about 17.5 HYPE pool-side on a 42 HYPE opening); 32 HYPE takes it to about 3x.
  assert.equal(trades.filter((t) => t.role === 'pump').reduce((a, t) => a + t.hype, 0), 32);
  const dumps = trades.filter((t) => t.role === 'dump');
  assert.equal(dumps.length, 3);
  for (const d of dumps) assert.ok(d.toDrawdownPct >= 35 && d.toDrawdownPct <= 50, `${d.phase}: the owner's 35-50%`);
  // Behaviour 1 before the first dump. quiet-1: SIM_QUIET_MIN with no outside swap after the pump: A1, 'quiet'.
  assert.deepEqual(phases.slice(at('pump') + 1, at('dump-1')).map((p) => p.name), ['quiet-1', 'stop-on-sell', 'quiet-1b', 'hold-1', 'stop-on-buy', 'low-volume', 'hold']);
  assert.ok(phase('quiet-1').quietMin >= S.quietMin);
  // stop-on-sell: a dust buy, which stops nothing, then a small outside sell, which stops A1.
  const [dust, sell] = phase('stop-on-sell').trades;
  assert.ok(dust.side === 'buy' && dust.hype < S.outsideMinHype, 'dust: under the outside minimum even before the fee');
  assert.ok(sell.side === 'sell' && sell.pct <= 2, 'small, so the volume can be low half an hour after the pump');
  // quiet-1b: SIM_QUIET_MIN again: A2, 'quiet'. hold-1 waits until its round trip holds, and stop-on-buy lands in that hold.
  assert.ok(phase('quiet-1b').quietMin >= S.quietMin);
  assert.equal(phase('hold-1').waitFor, 'round-trip-holding');
  const [buy] = phase('stop-on-buy').trades;
  assert.ok(buy.side === 'buy' && buy.hype * 0.97 >= S.outsideMinHype && buy.hype < S.lowVolumeHype, 'an outside buy on the pool side (x 0.97), and small');
  assert.ok(phase('stop-on-buy').gapSec < S.quietHoldMinSec, 'it lands inside the hold');
  // low-volume: by its end the pump has left the window (the phases since it last at least
  // SIM_LOW_VOLUME_WINDOW_MIN, hold-1's wait not counted), and stop-on-buy is SIM_LOW_VOLUME_GAP_MIN
  // old but not SIM_QUIET_MIN: A3 activates on low volume. The run test measures the volume itself.
  const sincePump = phase('quiet-1').quietMin + (phase('stop-on-sell').gapSec * 2) / 60 + phase('quiet-1b').quietMin
    + phase('stop-on-buy').gapSec / 60 + phase('low-volume').quietMin;
  assert.ok(sincePump >= S.lowVolumeWindowMin, `${sincePump} minutes from the pump to the end of low-volume`);
  assert.ok(phase('low-volume').quietMin >= S.lowVolumeGapMin && phase('low-volume').quietMin < S.quietMin);
  // dump-1 lands while A3's round trip holds: it stops A3, and that sell waits for E1's end (deferredBy).
  assert.equal(phases[at('dump-1') - 1].waitFor, 'round-trip-holding');
  // E1: three ladder buys, then a follower.
  assert.deepEqual({ waitFor: phases[at('ladder-1')].waitFor, count: phases[at('ladder-1')].count }, { waitFor: 'ladder-buys', count: 3 });
  assert.equal(phases[at('ladder-1') + 1].trades[0].role, 'follower');
  // E2: nobody follows: SIM_LADDER_MAX_BUYS ends it before the budget does.
  assert.ok(S.ladderFirstHype + (S.ladderMaxBuys - 1) * S.ladderStepHype <= S.ladderMaxHype);
  // E3: a smaller budget ends it before SIM_LADDER_MAX_BUYS, and every buy is still the owner's small one.
  const small = readSettings({ ...(s.settings || {}), ...phases[at('smaller-budget')].set });
  assert.ok(small.ladderFirstHype + (small.ladderMaxBuys - 1) * small.ladderStepHype > small.ladderMaxHype);
  assert.deepEqual([small.ladderFirstHype, small.ladderStepHype], [S.ladderFirstHype, S.ladderStepHype], 'little by little: still 0.1 HYPE a buy');
  // Each dump after the first comes after a recovery, which re-arms the ladder.
  assert.deepEqual(trades.filter((t) => t.role !== 'noise').map((t) => t.role), ['pump', 'pump', 'pump', 'dump', 'follower', 'recovery', 'dump', 'recovery', 'dump']);
  // Background noise outside any episode (between recovery-1 and dump-2), for false alarms: two
  // wallets, both sides, every buy 0.02-0.3 HYPE and an outside buy on the pool side (x 0.97).
  const noise = trades.filter((t) => t.role === 'noise' && t.at > at('recovery-1') && t.at < at('dump-2'));
  assert.ok(noise.length >= 6, `${noise.length} noise trades`);
  assert.deepEqual([...new Set(noise.map((t) => t.wallet))].sort(), ['trader5', 'trader6']);
  assert.deepEqual([...new Set(noise.map((t) => t.side))].sort(), ['buy', 'sell']);
  for (const t of noise.filter((x) => x.side === 'buy')) assert.ok(t.hype >= 0.02 && t.hype <= 0.3 && t.hype * 0.97 >= S.outsideMinHype, `${t.phase} ${t.hype}`);
  // An outside wallet that buys and then sells all of it: a round-trip look-alike that is organic.
  assert.ok(noise.some((t, i) => t.side === 'sell' && t.pct === 100 && noise.slice(0, i).some((b) => b.side === 'buy' && b.wallet === t.wallet)));
  // Dust during E2 is under the outside-swap minimum on the pool side, even before the fee.
  assert.ok(trades.find((t) => t.phase === 'noise-2' && t.side === 'buy').hype < S.outsideMinHype);
  // What a run must show (supportCheck.js's coverage checks).
  assert.deepEqual(s.expect, {
    labels: ['organic', 'quiet_round_trip', 'dump_support_ladder'], endReasons: ['followed', 'max_buys', 'budget'],
    activateReasons: ['quiet', 'low_volume'], stopSides: ['sell', 'buy'], stopWhileHolding: true,
  });
});

test('the window scenario: a fall from a high older than SIM_DUMP_WINDOW_H opens nothing, a fall from the 24 h high does; the bot never activates, so no round trips', () => {
  const s = loadSupportScenario(WINDOW_SUPPORT_SCENARIO);
  const S = readSettings(s.settings || {});
  const phases = s.phases;
  const at = (name) => phases.findIndex((p) => p.name === name);
  // The bot never activates: SIM_QUIET_MIN and SIM_LOW_VOLUME_GAP_MIN both outlast every quiet span.
  const spans = phases.reduce((a, p) => a + (p.quietMin || 0), 0);
  assert.ok(S.quietMin > spans && S.lowVolumeGapMin > spans, 'no activation: no round trips');
  assert.ok(phases[at('a-day-later')].quietMin * 60 > S.dumpWindowH * 3600, 'the pump top leaves the window');
  const pct = (name) => phases[at(name)].trades[0].toDrawdownPct;
  // dip: 20% below H. old-high-dump: 25% below the carried 0.8 H, which is 40% below H. Both under the trigger.
  assert.ok(pct('dip') < S.dumpTriggerPct && pct('old-high-dump') < S.dumpTriggerPct);
  assert.ok(Math.abs((1 - (1 - pct('dip') / 100) * (1 - pct('old-high-dump') / 100)) * 100 - 40) < 1e-9, '40% below the old high');
  assert.ok(pct('in-window-dump') >= S.dumpTriggerPct && pct('in-window-dump') <= 50);
  assert.deepEqual(s.expect, { labels: ['organic', 'dump_support_ladder'], endReasons: ['followed'], episodes: 1 });
});
