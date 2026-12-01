'use strict';
// Fakes for the learning cycle's expensive collaborators (stage 2 Task 14): the collect step, the
// replay markets and the researcher; and spyDb, a db whose collections record every write.
const { applyChanges } = require('../../src/strategy/params');
const { poolInfoFixture } = require('./poolFixture');

const DAY_SEC = 86_400;
const OWN_POOL = poolInfoFixture().poolId;
const OTHER_POOL = `0x${'bb'.repeat(32)}`;

// The collections the learner may write (stage 2 Global Constraints), and `counters` (the ids of
// cycles, versions, commands and events).
const LEARNER_COLLECTIONS = Object.freeze([
  'learning_cycles', 'strategies', 'commands', 'events', 'counters', 'trades', 'swaps', 'corpus_launches', 'corpus_tokens', 'corpus_swaps', 'locks',
]);

const WRITES = new Set([
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
  'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite', 'drop',
]);

// → { db, writes }: `db` behaves as the real one; every write method called on one of its
// collections is recorded as { collection, op } before it runs.
function spyDb(db) {
  const writes = [];
  const wrap = (name, coll) => new Proxy(coll, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (WRITES.has(prop)) return (...args) => { writes.push({ collection: name, op: prop }); return v.apply(target, args); };
      return v.bind(target);
    },
  });
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') return (name, opts) => wrap(name, target.collection(name, opts));
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db: proxy, writes };
}

// `days` UTC-day segments of a pool, ending at endSec, oldest first (segmentsOf's shape, with poolId).
function segmentsFor(poolId, days, endSec) {
  return Array.from({ length: days }, (_, i) => {
    const fromSec = endSec - (days - i) * DAY_SEC;
    const day = new Date(fromSec * 1000).toISOString().slice(0, 10);
    return { id: `${poolId}:${day}`, day, fromSec, toSec: fromSec + DAY_SEC, swapCount: 120, poolId };
  });
}

// The collect step without a chain. onCall(args) runs first (it may advance a clock, stop a
// learner, or throw).
function fakeCollect({ nowSec, onCall = null }) {
  const calls = [];
  async function collect(args) {
    calls.push(args);
    if (onCall) await onCall(args);
    return { toBlock: 90_000, nowSec, fromSec: nowSec - 30 * DAY_SEC, antiSnipe: {}, gaps: [] };
  }
  return { collect, calls };
}

// Replay markets without swaps: ten UTC days of the own pool and of one other pool, and a
// runSegment that scores a version by score(strategy, segment, stressKind).
function fakeMarkets({ nowSec, score, ownDays = 10, otherDays = 10, onLoad = null }) {
  const calls = { load: 0, run: 0 };
  async function loadMarkets(args) {
    calls.load += 1;
    if (onLoad) await onLoad(args);
    const end = Math.floor(nowSec / DAY_SEC) * DAY_SEC;
    return {
      segmentsByToken: { [OWN_POOL]: segmentsFor(OWN_POOL, ownDays, end), [OTHER_POOL]: segmentsFor(OTHER_POOL, otherDays, end) },
      ownPoolId: OWN_POOL,
      runSegment(segment, strategy, stressKind = null) {
        calls.run += 1;
        const s = score(strategy, segment, stressKind);
        return { score: s, returnPct: s, maxDrawdownPct: 0, inventoryDevPct: 0, breached: false, dailyLossTrips: 0, fills: 2, outcomes: { paper_filled: 2 } };
      },
    };
  }
  return { loadMarkets, calls };
}

// A researcher that proposes `changes` (clamped by the real applyChanges, as createResearcher
// does) and explains a winner; `error` makes research degrade as a failed call does, `fail` makes
// it throw. Every input is kept.
function fakeResearcher({ changes = { edgeBps: 60 }, error = null, fail = null } = {}) {
  const inputs = { research: [], explain: [] };
  return {
    inputs,
    async research(input) {
      inputs.research.push(input);
      if (fail) throw fail;
      if (error) return { diagnosis: [], candidates: [], discarded: [], note: '', error, costUsd: 0 };
      const r = applyChanges({ from: input.active.params, changes, ranges: input.ranges, maxStepPct: input.maxStepPct });
      return {
        diagnosis: ['buys into small dips paid more than they made'],
        candidates: [{ id: 'claude-1', source: 'claude', changes, params: r.params, applied: r.applied, dropped: r.dropped, hypothesis: 'a wider edge waits out the noise', expected: 'fewer, better fills' }],
        discarded: [],
        note: 'look at the thin state next',
        error: null,
        costUsd: 0.4,
      };
    },
    async explain(input) {
      inputs.explain.push(input);
      return { text: 'The edge went from 50 to 60 bps: in replay it beat the active version on every validation day and under every stress test.', error: null, costUsd: 0.1 };
    },
  };
}

module.exports = { spyDb, fakeCollect, fakeMarkets, fakeResearcher, segmentsFor, LEARNER_COLLECTIONS, OWN_POOL, OTHER_POOL };
