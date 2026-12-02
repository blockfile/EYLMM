'use strict';
const { BANDS_DEFAULT } = require('../db/state');

// Band and post statuses, the band mode, and what removes or holds the bands (stage 3 spec §A2,
// §A9), pure. bandsStateOf supplies the defaults for state documents older than stage 3. BANDS_DEFAULT
// lives in src/db/state.js (the learner loads that file and must load no band code).

const BAND_STATUSES = Object.freeze(['pending_mint', 'live', 'pending_burn', 'unknown', 'removed', 'failed']);
const COUNTED = Object.freeze(['pending_mint', 'live', 'pending_burn', 'unknown']); // the guard counts these (§A5.2)
const IN_POOL = Object.freeze(['live', 'pending_burn']); // positions that hold principal
const POST_STATUSES = Object.freeze(['pending', 'landed', 'reverted', 'dropped', 'refused', 'unresolved']);
const MOVES = Object.freeze({
  pending_mint: ['live', 'failed', 'unknown'],
  live: ['pending_burn', 'removed', 'unknown'],
  pending_burn: ['removed', 'live', 'unknown'],
  unknown: ['live', 'removed', 'failed'],
  removed: [],
  failed: [],
});
const UNVALUED_ALERT_MS = 60_000; // §A8.6: the first alert
const UNVALUED_REMOVE_MS = 600_000; // §A8.6: every band removed, and the row values again
const UNVALUED_REPEAT_MS = 600_000; // §A8.6: the alert repeats every 10 min
const REMOVAL_ALERT_MS = 300_000; // §A9: a blocked removal's alert repeats every 5 min

const canMoveBand = (from, to) => Boolean(MOVES[from] && MOVES[from].includes(to));
const inForce = (p, nowMs) => Boolean(p) && (!p.until || new Date(p.until).getTime() > nowMs);

function bandsStateOf(state) {
  const s = state || {};
  return { ...BANDS_DEFAULT, ...(s.bands || {}), on: !(s.switches && s.switches.bands === false) };
}

// The band mode (spec §A2's table). Part A has paper or off; live is Part B's.
function bandModeOf({ state, swapMode, poolCheck }) {
  const bs = bandsStateOf(state);
  if (poolCheck && !poolCheck.ok) return { mode: 'off', why: poolCheck.why };
  if (!bs.on) return { mode: 'off', why: 'bands_off' };
  if (bs.hold) return { mode: 'off', why: 'hold' };
  if (swapMode === 'live') return { mode: 'off', why: 'live_swaps' };
  return { mode: 'paper', why: null };
}

// What removes every band (spec §A9), first match: a removal already due, a kill, the daily-loss or
// limits_corrupt pause, a manipulated or unknown state, a book unvalued for 600 s, bands_off, a hold,
// an unusable pool, or a cap of 0. `effective` is null with no read: stale data is not a trigger.
// returnCapital: the capital goes back once nothing is counted (bands_off, a cap of 0).
function removalTrigger({ state, band = {}, limits, effective, nowMs }) {
  const s = state || {};
  const bs = bandsStateOf(s);
  const pauses = s.pauses || {};
  if (bs.removeDue) return { reason: bs.removeDue.reason, returnCapital: Boolean(bs.removeDue.returnCapital) };
  if (s.kill) return { reason: 'kill', returnCapital: false };
  if (inForce(pauses.daily_loss, nowMs)) return { reason: 'daily_loss', returnCapital: false };
  if (inForce(pauses.limits_corrupt, nowMs)) return { reason: 'limits_corrupt', returnCapital: false };
  if (effective && (effective.state === 'manipulated' || effective.state === 'unknown')) return { reason: `state_${effective.state}`, returnCapital: false };
  if (bs.unvaluedSince && nowMs - new Date(bs.unvaluedSince).getTime() >= UNVALUED_REMOVE_MS) return { reason: 'book_unvalued', returnCapital: false };
  if (band.why === 'bands_off') return { reason: 'bands_off', returnCapital: true };
  if (band.why === 'hold') return { reason: (bs.hold && bs.hold.reason) || 'hold', returnCapital: false };
  if (band.why && band.why.startsWith('pool_')) return { reason: band.why, returnCapital: false };
  if (limits && limits.bandsMaxPct === 0) return { reason: 'max_pct_zero', returnCapital: true };
  return null;
}

// What holds the bands as they are, with no placement or re-centre (spec §A9): an operator, barred or
// Claude pause, Claude's pause_minutes, a due rollback, no valued read, an unvaluable book, or a live
// trade or trading-wallet send not yet settled (review I1).
function bandHolds({ state, nowMs, effective, hasValuation, unvalued, tradePending }) {
  const s = state || {};
  const pauses = s.pauses || {};
  const out = [];
  for (const k of ['operator', 'barred', 'claude']) if (inForce(pauses[k], nowMs)) out.push(`pause_${k}`);
  if (effective && effective.suggest && Number(effective.suggest.pause_minutes) > 0) out.push('claude_pause');
  if (s.strategy && s.strategy.rollbackDue) out.push('rollback_due');
  if (!hasValuation) out.push('no_read');
  if (unvalued) out.push('book_unvalued');
  if (tradePending) out.push('trade_pending');
  return out;
}

module.exports = {
  BAND_STATUSES, COUNTED, IN_POOL, POST_STATUSES, BANDS_DEFAULT, UNVALUED_ALERT_MS, UNVALUED_REMOVE_MS, UNVALUED_REPEAT_MS, REMOVAL_ALERT_MS,
  canMoveBand, bandsStateOf, bandModeOf, removalTrigger, bandHolds,
};
