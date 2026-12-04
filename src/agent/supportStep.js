'use strict';
const { getState, patchState } = require('../db/state');
const { readSupport, supportStarted, floorQuote } = require('../engine/support');
const { emitStatus } = require('./commands');
const { supportOffPatch, emitSupport } = require('./supportCommands');

// Support mode on each tick (support spec 3, 6.2, 10). It runs after steps 3-10 and before funding
// or any decision, on this tick's valuation of the row the agent trades on: the capital the
// daily-loss check values (`m.val.capitalQuote`). In order:
// - off, absent, or a document that cannot be read: nothing (it is off);
// - a kill: off, `kill` (every kill turns it off in its own write; this catches one that did not);
// - the deployment key taken away (SUPPORT_MODE_ALLOWED): off, `not_allowed`;
// - started on the other row (paper <-> live): off, `mode_changed`, since its start was that row's;
// - no valuation, a send not yet settled, or a capital that is not a number: left as it is (this
//   tick does not trade either);
// - switched on and not started: the start is fixed now, at chain time, from this capital and mode;
// - the capital at or below the floor (the budget and the claimed fees spent): off, `budget_spent`;
// - else the capital is kept on it, for the public status's budgetLeftQuote.
// A start and each stop write a `support` event and a `status` (reason 'support'), and a log line
// with enum values and numbers only. → the state, read again when it changed.
function createSupportStep({ db, config, log }) {
  async function announce(level, message) {
    await emitSupport(db);
    await emitStatus(db, config, { reason: 'support' });
    log[level](message);
    return getState(db, config);
  }

  async function off(state, reason, nowMs, capitalQuote = null) {
    const patch = supportOffPatch(state, reason, new Date(nowMs));
    if (capitalQuote !== null) patch['support.capitalQuote'] = capitalQuote;
    await patchState(db, patch);
    return announce('warn', `support mode off: ${reason}`);
  }

  return async function supportStep({ state, mode, nowMs, m, settled }) {
    const s = readSupport(state.support);
    if (!s || !s.on) return state;
    if (state.kill) return off(state, 'kill', nowMs);
    if (!config.support.allowed) return off(state, 'not_allowed', nowMs);
    if (supportStarted(s) && s.mode !== mode) return off(state, 'mode_changed', nowMs);
    const capital = m && m.val ? m.val.capitalQuote : NaN;
    if (!settled || !Number.isFinite(capital)) return state;
    if (!supportStarted(s)) {
      if (!(capital > 0)) return state;
      await patchState(db, {
        'support.since': new Date(m.read.blockTime * 1000), 'support.startQuote': capital, 'support.mode': mode, 'support.capitalQuote': capital,
      });
      return announce('info', `support mode on: ${mode} capital ${capital}, budget ${s.budgetPct}%`);
    }
    if (capital <= floorQuote(s)) return off(state, 'budget_spent', nowMs, capital);
    if (capital !== s.capitalQuote) return patchState(db, { 'support.capitalQuote': capital });
    return state;
  };
}

module.exports = { createSupportStep };
