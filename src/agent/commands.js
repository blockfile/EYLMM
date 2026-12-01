'use strict';
const { pendingCommands, finishCommand } = require('../db/commands');
const { getState, patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { latestSnapshot } = require('../db/market');
const { getPortfolio } = require('../db/portfolio');

// Operator commands (spec 7, 8). The server validates what needs no agent state (body shape,
// ceilings, env switches) with validateCommand and inserts a `commands` row; the agent applies
// each pending row on its next tick with applyCommands, which validates again (the env may have
// changed since) and adds the checks that need state.

const CONFIRM_KILL = 'resume-after-kill';
const REASON_MAX = 200;
const GAPS = ['oppositeSideGapSec', 'minTradeGapSec'];
const WHOLE = ['oppositeSideGapSec', 'minTradeGapSec', 'maxTradesPerHour'];
const envName = (key) => key.replace(/([a-z])([A-Z0-9])/g, '$1_$2').toUpperCase(); // maxNetBuyPct24h → MAX_NET_BUY_PCT_24H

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

// The stored runtime limits, re-clamped to this environment's bounds (final review item 1). The
// environment only seeds `state.limits` on the first start, so a redeploy that lowers a HARD_
// ceiling (or raises a gap's floor) would otherwise leave a value the operator set earlier past it.
// Each limit goes to its ceiling, or up to its floor for the gaps; a missing or malformed one is
// the environment's own value. Unknown stored keys are kept as they are. Pure: the agent applies
// it at start and saves the result, and limitsView shows the same values before it has.
// → { limits, changes: [{ key, from, to, why }] }.
function clampLimits(stored, config) {
  const src = stored && typeof stored === 'object' ? stored : {};
  const limits = { ...src };
  const changes = [];
  for (const [key, b] of Object.entries(limitBounds(config))) {
    const v = Object.hasOwn(src, key) ? src[key] : undefined;
    let to = v;
    let why = null;
    if (v === undefined) {
      to = config.limits[key];
      why = 'missing';
    } else if (v === null) {
      if (!b.nullable) [to, why] = [config.limits[key], 'not a number'];
      else if (b.ceiling !== null) [to, why] = [b.ceiling, `no cap is above its ceiling ${b.env}=${b.ceiling}`];
    } else if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      [to, why] = [config.limits[key], 'not a number, 0 or more'];
    } else if (b.moreCareful === 'lower' && b.ceiling !== null && v > b.ceiling) {
      [to, why] = [b.ceiling, `above its ceiling ${b.env}=${b.ceiling}`];
    } else if (b.moreCareful === 'higher' && v < b.floor) {
      [to, why] = [b.floor, `below its floor ${b.env}=${b.floor}`];
    }
    limits[key] = to;
    if (why) changes.push({ key, from: v === undefined ? null : v, to, why });
  }
  return { limits, changes };
}

const bad = (message) => ({ ok: false, status: 400, code: 'bad_request', message });
const notAllowed = (message) => ({ ok: false, status: 409, code: 'not_allowed_by_env', message });
const onlyKeys = (body, keys) => Object.keys(body).find((k) => !keys.includes(k));

function validateLimits(body, config) {
  const bounds = limitBounds(config);
  const keys = Object.keys(body);
  if (!keys.length) return bad('send at least one limit');
  const out = {};
  for (const k of keys) {
    const b = Object.hasOwn(bounds, k) ? bounds[k] : null;
    if (!b) return bad(`unknown limit "${k}"`);
    const v = body[k];
    if (v === null) {
      if (!b.nullable) return bad(`${k}: a number is required`);
      if (b.ceiling !== null) return { ok: false, status: 422, code: 'above_ceiling', message: `${k}: no cap is less careful than its ceiling ${b.ceiling} (${b.env})`, limit: k, ceiling: b.ceiling };
      out[k] = null;
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return bad(`${k}: a number, 0 or more, is required`);
    if (b.whole && !Number.isInteger(v)) return bad(`${k}: a whole number is required`);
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
      const extra = onlyKeys(b, ['swaps', 'funding']);
      if (extra) return bad(`unknown field "${extra}"`);
      const picked = {};
      for (const k of ['swaps', 'funding']) {
        if (b[k] === undefined) continue;
        if (typeof b[k] !== 'boolean') return bad(`${k}: true or false`);
        picked[k] = b[k];
      }
      if (!Object.keys(picked).length) return bad('send "swaps" and/or "funding"');
      if (picked.swaps === true && !config.live.swapsAllowed) return notAllowed('LIVE_SWAPS_ALLOWED is not true on this deployment');
      if (picked.funding === true && !fundingAllowed) return notAllowed('live funding needs LIVE_FUNDING_ALLOWED=true and a FUNDING_MODE other than off');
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
    default:
      return bad(`unknown command "${type}"`);
  }
}

// A pause in force: set, and with no end or an end still ahead (the rule activePauses uses).
const inForce = (p, nowMs) => Boolean(p) && (!p.until || new Date(p.until).getTime() > nowMs);

// What one command does to the state: { patch, result } or { reject: { code, message } }.
// `portfolioModes` lists the portfolio rows there are ('paper', 'live'): a resume re-baselines those.
function planCommand(cmd, { state, config, nowMs, portfolioModes = [] }) {
  const v = validateCommand(cmd.type, cmd.body, config);
  if (!v.ok) return { reject: { code: v.code, message: v.message } };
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
      const patch = {};
      for (const [k, x] of Object.entries(v.body)) patch[`limits.${k}`] = x;
      return { patch, result: { limits: { ...state.limits, ...v.body } } };
    }
    case 'intel_run':
      return { patch: { intelRequested: true }, result: { requested: true } };
    case 'funding_run':
      if (!state.switches || !state.switches.funding) {
        return { reject: { code: 'funding_off', message: 'the runtime funding switch is off: POST /api/operator/live {"funding": true} first' } };
      }
      return { patch: { fundingRequested: true }, result: { requested: true } };
    default:
      return { reject: { code: 'bad_request', message: `unknown command "${cmd.type}"` } };
  }
}

// A `status` event: the state as stored, the latest effective state, and what changed it.
// Task 15 renders it as GET /api/status plus `command` and `reason`.
async function emitStatus(db, config, { command = null, reason = null } = {}) {
  const { _id, ...state } = await getState(db, config);
  const snap = await latestSnapshot(db);
  return emitEvent(db, 'status', { state, effectiveState: snap ? snap.effectiveState ?? null : null, command, reason });
}

// Applies every pending command, oldest first, and finishes each applied or rejected.
async function applyCommands({ db, config, nowMs }) {
  const done = [];
  const pending = await pendingCommands(db);
  if (!pending.length) return done;
  const portfolioModes = [];
  for (const mode of ['paper', 'live']) if (await getPortfolio(db, mode)) portfolioModes.push(mode);
  for (const cmd of pending) {
    const state = await getState(db, config);
    const out = planCommand(cmd, { state, config, nowMs, portfolioModes });
    let status = 'rejected';
    let result = out.reject;
    if (!out.reject) {
      await patchState(db, out.patch);
      status = 'applied';
      result = out.result;
    }
    if (!(await finishCommand(db, cmd.id, { status, result }))) continue;
    const command = { id: cmd.id, type: cmd.type, status, result };
    await emitStatus(db, config, { command });
    done.push(command);
  }
  return done;
}

module.exports = { applyCommands, validateCommand, planCommand, limitBounds, clampLimits, modeOf, fundingLive, emitStatus, CONFIRM_KILL };
