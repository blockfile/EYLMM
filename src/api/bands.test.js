'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { fingerprint } = require('./auth');
const { listCommands } = require('../db/commands');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

const KEY = 'operator-test-key-0123456789';
let mongo;
let db;
// startMongo builds every index once; each app starts from empty collections (clearDatabase, which
// drops no tables: see test/helpers/mongo.js).
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn, seed = async () => {}) {
  const config = liveConfig({ OPERATOR_API_KEY: KEY, BANDS_MAX_PCT: '40', ...env });
  await clearDatabase(db);
  await seedApi(db, config);
  await seed(config);
  const server = await listen(createApp({ db, config, now: () => NOW }));
  const op = (method, p, body, key = KEY) => request(server.base, `/api/operator${p}`, { method, body, headers: key ? { 'x-api-key': key } : {} });
  const get = (p) => request(server.base, `/api${p}`);
  try { return await fn({ op, get, config }); } finally { await server.close(); }
}

// Everything but `commands` and its counter: the operator routes write nothing else.
async function everythingElse() {
  const out = {};
  for (const { name } of await db.listCollections().toArray()) {
    if (name === 'commands') continue;
    const docs = await db.collection(name).find(name === 'counters' ? { _id: { $ne: 'commands' } } : {}).toArray();
    out[name] = JSON.stringify(docs);
  }
  return out;
}

test('POST /api/operator/bands stores bands_on or bands_off; remove-all stores bands_remove_all; bandsMaxPct is a limit (spec §A10.4)', async () => {
  await withApp({}, async ({ op }) => {
    assert.equal((await op('POST', '/bands', { on: true })).status, 202);
    assert.equal((await op('POST', '/bands', { on: false, reason: 'thin pool' })).status, 202);
    assert.equal((await op('POST', '/bands/remove-all', { reason: 'checking' })).status, 202);
    assert.equal((await op('PUT', '/limits', { bandsMaxPct: 25 })).status, 202);
    assert.equal((await op('POST', '/pause', { reason: 'm', removeBands: true })).status, 202);
    const rows = (await listCommands(db, { limit: 10 })).sort((a, b) => a.id - b.id);
    assert.deepEqual(rows.map((c) => [c.type, c.body]), [
      ['bands_on', {}], ['bands_off', { reason: 'thin pool' }], ['bands_remove_all', { reason: 'checking' }], ['limits', { bandsMaxPct: 25 }], ['pause', { reason: 'm', removeBands: true }],
    ]);
    const bad = await op('POST', '/bands', { reason: 'x' });
    assert.deepEqual([bad.status, bad.body.error.message], [400, 'on: true or false']);
    assert.equal((await op('POST', '/bands', { on: false })).status, 400, 'bands_off needs a reason');
    assert.equal((await op('POST', '/bands/remove-all', {})).status, 400);
    const over = await op('PUT', '/limits', { bandsMaxPct: 61 });
    assert.deepEqual([over.status, over.body.error.code, over.body.error.ceiling], [422, 'above_ceiling', 60]);
  });
});

test('the band routes are the operator\'s: 401 without the key, 503 with none configured; each 202 names its pending command, stored with the key\'s fingerprint, and nothing else is written', async () => {
  await withApp({ OPERATOR_API_KEY: '' }, async ({ op }) => {
    assert.deepEqual([(await op('POST', '/bands', { on: true })).status, (await op('POST', '/bands/remove-all', { reason: 'x' })).status], [503, 503]);
  });
  await withApp({}, async ({ op }) => {
    for (const key of [null, 'wrong-key-0123456789abcdef']) {
      assert.equal((await op('POST', '/bands', { on: false, reason: 'x' }, key)).status, 401);
      assert.equal((await op('POST', '/bands/remove-all', { reason: 'x' }, key)).status, 401);
    }
    assert.equal(await db.collection('commands').countDocuments(), 0);
    const before = await everythingElse();
    const r = await op('POST', '/bands/remove-all', { reason: 'checking' });
    assert.deepEqual([r.status, r.body], [202, { command: { id: 1, status: 'pending' } }]);
    const off = await op('POST', '/bands', { on: false, reason: 'thin' });
    assert.deepEqual(off.body, { command: { id: 2, status: 'pending' } });
    const rows = await db.collection('commands').find().sort({ id: 1 }).toArray();
    assert.ok(rows.every((c) => c.by === fingerprint(KEY) && c.status === 'pending'));
    assert.deepEqual(await everythingElse(), before, 'the server wrote only the commands');
  });
});

test('a band route answers a bad body at once and stores nothing: not an object, `on` not a boolean, an unknown field, a missing or long reason', async () => {
  await withApp({}, async ({ op }) => {
    const cases = [
      ['/bands', [], 'on: true or false'],
      ['/bands', { on: 'true' }, 'on: true or false'],
      ['/bands', { on: 1 }, 'on: true or false'],
      ['/bands', { on: true, reason: 'x' }, 'unknown field "reason"'],
      ['/bands', { on: false, reason: 'x', removeBands: true }, 'unknown field "removeBands"'],
      ['/bands', { on: false, reason: '   ' }, 'reason: a non-empty string is required'],
      ['/bands', { on: false, reason: 'x'.repeat(201) }, 'reason: at most 200 characters'],
      ['/bands/remove-all', { reason: 'x', on: false }, 'unknown field "on"'],
      ['/bands/remove-all', [], 'the body must be a JSON object'],
    ];
    for (const [p, body, message] of cases) {
      const r = await op('POST', p, body);
      assert.deepEqual([r.status, r.body && r.body.error.code, r.body && r.body.error.message], [400, 'bad_request', message], `${p} ${JSON.stringify(body)}`);
    }
    assert.equal((await op('POST', '/pause', { reason: 'm', removeBands: 'yes' })).status, 400);
    assert.equal((await op('POST', '/kill', { reason: 'm', removeBands: true })).status, 400);
    assert.equal((await op('POST', '/live', { bands: true })).status, 400, 'the live switch has no bands key in Part A');
    assert.equal(await db.collection('commands').countDocuments(), 0, 'a refused command is never stored');
  });
});

{
  const fs = require('node:fs');
  const path = require('node:path');
  const { patchState } = require('../db/state');
  const { insertSnapshot } = require('../db/market');
  const { savePortfolio } = require('../db/portfolio');
  const { insertBands, insertPost, insertBandFills } = require('../db/bands');
  const { newPortfolio, bandsOf } = require('../exec/portfolio');
  const { eventView } = require('./serialize');
  const { POOL } = require('../../test/helpers/apiSeed');

  const E18 = 10n ** 18n;
  const T = Math.floor(NOW / 1000);
  const mark = { sqrtPriceX96: '1', quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '2100000000000000', feesTokenRaw: '0' };
  async function seedBands() {
    await patchState(db, {
      'bands.summary': { mode: 'paper', why: null, count: 2, pending: 1, lpStage: 4, lpStageName: 'LpActive', at: new Date(NOW) },
      'bands.ladder': { id: 12, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW - 10_000), landedAt: new Date(NOW - 7000), returnPending: false },
      'bands.lastPostAt': new Date(NOW - 10_000),
    });
    await insertSnapshot(db, {
      at: new Date(NOW), blockNumber: 1, blockTime: T, mid: 0.0000275, tick: 105004, activeLiquidity: '1', ownActiveLiquidity: '0',
      lp: { stage: 4, poolLpFee: 3000, lpFee: 3000, lpLineTick: 120200, lpLineHeldSeconds: 600, lpLineHoldSeconds: 600, openingTick: 169800, seedLiquidity: '205600513195795932137885' },
      valuation: {
        mode: 'paper', capitalQuote: 100.4, tokenValueShare: 0.3, unrealizedQuote: 0, tradingCapitalQuote: 60.55, tradingTokenValueShare: 0.2, bandBookQuote: 39.85, rho: 0.0000267, tradingMeasureQuote: 60.5,
        liquidationQuoteRaw: '1', bands: { valueQuote: 39.85, capPct: 40, rho: 0.0000267, idleQuoteRaw: '13000000000000000', idleTokenRaw: '0', positionsQuoteRaw: '1', positionsTokenRaw: '1', uncollectedQuoteRaw: '2100000000000000', uncollectedTokenRaw: '0', degraded: false },
      },
    });
    const row = newPortfolio({ startQuoteRaw: 60n * E18, day: '2026-12-01' });
    await savePortfolio(db, 'paper', { ...row, bands: { ...bandsOf({}), quoteRaw: '13000000000000000', feesQuoteRaw: (41n * 10n ** 16n).toString(), gasWei: '4100000000000000', fills: 31, marks: { 74: mark } } });
    await insertBands(db, [
      { id: 71, mode: 'paper', ladderId: 12, side: 'ask', index: 0, tickLower: 104400, tickUpper: 104600, liquidity: '130290000000000000000000', holds: 'currency1', amountRaw: (242072n * E18).toString(), status: 'pending_mint', liveAt: null, removedAt: null },
      { id: 74, mode: 'paper', ladderId: 12, side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, liquidity: '131530000000000000000000', holds: 'currency0', amountRaw: '6666600000000000000', status: 'live', liveAt: new Date(NOW - 7000), removedAt: null },
      { id: 60, mode: 'paper', ladderId: 11, side: 'bid', index: 0, tickLower: 105400, tickUpper: 105600, liquidity: '1', holds: 'currency0', amountRaw: '1', status: 'removed', liveAt: new Date(NOW - 90_000), removedAt: new Date(NOW - 7000) },
    ]);
    await insertPost(db, { id: 5, mode: 'paper', purpose: 'place', status: 'landed', reason: 'no_bands', bandsIn: [74], bandsOut: [], ladderId: 12, decidedAt: new Date(NOW - 10_000), landsAt: T - 7, gasWei: '260000000000000', resolvedAt: new Date(NOW - 5000), raw: '0xdeadbeef', budget: { capitalQuote: 100, bandsMaxPct: 40, placedQuote: 39.9 } });
    await insertPost(db, { id: 6, mode: 'paper', purpose: 'place', status: 'pending', reason: 'sides', bandsIn: [71], bandsOut: [], ladderId: 12, decidedAt: new Date(NOW - 1000), landsAt: T + 2 });
    await insertBandFills(db, [{ id: 1, mode: 'paper', bandId: 74, side: 'buy', tokenRaw: '1', quoteRaw: (2n * E18).toString(), blockTime: T - 3, at: new Date(NOW) }]);
  }

  test('GET /api/bands: the mode, settings, pool, ladder, counted bands with holdings at the last valuation, the book, pending posts (spec §A10.1)', async () => {
    await withApp({}, async ({ get }) => {
      const r = await get('/bands');
      assert.equal(r.status, 200);
      const v = r.body;
      assert.deepEqual([v.mode, v.why, v.switches.bands], ['paper', null, true]);
      assert.deepEqual([v.settings.count, v.settings.maxPct, v.settings.maxPctCeiling], [3, 40, 60]);
      assert.deepEqual([v.pool.tick, v.pool.tickSpacing, v.pool.lpStage, v.pool.lpStageName, v.pool.lpFeeOn, v.pool.lpFeePips, v.pool.openingTick], [105004, 200, 4, 'LpActive', true, 3000, 169800]);
      assert.deepEqual([v.ladder.id, v.ladder.centreTick, v.ladder.nextRecentreAfter], [12, 105000, new Date(NOW - 10_000 + 300_000).toISOString()]);
      assert.deepEqual(v.bands.map((b) => [b.id, b.status]), [[71, 'pending_mint'], [74, 'live']], 'only counted bands');
      const bid = v.bands.find((b) => b.id === 74);
      assert.deepEqual(bid.holdings, { quote: '6.666599999999999999', quoteRaw: '6666599999999999999', token: '0.0', tokenRaw: '0' });
      assert.equal(bid.uncollectedFees.quoteRaw, '2100000000000000');
      assert.ok(Number(bid.priceLower) < Number(bid.priceUpper));
      assert.equal(bid.convertedPct, 0);
      assert.equal(bid.returned, null, 'a counted band has returned nothing');
      assert.equal(bid.placedAt, new Date(NOW - 7000).toISOString());
      assert.deepEqual([v.book.valueQuote, v.book.capitalQuote, v.book.sharePct, v.book.capPct], [39.85, 100.4, 39.69, 40]);
      assert.equal(v.book.idle.quoteRaw, '13000000000000000');
      assert.equal(v.book.fees.collectedQuote, '0.41');
      assert.deepEqual(v.pending.map((p) => [p.id, p.purpose, p.status]), [[6, 'place', 'pending']]);
      assert.deepEqual([v.removeDue, v.hold, v.unvaluedSince], [null, null, null]);
    }, seedBands);
  });

  test('a band that has returned its principal shows what it returned (spec §A11), and nothing else of the document', () => {
    const { bandsView } = require('./bands');
    const band = {
      id: 9, mode: 'paper', side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, liquidity: '1', holds: 'currency0', amountRaw: '5', status: 'pending_burn',
      returned: { quoteRaw: '4', tokenRaw: '0', feesQuoteRaw: '1', feesTokenRaw: '0' }, reason: 'secret reason', raw: '0xdeadbeef',
    };
    const v = bandsView({ config: liveConfig(), state: {}, snapshot: null, portfolio: null, bands: [band], pending: null, pool: POOL, swapMode: 'paper' });
    assert.deepEqual(v.bands[0].returned.quoteRaw, '4');
    assert.deepEqual(v.bands[0].returned.feesQuoteRaw, '1');
    assert.equal(JSON.stringify(v).includes('deadbeef'), false);
    assert.equal(JSON.stringify(v).includes('secret reason'), false);
  });

  test('GET /api/bands/posts pages the posts newest first, by mode, never with raw bytes', async () => {
    await withApp({}, async ({ get }) => {
      const r = await get('/bands/posts?mode=paper&limit=1');
      assert.equal(r.status, 200);
      assert.deepEqual([r.body.items.map((p) => p.id), r.body.next], [[6], 6]);
      const older = await get('/bands/posts?before=6');
      const p5 = older.body.items[0];
      assert.deepEqual([p5.id, p5.status, p5.gasHype, p5.landsAt], [5, 'landed', '0.00026', new Date((T - 7) * 1000).toISOString()]);
      assert.equal(JSON.stringify(older.body).includes('deadbeef'), false);
      assert.equal(JSON.stringify(older.body).includes('"budget"'), false);
      assert.equal((await get('/bands/posts?mode=shadow')).status, 400);
    }, seedBands);
  });

  test('GET /api/bands/posts validates its query like the other routes', async () => {
    await withApp({}, async ({ get }) => {
      for (const q of ['limit=0', 'limit=201', 'limit=abc', 'limit=1000', 'before=0', 'before=-1', 'before=1e3', 'before=abc', 'before=1234567890123456', 'mode=', 'mode=all', 'mode[]=paper', 'mode=paper&mode=live']) {
        const r = await get(`/bands/posts?${q}`);
        const ok = q === 'mode=';
        assert.equal(r.status, ok ? 200 : 400, q);
      }
    }, seedBands);
  });

  test('a post served shows its failure only scrubbed of hosts and addresses', async () => {
    await withApp({}, async ({ get }) => {
      await insertPost(db, { id: 7, mode: 'paper', purpose: 'remove', status: 'reverted', reason: 'live_swaps', revert: 'MaximumAmountExceeded at https://rpc.internal.example/key', error: 'failed via https://rpc.internal.example/abc', bandsIn: [], bandsOut: [74], ladderId: 12, decidedAt: new Date(NOW - 500), landsAt: T + 1, gasWei: '1', resolvedAt: new Date(NOW), raw: '0xdeadbeef' });
      const r = (await get('/bands/posts?limit=1')).body.items[0];
      assert.equal(r.id, 7);
      assert.equal(JSON.stringify(r).includes('rpc.internal.example'), false);
      assert.equal(JSON.stringify(r).includes('deadbeef'), false);
    }, seedBands);
  });

  test('status, P&L, performance and limits show the bands (spec §A10.2)', async () => {
    await withApp({}, async ({ get }) => {
      const s = (await get('/status')).body;
      assert.deepEqual(s.bands, { mode: 'paper', why: null, count: 2, pending: 1, lpStage: 4, lpStageName: 'LpActive', removeDue: null, hold: null, unvaluedSince: null });
      assert.ok(s.paper_bias.includes('Paper bands are filled by the real pool\'s recorded trades but do not move it'));
      const p = (await get('/pnl?mode=paper')).body;
      assert.equal(p.tradingCapitalQuote, 60.55);
      assert.equal(p.valuationMethod, 'router_quote');
      assert.deepEqual([p.bands.valueQuote, p.bands.sharePct, p.bands.capPct, p.bands.fills, p.bands.gasHype], [39.85, 39.69, 40, 31, '0.0041']);
      const perf = (await get('/performance?mode=paper')).body;
      assert.deepEqual([perf.bands.fills, perf.bands.buys, perf.bands.sells, perf.bands.volumeQuote], [1, 1, 0, 2]);
      assert.deepEqual(perf.bands.posts, { landed: 1, reverted: 0, dropped: 0 });
      assert.equal(perf.bands.fees.quote, '0.41');
      assert.equal((await get('/performance?mode=shadow')).body.bands, null, 'the shadow has no bands');
      const lim = (await get('/limits')).body.limits.bandsMaxPct;
      assert.deepEqual([lim.value, lim.ceiling, lim.ceilingEnv], [40, 60, 'BANDS_MAX_PCT_CEILING']);
    }, seedBands);
  });

  test('the band events have public views; nothing else of their data is sent (spec §A10.3)', () => {
    const brief = { id: 74, side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, status: 'live', secret: 'x' };
    const view = (type, data) => eventView({ seq: 1, type, data }, { config: liveConfig(), pool: POOL, nowMs: NOW }).data;
    assert.deepEqual(view('band_placed', { mode: 'paper', postId: 5, purpose: 'place', ladderId: 12, bands: [brief], raw: '0xdeadbeef' }),
      { mode: 'paper', postId: 5, purpose: 'place', ladderId: 12, bands: [{ id: 74, side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, status: 'live' }] });
    assert.deepEqual(view('band_removed', { mode: 'paper', postId: null, reason: 'live_swaps', bands: [] }), { mode: 'paper', postId: null, reason: 'live_swaps', bands: [] });
    assert.deepEqual(view('band_converted', { mode: 'paper', band: brief }).band.id, 74);
    assert.deepEqual(view('band_post_failed', { mode: 'paper', postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true }),
      { mode: 'paper', postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true });
    assert.deepEqual(view('band_self_cross', { mode: 'paper', tradeId: 9, txHash: null, startTick: 105500, endTick: 105700, bandIds: [74], extra: 1 }),
      { mode: 'paper', tradeId: 9, txHash: null, startTick: 105500, endTick: 105700, bandIds: [74] });
    assert.equal(JSON.stringify(view('band_post_failed', { mode: 'paper', reason: 'x', revert: 'boom at https://rpc.internal.example/k' })).includes('rpc.internal.example'), false);
  });

  test('docs/API.md\'s stream examples for the band events are exactly what the views serve', () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
    const fence = '```';
    const start = doc.indexOf('\nExamples of `data`, one per type:\n');
    for (const type of ['band_placed', 'band_removed', 'band_converted', 'band_post_failed', 'band_self_cross']) {
      const at = doc.indexOf(`\n\`${type}\`\n\n${fence}json\n`, start);
      assert.ok(at >= 0, `the stream examples have none for ${type}`);
      const from = doc.indexOf(`${fence}json\n`, at) + `${fence}json\n`.length;
      const example = JSON.parse(doc.slice(from, doc.indexOf(`\n${fence}`, from)));
      assert.deepEqual(eventView({ seq: 1, type, data: example }, { config: liveConfig(), pool: POOL, nowMs: NOW }).data, example, type);
    }
  });

  test('docs/API.md\'s GET /api/bands example has the shape the route serves', async () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
    const at = doc.indexOf('\n### `GET /api/bands`\n');
    assert.ok(at >= 0, 'docs/API.md has a "### `GET /api/bands`" section');
    const example = JSON.parse(doc.slice(at).match(/```json\n([\s\S]*?)\n```/)[1]);
    const keys = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort() : null);
    await withApp({}, async ({ get }) => {
      const real = (await get('/bands')).body;
      assert.deepEqual(keys(real), keys(example));
      for (const k of ['settings', 'pool', 'ladder', 'book']) assert.deepEqual(keys(real[k]), keys(example[k]), k);
      assert.deepEqual(keys(real.bands[1]), keys(example.bands[0]), 'a band');
      assert.deepEqual(keys(real.book.idle), keys(example.book.idle));
      assert.deepEqual(keys(real.book.fees), keys(example.book.fees));
    }, seedBands);
  });

  // --- Final review fix wave (T15) ---

  test('/status and /bands scrub a due removal\'s and a hold\'s reason, and show hold.by as "agent" or "operator" only (final review, T15)', async () => {
    await withApp({}, async ({ get }) => {
      await patchState(db, {
        'bands.removeDue': { reason: 'kill via https://rpc.internal.example/key ENOTFOUND node.internal.example', at: new Date(NOW), alertedAt: null, returnCapital: false },
        'bands.hold': { reason: `self_cross 0x${'ab'.repeat(40)}`, at: new Date(NOW), by: 'root@ops-box' },
      });
      for (const [route, pick] of [['/status', (b) => b.bands], ['/bands', (b) => b]]) {
        const v = pick((await get(route)).body);
        assert.deepEqual(v.removeDue, { reason: 'kill via [url] ENOTFOUND [host]', at: new Date(NOW).toISOString() }, route);
        assert.deepEqual(v.hold, { reason: 'self_cross [hex]', at: new Date(NOW).toISOString(), by: 'operator' }, route);
      }
      await patchState(db, { 'bands.hold.by': 'agent' });
      for (const [route, pick] of [['/status', (b) => b.bands], ['/bands', (b) => b]]) assert.equal(pick((await get(route)).body).hold.by, 'agent', route);
    }, seedBands);
  });

  test('GET /api/performance counts the band window: re-centres, removals, self-crosses, shrunk and skipped swaps, and reverts by a known reason, any other as "other" (final review, T15)', async () => {
    const { insertTrade } = require('../db/trades');
    const seed = async (config) => {
      await seedBands(config);
      const post = (id, purpose, status, o = {}) => insertPost(db, { id, mode: 'paper', purpose, status, reason: 'x', bandsIn: [], bandsOut: [], ladderId: 12, decidedAt: new Date(NOW - 3000), landsAt: T - 3, gasWei: '1', ...o });
      await post(20, 'recentre', 'landed');
      await post(27, 'recentre', 'landed');
      await post(21, 'remove', 'landed');
      await post(22, 'place', 'reverted', { revert: 'MaximumAmountExceeded' });
      await post(23, 'recentre', 'reverted', { revert: 'shortfall' });
      await post(24, 'place', 'reverted', { revert: '__proto__' });
      await post(25, 'place', 'reverted', { revert: 'boom at https://rpc.internal.example/k' });
      await post(26, 'recentre', 'landed', { mode: 'live' });
      await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: T - 60, selfCross: { bandIds: [74], at: new Date(NOW - 60_000) } });
      await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: T - 50 });
      await insertTrade(db, { mode: 'shadow', status: 'filled', side: 'sell', blockTime: T - 40, selfCross: { bandIds: [74], at: new Date(NOW - 40_000) } });
      await db.collection('decisions').insertMany([
        { id: 901, mode: 'paper', at: new Date(NOW - 2000), outcome: 'paper_filled', proposal: { reason: 'd -2%; fit to own bands' } },
        { id: 902, mode: 'paper', at: new Date(NOW - 2000), outcome: 'wait', proposal: { reason: 'band_room' } },
        { id: 903, mode: 'paper', at: new Date(NOW - 2000), outcome: 'wait', proposal: { reason: 'no edge' } },
        { id: 904, mode: 'paper', at: new Date(NOW - 2000), outcome: 'paper_filled', proposal: { reason: 'take profit' } },
        { id: 905, mode: 'shadow', at: new Date(NOW - 2000), outcome: 'shadow_filled', proposal: { reason: 'd -2%; fit to own bands' } },
      ]);
    };
    await withApp({}, async ({ get }) => {
      const b = (await get('/performance?mode=paper')).body.bands;
      // seedBands' landed place (#5), two landed re-centres and one landed removal on paper.
      assert.deepEqual([b.recentres, b.removals, b.selfCrosses, b.swapsShrunk, b.swapsSkipped], [2, 1, 1, 1, 1]);
      assert.deepEqual(b.posts, { landed: 4, reverted: 4, dropped: 0 });
      assert.deepEqual(b.revertReasons, { MaximumAmountExceeded: 1, shortfall: 1, other: 2 });
      assert.equal(Object.getPrototypeOf(b.revertReasons), Object.prototype, 'a "__proto__" revert sets no prototype');
      assert.equal(JSON.stringify(b).includes('rpc.internal.example'), false);
    }, seed);
  });

  test('the band events\' scalars are served only as their own type, and a `bands` that is not a list, or holds a non-object, is served as the list of its objects (final review, T15)', () => {
    const view = (type, data) => eventView({ seq: 1, type, data }, { config: liveConfig(), pool: POOL, nowMs: NOW }).data;
    const odd = { secret: 'x' };
    assert.deepEqual(view('band_placed', { mode: odd, postId: '5', purpose: 7, ladderId: 1.5, bands: 'not a list' }), { mode: null, postId: null, purpose: null, ladderId: null, bands: [] });
    assert.deepEqual(view('band_removed', { mode: 'paper', postId: 5, reason: odd, bands: [null, 7, { id: '74', side: odd, index: 0, tickLower: 105600, tickUpper: '105800', status: 'removed' }] }),
      { mode: 'paper', postId: 5, reason: null, bands: [{ id: null, side: null, index: 0, tickLower: 105600, tickUpper: null, status: 'removed' }] });
    assert.deepEqual(view('band_converted', { mode: 'paper', band: 'x' }), { mode: 'paper', band: null });
    assert.deepEqual(view('band_post_failed', { mode: 'paper', postId: null, purpose: odd, reason: 'removal_blocked', revert: odd, retrying: 'yes' }),
      { mode: 'paper', postId: null, purpose: null, reason: 'removal_blocked', revert: null, retrying: true });
    assert.deepEqual(view('band_self_cross', { mode: 'paper', tradeId: odd, txHash: odd, startTick: '1', endTick: 105700, bandIds: [74, '75', null] }),
      { mode: 'paper', tradeId: null, txHash: null, startTick: null, endTick: 105700, bandIds: [74] });
  });
}
