'use strict';

// Spec section 4's output. Structured outputs need additionalProperties: false on every object
// and do not support numeric or length ranges, so ranges are checked by validateIntel instead.
const STATES = ['calm', 'trending_up', 'trending_down', 'volatile', 'thin', 'manipulated', 'unknown'];
const TOP = ['state', 'confidence', 'reasons', 'risk_flags', 'suggest'];
const SUGGEST = { threshold_mult: 'number', size_mult: 'number', allow_buys: 'boolean', allow_sells: 'boolean', pause_minutes: 'number' };

const INTEL_SCHEMA = {
  type: 'object',
  properties: {
    state: { type: 'string', enum: STATES },
    confidence: { type: 'number', description: 'Probability from 0 to 1 that the state is right.' },
    reasons: { type: 'array', items: { type: 'string' }, description: 'At most 5 short sentences citing evidence.' },
    risk_flags: { type: 'array', items: { type: 'string' }, description: 'Short snake_case risk labels; empty when none.' },
    suggest: {
      type: 'object',
      properties: {
        threshold_mult: { type: 'number', description: 'Clamped to [1, 3].' },
        size_mult: { type: 'number', description: 'Clamped to [0, 1].' },
        allow_buys: { type: 'boolean', description: 'false switches buys off; true changes nothing.' },
        allow_sells: { type: 'boolean', description: 'false switches sells off; true changes nothing.' },
        pause_minutes: { type: 'number', description: 'Clamped to [0, 120].' },
      },
      required: Object.keys(SUGGEST),
      additionalProperties: false,
    },
  },
  required: TOP,
  additionalProperties: false,
};

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStrings = (x) => Array.isArray(x) && x.every((s) => typeof s === 'string');

function validateIntel(obj) {
  if (!isObj(obj)) return { ok: false, errors: ['reply is not an object'] };
  const errors = [];
  for (const k of TOP) if (!(k in obj)) errors.push(`missing ${k}`);
  for (const k of Object.keys(obj)) if (!TOP.includes(k)) errors.push(`unexpected ${k}`);
  if ('state' in obj && !STATES.includes(obj.state)) errors.push(`state: ${JSON.stringify(obj.state)} is not a state`);
  if ('confidence' in obj && !(typeof obj.confidence === 'number' && obj.confidence >= 0 && obj.confidence <= 1)) errors.push('confidence: not a number in [0, 1]');
  for (const k of ['reasons', 'risk_flags']) if (k in obj && !isStrings(obj[k])) errors.push(`${k}: not an array of strings`);
  if ('suggest' in obj) {
    const s = obj.suggest;
    if (!isObj(s)) {
      errors.push('suggest: not an object');
    } else {
      for (const [k, type] of Object.entries(SUGGEST)) {
        if (!(k in s)) errors.push(`missing suggest.${k}`);
        else if (typeof s[k] !== type || (type === 'number' && !Number.isFinite(s[k]))) errors.push(`suggest.${k}: not a ${type}`);
      }
      for (const k of Object.keys(s)) if (!(k in SUGGEST)) errors.push(`unexpected suggest.${k}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

const MAX_REASONS = 5;
const MAX_FLAGS = 10;
const MAX_TEXT = 300;

// Public, attacker-influenced text: cut the lists and each string rather than reject a careful read.
function boundIntel(parsed) {
  const cut = (list, n) => list.slice(0, n).map((x) => x.slice(0, MAX_TEXT));
  return { ...parsed, reasons: cut(parsed.reasons, MAX_REASONS), risk_flags: cut(parsed.risk_flags, MAX_FLAGS) };
}

module.exports = { INTEL_SCHEMA, validateIntel, boundIntel, STATES };
