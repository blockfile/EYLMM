'use strict';
const { getState, patchState } = require('../db/state');
const { emitStatus, applyRollback } = require('./commands');
const { strategyForVersion } = require('./shadow');
const { PARAMS, baselineParams, widenings, validateParams, strategyOf } = require('../strategy/params');
const { getVersion, versionsWithStatus, setVersionStatus, strategyStateOf, BASELINE_ID } = require('../strategy/versions');

// The strategy versions as the agent runs them (stage 2 spec 3, 4), for tick.js: v1.0's warnings
// at start, the version documents reconciled with state.strategy at start, the active version
// loaded each tick, the shadow version's view, and the rollback a loss limit made due during
// probation.

// Stage 2 spec 4.3: the rollback a loss limit made due during probation, stored in state.strategy.
const rollbackDueOf = (state) => (state && state.strategy && state.strategy.rollbackDue) || null;
// The stage 1 environment variables that seed v1.0's params (stage 2 spec 3.1).
const STAGE1_ENV = Object.freeze({
  edgeBps: 'EDGE_BPS', refHalflifeMin: 'REF_HALFLIFE_MIN', targetTokenPct: 'TARGET_TOKEN_PCT',
  volHigh: 'VOL_HIGH', thinImpactBps: 'THIN_IMPACT_BPS', trendPct: 'TREND_PCT',
});
// Stage 2 spec 3.1, for init() to log once per start. v1.0 is seeded once from the environment and
// never rewritten: a v1.0 value outside its built-in range widened that range (rangesFor), and a
// stage 1 value changed since has no effect (v1.0's is in force). One warning each.
function baselineWarnings(config, v1Params) {
  const out = [];
  const envKeys = new Map(PARAMS.map((p) => [p.name, p.envKey]));
  for (const w of widenings(config, v1Params)) {
    const [lo, hi] = w.from;
    const which = w.narrowed ? `LEARN_RANGE_${envKeys.get(w.name)} ${lo},${hi}` : `its built-in range ${lo} to ${hi}`;
    out.push(`strategy baseline v1.0: ${w.name} ${w.value} is outside ${which}; the range is widened to include it`);
  }
  const env = baselineParams(config);
  for (const [name, envName] of Object.entries(STAGE1_ENV)) {
    if (env[name] !== v1Params[name]) {
      out.push(`${envName} is ${env[name]}, but the stored baseline v1.0 has ${name} ${v1Params[name]}: v1.0's value is in force (the environment seeds v1.0 once, at the first start)`);
    }
  }
  return out;
}

// One per agent. It keeps what the agent last loaded; init() gives it the stored v1.0 and the
// ranges built around it (setBaseline). → the functions tick.js calls.
function createStrategyRuntime({ db, config, log, now }) {
  // The strategy (stage 2 spec 3.1, 3.2). Every stored version is validated against `ranges` when
  // it is read. init() sets `ranges` (baselineRanges: around the stored v1.0) and `baselineStrategy`
  // (the stored v1.0, run until a version loads). `running` is what the last tick ran ({ id, view }),
  // `loaded` the last version that passed validation, `refusedId` the active id refused last
  // (reported once, not every tick).
  let ranges = null;
  let baselineStrategy = null;
  let loaded = null;
  let running = null;
  let refusedId = null;
  let strategyState = strategyStateOf(null);
  // Stage 2 spec 4.2: the shadow version's runtime view, by id (strategy null: refused).
  let shadowCache = { id: null, strategy: null };

  // init(), once the stored v1.0 has passed its ranges: those ranges, and v1.0 as the version that
  // runs until one loads.
  function setBaseline(v1Ranges, v1) {
    ranges = v1Ranges;
    baselineStrategy = Object.freeze({ id: BASELINE_ID, view: strategyOf(v1.params) });
  }

  // A strategy write is the state first, then each version (no transaction), and the agent's own
  // rollback has no saved plan to finish: one cut short leaves version documents that disagree with
  // state.strategy.activeId, such as two `active` ones (final review item 8). At start the document
  // of the active id is made the only `active` one, and the active id's becomes `active` if it is
  // not; each change logged. Any other `active` activated after the active id's version was the
  // version a cut-short rollback to it demoted: it becomes `rolled_back` with the reason, so a later
  // rollback with no target (rollbackTargetOf: the version retired last) never resolves to the
  // version that breached (stage 2 parked item 2). Any other becomes `retired` (an activation cut
  // short, whose saved plan finishes it). Idempotent, so a retried init changes nothing more. The
  // state is what the agent trades by, so it decides.
  async function reconcileVersions(activeId) {
    const why = `state.strategy.activeId is ${activeId}`;
    const doc = await getVersion(db, activeId);
    const activeSince = doc && doc.activatedAt ? new Date(doc.activatedAt).getTime() : null;
    for (const v of await versionsWithStatus(db, ['active'])) {
      if (v._id === activeId) continue;
      const at = new Date(now());
      if (activeSince !== null && v.activatedAt && new Date(v.activatedAt).getTime() > activeSince) {
        const cutShort = `a rollback to ${activeId} was cut short`;
        await setVersionStatus(db, v._id, 'rolled_back', { reason: `reconciled at start: ${cutShort}`, at });
        log.warn(`version ${v._id}: active -> rolled_back at start (${why}: ${cutShort})`);
      } else {
        await setVersionStatus(db, v._id, 'retired', { at });
        log.warn(`version ${v._id}: active -> retired at start (${why})`);
      }
    }
    if (doc && doc.status !== 'active') {
      await setVersionStatus(db, activeId, 'active', { at: new Date(now()) });
      log.warn(`version ${activeId}: ${doc.status} -> active at start (${why})`);
    }
  }

  // Each tick, after commands and before the reference price (stage 2 spec 3.2): the version named
  // by state.strategy.activeId, read again only when that id changes (versions are immutable). One
  // that is missing or fails validateParams is refused (spec 3.1, 10): an error log and a status
  // event, once per refusal, and the agent stays on the version it ran last, or on the baseline
  // built from this environment when none has loaded yet. → { id, view }: view is strategyOf(params).
  async function loadStrategy(state) {
    strategyState = strategyStateOf(state);
    const { activeId } = strategyState;
    const keep = loaded || baselineStrategy;
    if (loaded && loaded.id === activeId) {
      refusedId = null;
      running = loaded;
      return running;
    }
    if (activeId === refusedId) {
      running = keep;
      return running;
    }
    const version = await getVersion(db, activeId);
    let check;
    try {
      check = version ? validateParams(version.params, ranges) : { ok: false, errors: ['no such version'] };
    } catch (err) {
      check = { ok: false, errors: [`validation failed: ${err.message}`] };
    }
    if (check.ok) {
      loaded = { id: activeId, view: strategyOf(version.params) };
      refusedId = null;
      running = loaded;
      log.info(`strategy ${activeId} in use`);
      return running;
    }
    refusedId = activeId;
    running = keep;
    log.error(`strategy ${activeId} refused: ${check.errors.join('; ')}; staying on ${keep.id}`);
    await emitStatus(db, config, { reason: 'strategy_invalid' });
    return running;
  }

  // The version this agent ran on its last tick (null before the first), and the shadow and
  // probation it last read from state.strategy. For tests and for Task 5's shadow.
  function strategyView() {
    return { activeId: running ? running.id : null, shadowId: strategyState.shadowId, probation: strategyState.probation };
  }

  // The shadow version's runtime view (stage 2 spec 4.2), read once per id (a version's params never
  // change) and validated as loadStrategy validates the active one: against `ranges`, built around
  // the stored v1.0 (spec 3.1). A version that is missing or fails is refused once, with an error
  // log and a status event, and no shadow runs for it. → the view, or null.
  async function loadShadow(id) {
    if (shadowCache.id === id) return shadowCache.strategy;
    const out = strategyForVersion(await getVersion(db, id), ranges);
    shadowCache = { id, strategy: out.ok ? out.strategy : null };
    if (!out.ok) {
      log.error(`shadow version ${id} refused: ${out.errors.join('; ')}; no shadow runs`);
      await emitStatus(db, config, { reason: 'strategy_invalid' });
    }
    return shadowCache.strategy;
  }

  // Stage 2 spec 4.3: the rollback a loss limit made due during probation (applyEffects stored
  // state.strategy.rollbackDue with the pause or kill), applied through applyRollback to
  // probation.previousId; the version's reason and the learning `rolled_back` event carry the
  // trigger. It acts on the stored marker: after step 9 and after step 12 for this tick's own
  // trips, and before any command at the start of each tick and of start(), so a rollback that a
  // failure or a crash cut short is tried again before a probation_pass queued meanwhile could end
  // the probation. An applied rollback writes state.strategy whole, without the marker. A previous
  // version that fails the agent's ranges (invalid_params: a LEARN_RANGE_* narrowed during the
  // probation) is replaced by v1.0, which the ranges are built around, unless v1.0 is the version
  // on probation (stage 2 parked item 1). Any other refusal is final (the same state gives the same
  // refusal), and so is a refused fallback and a probation that has ended: the marker is cleared,
  // with an error log. A throw leaves it for the next try. → the state as it now is.
  async function rollbackIfDue({ state = null, nowMs }) {
    const s = state || (await getState(db, config));
    const due = rollbackDueOf(s);
    if (!due) return s;
    const { activeId, probation } = strategyStateOf(s);
    // applyRollback does not check for a probation itself (it would roll back to the version
    // retired last), so it is called only while one is in force.
    if (!probation) {
      log.error(`${due.reason}: a rollback was due, but no probation is in force any more; none is made`);
      return patchState(db, { 'strategy.rollbackDue': null });
    }
    const what = `${due.reason} during ${activeId}'s probation`;
    // One try, to `toId` (null: the probation's previous version). → its outcome, or null when it
    // threw, which leaves the marker for the next tick.
    const attempt = async (toId) => {
      try {
        return await applyRollback({ db, config, nowMs, reason: due.reason, by: 'agent', toId });
      } catch (err) {
        log.error(`${what}: rolling back to ${toId || probation.previousId} failed: ${err.message}; tried again on the next tick`);
        return null;
      }
    };
    let out = await attempt(null);
    if (!out) return getState(db, config);
    const refusal = (outcome, to, too = '') => `${what}: the rollback to ${to} was refused${too} (${outcome.result.code}): ${outcome.result.message}`;
    if (out.status !== 'applied' && out.result.code === 'invalid_params' && activeId !== BASELINE_ID && probation.previousId !== BASELINE_ID) {
      log.error(`${refusal(out, probation.previousId)}; rolling back to ${BASELINE_ID} instead`);
      out = await attempt(BASELINE_ID);
      if (!out) return getState(db, config);
      if (out.status !== 'applied') {
        log.error(refusal(out, BASELINE_ID, ' too'));
        return patchState(db, { 'strategy.rollbackDue': null });
      }
    } else if (out.status !== 'applied') {
      log.error(refusal(out, probation.previousId));
      return patchState(db, { 'strategy.rollbackDue': null });
    }
    let after = await getState(db, config);
    if (rollbackDueOf(after)) after = await patchState(db, { 'strategy.rollbackDue': null });
    log.warn(`${what}: rolled back to ${strategyStateOf(after).activeId}`);
    return after;
  }

  return { setBaseline, reconcileVersions, loadStrategy, strategyView, loadShadow, rollbackIfDue };
}

module.exports = { createStrategyRuntime, baselineWarnings, rollbackDueOf };
