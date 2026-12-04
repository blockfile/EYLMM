'use strict';
// The learner's trial checks (stage 2 spec 4.3, 8.4, 9), run on every pass. The agent never ends
// a shadow trial or a probation on its own clock: these checks queue the command that does, once.
// A trial is scored with spec 7.4's formula over its own hours, for the shadow row and for the row
// the active version traded (paper, or live when the agent made live decisions in the window),
// both marked at the snapshots' mids. The scores are made of returns, drawdowns and inventory
// deviations, all in percent. The shadow starts from the balances of the row the agent trades on
// (final review item 3), so both sides start from the same position. Nothing here writes
// `state`; every change is a command.
const { insertCommand, pendingCommands } = require('../db/commands');
const { getPortfolio } = require('../db/portfolio');
const { utcDay } = require('../exec/portfolio');
const { big, toNum } = require('../market/price');
const { switchesSideOn } = require('../strategy/params');
const { getVersion, versionsWithStatus, strategyStateOf, agentRanges, checkVersionParams, rollbackRefusal, BASELINE_ID } = require('../strategy/versions');
const { scoreOf } = require('./replay/run');
const { stateForLearner, noteVersionEvidence, trialFills, midPoints, lossLimitBlocked, liveInWindow } = require('../db/learning');
const { corruptLimitKeys, runtimeLimitsOf } = require('../risk/limits');
const { readSupport } = require('../engine/support');

const HOUR_MS = 3_600_000;
const TRIAL_TYPES = ['strategy_propose', 'strategy_reject', 'strategy_activate', 'strategy_probation_pass', 'strategy_rollback'];
const NO_TRADES = 'no trades by either side: passed on the replay evidence alone';
const UNJUDGED = 'unjudged: no marks in the window';
const fmt = (x) => (Number.isFinite(x) ? x.toFixed(2) : String(x));
const timeOf = (d) => (d === null || d === undefined ? null : new Date(d).getTime());
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

// What a settled trade changed in its row, as applyFill books it: the quote and token legs of a
// fill, and the gas when the quote is HYPE.
function deltaOf(trade, quoteIsNative) {
  let quote = 0n;
  let token = 0n;
  if (trade.status === 'filled') {
    if (trade.side === 'buy') {
      quote -= big(trade.quoteRaw);
      token += big(trade.tokenRaw);
    } else {
      quote += big(trade.quoteRaw);
      token -= big(trade.tokenRaw);
    }
  }
  if (quoteIsNative) quote -= big(trade.gasWei);
  return { quote, token };
}

// Capital and token share at each point, from the row's holdings now, undoing the fills that came
// after the point. Money that reached the row other than by a fill (live funding) is in every
// point alike, so it never counts as a return.
function markSeries({ row, fills, points, pool }) {
  let quote = big(row.quoteRaw);
  let token = big(row.tokenRaw);
  let i = fills.length - 1;
  const out = [];
  for (let k = points.length - 1; k >= 0; k -= 1) {
    const p = points[k];
    while (i >= 0 && fills[i].blockTime > p.blockTime) {
      const d = deltaOf(fills[i], pool.quoteIsNative);
      quote -= d.quote;
      token -= d.token;
      i -= 1;
    }
    const tokenValue = toNum(token, pool.tokenDecimals) * p.mid;
    const capital = toNum(quote, pool.quoteDecimals) + tokenValue;
    out.push({ atMs: new Date(p.at).getTime(), capital, share: capital > 0 ? tokenValue / capital : 0 });
  }
  return out.reverse();
}

// Spec 7.4's three measures over a series, in percent of the first point's capital, and whether
// the series crossed a loss limit (the runtime drawdown or daily-loss limit, per UTC day).
// maxDrawdownPct is the worst fall from the running peak over the starting capital, as the replay
// scores it (final review item 9: one formula); the drawdown limit's own measure, against which a
// breach is judged, is the fall over the peak, as the agent's drawdown check computes it.
function seriesMeasures(series, targetPct, limits) {
  if (!series.length) return { returnPct: 0, maxDrawdownPct: 0, inventoryDevPct: 0, breached: false };
  const first = series[0];
  const last = series[series.length - 1];
  const returnPct = first.capital > 0 ? ((last.capital - first.capital) / first.capital) * 100 : 0;
  let peak = -Infinity;
  let maxDrawdownPct = 0;
  let worstFromPeakPct = 0;
  let day = null;
  let dayStart = 0;
  let worstDayLossPct = 0;
  for (const s of series) {
    peak = Math.max(peak, s.capital);
    if (first.capital > 0) maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - s.capital) / first.capital) * 100);
    if (peak > 0) worstFromPeakPct = Math.max(worstFromPeakPct, ((peak - s.capital) / peak) * 100);
    const d = utcDay(s.atMs);
    if (d !== day) {
      day = d;
      dayStart = s.capital;
    }
    if (dayStart > 0) worstDayLossPct = Math.max(worstDayLossPct, ((dayStart - s.capital) / dayStart) * 100);
  }
  const dev = (s) => Math.abs(s.share - targetPct / 100) * 100;
  const span = last.atMs - first.atMs;
  let inventoryDevPct = dev(first);
  if (span > 0) {
    let sum = 0;
    for (let k = 0; k < series.length - 1; k += 1) sum += dev(series[k]) * (series[k + 1].atMs - series[k].atMs);
    inventoryDevPct = sum / span;
  }
  const breached = worstFromPeakPct >= limits.maxDrawdownPct || worstDayLossPct >= limits.maxDailyLossPct;
  return { returnPct, maxDrawdownPct, inventoryDevPct, breached };
}

async function scoreRow({ db, config, row, mode, versionId, targetPct, points, pool, limits, fromMs, toMs }) {
  const fills = await trialFills(db, { mode, versionId, fromSec: Math.floor(fromMs / 1000) });
  const toSec = Math.floor(toMs / 1000);
  const m = seriesMeasures(markSeries({ row, fills, points, pool }), targetPct, limits);
  const score = scoreOf({ returnPct: m.returnPct, maxDrawdownPct: m.maxDrawdownPct, inventoryDevPct: m.inventoryDevPct }, config);
  return { ...m, score, fills: fills.filter((t) => t.status === 'filled' && t.blockTime <= toSec).length };
}

// The agent's own running measures of the trial (the shadow row's `trial`, Task 5: valued at
// liquidation, kept every tick), as evidence beside the learner's, and the loss limits it recorded
// in the window.
function agentTrialOf(trial, fromMs, toMs) {
  if (!trial) return { agentTrial: null, breaches: [] };
  const breaches = (Array.isArray(trial.breaches) ? trial.breaches : [])
    .filter((b) => b && timeOf(b.at) >= fromMs && timeOf(b.at) <= toMs)
    .map((b) => b.code);
  const agentTrial = {
    returnPct: finite(trial.startCapitalQuote) && trial.startCapitalQuote > 0 && finite(trial.capitalQuote)
      ? ((trial.capitalQuote - trial.startCapitalQuote) / trial.startCapitalQuote) * 100 : null,
    maxDrawdownPct: finite(trial.maxDrawdownPct) ? trial.maxDrawdownPct : null,
    inventoryDevPct: finite(trial.inventoryDevPctMs) && trial.ms > 0 ? trial.inventoryDevPctMs / trial.ms : null,
    breaches,
  };
  return { agentTrial, breaches };
}

// The shadow row against the active version's row over [fromMs, toMs]. → null while there is
// nothing to judge: no pool known yet, or the shadow row is not this trial's (another version's,
// or an earlier trial's: a new trial replaces the row when the agent seeds it), so it waits.
async function compareRows({ db, config, state, shadowVersion, mainVersion, startedAt, fromMs, toMs }) {
  const pool = state.info && state.info.pool;
  if (!pool || !shadowVersion || !mainVersion) return null;
  const shadowRow = await getPortfolio(db, 'shadow');
  if (!shadowRow || shadowRow.versionId !== shadowVersion._id || timeOf(shadowRow.startedAt) !== timeOf(startedAt)) return null;
  const mode = (await liveInWindow(db, fromMs, toMs)) ? 'live' : 'paper';
  const mainRow = await getPortfolio(db, mode);
  if (!mainRow) return null;
  const points = await midPoints(db, fromMs, toMs);
  const limits = { ...config.limits, ...runtimeLimitsOf(state) };
  const common = { db, config, points, pool, limits, fromMs, toMs };
  const shadow = await scoreRow({ ...common, row: shadowRow, mode: 'shadow', versionId: shadowVersion._id, targetPct: shadowVersion.params.targetTokenPct });
  const main = await scoreRow({ ...common, row: mainRow, mode, versionId: null, targetPct: mainVersion.params.targetTokenPct });
  const { agentTrial, breaches } = agentTrialOf(shadowRow.trial, fromMs, toMs);
  if (breaches.length || (await lossLimitBlocked(db, { versionId: shadowVersion._id, fromMs, toMs }))) shadow.breached = true;
  return {
    mode, from: new Date(fromMs), to: new Date(toMs), points: points.length, shadow, main, agentTrial,
    noTrades: shadow.fills === 0 && main.fills === 0,
  };
}

// The version a probation-end rollback names (stage 2 parked item 1): one the agent accepts, active
// before, not active now, inside the agent's ranges (`ranges`, agentRanges), or the agent refuses
// it (invalid_params) and every later check would queue it again. The previous version, else v1.0,
// which the agent's ranges are built around. → { toId, note } (note: why not the previous one), or
// { toId: null, why } when the agent would accept neither.
function rollbackTarget({ previous, v1, activeId, ranges }) {
  const accepts = (v) => !rollbackRefusal(v, activeId, ranges);
  if (accepts(previous)) return { toId: previous._id, note: null };
  if (accepts(v1)) return { toId: BASELINE_ID, note: `${previous._id} fails the agent's ranges, so the rollback is to ${BASELINE_ID}` };
  return {
    toId: null,
    why: activeId === BASELINE_ID ? `${previous._id} fails the agent's ranges, and ${BASELINE_ID} is the active version` : `neither ${previous._id} nor ${BASELINE_ID} passes the agent's ranges`,
  };
}

// The comparison a probation-end check kept on `version` when it found no rollback target for this
// very probation (evidence.probation with noTarget, over [fromMs, untilMs]), without what that
// check concluded; null when there is none. It stands for the probation (final review of stage
// 2.1, item 5): comparing again on every check rewrote the evidence each minute, and once the
// snapshots expired would have passed the probation unjudged.
function keptNoTarget(version, fromMs, untilMs) {
  const before = version && version.evidence && version.evidence.probation;
  if (!before || before.noTarget !== true || timeOf(before.from) !== fromMs || timeOf(before.to) !== untilMs) return null;
  const { pass: _pass, reason: _reason, noTarget: _noTarget, note: _note, ...cmp } = before;
  return cmp;
}

// The probations already warned about with no shadow row (`${activeId}:${untilMs}`): warned once.
const warnedNoShadow = new Set();
// The support mode sessions (state.support.at) whose skipped auto mode was logged: once each.
const warnedSupport = new Set();

// Whether the learner's last activation of `versionId` was refused by the agent running now: after
// `startedAt`, its last start. A state with no start time counts every refusal.
async function refusedSinceStart(db, versionId, startedAt) {
  const [last] = await db.collection('commands').find({ type: 'strategy_activate', by: 'learner', 'body.versionId': versionId, status: { $ne: 'pending' } })
    .sort({ id: -1 }).limit(1).toArray();
  if (!last || last.status !== 'rejected') return false;
  // support_on is transient (support mode was switched on between the learner's read and the agent's): not a refusal of the version.
  if (last.result && last.result.code === 'support_on') return false;
  const since = startedAt ? new Date(startedAt).getTime() : -Infinity;
  return !(new Date(last.appliedAt).getTime() < since);
}

// `log` (optional) gets the warning for a rollback with no target the agent would accept, and for a
// probation that ended with no shadow row. → [{ type, body, commandId, evidence }], one per command
// queued on this check.
async function checkTrials({ db, config, nowMs, log = null }) {
  const state = await stateForLearner(db);
  if (!state) return [];
  const L = config.learn;
  const s = strategyStateOf(state);
  const queued = await pendingCommands(db, { types: TRIAL_TYPES });
  const isQueued = (types, versionId = null) => queued.some((c) => types.includes(c.type) && (versionId === null || (c.body && c.body.versionId === versionId)));
  // The comparisons (1 and 3) score with the stored limits. While one is corrupt (the agent's rule;
  // stage 1 parked M-3) the agent does not trade and nothing is judged: a trial or a probation past
  // its end waits, and is judged over its own hours once the operator has set the limits. Nothing
  // is activated meanwhile either (2): its probation would run with both rows paused.
  const limitsOk = corruptLimitKeys(state.limits, config).length === 0;
  const actions = [];
  async function queue(type, body, evidence = null) {
    const command = await insertCommand(db, { type, body, by: 'learner' });
    actions.push({ type, body, commandId: command.id, evidence });
  }

  // 1. A shadow trial past LEARN_SHADOW_HOURS (spec 8.4): it passes when the shadow scored at least
  // the active row's score less LEARN_SHADOW_TOLERANCE and breached no loss limit, or when neither
  // side traded. The result is kept as the version's evidence.shadow.
  if (limitsOk && s.shadowId && !s.probation && s.shadowStartedAt) {
    const fromMs = timeOf(s.shadowStartedAt);
    const toMs = fromMs + L.shadowHours * HOUR_MS;
    if (nowMs >= toMs && !isQueued(['strategy_propose', 'strategy_reject'], s.shadowId)) {
      const shadowVersion = await getVersion(db, s.shadowId);
      const active = await getVersion(db, s.activeId);
      const trial = shadowVersion && shadowVersion.status === 'shadow'
        ? await compareRows({ db, config, state, shadowVersion, mainVersion: active, startedAt: s.shadowStartedAt, fromMs, toMs })
        : null;
      if (trial) {
        let reason = null;
        // Snapshots live 7 days: a trial checked later than that has no marks left, and is never
        // passed unjudged.
        if (trial.points < 2) reason = 'no snapshot marked the trial\'s hours: nothing to judge it on';
        else if (!trial.noTrades && trial.shadow.breached) reason = 'shadow breached a loss limit';
        else if (!trial.noTrades && trial.shadow.score < trial.main.score - L.shadowTolerance) {
          reason = `shadow scored ${fmt(trial.shadow.score)} against ${trial.mode} ${fmt(trial.main.score)} (tolerance ${L.shadowTolerance})`;
        }
        const evidence = { ...trial, pass: reason === null, ...(trial.noTrades && reason === null ? { note: NO_TRADES } : {}), ...(reason ? { reason } : {}) };
        await noteVersionEvidence(db, shadowVersion._id, 'shadow', evidence);
        if (reason === null) await queue('strategy_propose', { versionId: shadowVersion._id }, evidence);
        else await queue('strategy_reject', { versionId: shadowVersion._id, reason }, evidence);
      }
    }
  }

  // 2. Auto mode (spec 9): with both keys on, a proposed version is activated at once, unless it
  // switches a side back on for a state, which is always the operator's call. Nor one the agent
  // would refuse (final review item 6): measured against another version than the active one
  // (stale_parent), or outside the agent's ranges (invalid_params; the ones it wrote to
  // state.learnRanges, not this process's LEARN_RANGE_*). Its refusal would end the command, and
  // every later check would queue it again; it waits for the operator instead. Nor while a stored
  // limit is corrupt (final review of stage 2.1, item 4): the agent is paused, so the new version's
  // probation would run with both rows paused and later pass unjudged, skipping the safety net.
  // Nor one the running agent has already refused (final review M9: its own LEARN_AUTO_ALLOWED may
  // be off while this process's is on, and each check would queue it again): after the agent's next
  // start (state.startedAt; its environment may have changed) it is tried once more.
  // Nor while support mode is on (support spec 8): it gives up the profit this chases. Logged once
  // per session; an operator can still approve a version, and support mode applies over it.
  const supportNow = readSupport(state.support);
  const autoOn = limitsOk && L.autoAllowed && state.switches && state.switches.learning === true;
  if (autoOn && supportNow && supportNow.on) {
    const key = supportNow.at ? supportNow.at.toISOString() : 'on';
    if (log && !warnedSupport.has(key)) {
      warnedSupport.add(key);
      log.info('auto mode skipped: support mode is on, so no proposed version is activated automatically (an operator can still approve one)');
    }
  } else if (autoOn) {
    const active = await getVersion(db, s.activeId);
    const ranges = await agentRanges(db, config, state);
    for (const v of await versionsWithStatus(db, ['proposed'])) {
      if (!active || isQueued(['strategy_activate'], v._id)) continue;
      if (await refusedSinceStart(db, v._id, state.startedAt)) continue;
      if (switchesSideOn(active.params, v.params)) continue;
      if (v.parentId !== s.activeId || !checkVersionParams(v, ranges).ok) continue;
      await queue('strategy_activate', { versionId: v._id });
    }
  }

  // 3. A probation past its end (spec 4.3): roll back when the previous version, run as the
  // shadow, beat the new one by more than LEARN_ROLLBACK_MARGIN over the probation hours. The
  // rollback names its target (toId), so it can never land on top of the agent's own automatic
  // rollback; while that one is due (state.strategy.rollbackDue) nothing is queued at all. The
  // window starts at shadowStartedAt, which the agent sets when it activates the version and starts
  // the previous one as the shadow. A probation no snapshot marked (they live 7 days) passes, said
  // to be unjudged in its command (and so in the agent's probation_passed event). Every comparison
  // is kept as the version's evidence.probation. The rollback goes to a version the agent accepts
  // (rollbackTarget): when it accepts none, nothing is queued, the comparison says so (noTarget),
  // and the warning is logged once per probation; the probation goes on until the operator decides.
  // That comparison then stands (keptNoTarget): later checks do not compare again or rewrite it,
  // and only look for a target again, since the agent's ranges may change (a restart with other
  // LEARN_RANGE_*); once there is one, its rollback is queued.
  const rollbackDue = state.strategy && state.strategy.rollbackDue;
  if (limitsOk && s.probation && s.shadowStartedAt && !rollbackDue && nowMs >= timeOf(s.probation.until) && !isQueued(['strategy_probation_pass', 'strategy_rollback'])) {
    const fromMs = timeOf(s.shadowStartedAt);
    const untilMs = timeOf(s.probation.until);
    const previous = await getVersion(db, s.probation.previousId);
    const active = await getVersion(db, s.activeId);
    const kept = keptNoTarget(active, fromMs, untilMs);
    const cmp = kept || (await compareRows({ db, config, state, shadowVersion: previous, mainVersion: active, startedAt: s.shadowStartedAt, fromMs, toMs: untilMs }));
    // No comparison: the shadow row is not the previous version's trial (final review M10: it could
    // not load as the shadow, after a narrowed LEARN_RANGE_*), so there is nothing to judge, and the
    // probation waits for the operator. Said once per probation (per learner process).
    const key = `${s.activeId}:${untilMs}`;
    if (!cmp && log && !warnedNoShadow.has(key)) {
      warnedNoShadow.add(key);
      log.warn(`the probation of ${s.activeId} ended at ${new Date(untilMs).toISOString()}, but there is no shadow row of ${s.probation.previousId} from this trial (or no pool or row known yet) to judge it on: nothing is queued; the operator passes or rolls it back`);
    }
    if (cmp) {
      const lead = cmp.shadow.score - cmp.main.score;
      let command;
      let evidence;
      if (cmp.points < 2) {
        evidence = { ...cmp, pass: true, unjudged: true, note: UNJUDGED };
        command = ['strategy_probation_pass', { versionId: active._id, note: UNJUDGED }];
      } else if (!cmp.noTrades && lead > L.rollbackMargin) {
        const scored = `probation: ${previous._id} scored ${fmt(cmp.shadow.score)} against ${active._id} ${fmt(cmp.main.score)} (margin ${L.rollbackMargin})`;
        const ranges = await agentRanges(db, config, state);
        const target = rollbackTarget({ previous, v1: await getVersion(db, BASELINE_ID), activeId: active._id, ranges });
        if (target.toId) {
          const reason = target.note ? `${scored}; ${target.note}` : scored;
          evidence = { ...cmp, pass: false, reason };
          command = ['strategy_rollback', { toId: target.toId, reason }];
        } else if (!kept) {
          const note = `${target.why}: no rollback is queued, the operator decides`;
          if (log) log.warn(`${scored}; ${note}`);
          evidence = { ...cmp, pass: false, reason: scored, noTarget: true, note };
        }
      } else {
        evidence = { ...cmp, pass: true };
        command = ['strategy_probation_pass', { versionId: active._id }];
      }
      if (evidence) await noteVersionEvidence(db, active._id, 'probation', evidence);
      if (command) await queue(command[0], command[1], evidence);
    }
  }
  return actions;
}

module.exports = { checkTrials, markSeries, seriesMeasures };
