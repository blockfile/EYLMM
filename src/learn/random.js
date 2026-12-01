'use strict';
const crypto = require('crypto');

// Every random choice of the learner (the numeric search, the stress scenarios) comes from here,
// seeded by a string id (a cycle id, a segment id), so the same inputs give the same cycle.
// sfc32, its 128-bit state taken from sha256(seed): the same sequence on every platform.
// → () => a number in [0, 1).
function seededRandom(seed) {
  if (typeof seed !== 'string' || seed.length === 0) throw new Error(`seededRandom: the seed must be a non-empty string, got ${typeof seed === 'string' ? '""' : String(seed)}`);
  const h = crypto.createHash('sha256').update(seed, 'utf8').digest();
  let a = h.readUInt32LE(0);
  let b = h.readUInt32LE(4);
  let c = h.readUInt32LE(8);
  let d = h.readUInt32LE(12);
  const next = () => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 12; i += 1) next(); // mix the state before the first value is used
  return next;
}

module.exports = { seededRandom };
