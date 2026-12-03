'use strict';
const { inspect } = require('util');
const { getState, patchState } = require('../db/state');
const { noteCommand } = require('../db/commands');
const { clampLimits, runtimeLimitsOf } = require('../risk/limits');
const { emitStatus, corruptLimitsPause } = require('./commands');
const { lossEffects, lossTrips } = require('./checkContext');
const { strategyStateOf } = require('../strategy/versions');
const { rebaselineExpired, commandIdsOf, rollbackDueOf } = require('./commandShared');
const { tradingOf } = require('../exec/portfolio');
const { getPortfolio, savePortfolio, setTradingTrips } = require('../db/portfolio');

// The trading part's trips (stage 3 spec §A8.5): each kind a loss effect trips, kept in force on the
// row (`trading.tripped`) as the total's pause and kill are kept in the state.
const tripKind = (e) => (e.kill ? 'drawdown' : 'daily_loss');
const trippedOf = (p) => ({ ...((p && p.trading && p.trading.tripped) || {}) });
const without = (tripped, kind) => {
  const out = { ...(tripped || {}) };
  delete out[kind];
  return out;
};

// The probation in force, as the key the trading part records (`<activeId>@<until>`), or null.
function probationKeyOf(state) {
  const { activeId, probation } = strategyStateOf(state);
  if (!probation) return null;
  const until = new Date(probation.until);
  return `${activeId}@${Number.isFinite(until.getTime()) ? until.toISOString() : String(probation.until)}`;
}

// Stage 3 spec §A8.5 (Task 12 review, final review I1): a probation is judged on its own losses. On
// its first valuation on a row that has had a band book (one now, or `p.bands` from an earlier one),
// the trading part's day start and peak become its measure and its trips are cleared; the row keeps
// which probation that was (`trading.probation`), so it happens once, and while the key is there a
// book that closes and reopens keeps the part's own baselines (rollTrading). So a probation that
// starts while the book is closed is judged from its own start too, never on the total's day start or
// peak that band P&L from before the close moved. Once that probation is over the key goes, and a row
// with no book mirrors the total again. A row that never had a band book keeps stage 2's rule: no key,
// and the total judges the rollback. The total's baselines are not touched: its limits still pause
// and kill on every loss. A row whose book the live close ended (closePaperBook drops `trading` and
// keeps `bands`) has no trading part while the book stays closed: it mirrors the row (tradingOf), and
// a probation starting then keys and re-baselines a part built from that mirror (final review round
// 2, I1). Nothing else makes one: with no key to set, such a row is left as it is.
function probationBaselines(state, p, val, hasBook) {
  const t = p.trading || (p.bands ? tradingOf(p) : null);
  if (!t) return p;
  const key = probationKeyOf(state);
  const hadBook = hasBook || Boolean(p.bands);
  // On a row that never had a book, a key of another probation is dropped too: the part judges a
  // rollback only for the probation that re-baselined it (lossLimits).
  const stale = t.probation !== undefined && t.probation !== key;
  if (key === null || (!hadBook && stale)) {
    if (t.probation === undefined) return p;
    const { probation, ...trading } = t;
    return { ...p, trading };
  }
  if (!hadBook || t.probation === key || !Number.isFinite(val.tradingMeasureQuote)) return p;
  const m = val.tradingMeasureQuote;
  return { ...p, trading: { ...t, dayStartCapitalQuote: m, peakCapitalQuote: m, tripped: {}, probation: key } };
}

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
  // kill already stored is left as it is. During probation (stage 2 spec 4.3) a rollback is due when
  // the measure of the row the swaps trade on trips (stage 3 spec §A8.5): with no band book
  // (`rollbackEffects` null) that is the total, and only a new pause or kill makes it due, as in
  // stage 2; with a book it is the trading part's own measure (`rollbackEffects`), and a trip on the
  // total alone never makes it due. state.strategy.rollbackDue, with the trigger, goes in the same
  // patch as the trip, so a trip is never stored without its rollback; rollbackIfDue acts on it.
  async function applyEffects(effects, { mode, nowMs, rollbackEffects = null }) {
    const tradingTrip = Array.isArray(rollbackEffects) && rollbackEffects.length > 0;
    if (!effects.length && !tradingTrip) return;
    const s = await getState(db, config);
    const trips = lossTrips({ pause: s.pauses && s.pauses.daily_loss, kill: s.kill }, effects, nowMs);
    const patch = {};
    if (trips.pause) patch['pauses.daily_loss'] = trips.pause;
    if (trips.kill) patch.kill = { ...trips.kill, by: 'agent' };
    const rollbackTrip = rollbackEffects === null ? Boolean(trips.pause || trips.kill) : tradingTrip;
    if (rollbackTrip && strategyStateOf(s).probation && !rollbackDueOf(s)) {
      const fx = rollbackEffects === null ? [trips.pause && { pause: true }, trips.kill && { kill: true }].filter(Boolean) : rollbackEffects;
      const limits = [fx.some((e) => e.pause) && 'daily_loss', fx.some((e) => e.kill) && 'drawdown'].filter(Boolean).join(' and ');
      patch['strategy.rollbackDue'] = { reason: `loss_limit: ${limits} on the ${mode} row${rollbackEffects === null ? '' : '\'s trading part'}`, at: new Date(nowMs) };
    }
    if (!Object.keys(patch).length) return;
    await patchState(db, patch);
    await emitStatus(db, config, { reason: 'risk' });
    log.warn([trips.pause && trips.pause.reason, trips.kill && trips.kill.reason, patch['strategy.rollbackDue'] && patch['strategy.rollbackDue'].reason].filter(Boolean).join('; '));
  }

  // The loss limits on every tick that has a valuation, whatever the engine proposes, so a loss
  // that builds while it waits still pauses or kills (and so stops funding too), on the total
  // capital (spec 5.2). Stored limits that are not an object read as none (runtimeLimitsOf): each
  // loss check then fails closed. With a band book, or while the trading part carries the key of the
  // probation that re-baselined it (the book closed meanwhile: its measure is then the total, its
  // baselines still its own), the trading part's measure runs too, on its own baselines (stage 3 spec
  // §A8.5, Plan ruling 1, Task 12 re-review 2), and only it can make a probation's rollback due:
  // a trip of a kind not already in force on the stored row (`trading.tripped`, the ledger of record:
  // step 9 saved it just before). A breach that stands is not a new trip, so it neither rolls back a
  // probation that started after it nor sets a refused rollback again on every tick. The state is
  // written before the new trips are kept on the row: a crash between the two makes the trip new
  // again on the next tick, so it is never lost. A stored row that cannot be read counts no trip in
  // force, so the total's effects always go in; a trip that cannot be kept is logged, and found new
  // again next time. Only each new kind under `trading.tripped` is written (an older copy passed in, or
  // a failed read, never overwrites the row or another kind), except when no row is stored yet: the
  // one passed in is saved, its trips with it.
  // → { rollbackEffects: the new trips (null when the total judges the rollback), portfolio: the row
  // with its trips }.
  async function lossLimits({ state, mode, portfolio, val, nowMs, hasBook = false }) {
    const limits = runtimeLimitsOf(state);
    const total = lossEffects({ capitalQuote: val.capitalQuote, portfolio, limits, nowMs });
    if (!hasBook && !(portfolio.trading && portfolio.trading.probation)) {
      await applyEffects(total, { mode, nowMs });
      return { rollbackEffects: null, portfolio };
    }
    const trading = tradingOf(portfolio);
    let inForce = {};
    try {
      inForce = trippedOf(await getPortfolio(db, mode));
    } catch (err) {
      log.error(`the ${mode} row's trading trips in force could not be read, so none counts as in force this tick: ${err.message}`);
    }
    const fresh = lossEffects({ capitalQuote: val.tradingMeasureQuote, portfolio: trading, limits, nowMs }).filter((e) => !inForce[tripKind(e)]);
    await applyEffects(total, { mode, nowMs, rollbackEffects: fresh });
    if (!fresh.length) return { rollbackEffects: fresh, portfolio };
    const kinds = [...new Set(fresh.map(tripKind))];
    const tripped = { ...trippedOf(portfolio), ...inForce };
    for (const k of kinds) tripped[k] = true;
    const out = { ...portfolio, trading: { ...trading, tripped } };
    try {
      if (!(await setTradingTrips(db, mode, kinds))) await savePortfolio(db, mode, out);
    } catch (err) {
      log.error(`the ${mode} row's new trading trips could not be kept, and count as new again next time: ${err.message}`);
      return { rollbackEffects: fresh, portfolio };
    }
    return { rollbackEffects: fresh, portfolio: out };
  }

  // A resume that cleared a kill or the daily-loss pause asked for a re-baseline of each portfolio
  // row there was (commands.js: `modes`). Each row is re-baselined at its own next valuation, here,
  // after rollDay and before the loss limits: its peak (drawdown) and/or day start (daily) become
  // its capital now, so the limit does not trip again on the same numbers. A mode not valued now
  // keeps its place in the flag until it is, for 24 h from the latest resume (REBASELINE_MAX_AGE_MS):
  // a kind older than that is dropped, the rows it never reached keeping their old baseline. The
  // flag clears once every row is done. Each change goes on the results of the commands the flag
  // stands for (`commandIds`) under `rebaselined.<mode>`, and out in a `status` event.
  // → { portfolio, commit }: the portfolio, re-baselined, and the async `commit` that clears the
  // flag, notes the commands and sends the status. The caller runs it once the portfolio is saved:
  // a crash before that leaves the flag, and the next tick re-baselines again (s1b-44).
  // On a row that has had a band book (`hasBook`, or `bands` on the row) a probation's first valuation
  // also re-baselines the trading part, and a probation that is over has its key dropped
  // (probationBaselines); the row carries that in the save, so it needs no commit.
  async function rebaseline({ state, mode, portfolio: given, val, nowMs, hasBook = false }) {
    const portfolio = probationBaselines(state, given, val, hasBook);
    const asked = state.rebaseline || {};
    const patch = {};
    const expired = [];
    const kinds = [];
    for (const k of ['drawdown', 'daily']) {
      const flag = asked[k];
      if (!flag || !Array.isArray(flag.modes)) continue;
      if (rebaselineExpired(flag, nowMs)) {
        patch[`rebaseline.${k}`] = null;
        expired.push({ kind: k, ids: commandIdsOf(flag), modes: flag.modes });
      } else if (flag.modes.includes(mode)) kinds.push(k);
    }
    const dropExpired = () => {
      for (const e of expired) {
        log.warn(`dropped the ${e.kind} re-baseline asked by resume ${e.ids.map((id) => `#${id}`).join(', ')}: ${e.modes.join(', ')} not valued within 24 h of it, so that row keeps its old baseline`);
      }
    };
    const valued = kinds.length && Number.isFinite(val.capitalQuote);
    if (!valued && !expired.length) return { portfolio, commit: async () => {} };
    const at = new Date(nowMs);
    const out = { ...portfolio };
    const byCommand = new Map();
    if (valued) {
      for (const k of kinds) {
        const field = k === 'drawdown' ? 'peakCapitalQuote' : 'dayStartCapitalQuote';
        const change = { field, from: portfolio[field], to: val.capitalQuote, at };
        out[field] = val.capitalQuote;
        // Stage 3 spec §A8.5: the trading part's baselines are re-baselined by the same command, at
        // the same valuation, to its own measure (left as they are when it is unknown), and the trip
        // that baseline measured is no longer in force.
        if (out.trading && Number.isFinite(val.tradingMeasureQuote)) {
          out.trading = { ...out.trading, [field]: val.tradingMeasureQuote };
          if (out.trading.tripped) out.trading.tripped = without(out.trading.tripped, k === 'drawdown' ? 'drawdown' : 'daily_loss');
        }
        const rest = asked[k].modes.filter((x) => x !== mode);
        patch[`rebaseline.${k}`] = rest.length ? { ...asked[k], modes: rest } : null;
        for (const id of commandIdsOf(asked[k])) byCommand.set(id, { ...(byCommand.get(id) || {}), [k]: change });
      }
    }
    async function commit() {
      dropExpired();
      await patchState(db, patch);
      for (const [id, changes] of byCommand) {
        for (const k of Object.keys(changes)) log.info(`re-baselined the ${mode} ${changes[k].field} from ${changes[k].from} to ${changes[k].to} after resume #${id}`);
        const cmd = await noteCommand(db, id, { [`rebaselined.${mode}`]: changes });
        const command = cmd ? { id: cmd.id, type: cmd.type, status: cmd.status, result: cmd.result } : { id, rebaselined: { [mode]: changes } };
        await emitStatus(db, config, { command, reason: 'rebaseline' });
      }
    }
    return { portfolio: out, commit };
  }

  return { clampStoredLimits, applyEffects, lossLimits, rebaseline };
}

module.exports = { createLimitEffects };
