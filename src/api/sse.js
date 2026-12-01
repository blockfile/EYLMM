'use strict';
const { eventsAfter } = require('../db/events');
const { eventView } = require('./serialize');

// GET /api/stream (spec 8): Server-Sent Events. The agent writes `events` rows with an increasing
// `seq`; this tails them every pollMs. Each frame is `id: <seq>`, `event: <type>`, `data: <JSON>`.
// A client that reconnects with Last-Event-ID (or ?lastEventId=) gets every event after that seq
// still kept (events live a day); a new client starts at the newest. A comment line keeps the
// connection open every keepAliveMs.
const BATCH = 100;

const parseSeq = (v) => (typeof v === 'string' && /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : null);
const frame = ({ id, type, data }) => `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

async function latestSeq(db) {
  const last = await db.collection('events').find({}, { projection: { seq: 1 } }).sort({ seq: -1 }).limit(1).next();
  return last ? last.seq : 0;
}

// emitEvent takes its seq before inserting, and the agent has two concurrent emitters, so seq N+1
// can be visible before N. The tailer therefore delivers only a gapless run: at a gap it holds the
// cursor and waits up to gapMs, measured from when that gap was first seen, for the missing seq
// to appear. After that the seq is taken as lost (an insert that never happened) and skipped.
function sseHandler({ db, config, now = Date.now, pollMs = 1000, keepAliveMs = 15_000, gapMs = 5000, gapClock = Date.now }) {
  return async function stream(req, res, next) {
    let last;
    try {
      last = parseSeq(req.get('last-event-id') ?? req.query.lastEventId);
      if (last === null) last = await latestSeq(db);
    } catch (err) {
      return next(err);
    }
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // nginx: do not buffer the stream
    });
    res.flushHeaders();
    res.write('retry: 3000\n\n');

    let closed = false;
    let busy = false;
    let gap = null; // { seq, since }: the missing seq the cursor is held at
    async function poll() {
      if (closed || busy) return;
      busy = true;
      try {
        for (;;) {
          const events = await eventsAfter(db, last, BATCH);
          if (!events.length || closed) break;
          const state = await db.collection('state').findOne({ _id: 'agent' }, { projection: { info: 1 } });
          const pool = state && state.info ? state.info.pool : null;
          let held = false;
          for (const ev of events) {
            if (closed) return;
            if (ev.seq !== last + 1) {
              if (!gap || gap.seq !== last + 1) gap = { seq: last + 1, since: gapClock() };
              if (gapClock() - gap.since < gapMs) { held = true; break; }
            }
            gap = null;
            res.write(frame(eventView(ev, { config, pool, nowMs: now() })));
            last = ev.seq;
          }
          if (held || events.length < BATCH) break;
        }
      } catch {
        if (!closed) res.write(': events unavailable, retrying\n\n');
      } finally {
        busy = false;
      }
    }
    const pollTimer = setInterval(poll, pollMs);
    const aliveTimer = setInterval(() => { if (!closed) res.write(': keep-alive\n\n'); }, keepAliveMs);
    res.on('close', () => {
      closed = true;
      clearInterval(pollTimer);
      clearInterval(aliveTimer);
    });
    poll();
    return undefined;
  };
}

module.exports = { sseHandler, parseSeq };
