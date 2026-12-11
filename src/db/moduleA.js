'use strict';
const { nextSeq } = require('./counters');
const { plain, pageSize, cursorOf } = require('./decisions');

// Module A's evaluations (Module A plan, Task 7; V2.0 9.6: "Every evaluation writes one decision
// record"): one row a closed chain minute, numbered from 1. A unique index on `minute` refuses a
// second row for a minute. Kept, like decisions (about 1,440 rows a day).
const COLLECTION = 'module_scores';
const NO_ID = { projection: { _id: 0 } };

// → the row as stored, with its id and without _id.
async function insertScore(db, row) {
  const doc = plain({ id: await nextSeq(db, COLLECTION), ...row });
  await db.collection(COLLECTION).insertOne(doc);
  const { _id, ...out } = doc;
  return out;
}

// Newest first; `before` is the id of the last row already shown.
function scoresPage(db, { limit = 50, before = null } = {}) {
  const b = cursorOf(before, 'module A evaluation');
  return db.collection(COLLECTION).find(b === null ? {} : { id: { $lt: b } }, NO_ID).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

module.exports = { insertScore, scoresPage, COLLECTION };
