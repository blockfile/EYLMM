'use strict';
const { STATE_ID } = require('../db/state');
const { emitEvent } = require('../db/events');
const { readSupport } = require('../engine/support');
const { refuse } = require('./commandShared');

// Support mode's runtime switch (support spec 3), and what turns it off. commands.js plans the
// `support` command with planSupport; a kill from any source turns support mode off in its own
// patch (supportOffPatch); a start or a stop goes out as a `support` event (emitSupport).

// The patch that turns support mode off, with when and why (one of OFF_REASONS), or {} when it is
// not on. A stored support that cannot be read is off already (spec 10), and is left as it is.
function supportOffPatch(state, reason, at) {
  const s = readSupport(state && state.support);
  if (!s || !s.on) return {};
  return { 'support.on': false, 'support.offAt': at, 'support.offReason': reason };
}

// `support` { on }. On, from off, stores a fresh document with no start yet: the tick fixes `since`,
// `startQuote` and `mode` at its next valuation (supportStep.js). The budget is SUPPORT_BUDGET_PCT
// now; the other settings are read on each decision. On while on and off while off change nothing
// (the budget is never refreshed). Off is always accepted. On is refused while the agent is
// killed: the kill turned support mode off, and only a resume ends it.
// → { patch, result, supportEvent? } or { reject }.
function planSupport(body, { state, config, at, by }) {
  const s = readSupport(state.support);
  const on = Boolean(s && s.on);
  if (body.on) {
    if (on) return { patch: {}, result: { on: true, unchanged: true } };
    if (state.kill) return refuse('killed', 'the agent is killed: resume it before support mode can be turned on');
    const { budgetPct } = config.support;
    return {
      patch: {
        support: {
          on: true, since: null, startQuote: null, budgetPct, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
          by: by || 'operator', at, offAt: null, offReason: null, fundingKeys: [],
        },
      },
      result: { on: true, budgetPct },
    };
  }
  if (!on) return { patch: {}, result: { on: false, unchanged: true } };
  return { patch: supportOffPatch(state, 'operator', at), result: { on: false, offReason: 'operator' }, supportEvent: true };
}

// The `support` event: state.support as stored. eventView renders it as GET /api/status → support.
// → its seq.
async function emitSupport(db) {
  const doc = await db.collection('state').findOne({ _id: STATE_ID }, { projection: { support: 1 } });
  return emitEvent(db, 'support', { support: doc && doc.support !== undefined ? doc.support : null });
}

module.exports = { planSupport, supportOffPatch, emitSupport };
