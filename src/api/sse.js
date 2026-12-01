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
function sseHandler({
  db, config, now = Date.now, pollMs = 1000, keepAliveMs = 15_000, gapMs = 5000, gapClock = Date.now,
  log = null, latest = latestSeq, timers = { setInterval, clearInterval },
}) {
  return async function stream(req, res, next) {
    // Registered before any await, so a client that leaves during set-up leaves nothing running.
    let closed = false;
    let pollTimer = null;
    let aliveTimer = null;
    const stop = () => {
      closed = true;
      if (pollTimer) timers.clearInterval(pollTimer);
      if (aliveTimer) timers.clearInterval(aliveTimer);
      pollTimer = null;
      aliveTimer = null;
    };
    res.on('close', stop);

    let last;
    try {
      last = parseSeq(req.get('last-event-id') ?? req.query.lastEventId);
      if (last === null) last = await latest(db);
    } catch (err) {
      return next(err);
    }
    if (closed || res.destroyed) { stop(); return undefined; }
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // nginx: do not buffer the stream
    });
    res.flushHeaders();
    res.write('retry: 3000\n\n');

    let busy = false;
    let gap = null; // { seq, since }: the missing seq the cursor is held at
    let lastDbLog = 0;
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
            let out = null;
            try {
              out = frame(eventView(ev, { config, pool, nowMs: now() }));
            } catch (err) {
              // A stored event that cannot be rendered is skipped, never allowed to stop the stream.
              if (log) log.error(`sse: skipped event ${ev.seq} (${ev.type}): ${err && err.message}`);
            }
            if (out) res.write(out);
            last = ev.seq;
          }
          if (held || events.length < BATCH) break;
        }
      } catch (err) {
        // The database read failed: the cursor has not moved, so the next poll retries.
        const t = gapClock();
        if (log && t - lastDbLog >= 10_000) { lastDbLog = t; log.error(`sse: reading events failed: ${err && err.message}`); }
        if (!closed) res.write(': events unavailable, retrying\n\n');
      } finally {
        busy = false;
      }
    }
    pollTimer = timers.setInterval(poll, pollMs);
    aliveTimer = timers.setInterval(() => { if (!closed) res.write(': keep-alive\n\n'); }, keepAliveMs);
    poll();
    return undefined;
  };
}

module.exports = { sseHandler, parseSeq };
