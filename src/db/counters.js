'use strict';

// Atomic per-name sequence: 1, 2, 3, … Ids of decisions, trades, intel, commands, funding and the
// events' seq all come from here.
async function nextSeq(db, name) {
  const doc = await db.collection('counters').findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  if (!doc || !Number.isSafeInteger(doc.seq)) throw new Error(`nextSeq: no sequence for "${name}"`);
  return doc.seq;
}

module.exports = { nextSeq };
