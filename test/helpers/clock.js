'use strict';
function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, sleep: async (ms) => { t += Math.max(0, ms); }, advance: (ms) => { t += ms; } };
}
module.exports = { fakeClock };
