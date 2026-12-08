'use strict';
// The support sim's scenario format (README.md, "supportSim.js"). traders.js's trade shape, with a
// role on every trade, chain-time waits instead of wall-clock sleeps, and the waits the bot's patterns
// need. A phase gives exactly one of:
//   trades: [{ wallet, side, role, hype | pct | toDrawdownPct }]   gapSec: chain seconds before each
//   quietMin: N                    N minutes of chain time with no scripted trade (the bot acts)
//   waitFor: "window-end"          the anti-snipe window's end
//   waitFor: "ladder-buys", count  until the open ladder episode has made `count` buys
//   waitFor: "episode-end"         until the open ladder episode ends
//   waitFor: "round-trip-holding"  until a quiet round trip holds its tokens (a next step lands in its hold)
//   set: { SIM_...: value }        settings from here on (never inside a ladder episode; never
//                                  SIM_OUTSIDE_MIN_HYPE, which is set once for the run)
// A scenario may also say what its run must show, for supportCheck.js's coverage checks:
//   expect: { labels: [...], endReasons: [...], episodes: N,
//             activateReasons: [...], stopSides: [...], stopWhileHolding: true | false }   (each optional)
// Pure: it reads the file and checks it; nothing here talks to a chain.
const fs = require('node:fs');
const path = require('node:path');
const { readSettings, LABELS } = require('./supportLogic');

const DEFAULT_SUPPORT_SCENARIO = path.join(__dirname, 'scenario.support.json');
const WINDOW_SUPPORT_SCENARIO = path.join(__dirname, 'scenario.support.window.json');
const ROLES = Object.freeze(['pump', 'dump', 'follower', 'recovery', 'noise']);
const WAIT_FOR = Object.freeze(['window-end', 'ladder-buys', 'episode-end', 'round-trip-holding']);
const END_REASONS = Object.freeze(['followed', 'recovered', 'stop_below', 'max_buys', 'budget', 'run_end']);
const ACTIVATE_REASONS = Object.freeze(['quiet', 'low_volume']);
const STOP_SIDES = Object.freeze(['buy', 'sell']);
const EXPECT_KEYS = Object.freeze(['labels', 'endReasons', 'episodes', 'activateReasons', 'stopSides', 'stopWhileHolding']);
const WALLET = /^(owner|fee|trader\d+)$/;

function checkTrade(t, where) {
  if (t.side !== 'buy' && t.side !== 'sell') throw new Error(`${where}: side must be buy or sell`);
  if (!ROLES.includes(t.role)) throw new Error(`${where}: role must be one of ${ROLES.join(', ')}`);
  const wallets = Array.isArray(t.wallet) ? t.wallet : [t.wallet];
  if (!wallets.length || !wallets.every((w) => WALLET.test(String(w)))) throw new Error(`${where}: wallet must be owner, fee or traderN (the bot wallet is the sim's own)`);
  const sizes = ['hype', 'pct', 'toDrawdownPct'].filter((k) => t[k] !== undefined);
  if (sizes.length !== 1) throw new Error(`${where}: give exactly one of hype, pct, toDrawdownPct`);
  if (Array.isArray(t.wallet) && t.toDrawdownPct === undefined) throw new Error(`${where}: a list of wallets is for a toDrawdownPct trade only`);
  if (['pump', 'follower', 'recovery'].includes(t.role) && t.side !== 'buy') throw new Error(`${where}: a ${t.role} is a buy`);
  if (t.role === 'dump' && t.side !== 'sell') throw new Error(`${where}: a dump is a sell`);
  if (t.hype !== undefined && !(t.side === 'buy' && Number(t.hype) > 0)) throw new Error(`${where}: hype is what a buy spends, above 0`);
  if (t.pct !== undefined && !(t.side === 'sell' && Number(t.pct) > 0 && Number(t.pct) <= 100)) throw new Error(`${where}: pct is the share of its tokens a sell spends, above 0 and at most 100`);
  if (t.toDrawdownPct !== undefined) {
    if (!(Number(t.toDrawdownPct) > 0 && Number(t.toDrawdownPct) < 100)) throw new Error(`${where}: toDrawdownPct must be above 0 and below 100`);
    if (t.role !== 'dump' && t.role !== 'recovery') throw new Error(`${where}: toDrawdownPct is for a dump or a recovery`);
  }
}

function checkSettings(obj, where) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${where}: must be an object of SIM_* settings`);
  for (const k of Object.keys(obj)) if (!k.startsWith('SIM_')) throw new Error(`${where}: ${k} is not a SIM_* setting`);
  try { readSettings(obj); } catch (err) { throw new Error(`${where}: ${err.message}`); }
}

// What a run of the scenario must show (supportKey.js checkKey's coverage checks).
function checkExpect(e, where) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error(`${where}: must be an object`);
  for (const k of Object.keys(e)) if (!EXPECT_KEYS.includes(k)) throw new Error(`${where}: ${k} is not labels, endReasons, episodes, activateReasons, stopSides or stopWhileHolding`);
  const labels = Object.values(LABELS);
  if (e.labels !== undefined && !(Array.isArray(e.labels) && e.labels.every((l) => labels.includes(l)))) throw new Error(`${where}: labels must be a list of ${labels.join(', ')}`);
  if (e.endReasons !== undefined && !(Array.isArray(e.endReasons) && e.endReasons.every((r) => END_REASONS.includes(r)))) throw new Error(`${where}: endReasons must be a list of ${END_REASONS.join(', ')}`);
  if (e.episodes !== undefined && !(Number.isInteger(e.episodes) && e.episodes >= 0)) throw new Error(`${where}: episodes must be a whole number`);
  if (e.activateReasons !== undefined && !(Array.isArray(e.activateReasons) && e.activateReasons.every((r) => ACTIVATE_REASONS.includes(r)))) throw new Error(`${where}: activateReasons must be a list of ${ACTIVATE_REASONS.join(', ')}`);
  if (e.stopSides !== undefined && !(Array.isArray(e.stopSides) && e.stopSides.every((x) => STOP_SIDES.includes(x)))) throw new Error(`${where}: stopSides must be a list of ${STOP_SIDES.join(', ')}`);
  if (e.stopWhileHolding !== undefined && typeof e.stopWhileHolding !== 'boolean') throw new Error(`${where}: stopWhileHolding must be true or false`);
}

// Checks a parsed scenario; throws naming the phase and trade. → the scenario.
function checkScenario(s, where = 'scenario') {
  if (!s || typeof s !== 'object' || !Array.isArray(s.phases) || !s.phases.length) throw new Error(`${where}: a scenario needs a non-empty "phases" list`);
  let settings = {};
  if (s.settings !== undefined) {
    checkSettings(s.settings, `${where}: settings`);
    settings = { ...s.settings };
  }
  if (s.expect !== undefined) checkExpect(s.expect, `${where}: expect`);
  s.phases.forEach((p, i) => {
    const at = `${where}: phase ${i + 1} (${p.name || 'unnamed'})`;
    if (!p.name) throw new Error(`${at}: no name`);
    const kinds = ['trades', 'quietMin', 'waitFor', 'set'].filter((k) => p[k] !== undefined);
    if (kinds.length !== 1) throw new Error(`${at}: give exactly one of trades, quietMin, waitFor, set`);
    if (p.trades !== undefined && !(Array.isArray(p.trades) && p.trades.length)) throw new Error(`${at}: trades must be a non-empty list`);
    if (p.gapSec !== undefined && !(Number(p.gapSec) >= 0)) throw new Error(`${at}: gapSec must be 0 or more`);
    if (p.quietMin !== undefined && !(Number(p.quietMin) > 0)) throw new Error(`${at}: quietMin must be above 0`);
    if (p.waitFor !== undefined && !WAIT_FOR.includes(p.waitFor)) throw new Error(`${at}: waitFor must be one of ${WAIT_FOR.join(', ')}`);
    if (p.waitFor === 'ladder-buys' && !(Number.isInteger(p.count) && p.count >= 1)) throw new Error(`${at}: waitFor "ladder-buys" needs a whole count of at least 1`);
    if (p.set !== undefined) {
      // What counts as an outside swap stays one thing for the whole run: the bot's stops, its activations'
      // values and the key's outsideSwap flags all read it, and supportKey.js checkKey checks them by it.
      if (p.set && p.set.SIM_OUTSIDE_MIN_HYPE !== undefined) throw new Error(`${at}: set: SIM_OUTSIDE_MIN_HYPE is set once, in settings or the environment`);
      // A set adds to what came before it, so its values are checked together with them.
      checkSettings({ ...settings, ...p.set }, `${at}: set`);
      settings = { ...settings, ...p.set };
    }
    for (const [k, t] of (p.trades || []).entries()) checkTrade(t, `${at}, trade ${k + 1}`);
  });
  return s;
}

function loadSupportScenario(file = DEFAULT_SUPPORT_SCENARIO) {
  return checkScenario(JSON.parse(fs.readFileSync(file, 'utf8')), file);
}

module.exports = { DEFAULT_SUPPORT_SCENARIO, WINDOW_SUPPORT_SCENARIO, ROLES, WAIT_FOR, END_REASONS, ACTIVATE_REASONS, STOP_SIDES, checkScenario, loadSupportScenario };
