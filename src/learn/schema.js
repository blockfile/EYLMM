'use strict';
const { PARAMS } = require('../strategy/params');

// Spec section 8.3's two outputs. Structured outputs need additionalProperties: false and every
// key required, and they do not support length or numeric ranges or open-keyed objects. So a
// candidate's changes are [{ param, value }] (not { [param]: value }), and the counts (at most 5
// diagnoses, at most 3 candidates) and the 120-word limit are checked by the validators below.
const MAX_DIAGNOSIS = 5;
const MAX_CANDIDATES = 3;
const MAX_EXPLAIN_WORDS = 120;

const RESEARCH_SCHEMA = {
  type: 'object',
  properties: {
    diagnosis: { type: 'array', items: { type: 'string' }, description: 'At most 5 short sentences: what the measurements say is wrong or right, citing numbers.' },
    candidates: {
      type: 'array',
      description: 'At most 3 candidate changes to the active version; empty when none is worth testing.',
      items: {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            description: 'The parameters to change and their new values (numbers for number parameters, true or false for the allow flags).',
            items: {
              type: 'object',
              properties: {
                param: { type: 'string', enum: PARAMS.map((p) => p.name) },
                value: { anyOf: [{ type: 'number' }, { type: 'boolean' }] },
              },
              required: ['param', 'value'],
              additionalProperties: false,
            },
          },
          hypothesis: { type: 'string', description: 'One sentence: why this change should help, tied to a measurement.' },
          expected: { type: 'string', description: 'One sentence: what should improve and what could get worse.' },
        },
        required: ['changes', 'hypothesis', 'expected'],
        additionalProperties: false,
      },
    },
    note_for_next_cycle: { type: 'string', description: 'A short note to yourself for the next cycle.' },
  },
  required: ['diagnosis', 'candidates', 'note_for_next_cycle'],
  additionalProperties: false,
};

const EXPLAIN_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'The explanation, at most 120 words, plain language, no promise of returns.' },
  },
  required: ['text'],
  additionalProperties: false,
};

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStrings = (x) => Array.isArray(x) && x.every((s) => typeof s === 'string');
const countWords = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

function checkKeys(obj, allowed, prefix, errors) {
  for (const k of allowed) if (!(k in obj)) errors.push(`missing ${prefix}${k}`);
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) errors.push(`unexpected ${prefix}${k}`);
}

function validateResearch(obj) {
  if (!isObj(obj)) return { ok: false, errors: ['reply is not an object'] };
  const errors = [];
  checkKeys(obj, ['diagnosis', 'candidates', 'note_for_next_cycle'], '', errors);
  if ('diagnosis' in obj) {
    if (!isStrings(obj.diagnosis)) errors.push('diagnosis: not an array of strings');
    else if (obj.diagnosis.length > MAX_DIAGNOSIS) errors.push(`diagnosis: more than ${MAX_DIAGNOSIS} items`);
  }
  if ('note_for_next_cycle' in obj && typeof obj.note_for_next_cycle !== 'string') errors.push('note_for_next_cycle: not a string');
  if ('candidates' in obj) {
    if (!Array.isArray(obj.candidates)) {
      errors.push('candidates: not an array');
    } else if (obj.candidates.length > MAX_CANDIDATES) {
      errors.push(`candidates: more than ${MAX_CANDIDATES} items`);
    } else {
      obj.candidates.forEach((c, i) => {
        const at = `candidates[${i}]`;
        if (!isObj(c)) { errors.push(`${at}: not an object`); return; }
        checkKeys(c, ['changes', 'hypothesis', 'expected'], `${at}.`, errors);
        for (const k of ['hypothesis', 'expected']) if (k in c && typeof c[k] !== 'string') errors.push(`${at}.${k}: not a string`);
        if ('changes' in c) {
          if (!Array.isArray(c.changes)) errors.push(`${at}.changes: not an array`);
          else if (c.changes.length === 0) errors.push(`${at}.changes: empty`);
          else {
            c.changes.forEach((ch, j) => {
              const cat = `${at}.changes[${j}]`;
              if (!isObj(ch)) { errors.push(`${cat}: not an object`); return; }
              checkKeys(ch, ['param', 'value'], `${cat}.`, errors);
              if ('param' in ch && typeof ch.param !== 'string') errors.push(`${cat}.param: not a string`);
              if ('value' in ch && !(typeof ch.value === 'boolean' || (typeof ch.value === 'number' && Number.isFinite(ch.value)))) errors.push(`${cat}.value: not a finite number or a boolean`);
            });
          }
        }
      });
    }
  }
  return { ok: errors.length === 0, errors };
}

function validateExplain(obj) {
  if (!isObj(obj)) return { ok: false, errors: ['reply is not an object'] };
  const errors = [];
  checkKeys(obj, ['text'], '', errors);
  if ('text' in obj) {
    if (typeof obj.text !== 'string') errors.push('text: not a string');
    else if (obj.text.trim() === '') errors.push('text: empty');
    else if (countWords(obj.text) > MAX_EXPLAIN_WORDS) errors.push(`text: ${countWords(obj.text)} words, more than ${MAX_EXPLAIN_WORDS}`);
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  RESEARCH_SCHEMA, EXPLAIN_SCHEMA, validateResearch, validateExplain, countWords,
  MAX_DIAGNOSIS, MAX_CANDIDATES, MAX_EXPLAIN_WORDS,
};
