'use strict';
const { eventsAfter } = require('../db/events');
const { eventView } = require('./serialize');

// GET /api/stream (spec 8): Server-Sent Events. The agent writes `events` rows with an increasing
// `seq`; this tails them every pollMs. Each frame is `id: <seq>`, `event: <type>`, `data: <JSON>`.
// A client that reconnects with Last-Event-ID (or ?lastEventId=) gets every event after that seq
// still kept (events live a day); a new client starts at the newest. A comment line keeps the
// connection open every keepAliveMs.
const BATCH = 100;
// A new client starts at the newest seq, but a lower seq may still be about to appear (emitEvent
// takes its seq before inserting). For lateMs after it connects, it also watches the REORDER_WINDOW
// seqs up to its start and sends any that were not there at connect, in seq order.
const REORDER_WINDOW = 20;

const parseSeq = (v) => (typeof v === 'string' && /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : null);
const frame = ({ id, type, data }) => `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

async function latestSeq(db) {
  const last = await db.collection('events').find({}, { projection: { seq: 1 } }).sort({ seq: -1 }).limit(1).next();
  return last ? last.seq : 0;
}

// A new client's start and its late-watch window in one read: the newest REORDER_WINDOW seqs, newest first.
const latestWindow = async (db) => db.collection('events').find({}, { projection: { seq: 1 } }).sort({ seq: -1 }).limit(REORDER_WINDOW).toArray();

// emitEvent takes its seq before inserting, and the agent has two concurrent emitters, so seq N+1
// can be visible before N. The tailer therefore delivers only a gapless run: at a gap it holds the
// cursor and waits up to gapMs, measured from when that gap was first seen, for the missing seq
// to appear. After that the seq is taken as lost (an insert that never happened) and skipped.
//
// Each open stream polls MongoDB, so the load is bounded (final review item 7): at most maxPerIp
// streams per client address (SSE_MAX_PER_IP) and maxStreams in all (SSE_MAX_STREAMS). One more is
// answered 429 too_many_streams at once, before any read. The counts are this handler's (one per app).
//
// Backpressure: when res.write returns false the stream writes nothing more (events or keep-alives)
// until the socket's 'drain'; the cursor holds, so nothing is lost. A client that stays undrained
// for drainTimeoutMs (30 s) is closed.
const RETRY_AFTER_SEC = 10;
function sseHandler({
  db, config, now = Date.now, pollMs = 1000, keepAliveMs = 15_000, gapMs = 5000, gapClock = Date.now,
  log = null, latestWindow: readWindow = latestWindow, timers = { setInterval, clearInterval, setTimeout, clearTimeout },
  maxPerIp = config.api.sseMaxPerIp, maxStreams = config.api.sseMaxStreams,
  drainTimeoutMs = 30_000, lateMs = gapMs,
}) {
  let total = 0;
  const byIp = new Map();
  const tooMany = (res, message) => res.status(429).set('Retry-After', String(RETRY_AFTER_SEC)).json({ error: { code: 'too_many_streams', message } });

  return async function stream(req, res, next) {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    if (total >= maxStreams) return tooMany(res, `the server already has ${maxStreams} event streams open (SSE_MAX_STREAMS): try again later`);
    if ((byIp.get(ip) || 0) >= maxPerIp) return tooMany(res, `this address already has ${maxPerIp} event streams open (SSE_MAX_PER_IP): close one first`);
    total += 1;
    byIp.set(ip, (byIp.get(ip) || 0) + 1);
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      total -= 1;
      const n = (byIp.get(ip) || 1) - 1;
      if (n > 0) byIp.set(ip, n); else byIp.delete(ip);
    };

    // Registered before any await, so a client that leaves during set-up leaves nothing running.
    let closed = false;
    let pollTimer = null;
    let aliveTimer = null;
    const setT = timers.setTimeout || setTimeout;
    const clearT = timers.clearTimeout || clearTimeout;
    let drainTimer = null;
    let paused = false;
    const stop = () => {
      closed = true;
      release();
      if (drainTimer) clearT(drainTimer);
      drainTimer = null;
      if (pollTimer) timers.clearInterval(pollTimer);
      if (aliveTimer) timers.clearInterval(aliveTimer);
      pollTimer = null;
      aliveTimer = null;
    };
    res.on('close', stop);
    res.on('drain', () => {
      paused = false;
      if (drainTimer) clearT(drainTimer);
      drainTimer = null;
    });
    const send = (chunk) => {
      if (closed) return;
      if (res.write(chunk) !== false || paused) return;
      paused = true;
      drainTimer = setT(() => { if (!closed) res.destroy(); }, drainTimeoutMs);
    };

    let last;
    let lateSeen = null; // the seqs present in the window at connect; one that appears later is late
    let lateUntil = 0;
    let fresh = false; // a new client: no Last-Event-ID
    try {
      last = parseSeq(req.get('last-event-id') ?? req.query.lastEventId);
      if (last === null) {
        // One read gives the start and the window, before anything is sent: a lower seq that becomes
        // visible after this read is late and gets sent; one visible before it is simply there.
        const rows = await readWindow(db);
        last = rows.length ? rows[0].seq : 0;
        fresh = true;
        lateUntil = gapClock() + lateMs;
        lateSeen = new Set(rows.map((r) => r.seq));
      } else {
        // An id newer than the newest event (a counter reset, a typo) is the newest, not silence.
        try { const newest = await latestSeq(db); if (last > newest) last = newest; } catch { /* keep the id; the poll retries reads */ }
      }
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
    send('retry: 3000\n\n');

    const startSeq = last;
    const render = (ev, pool) => {
      try {
        return frame(eventView(ev, { config, pool, nowMs: now() }));
      } catch (err) {
        // A stored event that cannot be rendered is skipped, never allowed to stop the stream.
        if (log) log.error(`sse: skipped event ${ev.seq} (${ev.type}): ${err && err.message}`);
        return null;
      }
    };
    const poolOf = async () => {
      const s = await db.collection('state').findOne({ _id: 'agent' }, { projection: { info: 1 } });
      return s && s.info ? s.info.pool : null;
    };
    async function sendLate() {
      if (!lateSeen) return;
      if (gapClock() > lateUntil) { lateSeen = null; return; }
      const rows = await db.collection('events').find({ seq: { $gt: startSeq - REORDER_WINDOW, $lte: startSeq } }, { projection: { _id: 0 } }).sort({ seq: 1 }).toArray();
      const fresher = rows.filter((ev) => !lateSeen.has(ev.seq));
      if (!fresher.length) return;
      const pool = await poolOf();
      for (const ev of fresher) {
        if (closed || paused) return;
        lateSeen.add(ev.seq);
        const out = render(ev, pool);
        if (out) send(out);
      }
    }

    let busy = false;
    let gap = null; // { seq, since }: the missing seq the cursor is held at
    let lastDbLog = 0;
    async function poll() {
      if (closed || busy || paused) return;
      busy = true;
      try {
        let first = true;
        for (;;) {
          if (paused) break;
          const events = await eventsAfter(db, last, BATCH);
          // After the first read, before its events go out: a lower seq visible by now goes first.
          // Once per poll: a long catch-up does not re-read the window for every batch.
          if (first) { first = false; await sendLate(); }
          if (paused) break;
          if (!events.length || closed) break;
          const pool = await poolOf();
          let held = false;
          for (const ev of events) {
            if (closed || paused) return;
            if (ev.seq !== last + 1) {
              if (!gap || gap.seq !== last + 1) gap = { seq: last + 1, since: gapClock() };
              if (gapClock() - gap.since < gapMs) { held = true; break; }
            }
            gap = null;
            const out = render(ev, pool);
            if (out) send(out);
            last = ev.seq;
          }
          if (held || events.length < BATCH) break;
        }
      } catch (err) {
        // The database read failed: the cursor has not moved, so the next poll retries.
        const t = gapClock();
        if (log && t - lastDbLog >= 10_000) { lastDbLog = t; log.error(`sse: reading events failed: ${err && err.message}`); }
        if (!closed && !paused) send(': events unavailable, retrying\n\n');
      } finally {
        busy = false;
      }
    }
    pollTimer = timers.setInterval(poll, pollMs);
    aliveTimer = timers.setInterval(() => { if (!closed && !paused) send(': keep-alive\n\n'); }, keepAliveMs);
    poll();
    return undefined;
  };
}

module.exports = { sseHandler, parseSeq };
