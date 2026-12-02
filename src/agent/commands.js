'use strict';
const { pendingCommands, finishCommand, setCommandPlan } = require('../db/commands');
const { getState, patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { latestSnapshot } = require('../db/market');
const { getPortfolio } = require('../db/portfolio');
const { setVersionStatus } = require('../strategy/versions');
const { STRATEGY_TYPES, LEARNER_TYPES, rawOf, refuse, actor } = require('./commandShared');
const { replayOf, keepRollbackDue, planStrategy, rollbackTargetOf, strategyContext } = require('./strategyCommands');
const { settleRefusal, settleContext, settleOutcome } = require('./settleCommands');

// Operator commands (spec 7, 8). The server validates what needs no agent state (body shape,
// ceilings, env switches) with validateCommand and inserts a `commands` row; the agent applies
// each pending row on its next tick with applyCommands, which validates again (the env may have
// changed since) and adds the checks that need state.

const CONFIRM_KILL = 'resume-after-kill';
const REASON_MAX = 200;
const GAPS = ['oppositeSideGapSec', 'minTradeGapSec'];
const WHOLE = ['oppositeSideGapSec', 'minTradeGapSec', 'maxTradesPerHour'];
const envName = (key) => key.replace(/([a-z])([A-Z0-9])/g, '$1_$2').toUpperCase(); // maxNetBuyPct24h → MAX_NET_BUY_PCT_24H
// Stage 2 (its spec 4.1, 11): a version id is v1.<n>; the reasons a `learning` event gives.
const VERSION_ID = /^v1\.\d{1,6}$/;
const LEARNING_REASONS = ['cycle_finished', 'shadow_started', 'proposed', 'activated', 'rejected', 'rolled_back', 'probation_passed'];

// `mode` is 'live' only when both halves of the swaps switch are on and there is a trading key.
function modeOf({ config, state, tradingAddress }) {
  return config.live.swapsAllowed && Boolean(state.switches && state.switches.swaps) && Boolean(tradingAddress) ? 'live' : 'paper';
}

// Funding runs only when both halves of its switch are on and a funding mode is set.
function fundingLive({ config, state }) {
  return config.live.fundingAllowed && Boolean(state.switches && state.switches.funding) && config.funding.mode !== 'off';
}

// For each runtime limit: which way is more careful, and how far the operator may go the other way.
// Lower is more careful for every limit but the two gaps. The bound is the HARD_ ceiling when the
// environment has one, else the environment's own value (spec 7). A gap's bound is a floor: its
// env value, and never under 600 s for oppositeSideGapSec.
function limitBounds(config) {
  const out = {};
  for (const key of Object.keys(config.limits)) {
    if (GAPS.includes(key)) {
      out[key] = { moreCareful: 'higher', floor: Math.max(config.limits[key], key === 'oppositeSideGapSec' ? 600 : 0), env: envName(key), whole: true };
    } else if (Object.hasOwn(config.ceilings, key)) {
      out[key] = { moreCareful: 'lower', ceiling: config.ceilings[key], env: `HARD_${envName(key)}`, whole: false };
    } else {
      out[key] = { moreCareful: 'lower', ceiling: config.limits[key], env: envName(key), whole: WHOLE.includes(key), nullable: key === 'maxTradeQuote' };
    }
  }
  return out;
}

// What makes `v` the wrong kind of value for the limit bounded by `b` (limitBounds), or null: a
// limit is a finite number, 0 or more, whole where the limit is whole, and null only where null is
// allowed (maxTradeQuote's "no cap"). Its bound is checked apart. The operator's values
// (validateLimits) and the stored ones (clampLimits) are held to the same rule.
function limitKindError(v, b) {
  if (v === null) return b.nullable ? null : 'a number is required';
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return 'a number, 0 or more, is required';
  if (b.whole && !Number.isInteger(v)) return 'a whole number is required';
  return null;
}
const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const NOT_AN_OBJECT = 'the stored limits are not an object';

// The stored runtime limits, re-clamped to this environment's bounds (final review item 1). The
// environment only seeds `state.limits` on the first start, so a redeploy that lowers a HARD_
// ceiling (or raises a gap's floor) would otherwise leave a value the operator set earlier past it.
// Each limit goes to its ceiling, or up to its floor for the gaps; a missing one is the
// environment's own value. A corrupt one (limitKindError; every one when the stored limits are not
// an object, null included) is never replaced by the environment's value (stage 1 parked M-3): it
// is kept as it is and listed in `corrupt`, and the agent pauses trading until the operator sets
// it. Only `undefined` means none stored yet. Unknown stored keys are kept as they are. Pure: the
// agent applies it at start and saves the result, and limitsView shows the same values before it has.
// → { limits, changes: [{ key, from, to, why }], corrupt: [{ key, value, why }] }.
function clampLimits(stored, config) {
  const readable = stored === undefined || isPlainObject(stored); // undefined: none yet, every one is missing
  const src = isPlainObject(stored) ? stored : {};
  const limits = { ...src };
  const changes = [];
  const corrupt = [];
  for (const [key, b] of Object.entries(limitBounds(config))) {
    const v = Object.hasOwn(src, key) ? src[key] : undefined;
    if (!readable) {
      corrupt.push({ key, value: undefined, why: NOT_AN_OBJECT });
      continue;
    }
    if (v === undefined) {
      limits[key] = config.limits[key];
      changes.push({ key, from: null, to: limits[key], why: 'missing' });
      continue;
    }
    const wrong = limitKindError(v, b);
    if (wrong) {
      corrupt.push({ key, value: v, why: wrong });
      continue;
    }
    let to = v;
    let why = null;
    if (v === null) {
      if (b.ceiling !== null) [to, why] = [b.ceiling, `no cap is above its ceiling ${b.env}=${b.ceiling}`];
    } else if (b.moreCareful === 'lower' && b.ceiling !== null && v > b.ceiling) {
      [to, why] = [b.ceiling, `above its ceiling ${b.env}=${b.ceiling}`];
    } else if (b.moreCareful === 'higher' && v < b.floor) {
      [to, why] = [b.floor, `below its floor ${b.env}=${b.floor}`];
    }
    limits[key] = to;
    if (why) changes.push({ key, from: v, to, why });
  }
  return { limits, changes, corrupt };
}

// The limits that are not valid in `limits` as they will be stored: corrupt, or missing (stored
// limits that were not an object are replaced by a limits command with only what it sets).
function invalidLimits(limits, config) {
  const { corrupt } = clampLimits(limits, config);
  const missing = Object.keys(limitBounds(config)).filter((k) => !Object.hasOwn(limits, k));
  return [...corrupt.map((c) => c.key), ...missing];
}

// The stored runtime limits that are corrupt (clampLimits' rule), by name. While there is one the
// agent does not trade (its limits_corrupt pause), and the learner does not measure.
function corruptLimitKeys(stored, config) {
  return clampLimits(stored, config).corrupt.map((c) => c.key);
}

// The limits as a limits command's result shows them: the limits only, none of a stored key that is
// not one, and a value that is not valid (`invalid`, named in result.corrupt) as null, so a corrupt
// stored value never reaches the command's status event on the public stream.
function limitsShown(limits, invalid, config) {
  const out = {};
  for (const k of Object.keys(limitBounds(config))) {
    if (Object.hasOwn(limits, k)) out[k] = invalid.includes(k) ? null : limits[k];
  }
  return out;
}

// Stage 1 parked M-3: the pause a corrupt stored limit sets, naming the limits not valid. It has no
// end: a resume leaves it, and only a limits command that leaves every limit valid clears it.
function corruptLimitsPause(keys, at) {
  return { reason: `stored runtime limits not valid: ${keys.join(', ')}; trading is paused until a limits command sets them`, at, until: null };
}

const bad = (message) => ({ ok: false, status: 400, code: 'bad_request', message });
const notAllowed = (message) => ({ ok: false, status: 409, code: 'not_allowed_by_env', message });
const onlyKeys = (body, keys) => Object.keys(body).find((k) => !keys.includes(k));
const isVersionId = (x) => typeof x === 'string' && VERSION_ID.test(x);
const needVersionId = (key) => bad(`${key}: a version id like "v1.3" is required`);

// A reason: a non-empty string of at most REASON_MAX characters. → what is wrong with it, or null.
function reasonError(r) {
  if (typeof r !== 'string' || !r.trim()) return 'reason: a non-empty string is required';
  if (r.length > REASON_MAX) return `reason: at most ${REASON_MAX} characters`;
  return null;
}

function validateLimits(body, config) {
  const bounds = limitBounds(config);
  const keys = Object.keys(body);
  if (!keys.length) return bad('send at least one limit');
  const out = {};
  for (const k of keys) {
    const b = Object.hasOwn(bounds, k) ? bounds[k] : null;
    if (!b) return bad(`unknown limit "${k}"`);
    const v = body[k];
    const wrong = limitKindError(v, b);
    if (wrong) return bad(`${k}: ${wrong}`);
    if (v === null) {
      if (b.ceiling !== null) return { ok: false, status: 422, code: 'above_ceiling', message: `${k}: no cap is less careful than its ceiling ${b.ceiling} (${b.env})`, limit: k, ceiling: b.ceiling };
      out[k] = null;
      continue;
    }
    if (b.moreCareful === 'lower' && b.ceiling !== null && v > b.ceiling) {
      return { ok: false, status: 422, code: 'above_ceiling', message: `${k} ${v} is above its ceiling ${b.ceiling} (${b.env})`, limit: k, ceiling: b.ceiling };
    }
    if (b.moreCareful === 'higher' && v < b.floor) {
      return { ok: false, status: 422, code: 'below_floor', message: `${k} ${v} is below its floor ${b.floor} (${b.env})`, limit: k, floor: b.floor };
    }
    out[k] = v;
  }
  return { ok: true, body: out };
}

// Stateless validation, shared by the server (which answers 4xx at once) and the agent.
// → { ok: true, body } with the normalised body, or { ok: false, status, code, message, ...extra }.
function validateCommand(type, body, config) {
  const b = body === undefined || body === null ? {} : body;
  if (typeof b !== 'object' || Array.isArray(b)) return bad('the body must be a JSON object');
  const fundingAllowed = config.live.fundingAllowed && config.funding.mode !== 'off';
  switch (type) {
    case 'pause':
    case 'kill': {
      const extra = onlyKeys(b, ['reason']);
      if (extra) return bad(`unknown field "${extra}"`);
      if (typeof b.reason !== 'string' || !b.reason.trim()) return bad('reason: a non-empty string is required');
      if (b.reason.length > REASON_MAX) return bad(`reason: at most ${REASON_MAX} characters`);
      return { ok: true, body: { reason: b.reason.trim() } };
    }
    case 'resume': {
      const extra = onlyKeys(b, ['confirm']);
      if (extra) return bad(`unknown field "${extra}"`);
      if (b.confirm !== undefined && b.confirm !== CONFIRM_KILL) return bad(`confirm: the only value is "${CONFIRM_KILL}"`);
      return { ok: true, body: b.confirm ? { confirm: CONFIRM_KILL } : {} };
    }
    case 'live': {
      const keys = ['swaps', 'funding', 'learning'];
      const extra = onlyKeys(b, keys);
      if (extra) return bad(`unknown field "${extra}"`);
      const picked = {};
      for (const k of keys) {
        if (b[k] === undefined) continue;
        if (typeof b[k] !== 'boolean') return bad(`${k}: true or false`);
        picked[k] = b[k];
      }
      if (!Object.keys(picked).length) return bad('send "swaps", "funding" and/or "learning"');
      if (picked.swaps === true && !config.live.swapsAllowed) return notAllowed('LIVE_SWAPS_ALLOWED is not true on this deployment');
      if (picked.funding === true && !fundingAllowed) return notAllowed('live funding needs LIVE_FUNDING_ALLOWED=true and a FUNDING_MODE other than off');
      // The auto mode's runtime key (stage 2 spec 9): its other key is the environment's.
      if (picked.learning === true && !config.learn.autoAllowed) return notAllowed('LEARN_AUTO_ALLOWED is not true on this deployment: each proposal waits for the operator');
      return { ok: true, body: picked };
    }
    case 'limits':
      return validateLimits(b, config);
    case 'intel_run':
      if (!config.anthropicApiKey) return notAllowed('there is no ANTHROPIC_API_KEY: the agent reads the market by rules only');
      return { ok: true, body: {} };
    case 'funding_run':
      if (!fundingAllowed) return notAllowed('funding needs LIVE_FUNDING_ALLOWED=true and a FUNDING_MODE other than off');
      return { ok: true, body: {} };
    case 'strategy_shadow':
    case 'strategy_propose':
    case 'strategy_activate': {
      const extra = onlyKeys(b, ['versionId']);
      if (extra) return bad(`unknown field "${extra}"`);
      if (!isVersionId(b.versionId)) return needVersionId('versionId');
      return { ok: true, body: { versionId: b.versionId } };
    }
    // A pass may say how it was judged (the learner's "unjudged: no marks in the window"); the note
    // goes into the probation_passed event.
    case 'strategy_probation_pass': {
      const extra = onlyKeys(b, ['versionId', 'note']);
      if (extra) return bad(`unknown field "${extra}"`);
      if (!isVersionId(b.versionId)) return needVersionId('versionId');
      if (b.note === undefined) return { ok: true, body: { versionId: b.versionId } };
      const why = reasonError(b.note);
      if (why) return bad(why.replace(/^reason/, 'note'));
      return { ok: true, body: { versionId: b.versionId, note: b.note.trim() } };
    }
    case 'strategy_reject': {
      const extra = onlyKeys(b, ['versionId', 'reason']);
      if (extra) return bad(`unknown field "${extra}"`);
      if (!isVersionId(b.versionId)) return needVersionId('versionId');
      const why = reasonError(b.reason);
      if (why) return bad(why);
      return { ok: true, body: { versionId: b.versionId, reason: b.reason.trim() } };
    }
    case 'strategy_rollback': {
      const extra = onlyKeys(b, ['toId', 'reason']);
      if (extra) return bad(`unknown field "${extra}"`);
      const out = {};
      if (b.toId !== undefined) {
        if (!isVersionId(b.toId)) return bad('toId: a version id like "v1.3", or leave it out for the version active before');
        out.toId = b.toId;
      }
      if (b.reason !== undefined) {
        const why = reasonError(b.reason);
        if (why) return bad(why);
        out.reason = b.reason.trim();
      }
      return { ok: true, body: out };
    }
    case 'learning_run': {
      const extra = onlyKeys(b, []);
      if (extra) return bad(`unknown field "${extra}"`);
      return { ok: true, body: {} };
    }
    // The operator's settle of a stuck live trade (settleRefusal checks it against the trade): what
    // the wallet received, in the output token's smallest unit, as read on the explorer.
    case 'trade_settle': {
      const extra = onlyKeys(b, ['tradeId', 'amountOutRaw', 'reason']);
      if (extra) return bad(`unknown field "${extra}"`);
      if (!Number.isSafeInteger(b.tradeId) || b.tradeId < 1) return bad('tradeId: a trade id, a whole number, is required');
      const out = rawOf(b.amountOutRaw);
      if (out === null || out === 0n) {
        return { ok: false, status: 400, code: 'invalid_amount', message: 'amountOutRaw: what the wallet received, in the smallest unit, as a decimal string over 0, is required' };
      }
      const why = reasonError(b.reason);
      if (why) return bad(why);
      return { ok: true, body: { tradeId: b.tradeId, amountOutRaw: String(out), reason: b.reason.trim() } };
    }
    default:
      return bad(`unknown command "${type}"`);
  }
}

// A pause in force: set, and with no end or an end still ahead (the rule activePauses uses).
const inForce = (p, nowMs) => Boolean(p) && (!p.until || new Date(p.until).getTime() > nowMs);

// What one command does to the state: { patch, result } or { reject: { code, message } }. A
// strategy command needs `versions` (strategyContext), and its plan also has `writes` (version
// status changes) and `learning` (its event). `portfolioModes` lists the portfolio rows there are
// ('paper', 'live'): a resume re-baselines those. A trade_settle needs the `trade` it names and its
// `swapRow` (settleContext), and its plan has `settle` (the body) for applyCommands' settleTrade,
// which gives its result.
function planCommand(cmd, { state, config, nowMs, portfolioModes = [], versions = null, trade = null, swapRow = null }) {
  const v = validateCommand(cmd.type, cmd.body, config);
  if (!v.ok) return { reject: { code: v.code, message: v.message } };
  if (STRATEGY_TYPES.includes(cmd.type)) {
    if (!versions) throw new Error(`planCommand: ${cmd.type} needs the version documents (strategyContext)`);
    return planStrategy(cmd.type, v.body, { by: cmd.by, state, config, nowMs, versions });
  }
  // The learner (global constraints) asks only for strategy commands: the switches, the limits, the
  // pauses and the kill are the operator's alone. Fails closed for any other sender too.
  if (!LEARNER_TYPES.includes(cmd.type) && actor(cmd.by) !== 'operator') {
    return refuse('operator_only', `${cmd.type} is the operator's: a command from ${actor(cmd.by)} is never applied`);
  }
  const at = new Date(nowMs);
  switch (cmd.type) {
    case 'pause':
      return { patch: { 'pauses.operator': { reason: v.body.reason, at, until: null } }, result: { paused: true } };
    case 'kill':
      return { patch: { kill: { reason: v.body.reason, at, by: cmd.by || 'operator' } }, result: { killed: true } };
    case 'resume': {
      if (state.kill && v.body.confirm !== CONFIRM_KILL) {
        return { reject: { code: 'killed', message: `killed (${state.kill.reason}): resume with {"confirm":"${CONFIRM_KILL}"} to clear it` } };
      }
      // Only a pause still in force counts as cleared. One whose time is up is nulled silently: it
      // is never listed, and never asks for a re-baseline.
      const pauses = state.pauses || {};
      const cleared = ['operator', 'daily_loss', 'barred'].filter((k) => inForce(pauses[k], nowMs));
      const patch = { 'pauses.operator': null, 'pauses.daily_loss': null, 'pauses.barred': null };
      // A cleared loss limit would trip again at once on the same numbers. So each portfolio row
      // there is gets re-baselined at its own next valuation, to its capital then: the day start for
      // a daily-loss pause, the peak for a kill (the agent's kill is the drawdown's). Each confirmed
      // resume therefore allows a further MAX_DRAWDOWN_PCT, and the tick records the old and new
      // values on this command. A row made later is seeded at its first valuation anyway.
      const rebaseline = [];
      const flag = { commandId: cmd.id, at, modes: [...portfolioModes] };
      if (portfolioModes.length && cleared.includes('daily_loss')) {
        rebaseline.push('daily');
        patch['rebaseline.daily'] = flag;
      }
      if (state.kill) {
        patch.kill = null;
        cleared.push('kill');
        if (portfolioModes.length) {
          rebaseline.push('drawdown');
          patch['rebaseline.drawdown'] = flag;
        }
      }
      return { patch, result: rebaseline.length ? { cleared, rebaseline } : { cleared } };
    }
    case 'live': {
      const patch = {};
      for (const [k, x] of Object.entries(v.body)) patch[`switches.${k}`] = x;
      return { patch, result: { switches: { ...state.switches, ...v.body } } };
    }
    case 'limits': {
      // Stored limits that are not an object take no dotted write (MongoDB refuses it, and the
      // command would fail every tick): they are replaced by what this command sets.
      const plain = isPlainObject(state.limits);
      const patch = {};
      if (plain) for (const [k, x] of Object.entries(v.body)) patch[`limits.${k}`] = x;
      else patch.limits = { ...v.body };
      const limits = { ...(plain ? state.limits : {}), ...v.body };
      // Stage 1 parked M-3: the limits still not valid after this write are named in the result
      // (and shown there as null). The limits_corrupt pause ends once there are none; until then it
      // names those left.
      const left = invalidLimits(limits, config);
      const result = { limits: limitsShown(limits, left, config) };
      if (left.length) result.corrupt = left;
      const held = state.pauses && state.pauses.limits_corrupt;
      if (held) {
        patch['pauses.limits_corrupt'] = left.length ? corruptLimitsPause(left, held.at) : null;
        if (!left.length) result.cleared = ['limits_corrupt'];
      }
      return { patch, result };
    }
    case 'intel_run':
      return { patch: { intelRequested: true }, result: { requested: true } };
    case 'funding_run':
      if (!state.switches || !state.switches.funding) {
        return { reject: { code: 'funding_off', message: 'the runtime funding switch is off: POST /api/operator/live {"funding": true} first' } };
      }
      return { patch: { fundingRequested: true }, result: { requested: true } };
    case 'learning_run':
      return { reject: { code: 'learner_only', message: 'learning_run is the learner\'s: the agent never applies it' } };
    case 'trade_settle': {
      const why = settleRefusal(trade, v.body, swapRow);
      if (why) return refuse(why.code, why.message);
      return { patch: {}, settle: v.body, result: null };
    }
    default:
      return { reject: { code: 'bad_request', message: `unknown command "${cmd.type}"` } };
  }
}

// A plan's writes: the state first, since it decides what the agent trades; then the versions.
async function writePlan(db, out) {
  await patchState(db, out.patch);
  for (const w of out.writes || []) await setVersionStatus(db, w.id, w.to, w.extra || {});
}

// A `status` event: the state as stored, the latest effective state, and what changed it.
// Task 15 renders it as GET /api/status plus `command` and `reason`.
async function emitStatus(db, config, { command = null, reason = null } = {}) {
  const { _id, ...state } = await getState(db, config);
  const snap = await latestSnapshot(db);
  return emitEvent(db, 'status', { state, effectiveState: snap ? snap.effectiveState ?? null : null, command, reason });
}

// The `learning` SSE event (stage 2 spec 11): why (one of LEARNING_REASONS) and the version or
// cycle it is about. Every field is always there, null when it does not apply. → its seq.
async function emitLearning(db, { reason, versionId = null, cycleId = null, detail = null }) {
  if (!LEARNING_REASONS.includes(reason)) throw new Error(`emitLearning: unknown reason "${reason}"`);
  return emitEvent(db, 'learning', { reason, versionId, cycleId, detail });
}

// Applies every pending command but the learner's, oldest first, and finishes each applied or
// rejected. A strategy command writes the state and several versions with no transaction around
// them, so its plan is saved on it first (setCommandPlan): one still pending with a plan was cut
// short by a crash, and gets the same writes again instead of a new plan made from half-written
// documents, unless state.strategy has moved on since (replayOf). A plan that cannot be saved
// means the command is no longer pending: nothing is written.
// A trade_settle that passes its checks is settled and booked by `settleTrade(body)` (the tick's:
// it reads the chain and books the fill as a fill read from its receipt is booked), which answers
// { result } or { reject } (settleOutcome). Without a settleTrade such a command stays pending.
async function applyCommands({ db, config, nowMs, settleTrade = null, log = null }) {
  const done = [];
  const pending = await pendingCommands(db, { excludeTypes: LEARNER_TYPES });
  if (!pending.length) return done;
  const portfolioModes = [];
  for (const mode of ['paper', 'live']) if (await getPortfolio(db, mode)) portfolioModes.push(mode);
  for (const cmd of pending) {
    const state = await getState(db, config);
    let out = cmd.plan ? replayOf(cmd, cmd.plan, state) : null;
    if (!out) {
      const versions = STRATEGY_TYPES.includes(cmd.type) ? await strategyContext(db, cmd.body, state) : null;
      const settle = cmd.type === 'trade_settle' ? await settleContext(db, cmd.body) : {};
      out = planCommand(cmd, { state, config, nowMs, portfolioModes, versions, ...settle });
      if (!out.reject && out.writes && !(await setCommandPlan(db, cmd.id, out))) continue;
    }
    if (!out.reject && out.settle) {
      if (!settleTrade) continue;
      out = await settleOutcome(settleTrade, out, log);
    }
    let status = 'rejected';
    let result = out.reject;
    if (!out.reject) {
      await writePlan(db, keepRollbackDue(out, cmd.type, state));
      status = 'applied';
      result = out.result;
    }
    if (!(await finishCommand(db, cmd.id, { status, result }))) continue;
    const command = { id: cmd.id, type: cmd.type, status, result };
    await emitStatus(db, config, { command });
    if (status === 'applied' && out.learning) await emitLearning(db, out.learning);
    done.push(command);
  }
  return done;
}

// The agent's own rollback (stage 2 spec 4.3: a loss limit tripped during probation):
// strategy_rollback, applied on the spot, to `toId` when given (the agent's fallback to v1.0 when
// the previous version fails its ranges), else with no target (the probation's previous version).
// It queues nothing. → { status: 'applied' | 'rejected', result } (result as a command's).
async function applyRollback({ db, config, nowMs, reason = null, by = 'agent', toId = null }) {
  const state = await getState(db, config);
  const cmd = { type: 'strategy_rollback', body: { ...(toId ? { toId } : {}), ...(reason ? { reason } : {}) }, by };
  const out = planCommand(cmd, { state, config, nowMs, versions: await strategyContext(db, cmd.body, state) });
  if (out.reject) return { status: 'rejected', result: out.reject };
  await writePlan(db, out);
  await emitStatus(db, config, { reason: 'strategy_rollback' });
  await emitLearning(db, out.learning);
  return { status: 'applied', result: out.result };
}

module.exports = {
  applyCommands, validateCommand, planCommand, settleRefusal, limitBounds, clampLimits, corruptLimitKeys, corruptLimitsPause, modeOf, fundingLive, emitStatus, emitLearning, applyRollback, rollbackTargetOf,
  CONFIRM_KILL, STRATEGY_TYPES, LEARNER_TYPES, LEARNING_REASONS,
};
