'use strict';
const { nextSeq } = require('./counters');

// `learning` (stage 2 spec 11): a version or a cycle moved on; its data is emitLearning's.
const EVENT_TYPES = ['tick', 'decision', 'trade', 'intel', 'anomaly', 'funding', 'status', 'learning'];

// The SSE feed (spec 8): each event gets the next `seq`; the server tails by seq. `data` is the
// JSON the matching REST route returns for one item (already serialized: no bigint).
async function emitEvent(db, type, data) {
  if (!EVENT_TYPES.includes(type)) throw new Error(`emitEvent: unknown event type "${type}"`);
  const seq = await nextSeq(db, 'events');
  await db.collection('events').insertOne({ seq, type, data, at: new Date() });
  return seq;
}

// Events with seq > `seq`, oldest first, at most `limit`.
async function eventsAfter(db, seq, limit = 100) {
  return db.collection('events')
    .find({ seq: { $gt: Number(seq) || 0 } }, { projection: { _id: 0 } })
    .sort({ seq: 1 })
    .limit(limit)
    .toArray();
}

module.exports = { emitEvent, eventsAfter, EVENT_TYPES };
