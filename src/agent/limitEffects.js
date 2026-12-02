'use strict';
const { inspect } = require('util');
const { getState, patchState } = require('../db/state');
const { noteCommand } = require('../db/commands');
const { clampLimits, runtimeLimitsOf } = require('../risk/limits');
const { emitStatus, corruptLimitsPause } = require('./commands');
const { lossEffects, lossTrips } = require('./checkContext');
const { strategyStateOf } = require('../strategy/versions');
const { rollbackDueOf } = require('./strategyRuntime');

// What the agent writes itself from its runtime limits, for tick.js: the stored limits re-clamped
// to the environment at start, the pause or kill a loss limit trips (with the rollback it makes
// due during probation), and the re-baseline a resume asked for.

// One per agent. → the functions tick.js and marketStep.js call.
function createLimitEffects({ db, config, log, now }) {
  // The environment only seeds the runtime limits on the first start. On every start the stored
  // ones are re-clamped to this environment's ceilings and floors, and a missing one is filled, so a
  // redeploy that lowers a HARD_ ceiling takes effect at once (final review item 1). A corrupt one
  // (not a finite number of its kind) is never replaced by the environment's value, which may be
  // less careful than the operator's (stage 1 parked M-3): it is left as it is, with an error log,
  // the limits_corrupt pause (kept from an earlier start if one is in force) and a status event. The
  // pause holds until a limits command leaves every limit valid.
  async function clampStoredLimits(state) {
    const { limits, changes, corrupt } = clampLimits(state.limits, config);
    if (changes.length) {
      await patchState(db, { limits });
      log.warn(`runtime limits re-clamped to the environment: ${changes.map((c) => `${c.key} ${c.from} -> ${c.to} (${c.why})`).join('; ')}`);
      await emitStatus(db, config, { reason: 'limits_clamped' });
    }
    if (!corrupt.length) return;
    const held = state.pauses && state.pauses.limits_corrupt;
    await patchState(db, { 'pauses.limits_corrupt': corruptLimitsPause(corrupt.map((c) => c.key), held ? held.at : new Date(now())) });
    const shown = corrupt.map((c) => `${c.key} ${inspect(c.value, { depth: 0, breakLength: Infinity, maxStringLength: 40 })} (${c.why})`);
    log.error(`stored runtime limits are corrupt: ${shown.join('; ')}; none is replaced by the environment's value, and trading is paused until a limits command sets them`);
    await emitStatus(db, config, { reason: 'limits_corrupt' });
  }

  // The risk checks' effects on the `mode` row (spec 5.2), written as lossTrips says: the daily
  // loss pauses until 00:00 UTC, the drawdown kills, and a pause already in force to that time or a
  // kill already stored is left as it is. During probation (stage 2 spec 4.3) a new pause or kill
  // also makes the rollback due: state.strategy.rollbackDue, with the trigger, goes in the same
  // patch, so a trip is never stored without its rollback; rollbackIfDue acts on it.
  async function applyEffects(effects, { mode, nowMs }) {
    if (!effects.length) return;
    const s = await getState(db, config);
    const trips = lossTrips({ pause: s.pauses && s.pauses.daily_loss, kill: s.kill }, effects, nowMs);
    if (!trips.pause && !trips.kill) return;
    const patch = {};
    if (trips.pause) patch['pauses.daily_loss'] = trips.pause;
    if (trips.kill) patch.kill = { ...trips.kill, by: 'agent' };
    if (strategyStateOf(s).probation && !rollbackDueOf(s)) {
      const limits = [trips.pause && 'daily_loss', trips.kill && 'drawdown'].filter(Boolean).join(' and ');
      patch['strategy.rollbackDue'] = { reason: `loss_limit: ${limits} on the ${mode} row`, at: new Date(nowMs) };
    }
    await patchState(db, patch);
    await emitStatus(db, config, { reason: 'risk' });
    log.warn([trips.pause, trips.kill].filter(Boolean).map((p) => p.reason).join('; '));
  }

  // The loss limits on every tick that has a valuation, whatever the engine proposes, so a loss
  // that builds while it waits still pauses or kills (and so stops funding too). Stored limits
  // that are not an object read as none (runtimeLimitsOf): each loss check then fails closed.
  async function lossLimits({ state, mode, portfolio, val, nowMs }) {
    await applyEffects(lossEffects({ capitalQuote: val.capitalQuote, portfolio, limits: runtimeLimitsOf(state), nowMs }), { mode, nowMs });
  }

  // A resume that cleared a kill or the daily-loss pause asked for a re-baseline of each portfolio
  // row there was (commands.js: `modes`). Each row is re-baselined at its own next valuation, here,
  // after rollDay and before the loss limits: its peak (drawdown) and/or day start (daily) become
  // its capital now, so the limit does not trip again on the same numbers. A mode not valued now
  // keeps its place in the flag until it is; the flag clears once every row is done. Each change
  // goes on the command's result under `rebaselined.<mode>` and out in a `status` event.
  // → the portfolio, re-baselined.
  async function rebaseline({ state, mode, portfolio, val, nowMs }) {
    const asked = state.rebaseline || {};
    const kinds = ['drawdown', 'daily'].filter((k) => asked[k] && Array.isArray(asked[k].modes) && asked[k].modes.includes(mode));
    if (!kinds.length || !Number.isFinite(val.capitalQuote)) return portfolio;
    const at = new Date(nowMs);
    const out = { ...portfolio };
    const patch = {};
    const byCommand = new Map();
    for (const k of kinds) {
      const field = k === 'drawdown' ? 'peakCapitalQuote' : 'dayStartCapitalQuote';
      const change = { field, from: portfolio[field], to: val.capitalQuote, at };
      out[field] = val.capitalQuote;
      const rest = asked[k].modes.filter((x) => x !== mode);
      patch[`rebaseline.${k}`] = rest.length ? { ...asked[k], modes: rest } : null;
      const id = asked[k].commandId;
      byCommand.set(id, { ...(byCommand.get(id) || {}), [k]: change });
      log.info(`re-baselined the ${mode} ${field} from ${change.from} to ${change.to} after resume #${id}`);
    }
    await patchState(db, patch);
    for (const [id, changes] of byCommand) {
      const cmd = await noteCommand(db, id, { [`rebaselined.${mode}`]: changes });
      const command = cmd ? { id: cmd.id, type: cmd.type, status: cmd.status, result: cmd.result } : { id, rebaselined: { [mode]: changes } };
      await emitStatus(db, config, { command, reason: 'rebaseline' });
    }
    return out;
  }

  return { clampStoredLimits, applyEffects, lossLimits, rebaseline };
}

module.exports = { createLimitEffects };
