'use strict';
const { getVersions, versionsWithStatus, strategyStateOf, rangesAround, checkVersionParams, rollbackRefusal, latestRetired, BASELINE_ID } = require('../strategy/versions');
const { switchesSideOn } = require('../strategy/params');
const { readSupport } = require('../engine/support');
const { STRATEGY_TYPES, refuse, actor, rollbackDueOf } = require('./commandShared');

// The strategy commands' planner (stage 2 spec 4.1, 4.3, 9), for commands.js: the plan each
// strategy command makes from the state and the version documents, the replay of a plan saved
// before a crash, and the versions a plan is made from (strategyContext).

const HOUR_MS = 3_600_000;
const timeOf = (d) => (d ? new Date(d).getTime() : 0);
// One version's status change at `at` (the agent's clock, saved in the plan so a replay writes the
// same time); `extra` is what setVersionStatus sets with it (a `reason`).
const move = (v, to, at, extra = {}) => ({ id: v._id, from: v.status, to, extra: { ...extra, at } });

// While it is due, nothing may end the probation or replace the version but the rollback itself
// (final review item 2): a pass would end the probation the rollback needs, an activation would
// start another on top of the breaching version.
const REFUSED_WHILE_DUE = ['strategy_probation_pass', 'strategy_activate'];
const dueRefusal = (st, due) => refuse('rollback_due', `a rollback of ${st.activeId} is due (${due.reason}): the agent applies it first`);

// A strategy command's plan: the state.strategy it leaves (written whole, so a stage 1 state
// document gets one too; `changes` null leaves the state alone), the pointers it was planned from
// (`from`, which a replay checks), each version's status change, the command's result, and its
// `learning` event.
function strategyPlan(st, writes, changes, learning) {
  const strategy = { ...st, ...(changes || {}) };
  return {
    patch: changes ? { strategy } : {},
    from: st,
    writes,
    result: { versions: writes.map(({ id, from, to }) => ({ id, from, to })), strategy },
    learning: { versionId: null, cycleId: null, detail: null, ...learning },
  };
}

// state.strategy's pointers, comparable: the active version, the shadow and its start, probation.
const pointersOf = (s) => JSON.stringify([s.activeId, s.shadowId || null, timeOf(s.shadowStartedAt), s.probation ? [s.probation.previousId, timeOf(s.probation.until)] : null]);

// A plan saved before a crash is the command's decision, replayed as it was made even when the
// environment changed since (Task 4). But only on the state.strategy it was planned from, or on the
// one it leaves (its state write landed, its version writes did not). Any other state means another
// write came first (the agent's own rollback, applied at start before the commands), and the plan
// was decided on a state that is gone: it is refused, not written over it. A pass or an activation
// is refused while a rollback is due, as when it is planned (final review item 2).
// → the plan, or { reject }.
function replayOf(cmd, plan, state) {
  if (!STRATEGY_TYPES.includes(cmd.type) || !plan.from || !plan.result) return plan;
  const st = strategyStateOf(state);
  const now = pointersOf(st);
  if (now === pointersOf(plan.result.strategy)) return plan;
  if (now !== pointersOf(plan.from)) {
    return refuse('stale_plan', `${cmd.type} was planned while ${plan.from.activeId} was active${plan.from.probation ? ' on probation' : ''}; state.strategy has changed since (${st.activeId} is active), so its saved plan is not written`);
  }
  const due = rollbackDueOf(state);
  if (due && REFUSED_WHILE_DUE.includes(cmd.type)) return dueRefusal(st, due);
  return plan;
}

// Every whole-object state.strategy write but a rollback's keeps the rollback that is due: the
// rollback is the one write that clears it (final review item 2). → the plan to write.
function keepRollbackDue(out, type, state) {
  const due = rollbackDueOf(state);
  if (!due || type === 'strategy_rollback' || !out.patch || !out.patch.strategy) return out;
  return { ...out, patch: { ...out.patch, strategy: { ...out.patch.strategy, rollbackDue: due } } };
}

// A version is measured against its parent (its replay baseline and its shadow trial's active row):
// one whose parent is not the active version was never compared with it (final review item 1).
// → a refusal, or null.
function staleParent(v, st) {
  if (v.parentId === st.activeId) return null;
  return refuse('stale_parent', `${v._id} was measured against ${v.parentId || 'no version'}, but ${st.activeId} is active: it was never compared with the active version`);
}

// A version the agent would refuse to run is refused before it is shadowed, activated or rolled
// back to (final review item 6): loadStrategy and loadShadow validate it against the ranges built
// around the stored v1.0 (baselineRanges; `versions` has v1.0, strategyContext reads it), and
// would leave the state naming a version that never runs. → a refusal, or null.
function invalidParams(v, ranges) {
  const check = checkVersionParams(v, ranges);
  return check.ok ? null : refuse('invalid_params', `${v._id} fails the agent's ranges: ${check.errors.join('; ')}`);
}

// A rollback's target when it names none: the probation's previous version while one is in force,
// else the version retired last (the latest retiredAt, then the highest seq) among `versions`. The
// server resolves the operator's rollback with it when it takes the command (final review item 7),
// so the agent applies the target the operator saw. → the id, or null.
function rollbackTargetOf(st, versions) {
  if (st.probation && st.probation.previousId) return st.probation.previousId;
  const last = [...versions]
    .filter((x) => x.status === 'retired' && x._id !== st.activeId)
    .sort((a, b) => timeOf(b.retiredAt) - timeOf(a.retiredAt) || b.seq - a.seq)[0];
  return last ? last._id : null;
}

// strategy_rollback (stage 2 spec 4.1, 4.3): to `toId`, else the probation's previous version, else
// the version retired last. Only to a version that was active before and is not now: it returns to
// settings already approved, so it is allowed in any mode. A probation ends; so does a candidate's
// shadow trial, rejected, since it was measured against the version rolled back. Every proposed
// version is rejected too (final review item 1): it was measured against a version that is no
// longer active, and approving it later would silently undo the rollback.
function planRollback(st, versions, body, by, at, ranges) {
  const toId = body.toId || rollbackTargetOf(st, versions.values());
  if (!toId) return refuse('no_rollback_target', 'there is no version to roll back to: no other version was active before');
  const target = versions.get(toId);
  const refusal = rollbackRefusal(target, st.activeId, ranges, toId);
  if (refusal) return refuse(refusal.code, refusal.message);
  const reason = body.reason || null;
  const writes = [];
  const current = versions.get(st.activeId);
  // Always a reason (null when none was given): setVersionStatus then overwrites a stale one.
  if (current) writes.push(move(current, 'rolled_back', at, { reason }));
  const trial = !st.probation && st.shadowId ? versions.get(st.shadowId) : null;
  const rejected = [];
  if (trial && trial.status === 'shadow') {
    writes.push(move(trial, 'rejected', at, { reason: 'the active version was rolled back during its shadow trial' }));
    rejected.push(trial._id);
  }
  const proposed = [...versions.values()].filter((x) => x.status === 'proposed').sort((a, b) => a.seq - b.seq);
  for (const p of proposed) {
    writes.push(move(p, 'rejected', at, { reason: `superseded by rollback to ${toId}` }));
    rejected.push(p._id);
  }
  writes.push(move(target, 'active', at));
  return strategyPlan(st, writes, { activeId: toId, shadowId: null, shadowStartedAt: null, probation: null },
    { reason: 'rolled_back', versionId: toId, detail: { fromId: st.activeId, reason, by: actor(by), rejected } });
}

// What a strategy command does (stage 2 spec 4.1, 4.3, 9), from the state and `versions`
// (strategyContext): a strategyPlan, or { reject }. Pure.
function planStrategy(type, body, { by, state, config, nowMs, versions }) {
  const st = strategyStateOf(state);
  const due = rollbackDueOf(state);
  const at = new Date(nowMs);
  const ranges = rangesAround(config, versions.get(BASELINE_ID));
  if (type === 'strategy_rollback') return planRollback(st, versions, body, by, at, ranges);
  if (type === 'strategy_probation_pass') {
    if (!st.probation) return refuse('no_probation', 'no probation is running');
    if (st.activeId !== body.versionId) return refuse('not_on_probation', `${body.versionId} is not the version on probation (${st.activeId} is)`);
    if (due) return dueRefusal(st, due);
    return strategyPlan(st, [], { shadowId: null, shadowStartedAt: null, probation: null },
      { reason: 'probation_passed', versionId: st.activeId, detail: { previousId: st.probation.previousId, ...(body.note ? { note: body.note } : {}) } });
  }
  const v = versions.get(body.versionId);
  if (!v) return refuse('unknown_version', `there is no version ${body.versionId}`);
  switch (type) {
    case 'strategy_shadow': {
      if (v.status !== 'candidate') return refuse('wrong_status', `${v._id} is ${v.status}: only a candidate starts a shadow trial`);
      if (st.probation) return refuse('probation_running', `${st.activeId} is on probation until ${new Date(st.probation.until).toISOString()}: no shadow trial before it ends`);
      if (st.shadowId) return refuse('trial_running', `the shadow trial of ${st.shadowId} is running: one trial at a time`);
      const proposed = [...versions.values()].find((x) => x.status === 'proposed');
      if (proposed) return refuse('proposal_waiting', `${proposed._id} is proposed and waits for the operator: no shadow trial until it is approved or rejected`);
      const stale = staleParent(v, st);
      if (stale) return stale;
      const invalid = invalidParams(v, ranges);
      if (invalid) return invalid;
      return strategyPlan(st, [move(v, 'shadow', at)], { shadowId: v._id, shadowStartedAt: at }, { reason: 'shadow_started', versionId: v._id });
    }
    case 'strategy_propose':
      if (v.status !== 'shadow') return refuse('wrong_status', `${v._id} is ${v.status}: only a version in its shadow trial can be proposed`);
      if (st.shadowId !== v._id) return refuse('not_the_shadow', `${v._id} is not the version in the shadow trial (that is ${st.shadowId || 'none'})`);
      return strategyPlan(st, [move(v, 'proposed', at)], { shadowId: null, shadowStartedAt: null }, { reason: 'proposed', versionId: v._id });
    case 'strategy_reject': {
      if (v.status !== 'proposed' && v.status !== 'shadow') return refuse('wrong_status', `${v._id} is ${v.status}: only a proposed version or one in its shadow trial can be rejected`);
      const endsTrial = st.shadowId === v._id;
      return strategyPlan(st, [move(v, 'rejected', at, { reason: body.reason })], endsTrial ? { shadowId: null, shadowStartedAt: null } : null,
        { reason: 'rejected', versionId: v._id, detail: { reason: body.reason } });
    }
    case 'strategy_activate': {
      if (v.status !== 'proposed') return refuse('wrong_status', `${v._id} is ${v.status}: only a proposed version can be activated`);
      const active = versions.get(st.activeId);
      if (!active) return refuse('unknown_version', `the active version ${st.activeId} is not in strategies`);
      // The operator's approval too: a version measured against another was never compared with this one.
      const stale = staleParent(v, st);
      if (stale) return stale;
      if (due) return dueRefusal(st, due);
      const invalid = invalidParams(v, ranges);
      if (invalid) return invalid;
      // Auto mode (spec 9): any activation but the operator's (the learner's) needs both keys, and
      // leaves a side switched back on to the operator.
      if (actor(by) !== 'operator') {
        if (!config.learn.autoAllowed) return refuse('not_allowed_by_env', 'auto activation needs LEARN_AUTO_ALLOWED=true: on this deployment the operator approves each proposal');
        if (!(state.switches && state.switches.learning)) return refuse('learning_off', 'auto activation needs the runtime learning switch: POST /api/operator/live {"learning": true}');
        if (switchesSideOn(active.params, v.params)) return refuse('needs_operator', `${v._id} switches a side back on for a state: only the operator can approve it`);
        // Support mode (support spec 8): no automatic activation while it is on.
        const support = readSupport(state.support);
        if (support && support.on) return refuse('support_on', 'support mode is on: auto mode activates no version while it is (the operator can approve one)');
      }
      // Probation (spec 4.3): the version replaced is retired and runs as the shadow until `until`.
      const until = new Date(nowMs + config.learn.probationHours * HOUR_MS);
      return strategyPlan(st, [move(active, 'retired', at), move(v, 'active', at)],
        { activeId: v._id, shadowId: active._id, shadowStartedAt: at, probation: { previousId: active._id, until } },
        { reason: 'activated', versionId: v._id, detail: { previousId: active._id, probationUntil: until, by: actor(by) } });
    }
    default:
      return refuse('bad_request', `unknown command "${type}"`);
  }
}

// The versions a strategy command of `type` may need: those it names, the active one, the shadow,
// the probation's previous one, v1.0 (the ranges are built around it), every proposed version, and,
// for a strategy_rollback that names no toId, the version retired last (latestRetired: one read,
// not every retired version, whole). → Map<id, version>.
async function strategyContext(db, body, state, type = null) {
  const st = strategyStateOf(state);
  const b = body && typeof body === 'object' ? body : {};
  const ids = [b.versionId, b.toId, st.activeId, st.shadowId, st.probation && st.probation.previousId, BASELINE_ID].filter((x) => typeof x === 'string');
  const wantsLast = type === 'strategy_rollback' && !b.toId;
  const [versions, waiting, last] = await Promise.all([
    getVersions(db, [...new Set(ids)]), versionsWithStatus(db, ['proposed']), wantsLast ? latestRetired(db, st.activeId) : null,
  ]);
  for (const x of [...waiting, ...(last ? [last] : [])]) if (!versions.has(x._id)) versions.set(x._id, x);
  return versions;
}

module.exports = { replayOf, keepRollbackDue, planStrategy, rollbackTargetOf, strategyContext };
