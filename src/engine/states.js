'use strict';

// Spec 5.1 step 7. Claude's clamped suggest multiplies in after these.
// thresholdMult null means n/a: the state never trades, so no threshold applies.
const row = (thresholdMult, sizeMult, allowBuys, allowSells) => Object.freeze({ thresholdMult, sizeMult, allowBuys, allowSells });

const STATE_TABLE = Object.freeze({
  calm: row(1, 1, true, true),
  trending_up: row(1.25, 0.75, true, true),
  trending_down: row(1.5, 0.5, false, true),
  thin: row(1.5, 0.5, true, true),
  volatile: row(2, 0.5, true, true),
  manipulated: row(null, 0, false, false),
  unknown: row(null, 0, false, false),
});

// Most careful first: the order the rules, the merge, the summary and the track record all rank by.
const STATE_ORDER = Object.freeze(['manipulated', 'unknown', 'volatile', 'thin', 'trending_down', 'trending_up', 'calm']);

const NEVER_TRADE = Object.freeze(['manipulated', 'unknown']);
const has = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);

// The row for a state. `table` is the active strategy version's (stage 2 spec 3.1: strategyOf's
// `table`); left out or null, stage 1's STATE_TABLE. A table sets the five learnable rows only:
// manipulated and unknown always get the fixed never-trade rows above, and a state the table does
// not name gets the unknown row, so a malformed table fails closed.
function rowFor(state, table = STATE_TABLE) {
  if (NEVER_TRADE.includes(state)) return STATE_TABLE[state];
  const rows = table ?? STATE_TABLE;
  return has(rows, state) ? rows[state] : STATE_TABLE.unknown;
}

module.exports = { STATE_TABLE, STATE_ORDER, rowFor };
