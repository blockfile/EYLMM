'use strict';
// The real Db, with every read its collections are asked for recorded as { collection, op, args } (find, findOne, aggregate,
// countDocuments): for tests that a route or a repository asks MongoDB for less (a projection, an aggregation) or, behind a
// cache, not at all. Everything else passes straight through.
const READS = new Set(['find', 'findOne', 'aggregate', 'countDocuments']);

function spyDb(db) {
  const calls = [];
  const spyCollection = (name, coll) => new Proxy(coll, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (!READS.has(prop)) return v.bind(target);
      return (...args) => {
        calls.push({ collection: name, op: prop, args });
        return v.apply(target, args);
      };
    },
  });
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') return (name, ...rest) => spyCollection(name, target.collection(name, ...rest));
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db: proxy, calls, readsOf: (name) => calls.filter((c) => c.collection === name) };
}

module.exports = { spyDb };
