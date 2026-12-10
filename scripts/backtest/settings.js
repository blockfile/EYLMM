'use strict';
// The backtest's settings (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, "Hard lines"):
// every number is a setting with the owner's default. The ladder's nine map one to one onto the support
// sim's SIM_* settings and go through its readSettings, so the same rules check them; a refusal names
// the BT_* setting. The backtest's own four (the window, the lookback, the pick's swap bar and its
// volume-bot filter) are checked here. Pure: no file, no network, no clock.
const L = require('../fork-sim/supportLogic');

// The window starts this many hours before the anchor (decision 3); BT_WINDOW_H must be longer.
const LEAD_H = 12;

// [BT_* name, the SIM_* name it sets].
const LADDER = Object.freeze([
  ['BT_DUMP_TRIGGER_PCT', 'SIM_DUMP_TRIGGER_PCT'],
  ['BT_DUMP_WINDOW_H', 'SIM_DUMP_WINDOW_H'],
  ['BT_LADDER_FIRST_HYPE', 'SIM_LADDER_FIRST_HYPE'],
  ['BT_LADDER_STEP_HYPE', 'SIM_LADDER_STEP_HYPE'],
  ['BT_FOLLOW_WAIT_MIN', 'SIM_FOLLOW_WAIT_MIN'],
  ['BT_LADDER_MAX_BUYS', 'SIM_LADDER_MAX_BUYS'],
  ['BT_LADDER_MAX_HYPE', 'SIM_LADDER_MAX_HYPE'],
  ['BT_LADDER_STOP_BELOW_PCT', 'SIM_LADDER_STOP_BELOW_PCT'],
  ['BT_OUTSIDE_MIN_HYPE', 'SIM_OUTSIDE_MIN_HYPE'],
].map((t) => Object.freeze(t)));

// The backtest's own: [name, key, default, kind]. kind: 'num' a number, 'int' a whole number.
const OWN = Object.freeze([
  ['BT_WINDOW_H', 'windowH', 48, 'num'],
  ['BT_LOOKBACK_DAYS', 'lookbackDays', 30, 'num'],
  ['BT_MIN_SWAPS', 'minSwaps', 100, 'int'],
  // A busy pool whose 48 h trades net to under this % of their token volume (buys and sells cancelling
  // out, as a volume bot's round trips do) is not picked; 0 turns the filter off. Added 2026-12-11 at the
  // owner's request, after the first low-cap pick was such a pool.
  ['BT_MIN_NET_PCT', 'minNetPct', 1, 'num'],
].map((t) => Object.freeze(t)));

const simRow = (sim) => L.SETTINGS.find(([name]) => name === sim);

// Every setting with its default, in the spec's order: [name, default].
const SETTINGS = Object.freeze([
  ...LADDER.map(([bt, sim]) => Object.freeze([bt, simRow(sim)[2]])),
  ...OWN.map(([bt, , def]) => Object.freeze([bt, def])),
]);
const NAMES = new Set(SETTINGS.map(([name]) => name));

// A value as readSettings reads one: a number as it is, a string only as a plain decimal (Number()
// would also take 0x10, 1e1 and Infinity); blank → null (the default).
function numberOf(name, value, kind) {
  const raw = value === undefined || value === null ? '' : String(value).trim();
  if (raw === '') return null;
  const n = typeof value === 'number' ? value : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${name}: not a number: "${raw}"`);
  if (kind === 'int' && !Number.isInteger(n)) throw new Error(`${name}: must be a whole number, got ${raw}`);
  return n;
}

// The settings from BT_* values (strings or numbers; blank = the default). Only BT_* names are read:
// SIM_* values in the environment are the sim's, never the backtest's. Refuses an unknown BT_* name and
// any value out of its range, naming the BT_* setting. → frozen { ladder: readSettings' frozen result
// (the sim's keys: dumpTriggerPct, ladderFirstHype, ...), windowH, lookbackDays, minSwaps, minNetPct }.
function readBacktestSettings(env = {}) {
  for (const name of Object.keys(env)) if (name.startsWith('BT_') && !NAMES.has(name)) throw new Error(`${name}: not a backtest setting`);
  const simEnv = {};
  for (const [bt, sim] of LADDER) if (env[bt] !== undefined) simEnv[sim] = env[bt];
  let ladder;
  try {
    ladder = L.readSettings(simEnv);
  } catch (err) {
    throw new Error(err.message.replace(/\bSIM_(?=[A-Z])/g, 'BT_'));
  }
  const own = {};
  for (const [name, key, def, kind] of OWN) {
    const n = numberOf(name, env[name], kind);
    own[key] = n === null ? def : n;
  }
  const need = (ok, name, why) => { if (!ok) throw new Error(`${name}: ${why}`); };
  need(own.windowH > LEAD_H, 'BT_WINDOW_H', `must be above ${LEAD_H} (the window starts ${LEAD_H} h before the anchor), got ${own.windowH}`);
  need(own.lookbackDays > 0, 'BT_LOOKBACK_DAYS', `must be above 0, got ${own.lookbackDays}`);
  need(own.minSwaps >= 1, 'BT_MIN_SWAPS', `must be at least 1, got ${own.minSwaps}`);
  need(own.minNetPct >= 0 && own.minNetPct < 100, 'BT_MIN_NET_PCT', `must be 0 (off) or more and below 100, got ${own.minNetPct}`);
  return Object.freeze({ ladder, ...own });
}

// The settings as the owner names them: { BT_DUMP_TRIGGER_PCT: 35, ... }, for the report.
function settingsTable(s) {
  return Object.fromEntries([
    ...LADDER.map(([bt, sim]) => [bt, s.ladder[simRow(sim)[1]]]),
    ...OWN.map(([bt, key]) => [bt, s[key]]),
  ]);
}

module.exports = { SETTINGS, LADDER, LEAD_H, readBacktestSettings, settingsTable };
