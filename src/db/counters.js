'use strict';

// Atomic per-name sequence: 1, 2, 3, … Ids of decisions, trades, intel, commands, funding and the
// events' seq all come from here.
async function nextSeq(db, name) {
  const doc = await db.collection('counters').findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  // mongodb v6 returns the document; older drivers nested it under .value.
  return (doc && doc.seq) ?? (doc && doc.value && doc.value.seq);
}

module.exports = { nextSeq };
