'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runBandsCheck, main, failureLine, handleFailure } = require('./bandsCheck');
const { sqrtAtTick } = require('../src/market/v4math');
const { newPortfolio } = require('../src/exec/portfolio');
const book = require('../src/bands/book');
const { startMongo, clearDatabase } = require('../test/helpers/mongo');
const { poolInfoFixture } = require('../test/helpers/poolFixture');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const E18 = 10n ** 18n;
const HOUR = 3600;
const T0 = 1_800_000_000;
const NOW = (T0 + 80 * HOUR) * 1000;
const pool = poolInfoFixture();
const s = (tick) => sqrtAtTick(tick).toString();
const at = (sec) => new Date(sec * 1000);
const BID = { id: 74, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000' };

// 80 h of a paper book: placed at T0, re-centred at +10 h, fully converted, removed at +79 h. The row
// is built with the book's own functions, so it reconciles.
async function seed({ crossing = false, hours = 80, breakRow = false } = {}) {
  let p = { ...newPortfolio({ startQuoteRaw: 100n * E18, day: '2026-12-03' }) };
  p = book.moveCapital(p, { direction: 'in', quoteRaw: 20n * E18, tokenRaw: 0n, at: at(T0) });
  p = book.mintBand(p, { band: BID, sqrtPriceX96: s(105004), poolInfo: pool });
  p = book.markBand(p, { band: BID, sqrtPriceX96: s(105850), poolInfo: pool }).portfolio;
  if (breakRow) p = { ...p, bands: { ...p.bands, quoteRaw: (BigInt(p.bands.quoteRaw) + 1000n).toString() } };
  await db.collection('state').insertOne({ _id: 'agent', info: { pool }, limits: { bandsMaxPct: 40 }, bands: { removeDue: null } });
  await db.collection('portfolio').insertOne({ _id: 'paper', ...p });
  await db.collection('band_moves').insertOne({ id: 1, mode: 'paper', currency: 'quote', amountRaw: (20n * E18).toString(), direction: 'in', reason: 'place', at: at(T0), status: 'booked' });
  await db.collection('bands').insertMany([
    { ...BID, status: 'live', liveAt: at(T0 + 3), removedAt: null, convertedAt: at(T0 + 3600) },
    { id: 70, mode: 'paper', ladderId: 1, side: 'ask', index: 0, holds: 'currency1', tickLower: 104400, tickUpper: 104600, liquidity: '1', amountRaw: '1', status: 'removed', liveAt: at(T0 + 3), removedAt: at(T0 + 10 * HOUR) },
    { id: 69, mode: 'paper', ladderId: 0, side: 'bid', index: 0, holds: 'currency0', tickLower: 106000, tickUpper: 106200, liquidity: '1', amountRaw: '1', status: 'removed', liveAt: at(T0 - 100), removedAt: at(T0 + (hours - 1) * HOUR) },
  ]);
  const post = (id, purpose, sec, o = {}) => ({ id, mode: 'paper', purpose, status: 'landed', decidedAt: at(sec), landsAt: sec + 3, bandsIn: [], bandsOut: [], gasWei: '1', ...o });
  await db.collection('band_posts').insertMany([
    post(1, 'place', T0, { bandsIn: [74, 70], budget: { capitalQuote: 100, bandsMaxPct: 40, placedQuote: 20 } }),
    post(2, 'recentre', T0 + 10 * HOUR, { bandsOut: [70], budget: { capitalQuote: 100, bandsMaxPct: 40, placedQuote: 30 } }),
    post(3, 'remove', T0 + (hours - 1) * HOUR, { bandsOut: [69] }),
    post(4, 'place', T0 + 20 * HOUR, { status: 'reverted', revert: 'MaximumAmountExceeded' }),
  ]);
  const trade = (id, sec, start, end, o = {}) => ({ id, mode: 'paper', status: 'filled', side: 'sell', blockTime: sec, startSqrtPriceX96: s(start), endSqrtPriceX96: s(end), ...o });
  await db.collection('trades').insertMany([
    trade(1, T0 + 3600, 105004, 105200),
    trade(2, T0 + hours * HOUR - 60, 105004, 105300),
    ...(crossing ? [trade(3, T0 + 7200, 105500, 105700)] : []),
    { id: 4, mode: 'shadow', status: 'filled', side: 'sell', blockTime: T0 + 7200, startSqrtPriceX96: s(105500), endSqrtPriceX96: s(105700) },
  ]);
  await db.collection('band_fills').insertMany([{ id: 1, mode: 'paper', bandId: 74, side: 'buy', tokenRaw: '1', quoteRaw: '1', blockTime: T0 + 3600, lpStage: 4, oursMoved: false }]);
  await db.collection('decisions').insertMany([
    { id: 1, mode: 'paper', at: at(T0 + 3600), outcome: 'paper_filled', proposal: { reason: 'd -2%; fit to own bands' } },
    { id: 2, mode: 'paper', at: at(T0 + 3700), outcome: 'wait', proposal: { reason: 'band_room' } },
    { id: 3, mode: 'paper', at: at(T0 + 3800), outcome: 'blocked', proposal: { reason: 'x' }, checks: [{ code: 'band_in_range', ok: false }] },
  ]);
}
const run = () => runBandsCheck({ db, nowMs: NOW, print: () => {} });

test('a clean 80 h paper run passes and reports what spec §A13 asks for', async () => {
  await seed();
  const out = await run();
  assert.deepEqual(out.failures, []);
  assert.equal(out.ok, true);
  const r = out.report;
  assert.deepEqual(r.posts, { landed: 3, reverted: 1, dropped: 0, pending: 0 });
  assert.equal(r.mintRevertShare, 1 / 3);
  assert.deepEqual(r.fillsByLpStage, { 4: 1 });
  assert.deepEqual(r.swaps, { shrunk: 1, skipped: 1, blocked: 1 });
  assert.deepEqual(r.crosses.paper, []);
  assert.deepEqual(r.crosses.shadow.map((c) => c.bandIds), [[74]], 'shadow fills are reported apart, never failing');
  assert.ok(r.hours >= 72);
});

test('an unhandled paper cross fails; one the agent marked and removed after is handled', async () => {
  await seed({ crossing: true });
  const out = await run();
  assert.equal(out.ok, false);
  assert.ok(out.failures.includes('unhandled_cross'));
  await db.collection('trades').updateOne({ id: 3 }, { $set: { selfCross: { bandIds: [74], at: at(T0 + 7201) } } });
  await db.collection('bands').updateOne({ id: 74 }, { $set: { status: 'removed', removedAt: at(T0 + 7300) } });
  assert.equal((await run()).failures.includes('unhandled_cross'), false);
});

test('under 72 h, or a book that does not reconcile, fails', async () => {
  await seed({ hours: 40 });
  assert.ok((await run()).failures.includes('too_short'));
  await clearDatabase(db);
  await seed({ breakRow: true });
  assert.ok((await run()).failures.includes('reconcile'));
});

test('a paper cross is handled only when the trade is marked and every band it crossed was removed; a band is crossed only while it is live', async () => {
  await seed({ crossing: true });
  // Removed, but the agent never marked the trade.
  await db.collection('bands').updateOne({ id: 74 }, { $set: { status: 'removed', removedAt: at(T0 + 7300) } });
  let out = await run();
  assert.deepEqual(out.report.crosses.paper, [{ tradeId: 3, bandIds: [74], handled: false }]);
  assert.deepEqual(out.failures, ['unhandled_cross']);
  // Marked, but the band was never removed.
  await db.collection('bands').updateOne({ id: 74 }, { $set: { status: 'live', removedAt: null } });
  await db.collection('trades').updateOne({ id: 3 }, { $set: { selfCross: { bandIds: [74], at: at(T0 + 7201) } } });
  assert.deepEqual((await run()).failures, ['unhandled_cross']);
  // Through a band's range before it landed, or once it was removed: no cross.
  await db.collection('trades').deleteOne({ id: 3 });
  const through70 = (id, sec) => ({ id, mode: 'paper', status: 'filled', side: 'buy', blockTime: sec, startSqrtPriceX96: s(104700), endSqrtPriceX96: s(104500) });
  await db.collection('trades').insertMany([
    { id: 10, mode: 'paper', status: 'filled', side: 'sell', blockTime: T0 + 2, startSqrtPriceX96: s(105500), endSqrtPriceX96: s(105700) }, // #74 lands at T0 + 3
    through70(11, T0 + 10 * HOUR), // #70 removed at T0 + 10 h
    through70(12, T0 + 10 * HOUR - 1),
  ]);
  out = await run();
  assert.deepEqual(out.report.crosses.paper, [{ tradeId: 12, bandIds: [70], handled: false }]);
});

test('the book reconciles with fees accrued and collected and a burned band back in idle; fees the row never collected do not', async () => {
  await seed();
  let p = await db.collection('portfolio').findOne({ _id: 'paper' }, { projection: { _id: 0 } });
  p = book.accrueFee(p, { bandId: 74, currency: 'quote', feeRaw: 12345n, displacedSeedRaw: 0n });
  p = book.accrueFee(p, { bandId: 74, currency: 'token', feeRaw: 678n, displacedSeedRaw: 0n });
  p = book.burnBand(p, { band: BID, poolInfo: pool }).portfolio;
  assert.deepEqual([p.bands.feesQuoteRaw, p.bands.feesTokenRaw, Object.keys(p.bands.marks)], ['12345', '678', []]);
  await db.collection('portfolio').replaceOne({ _id: 'paper' }, p);
  assert.deepEqual((await run()).failures, []);
  await db.collection('portfolio').updateOne({ _id: 'paper' }, { $set: { 'bands.feesQuoteRaw': '0' } });
  assert.deepEqual((await run()).failures, ['reconcile']);
});

test('the swap counts are fitted paper fills, band_room waits and band_in_range blocks only', async () => {
  await seed();
  await db.collection('decisions').insertMany([
    { id: 4, mode: 'paper', at: at(T0 + 3900), outcome: 'paper_filled', proposal: { reason: 'take profit' } },
    { id: 5, mode: 'paper', at: at(T0 + 4000), outcome: 'wait', proposal: { reason: 'no signal' } },
    { id: 6, mode: 'paper', at: at(T0 + 4100), outcome: 'blocked', proposal: { reason: 'x' }, checks: [{ code: 'band_in_range', ok: true }, { code: 'daily_loss', ok: false }] },
    { id: 7, mode: 'shadow', at: at(T0 + 4200), outcome: 'paper_filled', proposal: { reason: 'd -2%; fit to own bands' } },
  ]);
  assert.deepEqual((await run()).report.swaps, { shrunk: 1, skipped: 1, blocked: 1 });
});

test('the printed report says PASS or FAIL, names each failure with what failed, and the row\'s own fill count beside the stored fills', async () => {
  await seed({ crossing: true });
  const lines = [];
  const out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, ['unhandled_cross']);
  assert.match(lines[0], /^bands:check FAIL over 80\.0 h/);
  assert.ok(lines.some((l) => /^FAIL unhandled_cross: paper trade #3 crossed band\(s\) #74/.test(l)), lines.join('\n'));
  assert.equal(out.report.fills, 1);
  assert.equal(out.report.rowFills, 1, 'the row is the ledger of record: a crash can lose fill documents, never its count');
  await clearDatabase(db);
  await seed();
  lines.length = 0;
  await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.match(lines[0], /^bands:check PASS over 80\.0 h/);
  assert.ok(!lines.some((l) => /^FAIL/.test(l)));
});

test('the cap: a post placed above it fails, and so does a book held above 1.1 × it for longer than one re-centre interval', async () => {
  await seed();
  await db.collection('band_posts').updateOne({ id: 2 }, { $set: { 'budget.placedQuote': 40.5 } });
  assert.deepEqual((await run()).failures, ['over_cap_placed']);
  await db.collection('band_posts').updateOne({ id: 2 }, { $set: { 'budget.placedQuote': 40 } });
  assert.deepEqual((await run()).failures, [], 'exactly at the cap is allowed');

  // 1.1 × 40% of 100 is 44. Over for 240 s, back under, closed (no book), over for 240 s again.
  const snap = (sec, valueQuote, o = {}) => ({ at: at(sec), blockTime: sec, valuation: { mode: 'paper', capitalQuote: 100, bands: valueQuote === null ? null : { valueQuote, capPct: 40 } }, ...o });
  await db.collection('snapshots').insertMany([
    snap(T0 + 100, 45), snap(T0 + 340, 45), snap(T0 + 400, 43), snap(T0 + 500, 45), snap(T0 + 740, 45), snap(T0 + 800, null), snap(T0 + 900, 45), snap(T0 + 1140, 45),
  ]);
  assert.deepEqual((await run()).failures, []);
  // An unvalued snapshot proves nothing: the run over the cap goes on through it.
  await db.collection('snapshots').insertMany([snap(T0 + 1170, null, { valuation: null }), snap(T0 + 1201, 46)]);
  const out = await run();
  assert.deepEqual(out.failures, ['over_cap_held']);
  // BAND_MIN_RECENTER_SEC as configured.
  assert.deepEqual((await runBandsCheck({ db, nowMs: NOW, print: () => {}, minRecentreSec: 600 })).failures, []);
});

test('removals: a removal post pending 60 s past its landing fails, and so does a removal due 5 min with no alert', async () => {
  await seed();
  const nowSec = NOW / 1000;
  await db.collection('band_posts').insertOne({ id: 5, mode: 'paper', purpose: 'remove', status: 'pending', decidedAt: at(nowSec - 70), landsAt: nowSec - 61, bandsIn: [], bandsOut: [74], gasWei: null });
  assert.deepEqual((await run()).failures, ['removal_stuck']);
  await db.collection('band_posts').updateOne({ id: 5 }, { $set: { landsAt: nowSec - 60 } });
  assert.deepEqual((await run()).failures, []);
  await db.collection('band_posts').deleteOne({ id: 5 });

  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { 'bands.removeDue': { reason: 'bands_off', at: new Date(NOW - 301_000), alertedAt: null, returnCapital: true } } });
  assert.deepEqual((await run()).failures, ['removal_unalerted']);
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { 'bands.removeDue.alertedAt': new Date(NOW - 300_000) } });
  assert.deepEqual((await run()).failures, []);
});

test('the moves ledger: a band_moves row the book never booked fails; a move booked on the row with no band_moves row (a crash window) is reported, not failed', async () => {
  await seed();
  await db.collection('band_moves').insertOne({ id: 2, mode: 'paper', currency: 'token', amountRaw: '5', direction: 'in', reason: 'place', at: at(T0), status: 'booked' });
  assert.deepEqual((await run()).failures, ['moves_ledger']);
  await db.collection('band_moves').deleteMany({});
  await db.collection('band_fills').deleteMany({}); // a crash redo loses that tick's fill documents too
  const lines = [];
  const out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, []);
  assert.deepEqual(out.report.movesUndocumented, { quote: { in: (20n * E18).toString(), out: '0' }, token: { in: '0', out: '0' } });
  assert.deepEqual([out.report.fills, out.report.rowFills], [0, 1]);
  assert.ok(lines.includes(`moves      booked on the row with no band_moves row (a crash window; the row is the ledger of record): quote in ${20n * E18} raw`), lines.join('\n'));
});

test('the run needs a placement, a re-centre and a removal landed, and a full conversion', async () => {
  await seed();
  await db.collection('band_posts').updateMany({ purpose: { $in: ['recentre', 'remove'] } }, { $set: { status: 'reverted', revert: 'x' } });
  await db.collection('bands').updateMany({}, { $set: { convertedAt: null } });
  assert.deepEqual((await run()).failures.sort(), ['no_conversion', 'no_recentre', 'no_removal']);
  await db.collection('band_posts').updateMany({ purpose: 'place' }, { $set: { status: 'dropped' } });
  assert.deepEqual((await run()).failures.sort(), ['no_conversion', 'no_place', 'no_recentre', 'no_removal', 'too_short']);
});

test('ours swaps: a trading-key swap that crosses a live band fails until the band is removed; an OURS_ADDRESS swap is reported apart, never failing', async () => {
  await seed();
  await db.collection('bands').insertOne({ id: 90, mode: 'live', ladderId: 9, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '1', amountRaw: '1', status: 'live', liveAt: at(T0), removedAt: null });
  const tx = (blockNumber) => `0x${String(blockNumber).padStart(64, '0')}`;
  const swap = (blockNumber, logIndex, sec, tick, o = {}) => ({ blockNumber, logIndex, blockTime: sec, txHash: tx(blockNumber), sqrtPriceX96: s(tick), ours: false, ...o });
  await db.collection('swaps').insertMany([
    swap(100, 0, T0 + 3600, 105500),
    swap(101, 0, T0 + 3610, 105700, { ours: true, oursBy: 'ours_address' }), // through paper #74 (and live #90, which it is not checked against)
    swap(102, 0, T0 + 3620, 105500),
    swap(103, 2, T0 + 3630, 105700, { ours: true, oursBy: 'trading' }), // through live #90
  ]);
  let out = await run();
  assert.deepEqual(out.failures, ['unhandled_cross']);
  assert.deepEqual(out.report.crosses.live, [{ txHash: tx(103), bandIds: [90], handled: false }]);
  assert.deepEqual(out.report.crosses.oursAddress, [{ txHash: tx(101), bandIds: [74] }]);
  assert.deepEqual(out.report.crosses.paper, [], 'an OURS_ADDRESS swap is never one of our crosses');
  await db.collection('bands').updateOne({ id: 90 }, { $set: { status: 'removed', removedAt: at(T0 + 3700) } });
  out = await run();
  assert.deepEqual(out.failures, []);
  assert.equal(out.report.crosses.live[0].handled, true);
});

test('a paper fill with no stored path is counted unchecked, its reason scrubbed; one the agent has not checked yet is checked here', async () => {
  await seed();
  await db.collection('trades').insertMany([
    { id: 5, mode: 'paper', status: 'filled', side: 'buy', blockTime: T0 + 9000, startSqrtPriceX96: null, endSqrtPriceX96: null, pathError: 'read: getaddrinfo ENOTFOUND rpc.private.example', crossChecked: true },
    { id: 6, mode: 'paper', status: 'filled', side: 'buy', blockTime: T0 + 9100, startSqrtPriceX96: null, endSqrtPriceX96: null, pathError: 'read: request to https://node.example/v2/KEY123 failed', crossChecked: true },
    { id: 7, mode: 'paper', status: 'filled', side: 'sell', blockTime: T0 + 9200, startSqrtPriceX96: s(105500), endSqrtPriceX96: s(105700), crossChecked: false },
    { id: 8, mode: 'shadow', status: 'filled', side: 'buy', blockTime: T0 + 9300 },
    { id: 9, mode: 'paper', status: 'reverted', side: 'buy', blockTime: T0 + 9400 },
  ]);
  // Every printed line is scrubbed, whatever it quotes (a token symbol is chain data).
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { 'info.pool.tokenSymbol': 'TKN https://u:pw@evil.example/x' } });
  const lines = [];
  const out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  const c = out.report.crosses;
  assert.equal(c.unchecked, 2);
  assert.equal(c.shadowUnchecked, 1);
  assert.deepEqual(c.pathErrors, { 'read: getaddrinfo ENOTFOUND [host]': 1, 'read: request to [url] failed': 1 });
  assert.deepEqual(c.paper, [{ tradeId: 7, bandIds: [74], handled: false }], 'a fill the agent has not checked yet is checked here');
  assert.equal(out.report.notCrossChecked, 1);
  assert.deepEqual(out.failures, ['unhandled_cross']);
  const text = lines.join('\n');
  assert.doesNotMatch(text, /rpc\.private\.example|node\.example|KEY123|evil\.example|pw@/);
  assert.match(text, /fees {7}collected 0 HYPE and 0 TKN \[url\]/);
  assert.match(text, /unchecked 2/);
});

test('bands:check only reads: every database call is a find, findOne or countDocuments', async () => {
  await seed({ crossing: true });
  await db.collection('swaps').insertMany([
    { blockNumber: 100, logIndex: 0, blockTime: T0 + 3600, txHash: '0x1', sqrtPriceX96: s(105500), ours: false },
    { blockNumber: 101, logIndex: 0, blockTime: T0 + 3610, txHash: '0x2', sqrtPriceX96: s(105700), ours: true, oursBy: 'ours_address' },
  ]);
  await db.collection('snapshots').insertOne({ at: at(T0 + 100), blockTime: T0 + 100, valuation: { mode: 'paper', capitalQuote: 100, bands: { valueQuote: 1, capPct: 40 } } });
  const calls = [];
  const spy = (target, name) => new Proxy(target, {
    get(t, prop) {
      if (prop === 'collection') return (coll, ...rest) => spy(t.collection(coll, ...rest), coll);
      const v = Reflect.get(t, prop, t);
      if (typeof v !== 'function') return v;
      calls.push(`${name}.${String(prop)}`);
      return v.bind(t);
    },
  });
  const before = await Promise.all(['portfolio', 'bands', 'band_posts', 'trades', 'state'].map((n) => db.collection(n).find({}, { projection: { _id: 0 } }).toArray()));
  await runBandsCheck({ db: spy(db, 'db'), nowMs: NOW, print: () => {} });
  assert.ok(calls.length > 5);
  assert.deepEqual(calls.filter((c) => !/^[a-z_]+\.(find|findOne|countDocuments)$/.test(c)), []);
  const after = await Promise.all(['portfolio', 'bands', 'band_posts', 'trades', 'state'].map((n) => db.collection(n).find({}, { projection: { _id: 0 } }).toArray()));
  assert.deepEqual(after, before);
});

test('npm run bands:check needs only MONGODB_URI and MONGODB_DB (no key, no token, no RPC), and exits 1 on a failed check', async () => {
  await seed();
  const lines = [];
  assert.equal(await main({ env: { MONGODB_URI: mongo.uri, MONGODB_DB: 'elymm_test' }, print: (l) => lines.push(l) }), 0);
  assert.match(lines[0], /^bands:check PASS/);
  lines.length = 0;
  assert.equal(await main({ env: { MONGODB_URI: mongo.uri, MONGODB_DB: 'elymm_bands_check_empty' }, print: (l) => lines.push(l) }), 1);
  assert.match(lines[0], /^bands:check FAIL/);
});

test('a failure line names no URL, password or host, and exits 1', () => {
  const err = new Error('connect ECONNREFUSED 10.1.2.3:27017 via mongodb://admin:hunter2@db.internal.example:27017/elymm; querySrv ENOTFOUND _mongodb._tcp.cluster0.abc.mongodb.net; hosts db2.internal.example:27018, mongo-primary:27019 at 2027-01-15T10:00:00.000Z');
  const line = failureLine(err);
  assert.match(line, /^bands:check failed: connect ECONNREFUSED \[host\] via \[url\]/);
  assert.doesNotMatch(line, /hunter2|admin|internal|10\.1\.2\.3|cluster0|mongo-primary/);
  assert.match(line, /hosts \[host\], \[host\] at 2027-01-15T10:00:00\.000Z$/, 'a time is not a host');
  let written = '';
  let code = null;
  handleFailure(err, { stderr: { write: (t) => { written += t; } }, exit: (c) => { code = c; } });
  assert.equal(written, `${line}\n`);
  assert.equal(code, 1);
});
