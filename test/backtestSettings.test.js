'use strict';
// The backtest's settings (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, "Hard lines"):
// the owner's twelve numbers, the ladder's nine passed through the support sim's readSettings.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');
const S = require('../scripts/backtest/settings');

// The spec's table, verbatim (0 is "0 (off)" there), and BT_MIN_NET_PCT, the volume-bot filter the owner
// asked for after the first real run (2026-12-11).
const TABLE = {
  BT_DUMP_TRIGGER_PCT: 35, BT_DUMP_WINDOW_H: 24, BT_LADDER_FIRST_HYPE: 0.1, BT_LADDER_STEP_HYPE: 0.1, BT_FOLLOW_WAIT_MIN: 5,
  BT_LADDER_MAX_BUYS: 10, BT_LADDER_MAX_HYPE: 2, BT_LADDER_STOP_BELOW_PCT: 0, BT_OUTSIDE_MIN_HYPE: 0.015,
  BT_WINDOW_H: 48, BT_LOOKBACK_DAYS: 30, BT_MIN_SWAPS: 100, BT_MIN_NET_PCT: 1,
};

test('settings: the defaults are the owner\'s table, in its order, frozen two levels deep', () => {
  assert.deepEqual(S.SETTINGS.map(([name]) => name), Object.keys(TABLE));
  assert.deepEqual(Object.fromEntries(S.SETTINGS), TABLE);
  assert.ok(Object.isFrozen(S.SETTINGS) && S.SETTINGS.every((t) => Object.isFrozen(t)));
  const s = S.readBacktestSettings({});
  assert.ok(Object.isFrozen(s) && Object.isFrozen(s.ladder));
  assert.deepEqual(S.settingsTable(s), TABLE);
  assert.deepEqual({ ...s.ladder }, { ...L.readSettings({}) });
  assert.equal(s.windowH, 48);
  assert.equal(s.lookbackDays, 30);
  assert.equal(s.minSwaps, 100);
  assert.equal(s.minNetPct, 1);
});

test('settings: each ladder setting sets its SIM_* twin, through readSettings; SIM_* in the environment is ignored', () => {
  const s = S.readBacktestSettings({
    BT_DUMP_TRIGGER_PCT: '40', BT_DUMP_WINDOW_H: '12', BT_LADDER_FIRST_HYPE: '0.2', BT_LADDER_STEP_HYPE: '0.3', BT_FOLLOW_WAIT_MIN: '7',
    BT_LADDER_MAX_BUYS: '4', BT_LADDER_MAX_HYPE: '1.5', BT_LADDER_STOP_BELOW_PCT: '80', BT_OUTSIDE_MIN_HYPE: '0.05',
    BT_WINDOW_H: '36', BT_LOOKBACK_DAYS: '14', BT_MIN_SWAPS: '50', BT_MIN_NET_PCT: '2.5',
    SIM_DUMP_TRIGGER_PCT: '50', PATH: '/usr/bin',
  });
  assert.deepEqual(
    { ...s.ladder },
    { ...L.readSettings({}), dumpTriggerPct: 40, dumpWindowH: 12, ladderFirstHype: 0.2, ladderStepHype: 0.3, followWaitMin: 7, ladderMaxBuys: 4, ladderMaxHype: 1.5, ladderStopBelowPct: 80, outsideMinHype: 0.05 },
  );
  assert.equal(s.windowH, 36);
  assert.equal(s.lookbackDays, 14);
  assert.equal(s.minSwaps, 50);
  assert.equal(s.minNetPct, 2.5);
  assert.equal(S.readBacktestSettings({ BT_MIN_NET_PCT: '0' }).minNetPct, 0, '0 turns the filter off');
  // Numbers are taken as they are; blank means the default.
  assert.equal(S.readBacktestSettings({ BT_WINDOW_H: 24.5, BT_DUMP_TRIGGER_PCT: ' ' }).windowH, 24.5);
  assert.equal(S.readBacktestSettings({ BT_DUMP_TRIGGER_PCT: '' }).ladder.dumpTriggerPct, 35);
});

test('settings: a refusal names the BT_* setting, never its SIM_* twin', () => {
  for (const [env, re] of [
    [{ BT_NOPE: '1' }, /^BT_NOPE: not a backtest setting$/],
    [{ BT_DUMP_TRIGGER_PCT: '100' }, /^BT_DUMP_TRIGGER_PCT: must be above 0 and below 100, got 100$/],
    [{ BT_LADDER_MAX_HYPE: '0.05' }, /^BT_LADDER_MAX_HYPE: must be at least BT_LADDER_FIRST_HYPE \(0\.1\), got 0\.05$/],
    [{ BT_LADDER_MAX_BUYS: '1.5' }, /^BT_LADDER_MAX_BUYS: must be a whole number, got 1\.5$/],
    [{ BT_LADDER_STOP_BELOW_PCT: '20' }, /^BT_LADDER_STOP_BELOW_PCT: must be 0 \(off\), or above BT_DUMP_TRIGGER_PCT \(35\) and below 100, got 20$/],
    [{ BT_FOLLOW_WAIT_MIN: '0x10' }, /^BT_FOLLOW_WAIT_MIN: not a number: "0x10"$/],
    [{ BT_WINDOW_H: '12' }, /^BT_WINDOW_H: must be above 12 \(the window starts 12 h before the anchor\), got 12$/],
    [{ BT_WINDOW_H: '1e2' }, /^BT_WINDOW_H: not a number: "1e2"$/],
    [{ BT_LOOKBACK_DAYS: '0' }, /^BT_LOOKBACK_DAYS: must be above 0, got 0$/],
    [{ BT_MIN_SWAPS: '0' }, /^BT_MIN_SWAPS: must be at least 1, got 0$/],
    [{ BT_MIN_SWAPS: '2.5' }, /^BT_MIN_SWAPS: must be a whole number, got 2\.5$/],
    [{ BT_MIN_NET_PCT: '-1' }, /^BT_MIN_NET_PCT: must be 0 \(off\) or more and below 100, got -1$/],
    [{ BT_MIN_NET_PCT: '100' }, /^BT_MIN_NET_PCT: must be 0 \(off\) or more and below 100, got 100$/],
  ]) {
    assert.throws(() => S.readBacktestSettings(env), (err) => re.test(err.message) && !/SIM_/.test(err.message), JSON.stringify(env));
  }
});

test('the support sim exports viewOf and ladderStep, and they are the ladder decide() runs', () => {
  assert.equal(typeof L.viewOf, 'function');
  assert.equal(typeof L.ladderStep, 'function');
  const settings = L.readSettings({});
  const swaps = [
    { block: 1, time: 0, price: 1, trader: '0xaa', side: 'buy', poolQuoteHype: 1, tx: '0x01' },
    { block: 2, time: 120, price: 0.6, trader: '0xbb', side: 'sell', poolQuoteHype: 1, tx: '0x02' },
  ];
  const view = L.viewOf({ now: 120, block: 2, price: 0.6, swaps, settings });
  assert.equal(view.h24, 1);
  assert.equal(view.h24Tx, '0x01');
  assert.ok(Math.abs(view.drawdownPct - 40) < 1e-9);
  const state = L.newState({ startAt: 0, bots: ['bot'] });
  const step = L.ladderStep(state, view, { swaps, settings });
  assert.deepEqual(step.events.map((e) => e.event), ['episode_open']);
  assert.equal(step.action.step, 'ladder_buy_1');
  assert.equal(step.action.hypeWei, L.toWei(0.1));
  // decide() makes the same decision: the ladder goes before the round trips.
  const d = L.decide(state, { now: 120, block: 2, price: 0.6, swaps, settings });
  assert.deepEqual(d.action, step.action);
});
