'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, TRADING, STRANGER, hash, snapshot } = require('../../test/helpers/apiSeed');
const { liveConfig, TRADING_KEY } = require('../../test/helpers/liveWorld');
const { shortHash } = require('../market/price');
const { patchState } = require('../db/state');

let mongo;
let db;
let server;
let seeded;
const config = liveConfig({ CORS_ORIGINS: 'https://app.example' });
const get = (path) => request(server.base, path);

test.before(async () => {
  mongo = await startMongo();
  db = mongo.db;
  await clearDatabase(db);
  seeded = await seedApi(db, config);
  server = await listen(createApp({ db, config, now: () => NOW }));
});
test.after(async () => { await server.close(); await mongo.stop(); });

test('GET /api/health: alive when the agent ticked within 30 s', async () => {
  const r = await get('/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, agentAlive: true, lastTickAt: new Date(NOW - 2000).toISOString() });
});

test('GET /api/status: mode, switches, pauses, pool, our trading wallet, effective state, paper bias', async () => {
  const r = await get('/api/status');
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'paper');
  assert.deepEqual(r.body.switches.swaps, { env: false, runtime: false, live: false });
  assert.equal(r.body.paused, false);
  assert.equal(r.body.killed, false);
  assert.equal(r.body.tradingWallet, TRADING, 'our own trading wallet is public');
  assert.equal(r.body.quoteSymbol, 'HYPE');
  assert.equal(r.body.effectiveState, 'calm');
  assert.equal(r.body.version, '0.1.0');
  assert.match(r.body.paper_bias, /do not move it/);
  assert.equal(r.body.agent.alive, true);
});

test('GET /api/market: the latest snapshot, with the latest depth probe', async () => {
  const r = await get('/api/market');
  assert.equal(r.status, 200);
  assert.equal(r.body.mid, 0.000985);
  assert.deepEqual(r.body.fee, { totalPips: 2000, buyPips: 2000, totalPct: 0.2, buyPct: 0.2 });
  assert.deepEqual(r.body.antiSnipe, { active: false, until: null });
  assert.equal(r.body.depth.length, 3);
  assert.equal(r.body.depthAt, new Date(NOW - 30_000).toISOString());
  assert.deepEqual(Object.keys(r.body.metrics), ['w5m', 'w15m', 'w1h', 'w24h']);
  assert.equal(r.body.state.effective, 'calm');
});

test('GET /api/market/history: downsampled points for a window; a bad window is a 400', async () => {
  const r = await get('/api/market/history?window=1h');
  assert.equal(r.status, 200);
  assert.equal(r.body.window, '1h');
  assert.equal(r.body.points.length, 3);
  assert.deepEqual(Object.keys(r.body.points[0]), ['at', 'mid', 'ref', 'd', 'state']);
  const bad = await get('/api/market/history?window=2h');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'bad_request');
});

test('item 7: GET /api/market/history is cached for 5 s per window', async () => {
  let t = NOW;
  const srv = await listen(createApp({ db, config, now: () => t }));
  try {
    const first = await request(srv.base, '/api/market/history?window=1h');
    await db.collection('snapshots').insertOne({ ...snapshot(0), at: new Date(NOW + 2000), mid: 0.0011 }); // a bucket of its own
    t = NOW + 4000;
    const cached = await request(srv.base, '/api/market/history?window=1h');
    assert.deepEqual(cached.body, first.body, 'within 5 s: the same answer, no new aggregation');
    t = NOW + 5001;
    const fresh = await request(srv.base, '/api/market/history?window=1h');
    assert.equal(fresh.body.points.length, first.body.points.length + 1);
    assert.equal(fresh.body.to, new Date(NOW + 5001).toISOString());
  } finally {
    await db.collection('snapshots').deleteOne({ mid: 0.0011 });
    await srv.close();
  }
});

test('GET /api/swaps: newest first, ours flagged, traders as short hashes, never a full address', async () => {
  const r = await get('/api/swaps?limit=1');
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 1);
  const [ours] = r.body.items;
  assert.equal(ours.ours, true);
  assert.equal(ours.trader, shortHash(TRADING));
  assert.equal(ours.quote, '41.306111111111111111');
  assert.equal(r.body.next, ours.cursor);
  const next = await get(`/api/swaps?limit=1&before=${r.body.next}`);
  assert.equal(next.body.items[0].trader, shortHash(STRANGER));
  assert.equal(next.body.items[0].ours, false);
  const all = await get('/api/swaps');
  assert.equal(all.body.next, null);
  assert.ok(!all.text.toLowerCase().includes(STRANGER.slice(2).toLowerCase()));
  assert.ok(!all.text.toLowerCase().includes(TRADING.slice(2).toLowerCase()));
  assert.equal((await get('/api/swaps?before=12')).status, 400);
});

test('GET /api/swaps: the owner\'s swaps are marked owner, from EXCLUDED_WALLETS (OWNER_ADDRESS among them) and the fee wallet the agent names', async () => {
  const marks = async (base) => Object.fromEntries((await request(base, '/api/swaps')).body.items.map((s) => [s.trader, s.owner]));
  assert.deepEqual(await marks(server.base), { [shortHash(STRANGER)]: false, [shortHash(TRADING)]: false }, 'no owner wallet known: none is marked');
  const srv = await listen(createApp({ db, config: liveConfig({ CORS_ORIGINS: 'https://app.example', EXCLUDED_WALLETS: STRANGER }), now: () => NOW }));
  try {
    assert.deepEqual(await marks(srv.base), { [shortHash(STRANGER)]: true, [shortHash(TRADING)]: false });
  } finally {
    await srv.close();
  }
  await patchState(db, { 'info.feeAddress': STRANGER });
  try {
    assert.deepEqual(await marks(server.base), { [shortHash(STRANGER)]: true, [shortHash(TRADING)]: false }, 'the fee wallet\'s swaps are the owner\'s too');
  } finally {
    await patchState(db, { 'info.feeAddress': null });
  }
});

test('GET /api/anomalies: live and recent, with addresses in keys and evidence hashed', async () => {
  const r = await get('/api/anomalies');
  assert.equal(r.status, 200);
  assert.equal(r.body.live.length, 1);
  assert.equal(r.body.items.length, 1);
  assert.equal(r.body.items[0].type, 'round_trip');
  assert.equal(r.body.items[0].evidence.trader, shortHash(STRANGER));
  assert.equal(r.body.items[0].key, `round_trip:${shortHash(STRANGER)}:${hash(9)}`);
  assert.match(r.body.items[0].id, /^[0-9a-f]{24}$/);
  assert.ok(!r.text.toLowerCase().includes(STRANGER.slice(2).toLowerCase()));
});

test('GET /api/intel/latest and /api/intel: Claude\'s reads as intelView, and the effective state', async () => {
  const latest = await get('/api/intel/latest');
  assert.equal(latest.body.intel.state, 'calm');
  assert.equal(latest.body.intel.confidence, 0.8);
  assert.deepEqual(latest.body.intel.reasons, ['two-way flow, no anomalies']);
  assert.equal(latest.body.effective.state, 'calm');
  const list = await get('/api/intel');
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].input, undefined, 'the summary sent to Claude is not public');
  assert.equal(list.body.items[0].output, undefined, 'nor is Claude\'s raw output');
  assert.equal(latest.body.intel.input, undefined);
});

test('GET /api/decisions: proposals with human and raw amounts, every check, outcome; paged by id', async () => {
  const r = await get('/api/decisions?limit=1');
  const [d] = r.body.items;
  assert.equal(d.id, seeded.filled.id);
  assert.equal(d.outcome, 'paper_filled');
  assert.equal(d.tradeId, seeded.trade.id);
  assert.equal(d.proposal.amountIn, '41.388888888888888888');
  assert.equal(d.proposal.amountInRaw, '41388888888888888888');
  assert.equal(d.checks.length, 16);
  assert.equal(r.body.next, d.id);
  const older = await get(`/api/decisions?before=${r.body.next}`);
  assert.equal(older.body.items[0].outcome, 'wait');
  assert.equal(older.body.next, null);
  assert.equal((await get('/api/decisions?mode=live')).body.items.length, 0);
  assert.equal((await get('/api/decisions?limit=500')).status, 400);
});

test('GET /api/trades: fills by mode (the current mode by default)', async () => {
  const r = await get('/api/trades');
  assert.equal(r.body.mode, 'paper');
  assert.equal(r.body.items[0].status, 'filled');
  assert.equal(r.body.items[0].amountOut, '41936.425014203082236311');
  assert.equal(r.body.items[0].gasHype, '0.00003');
  assert.equal((await get('/api/trades?mode=live')).body.items.length, 0);
  assert.equal((await get('/api/trades?mode=moon')).status, 400);
});

// Rehearsal E, 2026-12-08: a live trade whose swap never went out is served with no hash (the
// website links txHash to the explorer) and notSent; the paper fill keeps notSent false.
test('GET /api/trades: a live trade whose swap never went out is served with txHash null and notSent; any other trade has notSent false', async () => {
  await db.collection('trades').insertOne({
    id: 9008, mode: 'live', decisionId: 9008, side: 'sell', status: 'reverted', amountInRaw: '5', amountOutRaw: '0', quoteRaw: '0', tokenRaw: '0', gasWei: '0',
    txHash: hash(9), notSent: true, booked: true, bookNote: 'the swap expired unsent: it never ran and cost nothing', at: new Date(NOW - 1000),
  });
  try {
    const [t] = (await get('/api/trades?mode=live')).body.items;
    assert.deepEqual([t.id, t.status, t.txHash, t.notSent], [9008, 'reverted', null, true]);
    assert.equal((await get('/api/trades')).body.items[0].notSent, false);
  } finally {
    await db.collection('trades').deleteMany({ id: 9008 });
  }
});

test('GET /api/pnl and /api/pnl/daily: the portfolio valued at the latest snapshot, and daily rows', async () => {
  const r = await get('/api/pnl?mode=paper');
  assert.equal(r.status, 200);
  assert.equal(r.body.capitalQuote, 999.98);
  assert.equal(r.body.feesQuote, 0.0828);
  assert.equal(r.body.today.trades, 1);
  assert.equal((await get('/api/pnl?mode=live')).status, 503);
  const daily = await get('/api/pnl/daily?mode=paper&limit=1');
  assert.equal(daily.body.items[0].day, '2026-11-30');
  assert.equal(daily.body.next, '2026-11-30');
  assert.equal((await get('/api/pnl/daily?mode=paper&before=2026-11-30')).body.items[0].day, '2026-11-29');
});

test('GET /api/funding and /api/limits', async () => {
  const f = await get('/api/funding');
  assert.equal(f.body.items[0].claimed, '2.0');
  assert.deepEqual(f.body.items[0].steps.map((s) => s.name), ['distribute', 'collect', 'holders']);
  const l = await get('/api/limits');
  assert.deepEqual(l.body.limits.maxTradePct, { value: 5, moreCareful: 'lower', ceiling: 10, ceilingEnv: 'HARD_MAX_TRADE_PCT' });
  assert.deepEqual(l.body.limits.oppositeSideGapSec, { value: 600, moreCareful: 'higher', floor: 600, floorEnv: 'OPPOSITE_SIDE_GAP_SEC' });
});

// Carried requirement: a bad cursor is a 400 in the API's error format, never a 500. One block per
// cursor format; the anomaly one uses a plain number, which ObjectId.isValid accepts.
test('a malformed before cursor is a 400 bad_request on every paged route, one case per cursor format', async () => {
  const cases = [
    ['/api/swaps', 'swap', ['12', '1:x', 'abc', '1:2:3']],
    ['/api/anomalies', 'anomaly', ['12', '123456789012', 'zzzzzzzzzzzzzzzzzzzzzzzz', '0123456789abcdef0123456789']],
    ['/api/pnl/daily', 'day', ['yesterday', '2026-13', '2026-13-45', '20261130', '2026-11-30T00:00']],
    ['/api/decisions', 'id', ['abc', '1.5', '-1', '1e3']],
    ['/api/trades', 'id', ['abc', '-1']],
    ['/api/intel', 'id', ['abc', '1.5']],
    ['/api/funding', 'id', ['abc', '1.5']],
  ];
  for (const [route, kind, bads] of cases) {
    for (const bad of bads) {
      const r = await get(`${route}?before=${encodeURIComponent(bad)}`);
      assert.equal(r.status, 400, `${route}?before=${bad}`);
      assert.equal(r.body.error.code, 'bad_request', `${route}?before=${bad}`);
    }
  }
  const twice = await get('/api/decisions?before=1&before=2');
  assert.equal(twice.status, 400, 'a repeated before is not a cursor');
  const upper = await get('/api/anomalies?before=ABCDEF0123456789ABCDEF01');
  assert.equal(upper.status, 200, 'a 24-digit hex id is valid in either case');
});

test('no public response carries signed bytes, a key or a sends row', async () => {
  await db.collection('sends').insertOne({ cycle_id: 'trade:1', leg: 'swap', step: 'swap', status: 'sent', raw: '0x02f8deadbeef', hash: hash(5) });
  const paths = ['/api/status', '/api/market', '/api/swaps', '/api/anomalies', '/api/intel', '/api/decisions', '/api/trades', '/api/pnl', '/api/funding', '/api/limits'];
  for (const p of paths) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.ok(!r.text.includes('0x02f8deadbeef'), `${p} leaks signed bytes`);
    assert.ok(!r.text.includes(TRADING_KEY.slice(2)), `${p} leaks a key`);
    assert.ok(!/"raw"\s*:/.test(r.text), `${p} has a raw field`);
  }
});

test('market history: a window that is an Object.prototype member is a 400, not a 500', async () => {
  for (const w of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const r = await get(`/api/market/history?window=${w}`);
    assert.equal(r.status, 400, w);
    assert.equal(r.body.error.code, 'bad_request', w);
  }
});

test('free-text errors lose URLs, long hex and addresses, and are capped, on decisions, funding and intel', async () => {
  const nasty = `request failed url="https://rpc.example/v2/SECRETKEY" tx="0x02f8${'ab'.repeat(100)}" from ${STRANGER} ${'x'.repeat(400)}`;
  await db.collection('decisions').updateOne({ id: seeded.wait.id }, { $set: { error: nasty, checks: [{ ok: false, code: 'balance', detail: nasty }] } });
  await db.collection('funding').updateOne({ id: 1 }, { $set: { error: nasty } });
  await db.collection('intel').updateMany({}, { $set: { error: nasty } });
  for (const p of ['/api/decisions', '/api/funding', '/api/intel', '/api/intel/latest']) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.ok(!r.text.includes('SECRETKEY'), `${p} leaks a url`);
    assert.ok(!r.text.includes('rpc.example'), `${p} leaks a host`);
    assert.ok(!r.text.includes('02f8'), `${p} leaks signed bytes`);
    assert.ok(!r.text.toLowerCase().includes(STRANGER.slice(2).toLowerCase()), `${p} leaks an address`);
    assert.match(r.text, /\[url\]/, p);
    assert.match(r.text, /\[hex\]/, p);
  }
  const d = (await get('/api/decisions')).body.items.find((x) => x.id === seeded.wait.id);
  assert.ok(d.error.length <= 303);
  assert.ok(d.checks[0].detail.length <= 303);
});

test('item 13: Claude\'s reasons are scrubbed on /api/market, /api/decisions and /api/intel/latest', async () => {
  const reasons = [`a wallet ${STRANGER} is cycling`, 'details at https://leak.example/k/SECRET'];
  const snap = await db.collection('snapshots').find().sort({ at: -1 }).limit(1).next();
  const decision = await db.collection('decisions').findOne({});
  await db.collection('snapshots').updateOne({ _id: snap._id }, { $set: { 'effective.reasons': reasons } });
  await db.collection('decisions').updateOne({ _id: decision._id }, { $set: { 'effective.reasons': reasons } });
  try {
    for (const p of ['/api/market', '/api/decisions', '/api/intel/latest']) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      assert.ok(!r.text.toLowerCase().includes(STRANGER.slice(2).toLowerCase()), `${p} leaks an address`);
      assert.ok(!r.text.includes('SECRET') && !r.text.includes('leak.example'), `${p} leaks a url`);
      assert.ok(r.text.includes(shortHash(STRANGER)), `${p} shows the short hash`);
    }
  } finally {
    await db.collection('snapshots').updateOne({ _id: snap._id }, { $set: { effective: snap.effective } });
    await db.collection('decisions').updateOne({ _id: decision._id }, { $set: { effective: decision.effective } });
  }
});

test('item 6.7: ?limit= takes only 1 to 3 digits: 1e2, 0x10 and " 5" are 400', async () => {
  for (const v of ['1e2', '0x10', '%205', '5.0', '-1']) assert.equal((await get(`/api/decisions?limit=${v}`)).status, 400, v);
  assert.equal((await get('/api/decisions?limit=5')).status, 200);
});
