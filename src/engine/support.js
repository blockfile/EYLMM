'use strict';
const { STATE_TABLE } = require('./states');

// Support mode (docs/superpowers/specs/2026-12-04-elymm-support-mode-design.md): an opt-in
// overlay on the active strategy, stored as state.support. Pure: what the decision, the risk
// checks, the floor, the peak and the public status read from that document. Nothing else reads
// its fields.

// Why support mode turned off. The spec's three, and two more: the row the agent trades on changed
// (its start was the other row's capital), and the deployment key was taken away.
const OFF_REASONS = Object.freeze(['operator', 'budget_spent', 'kill', 'mode_changed', 'not_allowed']);
const MODES = Object.freeze(['paper', 'live']);
const MAX_BUDGET_PCT = 25; // SUPPORT_BUDGET_PCT's range (src/config.js)
// Spec 4.2: in trending_down, support mode buys too, on 1.5x the threshold and at half size.
const SUPPORT_TRENDING_DOWN = Object.freeze({ thresholdMult: 1.5, sizeMult: 0.5, allowBuys: true, allowSells: true });

const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const dateOf = (d) => (d instanceof Date && Number.isFinite(d.getTime()) ? d : null);
const blank = (x) => x === null || x === undefined;

// state.support as the agent and the API read it (every field but fundingKeys), or null when there
// is none or it cannot be read: then it is off (spec 10). An `on` document needs a budget in
// (0, 25], fees and sweeps of at least 0, funding keys that are a list, and either no start yet
// (since null: switched on, fixed at the next valuation) or a start with its time, a capital
// above 0 and its mode. An `off` one is kept for the status, with each unsound field as null.
function readSupport(stored) {
  if (!isObject(stored) || typeof stored.on !== 'boolean') return null;
  const s = {
    on: stored.on,
    since: dateOf(stored.since),
    startQuote: finite(stored.startQuote) && stored.startQuote > 0 ? stored.startQuote : null,
    budgetPct: finite(stored.budgetPct) && stored.budgetPct > 0 && stored.budgetPct <= MAX_BUDGET_PCT ? stored.budgetPct : null,
    feesInQuote: finite(stored.feesInQuote) && stored.feesInQuote >= 0 ? stored.feesInQuote : null,
    outQuote: finite(stored.outQuote) && stored.outQuote >= 0 ? stored.outQuote : null,
    capitalQuote: finite(stored.capitalQuote) ? stored.capitalQuote : null,
    mode: MODES.includes(stored.mode) ? stored.mode : null,
    by: typeof stored.by === 'string' ? stored.by : null,
    at: dateOf(stored.at),
    offAt: dateOf(stored.offAt),
    offReason: OFF_REASONS.includes(stored.offReason) ? stored.offReason : null,
  };
  if (!s.on) return s;
  if (s.budgetPct === null || s.feesInQuote === null || s.outQuote === null) return null;
  if (stored.fundingKeys !== undefined && !Array.isArray(stored.fundingKeys)) return null;
  if (blank(stored.since)) return blank(stored.startQuote) ? s : null;
  return s.since !== null && s.startQuote !== null && s.mode !== null ? s : null;
}

// Every helper below takes what readSupport returns, never the stored document. As a guard, a start
// counts only with a real Date, so a raw { on: true } or a string `since` is not started.
// On, and its start fixed: the overlay applies, the floor is checked, funding is counted.
const supportStarted = (s) => Boolean(s && s.on && s.since instanceof Date && Number.isFinite(s.since.getTime()));

// Spec 6.1 as fixed in fix pass 1: floorQuote = startQuote × (1 − budgetPct / 100) − max(0, outQuote −
// feesInQuote). A sweep counts against the fees given first, so a fee that passes straight through to
// the owner neither raises the budget nor lowers the floor; only a sweep beyond the fees (the wallet's
// own money) does. Only for a live start: on paper, funding moves the live wallet's money, never the
// paper row's. → a number, or null before the start is fixed.
function floorQuote(s) {
  if (!s || !(s.since instanceof Date) || !finite(s.startQuote) || !(s.startQuote > 0)) return null;
  if (!(finite(s.budgetPct) && s.budgetPct > 0 && s.budgetPct <= MAX_BUDGET_PCT)) return null;
  const beyond = s.mode === 'live' ? Math.max(0, (s.outQuote ?? 0) - (s.feesInQuote ?? 0)) : 0;
  return s.startQuote * (1 - s.budgetPct / 100) - beyond;
}

// Spec 9: the capital less the floor, never below 0 and never above the capital. The capital defaults to the last valuation the
// agent stored on it. → a number, or null when either is unknown.
function budgetLeftQuote(s, capitalQuote = s ? s.capitalQuote : null) {
  const floor = floorQuote(s);
  if (floor === null || !finite(capitalQuote)) return null;
  return Math.max(0, Math.min(capitalQuote, capitalQuote - floor));
}

// What decideSignal and the risk checks take while support mode is on, started and allowed by the
// deployment (two keys, spec 3), from the deployment's settings (spec 7). Null otherwise: today's
// strategy, unchanged.
function supportOverlay(s, config) {
  if (!supportStarted(s) || !config.support || !config.support.allowed) return null;
  const c = config.support;
  return Object.freeze({ bandFeeMult: c.bandFeeMult, edgeBps: c.edgeBps, sellMult: c.sellMult, targetTokenPct: c.targetTokenPct, frontrunPct: c.frontrunPct });
}

// Spec 4.2: the active version's table (stage 1's when it has none) with support mode's
// trending_down row. The other rows stay the version's. A table that is not an object is returned
// as it is: rowFor reads every state of it as unknown, and nothing trades.
function supportTable(table) {
  const rows = table ?? STATE_TABLE;
  if (!isObject(rows)) return rows;
  return Object.freeze({ ...rows, trending_down: SUPPORT_TRENDING_DOWN });
}

// Spec 6.3: while support mode is on for the live row, the drawdown peak follows the capital less
// the fees it was given and kept: max(0, feesInQuote − outQuote), since a sweep counts against the
// fees first. Spending them never trips the kill. Any other time, the capital itself.
function peakBasisQuote({ support, mode, capitalQuote }) {
  if (supportStarted(support) && support.mode === 'live' && mode === 'live' && finite(capitalQuote)) return capitalQuote - Math.max(0, (support.feesInQuote ?? 0) - (support.outQuote ?? 0));
  return capitalQuote;
}

// Spec 6.3 with the ruled basis: how far one counted funding booking moves the stored drawdown peak.
// The basis is the capital less the fees kept, so the peak moves only by the part of the booking that
// is not fees: by -(the change in max(0, outQuote - feesInQuote)), from the counts before the booking
// to the counts after it. A fee that passes straight through (in, then out) moves it by 0; a sweep
// beyond the fees lowers it by the excess; money in that refills an earlier excess raises it back.
// `before` is readSupport's answer as it stood before the booking was counted; amount is signed
// (money in +, a sweep to the owner -). Anything but a live start moves by the amount, as with
// support mode off: funding and sweeps matter only for a live start (the plan's interpretation 13).
function fundingPeakDeltaQuote(before, amount) {
  if (!before || before.mode !== 'live' || !finite(amount)) return amount;
  const fees = before.feesInQuote ?? 0;
  const out = before.outQuote ?? 0;
  const beyond = (f, o) => Math.max(0, o - f);
  const after = amount >= 0 ? beyond(fees + amount, out) : beyond(fees, out - amount);
  return beyond(fees, out) - after;
}

module.exports = { fundingPeakDeltaQuote, readSupport, supportStarted, floorQuote, budgetLeftQuote, supportOverlay, supportTable, peakBasisQuote, OFF_REASONS, SUPPORT_TRENDING_DOWN };
