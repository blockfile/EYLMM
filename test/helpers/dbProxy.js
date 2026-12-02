'use strict';
// A real Db whose collections are wrapped, for tests that change what one call does. Every other
// call, on every other collection, goes straight through to the database. Four wrappers share one
// proxy:
//   spyDb(db)                                  records every read as { collection, op, args } (and readsOf(name))
//   dbOverriding(db, collection, method, fn)   `method` of `collection` is replaced by fn(call, args),
//                                              where call(...args) is the real method
//   failingOnce(db, collection, method)        the first call of `method` on `collection` rejects
//   dbFailing(db, collection, method, times, message)  the first `times` calls reject with `message`
const READS = new Set(['find', 'findOne', 'aggregate', 'countDocuments']);

// The Db with each collection passed through `wrap(name, collection)`; wrap returns the collection to use.
function proxyDb(db, wrap) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') return (name, ...rest) => wrap(name, target.collection(name, ...rest));
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

// The collection with `replace(prop, original)` consulted for each method: it returns the function
// to call instead (original is bound to the collection), or null to keep it.
function wrapMethods(coll, replace) {
  return new Proxy(coll, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      const call = (...args) => v.apply(target, args);
      return replace(prop, call) || v.bind(target);
    },
  });
}

function spyDb(db) {
  const calls = [];
  const proxy = proxyDb(db, (name, coll) => wrapMethods(coll, (prop, call) => (READS.has(prop)
    ? (...args) => { calls.push({ collection: name, op: prop, args }); return call(...args); }
    : null)));
  return { db: proxy, calls, readsOf: (name) => calls.filter((c) => c.collection === name) };
}

function dbOverriding(db, collection, method, fn) {
  return proxyDb(db, (name, coll) => (name !== collection ? coll : wrapMethods(coll, (prop, call) => (
    prop === method ? (...args) => fn(call, args) : null))));
}

function dbFailing(db, collection, method, times, message) {
  let left = times;
  return dbOverriding(db, collection, method, (call, args) => {
    if (left > 0) {
      left -= 1;
      return Promise.reject(new Error(message));
    }
    return call(...args);
  });
}

const failingOnce = (db, collection, method) => dbFailing(db, collection, method, 1, `${collection}.${method} failed`);

module.exports = { spyDb, dbOverriding, dbFailing, failingOnce };
