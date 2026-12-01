'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PARAMS } = require('../strategy/params');
const {
  RESEARCH_SCHEMA, EXPLAIN_SCHEMA, validateResearch, validateExplain, countWords,
  MAX_DIAGNOSIS, MAX_CANDIDATES, MAX_EXPLAIN_WORDS,
} = require('./schema');

const GOOD = {
  diagnosis: ['sells at +5 min lose 12 bps in trending_up'],
  candidates: [
    { changes: [{ param: 'edgeBps', value: 60 }, { param: 'states.volatile.allowBuys', value: false }], hypothesis: 'wider edge avoids adverse fills', expected: 'fewer adverse fills' },
  ],
  note_for_next_cycle: 'try the volatile row next',
};
const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

// Structured outputs need additionalProperties: false and every key required on every object.
function walk(node, path, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node, path);
  if (node.properties) for (const [k, v] of Object.entries(node.properties)) walk(v, `${path}.${k}`, visit);
  if (node.items) walk(node.items, `${path}[]`, visit);
  if (node.anyOf) node.anyOf.forEach((v, i) => walk(v, `${path}|${i}`, visit));
}

test('both schemas are strict objects all the way down', () => {
  for (const [name, schema] of [['research', RESEARCH_SCHEMA], ['explain', EXPLAIN_SCHEMA]]) {
    let objects = 0;
    walk(schema, name, (node, path) => {
      if (node.type !== 'object') return;
      objects += 1;
      assert.equal(node.additionalProperties, false, `${path} must forbid extra keys`);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), `${path} must require every key`);
    });
    assert.ok(objects >= 1);
  }
});

test('the schemas use no length or numeric range keywords (structured outputs reject them)', () => {
  const banned = ['minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum', 'pattern'];
  for (const schema of [RESEARCH_SCHEMA, EXPLAIN_SCHEMA]) {
    walk(schema, 's', (node, path) => {
      for (const k of banned) assert.equal(k in node, false, `${path} has ${k}`);
    });
  }
});

test('the research schema offers exactly the learnable parameter names', () => {
  const param = RESEARCH_SCHEMA.properties.candidates.items.properties.changes.items.properties.param;
  assert.deepEqual(param.enum, PARAMS.map((p) => p.name));
  assert.ok(!param.enum.includes('states.calm.thresholdMult'));
});

test('validateResearch accepts a good reply', () => {
  assert.deepEqual(validateResearch(GOOD), { ok: true, errors: [] });
  assert.equal(validateResearch({ ...GOOD, diagnosis: [], candidates: [] }).ok, true, 'no candidates is a valid answer');
});

test('validateResearch rejects bad shapes, each with a reason', () => {
  const bad = (patch) => validateResearch({ ...GOOD, ...patch });
  const cand = GOOD.candidates[0];
  assert.match(bad({ diagnosis: Array(MAX_DIAGNOSIS + 1).fill('x') }).errors.join(), /diagnosis: more than 5/);
  assert.match(bad({ candidates: Array(MAX_CANDIDATES + 1).fill(cand) }).errors.join(), /candidates: more than 3/);
  assert.match(bad({ diagnosis: [1] }).errors.join(), /diagnosis: not an array of strings/);
  assert.match(bad({ note_for_next_cycle: 5 }).errors.join(), /note_for_next_cycle: not a string/);
  assert.match(bad({ candidates: [{ ...cand, changes: [] }] }).errors.join(), /candidates\[0\]\.changes: empty/);
  assert.match(bad({ candidates: [{ ...cand, changes: [{ param: 'edgeBps', value: Infinity }] }] }).errors.join(), /candidates\[0\]\.changes\[0\]\.value/);
  assert.match(bad({ candidates: [{ ...cand, changes: [{ param: 'edgeBps', value: 'high' }] }] }).errors.join(), /candidates\[0\]\.changes\[0\]\.value/);
  assert.match(bad({ candidates: [{ ...cand, changes: [{ param: 7, value: 1 }] }] }).errors.join(), /candidates\[0\]\.changes\[0\]\.param/);
  assert.match(bad({ candidates: [{ ...cand, hypothesis: null }] }).errors.join(), /candidates\[0\]\.hypothesis: not a string/);
  assert.match(bad({ candidates: [{ ...cand, extra: 1 }] }).errors.join(), /unexpected candidates\[0\]\.extra/);
  assert.match(validateResearch({ ...GOOD, surprise: 1 }).errors.join(), /unexpected surprise/);
  const { note_for_next_cycle, ...missing } = GOOD;
  assert.match(validateResearch(missing).errors.join(), /missing note_for_next_cycle/);
  assert.deepEqual(validateResearch([]).errors, ['reply is not an object']);
});

test('an unknown parameter name is not a schema error (it is dropped with a reason later)', () => {
  const r = validateResearch({ ...GOOD, candidates: [{ ...GOOD.candidates[0], changes: [{ param: 'nonsense', value: 1 }] }] });
  assert.equal(r.ok, true);
});

test('validateExplain enforces the 120 word limit', () => {
  assert.equal(countWords('  one  two\nthree '), 3);
  assert.deepEqual(validateExplain({ text: words(MAX_EXPLAIN_WORDS) }), { ok: true, errors: [] });
  assert.match(validateExplain({ text: words(MAX_EXPLAIN_WORDS + 1) }).errors.join(), /text: 121 words, more than 120/);
  assert.match(validateExplain({ text: '   ' }).errors.join(), /text: empty/);
  assert.match(validateExplain({ text: 5 }).errors.join(), /text: not a string/);
  assert.match(validateExplain({ text: 'ok', more: 1 }).errors.join(), /unexpected more/);
  assert.match(validateExplain({}).errors.join(), /missing text/);
  assert.deepEqual(validateExplain(null).errors, ['reply is not an object']);
});
