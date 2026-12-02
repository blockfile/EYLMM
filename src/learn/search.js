'use strict';
const { PARAMS, getParam, applyChanges } = require('../strategy/params');
const { seededRandom } = require('./random');

const MAX_CHANGES = 3;
const ATTEMPTS_PER_CANDIDATE = 8;

// Four decimals from 1 up, four significant digits below it: a tiny param is never rounded to 0.
const round4 = (x) => (Math.abs(x) >= 1 ? Number(x.toFixed(4)) : Number(x.toPrecision(4)));

// Spec 8.2 step 1: `size` candidates, each moving 1 to 3 number params of the active version to a random value inside
// the param's range and inside maxStepPct of its current value. Booleans are never searched. applyChanges is the only
// thing that decides what a change becomes, so a candidate can never leave the ranges or the step bound.
function searchCandidates({ active, ranges, maxStepPct, size, seed }) {
  const rand = seededRandom(String(seed));
  const names = PARAMS.filter((p) => p.kind === 'number' && ranges[p.name]).map((p) => p.name);
  const out = [];
  const seen = new Set();
  for (let attempt = 0; attempt < size * ATTEMPTS_PER_CANDIDATE && out.length < size; attempt += 1) {
    const k = Math.min(names.length, 1 + Math.floor(rand() * MAX_CHANGES));
    const pool = names.slice();
    const wanted = {};
    for (let i = 0; i < k; i += 1) {
      const name = pool.splice(Math.floor(rand() * pool.length), 1)[0];
      const from = getParam(active, name);
      const [min, max] = ranges[name];
      // From 0 the window is applyChanges' own: a step of the range's width x maxStepPct.
      let lo = from === 0 ? Math.max(min, 0) : Math.max(min, from * (1 - maxStepPct / 100));
      let hi = from === 0 ? Math.min(max, ((max - min) * maxStepPct) / 100) : Math.min(max, from * (1 + maxStepPct / 100));
      if (lo > hi) { lo = from; hi = from; }
      wanted[name] = round4(lo + rand() * (hi - lo));
    }
    const r = applyChanges({ from: active, changes: wanted, ranges, maxStepPct });
    if (r.applied.length === 0) continue;
    const changes = {};
    for (const a of r.applied) changes[a.param] = a.to;
    const key = JSON.stringify(Object.entries(changes).sort());
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: `s${out.length + 1}`, source: 'search', changes, params: r.params, applied: r.applied, dropped: r.dropped });
  }
  return out;
}

module.exports = { searchCandidates };
