'use strict';
// A real Db whose collections are wrapped, for tests that change what one call does. Every other
// call, on every other collection, goes straight through to the database. The wrappers share one
// proxy (the tests' local copies were folded in here: final review M14):
//   spyDb(db)                                  records every read as { collection, op, args } (and readsOf(name))
//   dbWithMethods(db, collections, replace)    each method of the named collection(s) (a name or a
//                                              list) goes through replace(prop, call): the function
//                                              to call instead, or null to keep it
//   dbOverriding(db, collection, method, fn)   `method` of `collection` is replaced by fn(call, args),
//                                              where call(...args) is the real method
//   failingOnce(db, collection, method)        the first call of `method` on `collection` fails
//   dbFailing(db, collection, method, times, message)  the first `times` calls fail with `message`:
//                                              a promise method rejects; a cursor method (find,
//                                              aggregate) returns its cursor, whose reads reject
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

function dbWithMethods(db, collections, replace) {
  const names = new Set([].concat(collections));
  return proxyDb(db, (name, coll) => (names.has(name) ? wrapMethods(coll, (prop, call) => replace(String(prop), call)) : coll));
}

function dbOverriding(db, collection, method, fn) {
  return dbWithMethods(db, collection, (prop, call) => (prop === method ? (...args) => fn(call, args) : null));
}

// The driver's find and aggregate return a cursor at once; the read fails when the cursor is read.
const CURSOR_METHODS = new Set(['find', 'aggregate', 'listIndexes']);
const CURSOR_READS = ['toArray', 'next', 'hasNext', 'tryNext', 'forEach'];

function dbFailing(db, collection, method, times, message) {
  let left = times;
  return dbOverriding(db, collection, method, (call, args) => {
    if (left <= 0) return call(...args);
    left -= 1;
    if (!CURSOR_METHODS.has(method)) return Promise.reject(new Error(message));
    const cursor = call(...args);
    for (const read of CURSOR_READS) cursor[read] = () => Promise.reject(new Error(message));
    return cursor;
  });
}

const failingOnce = (db, collection, method) => dbFailing(db, collection, method, 1, `${collection}.${method} failed`);

module.exports = { spyDb, dbWithMethods, dbOverriding, dbFailing, failingOnce };
