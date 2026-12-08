'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { sseHandler, parseSeq } = require('./sse');
const { emitEvent } = require('../db/events');
const { getState, patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, readSse } = require('../../test/helpers/http');
const { spyDb, dbOverriding } = require('../../test/helpers/dbProxy');
const { POOL, PROPOSAL, EFFECTIVE, snapshot, NOW } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

let mongo;
let db;
let server;
const config = liveConfig();
const named = (frames) => frames.filter((f) => f.event);
const GAP_MS = 300;
// /stream-gap's gap clock: the hold of a missing seq ends only when a test moves it (M14: no race
// between a real 300 ms hold and the test's own steps).
let gapNow = 0;
const opened = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

test.before(async () => {
  mongo = await startMongo();
  db = mongo.db;
  await clearDatabase(db);
  await getState(db, config);
  await patchState(db, { info: { version: '0.1.0', tradingAddress: null, pool: POOL } });
  const app = express();
  app.get('/stream', sseHandler({ db, config, now: () => NOW, pollMs: 20, keepAliveMs: 60 }));
  app.get('/stream-gap', sseHandler({ db, config, now: () => NOW, pollMs: 20, keepAliveMs: 5000, gapMs: GAP_MS, gapClock: () => gapNow }));
  server = await listen(app);
});
test.after(async () => { await server.close(); await mongo.stop(); });

const decision = { id: 7, at: new Date(NOW), mode: 'paper', blockNumber: 1, mid: 0.001, ref: 0.001, effective: EFFECTIVE, proposal: { ...PROPOSAL, amountInRaw: '41388888888888888888', expectedOutRaw: '1', minOutRaw: '1' }, checks: [], outcome: 'wait', tradeId: null, error: null };

test('parseSeq accepts only a whole number', () => {
  assert.equal(parseSeq('42'), 42);
  assert.equal(parseSeq(' 7 '), 7);
  assert.equal(parseSeq('7a'), null);
  assert.equal(parseSeq(undefined), null);
});

test('a new client gets the events after it connects, framed id / event / data, data as the REST view', async () => {
  const o = opened();
  const reading = readSse(`${server.base}/stream`, { until: (frames) => named(frames).length >= 2, onOpen: o.open });
  await o.p; // the stream has read where it starts: what is emitted now is after it
  const s1 = await emitEvent(db, 'decision', decision);
  const s2 = await emitEvent(db, 'status', { state: { switches: { swaps: false, funding: false }, pauses: {}, kill: null, info: { pool: POOL } }, effectiveState: 'calm', command: { id: 3, type: 'pause', status: 'applied', result: { paused: true } }, reason: null });
  const { status, headers, frames, raw } = await reading;
  assert.equal(status, 200);
  assert.match(headers.get('content-type'), /^text\/event-stream/);
  assert.match(raw, /^retry: 3000\n\n/);
  const [d, s] = named(frames);
  assert.deepEqual([d.id, d.event], [String(s1), 'decision']);
  assert.equal(d.data.proposal.amountIn, '41.388888888888888888');
  assert.equal(d.data.at, new Date(NOW).toISOString());
  assert.deepEqual([s.id, s.event], [String(s2), 'status']);
  assert.equal(s.data.mode, 'paper');
  assert.equal(s.data.effectiveState, 'calm');
  assert.deepEqual(s.data.command, { id: 3, type: 'pause', status: 'applied', result: { paused: true } });
});

// Rehearsal E, 2026-12-08: the trade event serves a live trade whose swap never went out as
// GET /api/trades does: no hash, notSent.
test('a trade event for a live trade whose swap never went out has txHash null and notSent', async () => {
  const o = opened();
  const reading = readSse(`${server.base}/stream`, { until: (frames) => named(frames).length >= 1, onOpen: o.open });
  await o.p;
  const seq = await emitEvent(db, 'trade', {
    id: 8, mode: 'live', decisionId: 8, side: 'sell', status: 'reverted', amountInRaw: '5', amountOutRaw: '0', gasWei: '0',
    txHash: `0x${'9c'.repeat(32)}`, notSent: true, booked: true, at: new Date(NOW),
  });
  const [t] = named((await reading).frames);
  assert.deepEqual([t.id, t.event, t.data.status, t.data.txHash, t.data.notSent], [String(seq), 'trade', 'reverted', null, true]);
});

test('Last-Event-ID resumes after that seq, in order; ?lastEventId= does the same', async () => {
  const a = await emitEvent(db, 'tick', snapshot(1000));
  const b = await emitEvent(db, 'intel', { id: 1, at: new Date(NOW), model: 'claude-opus-5-5', trigger: 'schedule', state: 'calm', confidence: 0.8, reasons: [], risk_flags: [], suggest: null, error: null, costUsd: 0.01, latencyMs: 900 });
  const c = await emitEvent(db, 'anomaly', { type: 'price_jump', severity: 'warn', key: 'price_jump:1', evidence: { movePct: 9 }, at: new Date(NOW), expiresAt: new Date(NOW + 60_000) });
  const resumed = await readSse(`${server.base}/stream`, { headers: { 'last-event-id': String(a) }, until: (f) => named(f).length >= 2 });
  assert.deepEqual(named(resumed.frames).map((f) => [f.id, f.event]), [[String(b), 'intel'], [String(c), 'anomaly']]);
  assert.equal(named(resumed.frames)[0].data.at, new Date(NOW).toISOString());
  assert.equal(named(resumed.frames)[1].data.live, true);
  const byQuery = await readSse(`${server.base}/stream?lastEventId=${b}`, { until: (f) => named(f).length >= 1 });
  assert.deepEqual(named(byQuery.frames).map((f) => f.id), [String(c)]);
  const tickView = (await readSse(`${server.base}/stream`, { headers: { 'last-event-id': String(a - 1) }, until: (f) => named(f).length >= 1 })).frames.find((f) => f.event === 'tick');
  assert.equal(tickView.data.mid, 0.000985);
  assert.equal(tickView.data.fee.totalPct, 0.2);
});

test('a quiet stream sends keep-alive comments', async () => {
  const { frames } = await readSse(`${server.base}/stream`, { until: (f) => f.some((x) => x.comment === 'keep-alive') });
  assert.ok(frames.some((x) => x.comment === 'keep-alive'));
});

// Carried requirement: emitEvent takes its seq before inserting, so seq N+1 can be visible before N.
const rawEvent = (seq) => db.collection('events').insertOne({ seq, type: 'tick', data: snapshot(1000), at: new Date() });

test('a late seq is not skipped: 1, 3 inserted, then 2, arrive as 1, 2, 3 in order', async () => {
  const base = 1000;
  await rawEvent(base + 1);
  await rawEvent(base + 3);
  const o = opened();
  const reading = readSse(`${server.base}/stream-gap`, { headers: { 'last-event-id': String(base) }, until: (f) => named(f).length >= 3, onOpen: o.open });
  await o.p; // the gap clock stands still: 3 is held back however long this takes
  await rawEvent(base + 2);
  const { frames } = await reading;
  assert.deepEqual(named(frames).map((f) => f.id), [String(base + 1), String(base + 2), String(base + 3)]);
});

test('a permanent gap is held for the timeout, then skipped', async () => {
  const base = 2000;
  await rawEvent(base + 1);
  await rawEvent(base + 3);
  const t0 = gapNow;
  let at3 = null;
  // Once 1 is out (and 3 held behind the gap), the gap clock moves past the hold: only then may 3 come.
  const { frames } = await readSse(`${server.base}/stream-gap`, {
    headers: { 'last-event-id': String(base) },
    until: (f) => {
      const ids = named(f).map((x) => x.id);
      if (ids.includes(String(base + 3))) { at3 = gapNow - t0; return true; }
      if (ids.includes(String(base + 1)) && gapNow === t0) gapNow = t0 + GAP_MS;
      return false;
    },
  });
  assert.deepEqual(named(frames).map((f) => f.id), [String(base + 1), String(base + 3)]);
  assert.equal(at3, GAP_MS, `seq ${base + 3} came only once the ${GAP_MS} ms hold had passed on the gap clock`);
});

// Fix round 1: timers, a poison event, a failing database read.
function countingTimers() {
  const t = { active: 0, setInterval: (...a) => { t.active += 1; return setInterval(...a); }, clearInterval: (h) => { t.active -= 1; clearInterval(h); } };
  return t;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a client that leaves during set-up leaves no timer running; a normal one clears both on close', async () => {
  const timers = countingTimers();
  let release;
  const slow = new Promise((r) => { release = r; });
  // Each step waits for what it needs (M14): the handler in its set-up read, the server seeing the
  // client leave, the handler done; no sleep guesses how long those take.
  const hooks = { entered: opened(), closed: { slow: opened(), ok: opened() }, done: null };
  const slowHandler = sseHandler({ db, config, now: () => NOW, pollMs: 20, keepAliveMs: 50, timers, latestWindow: () => { hooks.entered.open(); return slow; } });
  const okHandler = sseHandler({ db, config, now: () => NOW, pollMs: 20, keepAliveMs: 50, timers });
  const app = express();
  app.get('/slow', (req, res, next) => { res.on('close', hooks.closed.slow.open); hooks.done = slowHandler(req, res, next); });
  app.get('/ok', (req, res, next) => { res.on('close', hooks.closed.ok.open); okHandler(req, res, next); });
  const srv = await listen(app);
  try {
    const ac = new AbortController();
    const pending = fetch(`${srv.base}/slow`, { signal: ac.signal }).catch(() => null);
    await hooks.entered.p; // the handler waits on its set-up read
    ac.abort();
    await pending;
    await hooks.closed.slow.p; // the server has seen the client leave
    release([]);
    await hooks.done; // the set-up finished, after the client left
    assert.equal(timers.active, 0, 'no interval started or left over after an abort during set-up');
    await readSse(`${srv.base}/ok`, { until: (f, raw) => raw.length > 0 });
    await hooks.closed.ok.p; // the stream closed on the server
    assert.equal(timers.active, 0, 'both intervals cleared when the stream closes');
  } finally { await srv.close(); }
});

test('an event that cannot be rendered is skipped and logged; the next one is delivered', async () => {
  const base = 3000;
  const logged = [];
  await db.collection('events').insertOne({ seq: base + 1, type: 'decision', data: { proposal: { action: 'buy', amountInRaw: 'not-a-number' } }, at: new Date() });
  await rawEvent(base + 2);
  const app = express();
  app.get('/s', sseHandler({ db, config, now: () => NOW, pollMs: 20, keepAliveMs: 5000, gapMs: GAP_MS, log: { error: (m) => logged.push(m) } }));
  const srv = await listen(app);
  try {
    const { frames } = await readSse(`${srv.base}/s`, { headers: { 'last-event-id': String(base) }, until: (f) => named(f).length >= 1 });
    assert.deepEqual(named(frames).map((f) => f.id), [String(base + 2)]);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /skipped event 3001 \(decision\)/);
  } finally { await srv.close(); }
});

test('a failing database read retries without advancing the cursor, and is logged', async () => {
  const base = 4000;
  await rawEvent(base + 1);
  let failing = true;
  const flaky = { collection: (n) => (n === 'events' && failing ? { find: () => { throw new Error('connection reset'); } } : db.collection(n)) };
  const logged = [];
  const app = express();
  app.get('/s', sseHandler({ db: flaky, config, now: () => NOW, pollMs: 20, keepAliveMs: 5000, log: { error: (m) => logged.push(m) } }));
  const srv = await listen(app);
  try {
    // The reads come back once the stream has said a poll failed (no sleep to guess when).
    const { frames, raw } = await readSse(`${srv.base}/s`, {
      headers: { 'last-event-id': String(base) },
      until: (f, text) => { if (text.includes(': events unavailable')) failing = false; return named(f).length >= 1; },
    });
    assert.match(raw, /: events unavailable, retrying/);
    assert.deepEqual(named(frames).map((f) => f.id), [String(base + 1)]);
    assert.equal(logged.length, 1, 'logged once, rate-limited');
    assert.match(logged[0], /connection reset/);
  } finally { await srv.close(); }
});

// Final review item 7: the public stream is bounded per address and in total; a stream over a cap
// is answered 429 and polls nothing.
async function openStream(url) {
  const ac = new AbortController();
  const res = await fetch(url, { signal: ac.signal });
  return { res, close: () => { ac.abort(); return res.body ? res.body.cancel().catch(() => {}) : null; } };
}
async function statusOf(url) {
  const ac = new AbortController();
  const res = await fetch(url, { signal: ac.signal });
  const body = res.status === 200 ? null : await res.json();
  ac.abort();
  return { status: res.status, body, retryAfter: res.headers.get('retry-after') };
}
const until = async (check, ms = 2000) => { const end = Date.now() + ms; while (Date.now() < end && !(await check())) await sleep(20); };

test('item 7: SSE_MAX_PER_IP streams per address; one more is a 429, and a closed stream frees its place', async () => {
  const app = express();
  app.get('/s', sseHandler({ db, config, now: () => NOW, pollMs: 50, keepAliveMs: 5000, maxPerIp: 2, maxStreams: 10 }));
  const srv = await listen(app);
  const open = [];
  try {
    open.push(await openStream(`${srv.base}/s`), await openStream(`${srv.base}/s`));
    assert.deepEqual(open.map((o) => o.res.status), [200, 200]);
    const over = await statusOf(`${srv.base}/s`);
    assert.equal(over.status, 429);
    assert.equal(over.body.error.code, 'too_many_streams');
    assert.match(over.body.error.message, /SSE_MAX_PER_IP/);
    assert.ok(Number(over.retryAfter) > 0);
    await open.shift().close();
    let again = null;
    await until(async () => { again = await statusOf(`${srv.base}/s`); return again.status === 200; });
    assert.equal(again.status, 200, 'the closed stream\'s place is free again');
  } finally {
    for (const o of open) await o.close();
    await srv.close();
  }
});

test('item 7: SSE_MAX_STREAMS in all; one more is a 429 naming it', async () => {
  const app = express();
  app.get('/s', sseHandler({ db, config, now: () => NOW, pollMs: 50, keepAliveMs: 5000, maxPerIp: 10, maxStreams: 2 }));
  const srv = await listen(app);
  const open = [];
  try {
    open.push(await openStream(`${srv.base}/s`), await openStream(`${srv.base}/s`));
    const over = await statusOf(`${srv.base}/s`);
    assert.equal(over.status, 429);
    assert.equal(over.body.error.code, 'too_many_streams');
    assert.match(over.body.error.message, /SSE_MAX_STREAMS/);
  } finally {
    for (const o of open) await o.close();
    await srv.close();
  }
});

test('item 7: the caps default to SSE_MAX_PER_IP and SSE_MAX_STREAMS from the config', async () => {
  const app = express();
  app.get('/s', sseHandler({ db, config: liveConfig({ SSE_MAX_PER_IP: '1' }), now: () => NOW, pollMs: 50, keepAliveMs: 5000 }));
  const srv = await listen(app);
  const open = [];
  try {
    open.push(await openStream(`${srv.base}/s`));
    assert.equal(open[0].res.status, 200);
    assert.equal((await statusOf(`${srv.base}/s`)).status, 429);
  } finally {
    for (const o of open) await o.close();
    await srv.close();
  }
});

// Task 7 (stage 1 minor): backpressure, a new client's late lower seq, a Last-Event-ID past the newest.
const { EventEmitter } = require('node:events');
function fakeRes({ writeOk = () => true } = {}) {
  const res = new EventEmitter();
  res.writes = [];
  res.destroyed = false;
  res.status = () => res;
  res.set = () => res;
  res.flushHeaders = () => {};
  res.json = () => res;
  res.write = (chunk) => { res.writes.push(chunk); return writeOk(res.writes.length); };
  res.destroy = () => { res.destroyed = true; res.emit('close'); };
  return res;
}
const fakeReq = (headers = {}) => ({ ip: '10.0.0.9', query: {}, get: (k) => headers[k.toLowerCase()] });
const eventIds = (res) => res.writes.map((w) => /^id: (\d+)/.exec(w)).filter(Boolean).map((m) => Number(m[1]));

// Timers the test drives by hand: nothing here depends on how fast the machine is.
function manualTimers() {
  const t = { intervals: [], timeouts: [] };
  t.setInterval = (fn) => { const h = { fn, on: true }; t.intervals.push(h); return h; };
  t.clearInterval = (h) => { h.on = false; };
  t.setTimeout = (fn) => { const h = { fn, on: true }; t.timeouts.push(h); return h; };
  t.clearTimeout = (h) => { h.on = false; };
  t.tick = () => t.intervals.filter((h) => h.on).forEach((h) => h.fn()); // the poll and the keep-alive
  t.pendingTimeouts = () => t.timeouts.filter((h) => h.on).length;
  t.fireTimeouts = () => t.timeouts.filter((h) => h.on).forEach((h) => { h.on = false; h.fn(); });
  return t;
}
const handlerWith = (timers, extra = {}) => sseHandler({ db, config, now: () => NOW, pollMs: 10, keepAliveMs: 10, timers, gapMs: 60_000, lateMs: 60_000, ...extra });
const sawRetry = (res) => res.writes.some((w) => w.startsWith('retry:'));

test('backpressure: after write returns false nothing more is written until drain, then it resumes in order', async () => {
  const base = 100000;
  const timers = manualTimers();
  const res = fakeRes({ writeOk: (n) => n !== 2 }); // write 1 is the retry line; write 2 (first event) is refused
  await rawEvent(base + 1); await rawEvent(base + 2); await rawEvent(base + 3);
  await handlerWith(timers, { drainTimeoutMs: 5000 })(fakeReq({ 'last-event-id': String(base) }), res, () => {});
  await until(() => eventIds(res).length === 1);
  for (let i = 0; i < 5; i += 1) timers.tick(); // polls and keep-alives while undrained: all do nothing
  assert.deepEqual(eventIds(res), [base + 1], 'only the write that filled the buffer went out');
  assert.equal(res.writes.filter((w) => w.startsWith(':')).length, 0, 'no comment frames either while undrained');
  res.emit('drain');
  await until(() => { timers.tick(); return eventIds(res).length === 3; });
  assert.deepEqual(eventIds(res), [base + 1, base + 2, base + 3]);
  res.destroy();
});

test('backpressure: undrained past the timeout the client is closed; a drain cancels it; closing clears it', async () => {
  const base = 110000;
  await rawEvent(base + 1);
  const timers = manualTimers();
  const handler = handlerWith(timers, { drainTimeoutMs: 30_000 });

  const stuck = fakeRes({ writeOk: (n) => n < 2 });
  await handler(fakeReq({ 'last-event-id': String(base) }), stuck, () => {});
  await until(() => eventIds(stuck).length === 1);
  assert.equal(timers.pendingTimeouts(), 1, 'the drain timeout is armed by the refused write');
  assert.equal(stuck.destroyed, false);
  timers.fireTimeouts();
  assert.equal(stuck.destroyed, true, 'closed when the timeout fires');

  const drained = fakeRes({ writeOk: (n) => n < 2 });
  await handler(fakeReq({ 'last-event-id': String(base) }), drained, () => {});
  await until(() => eventIds(drained).length === 1);
  assert.equal(timers.pendingTimeouts(), 1);
  drained.emit('drain');
  assert.equal(timers.pendingTimeouts(), 0, 'a drain cancels the timeout');
  timers.fireTimeouts();
  assert.equal(drained.destroyed, false);
  await rawEvent(base + 2); // after the drain the stream goes on, and a refused write arms one new timeout
  const pollOnly = () => timers.intervals.filter((h) => h.on)[0].fn(); // not the keep-alive, which would fill the buffer first
  await until(() => { pollOnly(); return eventIds(drained).length === 2; });
  assert.deepEqual(eventIds(drained), [base + 1, base + 2]);
  assert.equal(timers.pendingTimeouts(), 1, 'the next refused write arms exactly one new timeout');
  assert.equal(drained.destroyed, false);
  drained.destroy();

  const leaving = fakeRes({ writeOk: (n) => n < 2 });
  await handler(fakeReq({ 'last-event-id': String(base) }), leaving, () => {});
  await until(() => eventIds(leaving).length === 1);
  assert.equal(timers.pendingTimeouts(), 1);
  leaving.destroy(); // the client goes while paused
  assert.equal(timers.pendingTimeouts(), 0, 'closing while paused clears the drain timer');
});

test('a new client does not miss a lower seq that becomes visible after a higher one it started at', async () => {
  const base = 120000;
  const timers = manualTimers();
  const res = fakeRes();
  await rawEvent(base + 2); // seq base+1 is taken but not inserted yet
  await handlerWith(timers)(fakeReq(), res, () => {});
  assert.ok(sawRetry(res), 'the window was recorded before the stream opened');
  await rawEvent(base + 1); // lower than the cursor the new client started at
  await rawEvent(base + 3);
  await until(() => { timers.tick(); return eventIds(res).length === 2; });
  assert.deepEqual(eventIds(res), [base + 1, base + 3]);
  res.destroy();
});

test('a Last-Event-ID newer than the newest event is treated as the newest, not as silence', async () => {
  const base = 130000;
  const timers = manualTimers();
  const res = fakeRes();
  await rawEvent(base + 1);
  await handlerWith(timers)(fakeReq({ 'last-event-id': String(base + 5000) }), res, () => {});
  assert.ok(sawRetry(res));
  await rawEvent(base + 2);
  await until(() => { timers.tick(); return eventIds(res).length === 1; });
  assert.deepEqual(eventIds(res), [base + 2]);
  res.destroy();
});

// Item 6.10: a new client's set-up is one `events` read, and the late watch runs once per poll.
const writesWithReadMark = (spy) => {
  const res = fakeRes();
  const write = res.write;
  res.write = (chunk) => { if (chunk.startsWith('retry:') && res.readsAtOpen === undefined) res.readsAtOpen = spy.readsOf('events').length; return write(chunk); };
  return res;
};

test('a new client set-up reads events once, for its start and its late-watch window together', async () => {
  const base = 200000;
  await rawEvent(base);
  const spy = spyDb(db);
  const res = writesWithReadMark(spy);
  await sseHandler({ db: spy.db, config, now: () => NOW, pollMs: 10, keepAliveMs: 10, timers: manualTimers(), gapMs: 60_000, lateMs: 60_000 })(fakeReq(), res, () => {});
  assert.equal(res.readsAtOpen, 1, 'one events read before the stream opened');
  res.destroy();
});

test('the late-window read runs once per poll, not once per batch', async () => {
  const base = 300000;
  await rawEvent(base);
  // The first poll (nothing to send) ends with its late-window read: once that read has come back,
  // the poll is done (the rest of it runs on at once, with no other wait). M14: no sleep for it.
  let lateDone = 0;
  const tracked = dbOverriding(db, 'events', 'find', (call, args) => {
    const cursor = call(...args);
    if (!(args[0] && args[0].seq && args[0].seq.$lte !== undefined)) return cursor;
    const toArray = cursor.toArray.bind(cursor);
    cursor.toArray = async () => { const out = await toArray(); lateDone += 1; return out; };
    return cursor;
  });
  const spy = spyDb(tracked);
  const timers = manualTimers();
  const res = fakeRes();
  await sseHandler({ db: spy.db, config, now: () => NOW, pollMs: 10, keepAliveMs: 10, timers, gapMs: 60_000, lateMs: 60_000 })(fakeReq(), res, () => {});
  await until(() => lateDone >= 1);
  assert.equal(lateDone, 1, 'the first poll read the late window once');
  const mark = spy.readsOf('events').length;
  await db.collection('events').insertMany(Array.from({ length: 250 }, (_, i) => ({ seq: base + 1 + i, type: 'tick', data: snapshot(1000), at: new Date() })));
  timers.tick(); // one poll reads all three batches
  await until(() => eventIds(res).length === 250, 5000);
  const reads = spy.readsOf('events').slice(mark);
  const batches = reads.filter((c) => c.op === 'find' && c.args[0].seq && c.args[0].seq.$gt !== undefined && c.args[0].seq.$lte === undefined).length;
  const lateReads = reads.filter((c) => c.op === 'find' && c.args[0].seq && c.args[0].seq.$lte !== undefined).length;
  assert.equal(batches, 3, 'one poll, three full-or-partial batches');
  assert.equal(lateReads, 1, 'the late window is read once for that poll');
  res.destroy();
});
