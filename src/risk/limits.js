'use strict';

// The runtime limits' rules, pure (no database, no chain), so the agent, the API and the learner
// share one copy: each limit's bounds against the environment, what makes a value the wrong kind
// for its limit, the stored limits re-clamped to the environment, and which stored ones are
// corrupt. The learner loads this module and no agent code (final review of stage 2.1, item 8).

const GAPS = ['oppositeSideGapSec', 'minTradeGapSec'];
const WHOLE = ['oppositeSideGapSec', 'minTradeGapSec', 'maxTradesPerHour'];
const envName = (key) => key.replace(/([a-z])([A-Z0-9])/g, '$1_$2').toUpperCase(); // maxNetBuyPct24h → MAX_NET_BUY_PCT_24H

// A ceiling's env name: HARD_<limit>, except the band cap's (stage 3 spec §A12).
const CEILING_ENV = { bandsMaxPct: 'BANDS_MAX_PCT_CEILING' };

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
      out[key] = { moreCareful: 'lower', ceiling: config.ceilings[key], env: CEILING_ENV[key] || `HARD_${envName(key)}`, whole: false };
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

// The stored runtime limits that are corrupt (clampLimits' rule), by name. While there is one the
// agent does not trade (its limits_corrupt pause), and the learner does not measure.
function corruptLimitKeys(stored, config) {
  return clampLimits(stored, config).corrupt.map((c) => c.key);
}

// The stored runtime limits as a tick reads them (final review of stage 2.1, item 2): stored limits
// that are not an object (null included) read as none, so every check fails closed on its missing
// value instead of the tick throwing on every pass (no snapshot, no lastTickAt). They are corrupt,
// and the limits_corrupt pause stops trading meanwhile.
function runtimeLimitsOf(state) {
  return state && isPlainObject(state.limits) ? state.limits : {};
}

module.exports = { limitBounds, limitKindError, clampLimits, corruptLimitKeys, runtimeLimitsOf, isPlainObject };
