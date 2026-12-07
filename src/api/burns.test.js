'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');
const { eventView, burnView } = require('./serialize');
const { insertTrade } = require('../db/trades');
const { stampOwed, insertBurn, paperBurnOnce } = require('../db/burns');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL, STRANGER, TRADING, hash } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

// GET /api/burns and the burn events (src/burn): what one mode owes and has burned, what is in
// flight and what is left, and its burns newest first, amounts as token decimals and raw strings.

const E18 = 10n ** 18n;
const BURN_ENV = { BURN_PCT: '1', LIVE_BURNS_ALLOWED: 'true' };
const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8').replace(/\r\n/g, '\n');
const DOC = read('docs/API.md');
const at = (msAgo) => new Date(NOW - msAgo);

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

// The API on the seeded database (seedApi) with `env`, after `seed()`. → fn's answer.
async function withApp(env, seed, fn) {
  const config = liveConfig(env);
  await clearDatabase(db);
  await seedApi(db, config);
  const seeded = seed ? await seed() : null;
  const server = await listen(createApp({ db, config, now: () => NOW }));
  try { return await fn({ get: (p) => request(server.base, p), config, seeded }); } finally { await server.close(); }
}

// Two live buys owing 10 and 5 tokens; a burn of 10 confirmed and one of 3 still on its way: 2 left.
async function liveBurns() {
  const owe = async (tokens, msAgo) => {
    const t = await insertTrade(db, { mode: 'live', side: 'buy', status: 'filled', tokenRaw: String(tokens), at: at(msAgo) });
    await stampOwed(db, { tradeId: t.id, owedRaw: tokens / 100n, bps: 100 });
    return t;
  };
  await owe(1000n * E18, 600_000);
  await owe(500n * E18, 300_000);
  const from = TRADING.toLowerCase();
  const done = await insertBurn(db, { mode: 'live', status: 'confirmed', amountRaw: 10n * E18, burnedRaw: 10n * E18, cycleId: 'burn:1', from, txHash: hash(21), at: at(500_000), settledAt: at(499_000) });
  const sent = await insertBurn(db, { mode: 'live', status: 'sent', amountRaw: 3n * E18, cycleId: 'burn:2', from, txHash: hash(22), at: at(100_000) });
  return { done, sent };
}

// The stream's examples and the routes' are compared by keys and scalar types, as learningDocs.test.js does.
function exampleUnder(heading) {
  const start = DOC.indexOf(`\n### ${heading}\n`);
  assert.ok(start >= 0, `docs/API.md has no section "### ${heading}"`);
  const next = DOC.indexOf('\n### ', start + 5);
  const m = DOC.slice(start, next < 0 ? undefined : next).match(/```json\n([\s\S]*?)\n```/);
  assert.ok(m, `"### ${heading}" has no json example`);
  return JSON.parse(m[1]);
}
function streamExample(type) {
  const start = DOC.indexOf('\nExamples of `data`, one per type:\n');
  assert.ok(start >= 0, 'docs/API.md has no stream examples');
  const fence = '```';
  const atType = DOC.indexOf(`\n\`${type}\`\n\n${fence}json\n`, start);
  assert.ok(atType >= 0, `the stream examples have none for "${type}"`);
  const from = DOC.indexOf(`${fence}json\n`, atType) + `${fence}json\n`.length;
  return JSON.parse(DOC.slice(from, DOC.indexOf(`\n${fence}`, from)));
}
function shapeDiff(real, example, where = '$') {
  if (real === null || real === undefined || example === null || example === undefined) return [];
  if (Array.isArray(real) || Array.isArray(example)) {
    if (!Array.isArray(real) || !Array.isArray(example)) return [`${where}: one is an array, the other is not`];
    return real.length && example.length ? shapeDiff(real[0], example[0], `${where}[0]`) : [];
  }
  if (typeof real === 'object' || typeof example === 'object') {
    if (typeof real !== typeof example) return [`${where}: ${typeof real} in the answer, ${typeof example} in the docs`];
    const out = [];
    for (const k of Object.keys(real)) if (!Object.hasOwn(example, k)) out.push(`${where}.${k}: in the answer, not in the docs`);
    for (const k of Object.keys(example)) if (!Object.hasOwn(real, k)) out.push(`${where}.${k}: in the docs, not in the answer`);
    for (const k of Object.keys(real)) if (Object.hasOwn(example, k)) out.push(...shapeDiff(real[k], example[k], `${where}.${k}`));
    return out;
  }
  return typeof real === typeof example ? [] : [`${where}: ${typeof real} in the answer, ${typeof example} in the docs`];
}

test('GET /api/burns?mode=live: owed, burned, in flight and what is left, as token decimals and raw strings, and the burns newest first', async () => {
  await withApp(BURN_ENV, liveBurns, async ({ get, seeded }) => {
    const r = await get('/api/burns?mode=live');
    assert.equal(r.status, 200);
    const { items, next, ...summary } = r.body;
    assert.deepEqual(summary, {
      mode: 'live', bps: 100, pct: 1, liveAllowed: true, everySec: 60,
      owed: '15.0', owedRaw: String(15n * E18), burned: '10.0', burnedRaw: String(10n * E18),
      inFlight: '3.0', inFlightRaw: String(3n * E18), outstanding: '2.0', outstandingRaw: String(2n * E18),
      count: 1, trades: 2, waitingOn: { id: seeded.sent.id, status: 'sent' },
    });
    assert.deepEqual(items.map((b) => b.id), [seeded.sent.id, seeded.done.id]);
    assert.deepEqual(items[1], {
      id: seeded.done.id, mode: 'live', status: 'confirmed', at: at(500_000).toISOString(), settledAt: at(499_000).toISOString(),
      amount: '10.0', amountRaw: String(10n * E18), burned: '10.0', burnedRaw: String(10n * E18), tradeId: null, txHash: hash(21), error: null, reviewedAt: null,
    });
    assert.deepEqual([items[0].status, items[0].burned, items[0].burnedRaw, items[0].settledAt], ['sent', null, null, null]);
    assert.equal(next, null);
    assert.ok(!/"(raw|from|cycleId)"\s*:/.test(r.text), 'no signed bytes, wallet or ledger key');
  });
});

test('GET /api/burns pages by id; a bad mode, limit or cursor is a 400', async () => {
  await withApp(BURN_ENV, liveBurns, async ({ get, seeded }) => {
    const one = await get('/api/burns?mode=live&limit=1');
    assert.deepEqual([one.body.items.map((b) => b.id), one.body.next], [[seeded.sent.id], seeded.sent.id]);
    assert.equal(one.body.owedRaw, String(15n * E18), 'the totals are the whole mode\'s, whatever the page');
    const two = await get(`/api/burns?mode=live&limit=1&before=${one.body.next}`);
    assert.deepEqual(two.body.items.map((b) => b.id), [seeded.done.id]);
    for (const bad of ['mode=shadow', 'mode=all', 'limit=0', 'limit=201', 'before=abc', 'before=1.5']) {
      const res = await get(`/api/burns?${bad}`);
      assert.equal(res.status, 400, bad);
      assert.equal(res.body.error.code, 'bad_request', bad);
    }
  });
});

test('GET /api/burns with no mode is the current mode: paper, whose burns are confirmed at once and tied to their trade', async () => {
  const paper = async () => {
    const owed = 41936425014203082236311n / 100n; // seedApi's paper trade #1
    await stampOwed(db, { tradeId: 1, owedRaw: owed, bps: 100 });
    return { owed, ...(await paperBurnOnce(db, { tradeId: 1, amountRaw: owed, at: at(2_000) })) };
  };
  await withApp(BURN_ENV, paper, async ({ get, seeded }) => {
    const r = await get('/api/burns');
    assert.equal(r.body.mode, 'paper');
    assert.deepEqual(
      [r.body.owedRaw, r.body.burnedRaw, r.body.inFlightRaw, r.body.outstandingRaw, r.body.outstanding, r.body.count, r.body.trades, r.body.waitingOn],
      [String(seeded.owed), String(seeded.owed), '0', '0', '0.0', 1, 1, null],
    );
    assert.deepEqual([r.body.items[0].id, r.body.items[0].status, r.body.items[0].tradeId, r.body.items[0].txHash], [seeded.burn.id, 'confirmed', 1, null]);
    assert.equal((await get('/api/burns?mode=live')).body.count, 0, 'the live side is apart');
  });
});

test('GET /api/burns with the burn off (BURN_PCT unset): 0 bps, nothing owed, nothing burned', async () => {
  await withApp({}, null, async ({ get }) => {
    const r = await get('/api/burns?mode=live');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      mode: 'live', bps: 0, pct: 0, liveAllowed: false, everySec: 60,
      owed: '0.0', owedRaw: '0', burned: '0.0', burnedRaw: '0', inFlight: '0.0', inFlightRaw: '0', outstanding: '0.0', outstandingRaw: '0',
      count: 0, trades: 0, waitingOn: null, items: [], next: null,
    });
  });
});

test('GET /api/burns: counts that do not add up show no outstanding; a failed burn waits on review, and its error is scrubbed', async () => {
  const broken = async () => {
    const s = await liveBurns();
    const failed = await insertBurn(db, {
      mode: 'live', status: 'failed', amountRaw: 2n * E18, burnedRaw: 5n * E18, cycleId: 'burn:3', from: TRADING.toLowerCase(), txHash: hash(23), at: at(50_000), settledAt: at(49_000),
      error: `the receipt's Transfer logs burned more; rpc https://rpc.example/v2/SECRETKEY from ${STRANGER}`,
    });
    await db.collection('burns').updateOne({ id: s.sent.id }, { $set: { status: 'confirmed', burnedRaw: String(3n * E18), settledAt: at(90_000) } });
    return { ...s, failed };
  };
  await withApp(BURN_ENV, broken, async ({ get, seeded }) => {
    let r = await get('/api/burns?mode=live');
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.owedRaw, r.body.burnedRaw, r.body.inFlightRaw], [String(15n * E18), String(18n * E18), '0']);
    assert.deepEqual([r.body.outstanding, r.body.outstandingRaw], [null, null], 'burned above owed: nothing is shown as left');
    assert.deepEqual(r.body.waitingOn, { id: seeded.failed.id, status: 'failed' });
    const failed = r.body.items.find((b) => b.id === seeded.failed.id);
    assert.ok(!failed.error.includes('SECRETKEY') && !failed.error.includes('rpc.example'), 'no url');
    assert.ok(!failed.error.toLowerCase().includes(STRANGER.slice(2).toLowerCase()), 'no address');
    await db.collection('burns').updateOne({ id: seeded.failed.id }, { $set: { reviewedAt: at(1_000) } });
    r = await get('/api/burns?mode=live');
    assert.equal(r.body.waitingOn, null, 'reviewed');
    assert.equal(r.body.items.find((b) => b.id === seeded.failed.id).reviewedAt, at(1_000).toISOString());
  });
});

test('burn_sent, burn_confirmed and burn_failed events carry one GET /api/burns item', async () => {
  const config = liveConfig(BURN_ENV);
  const row = {
    id: 4, mode: 'live', status: 'confirmed', amountRaw: '7', burnedRaw: '7', tradeId: null, cycleId: 'burn:4', from: TRADING.toLowerCase(),
    txHash: hash(24), at: at(9_000), settledAt: at(8_000), error: null,
  };
  for (const type of ['burn_sent', 'burn_confirmed', 'burn_failed']) {
    const ev = eventView({ seq: 12, type, data: row }, { config, pool: POOL, nowMs: NOW });
    assert.deepEqual(ev, { id: 12, type, data: burnView(row, POOL) }, type);
  }
  assert.deepEqual(burnView(row, POOL), {
    id: 4, mode: 'live', status: 'confirmed', at: at(9_000).toISOString(), settledAt: at(8_000).toISOString(),
    amount: '0.000000000000000007', amountRaw: '7', burned: '0.000000000000000007', burnedRaw: '7', tradeId: null, txHash: hash(24), error: null, reviewedAt: null,
  });
});

test('docs/API.md documents GET /api/burns and the three burn events, with examples of the answers\' shape', async () => {
  await withApp(BURN_ENV, liveBurns, async ({ get }) => {
    const r = (await get('/api/burns?mode=live')).body;
    assert.deepEqual(shapeDiff(r, exampleUnder('`GET /api/burns?mode=&limit=&before=`')), []);
    assert.deepEqual(shapeDiff(r.items[1], streamExample('burn_confirmed')), []);
  });
  for (const type of ['burn_sent', 'burn_confirmed', 'burn_failed']) assert.match(DOC, new RegExp(`\\| \`${type}\` \\|`), `the stream table lists ${type}`);
});

test('the burn is documented: its settings, the going-live row, the review of a failed burn, and the dev wallet rule', () => {
  const [readme, deploy] = [read('README.md'), read('DEPLOY.md')];
  for (const name of ['BURN_PCT', 'LIVE_BURNS_ALLOWED', 'BURN_EVERY_SEC']) {
    assert.match(readme, new RegExp(`\\b${name}\\b`), `${name} is missing from the README`);
    assert.match(deploy, new RegExp(`\\b${name}\\b`), `${name} is missing from DEPLOY.md`);
  }
  assert.match(readme, /\| Live burns \| `LIVE_BURNS_ALLOWED=true`/, 'the going-live table has the burn row');
  for (const [name, doc] of [['README.md', readme], ['DEPLOY.md', deploy]]) {
    assert.match(doc, /reviewedAt/, `${name} says how a failed burn is reviewed`);
    assert.match(doc, /dev wallet/i, `${name} says the dev wallet never burns`);
    assert.match(doc, /GET \/api\/burns/, `${name} points at GET /api/burns`);
  }
});
