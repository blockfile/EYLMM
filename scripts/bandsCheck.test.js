'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runBandsCheck, main, failureLine, handleFailure, FAILURE_CODES } = require('./bandsCheck');
const { sqrtAtTick } = require('../src/market/v4math');
const { newPortfolio } = require('../src/exec/portfolio');
const book = require('../src/bands/book');
const { startMongo, clearDatabase } = require('../test/helpers/mongo');
const { poolInfoFixture } = require('../test/helpers/poolFixture');
const { dbWithMethods } = require('../test/helpers/dbProxy');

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
// A valued snapshot: the book worth `valueQuote` (null: no book) against a 40% cap of 100.
const snap = (sec, valueQuote, o = {}) => ({ at: at(sec), blockTime: sec, valuation: { mode: 'paper', capitalQuote: 100, bands: valueQuote === null ? null : { valueQuote, capPct: 40 } }, ...o });
// Times from `from` to `to`, `step` apart, `to` included: the agent's heartbeat.
const grid = (from, to, step = 600) => {
  const ts = [];
  for (let t = from; t < to; t += step) ts.push(t);
  return [...ts, to];
};
const BID = { id: 74, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000' };

// 80 h of a paper book: placed at T0, re-centred at +10 h, fully converted, removed at +79 h. The row
// is built with the book's own functions, so it reconciles. The agent ran throughout: valued snapshots
// and paper decisions every 10 min cover the whole run.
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
    ...grid(T0 + 3, T0 + hours * HOUR - 60).map((t, i) => ({ id: 100 + i, mode: 'paper', at: at(t), outcome: 'wait', proposal: { reason: 'no signal' } })),
  ]);
  await db.collection('snapshots').insertMany(grid(T0 + 3, T0 + hours * HOUR - 60).map((t) => snap(t, 20)));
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

  // 1.1 × 40% of 100 is 44. Over for 240 s, back under, closed (no book), over for 240 s again (the
  // heartbeat's own snapshots there are left out: they are under the cap).
  await db.collection('snapshots').deleteMany({ blockTime: { $gt: T0 + 3, $lt: T0 + 1300 } });
  await db.collection('snapshots').insertMany([
    snap(T0 + 100, 45), snap(T0 + 340, 45), snap(T0 + 400, 43), snap(T0 + 500, 45), snap(T0 + 740, 45), snap(T0 + 800, null), snap(T0 + 900, 45), snap(T0 + 1140, 45),
  ]);
  assert.deepEqual((await run()).failures, []);
  // An unvalued snapshot proves nothing: the run over the cap goes on through it. An over-cap
  // re-centre waits BAND_MIN_RECENTER_SEC since the last post, then lands BAND_PAPER_LATENCY_SEC later
  // on a tick: 300 + 3 + 60 = 363 s are allowed.
  await db.collection('snapshots').insertMany([snap(T0 + 1170, null, { valuation: null }), snap(T0 + 1263, 46)]);
  assert.deepEqual((await run()).failures, [], '363 s over the cap is within the grace');
  await db.collection('snapshots').insertOne(snap(T0 + 1264, 45));
  const lines = [];
  const out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, ['over_cap_held']);
  assert.ok(lines.some((l) => l.startsWith(`FAIL over_cap_held: the book was above 1.1 × its cap for 364 s, from ${at(T0 + 900).toISOString()} to ${at(T0 + 1264).toISOString()}`)), lines.join('\n'));
  // BAND_MIN_RECENTER_SEC and BAND_PAPER_LATENCY_SEC as configured.
  assert.deepEqual((await runBandsCheck({ db, nowMs: NOW, print: () => {}, minRecentreSec: 600 })).failures, []);
  await db.collection('snapshots').deleteOne({ blockTime: T0 + 1264 });
  assert.deepEqual((await runBandsCheck({ db, nowMs: NOW, print: () => {}, paperLatencySec: 2 })).failures, ['over_cap_held'], '363 s is over 300 + 2 + 60');
});

test('the cap is checked only as far as valued snapshots reach: under 72 h of the run fails cap_unchecked, and coverage that starts after the first landed post is warned about', async () => {
  await seed();
  await db.collection('snapshots').deleteMany({});
  let lines = [];
  let out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, ['cap_unchecked']);
  assert.ok(lines.includes('cap held   not checked: no valued snapshot in the run (snapshots are kept 7 days)'), lines.join('\n'));
  // Snapshots outside the run count for nothing: from 10 h before it to +62 h is 62 h of the run.
  await db.collection('snapshots').insertMany([...grid(T0 - 10 * HOUR, T0 + 62 * HOUR), T0 + 90 * HOUR].map((t) => snap(t, 20)));
  assert.deepEqual((await run()).failures, ['cap_unchecked']);
  await db.collection('snapshots').deleteMany({});
  // From +8 h to the end: 71.98 h of the run.
  await db.collection('snapshots').insertMany(grid(T0 + 8 * HOUR, T0 + 80 * HOUR - 60).map((t) => snap(t, 20)));
  assert.deepEqual((await run()).failures, ['cap_unchecked']);
  // From +7 h: 72.98 h, enough, with a warning.
  await db.collection('snapshots').insertMany(grid(T0 + 7 * HOUR, T0 + 8 * HOUR - 600).map((t) => snap(t, 20)));
  lines = [];
  out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, []);
  assert.equal(out.report.capHours.toFixed(2), '72.98');
  assert.ok(lines.includes(`cap held   checked from ${at(T0 + 7 * HOUR).toISOString()} to ${at(T0 + 80 * HOUR - 60).toISOString()}: 73.0 h of the run, 363 s above 1.1 × the cap allowed (snapshots are kept 7 days)`), lines.join('\n'));
  assert.ok(lines.includes(`WARN       the cap is checked only from ${at(T0 + 7 * HOUR).toISOString()}, after the first landed post at ${at(T0 + 3).toISOString()}: snapshots before it have expired or were not valued`), lines.join('\n'));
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
  // With no landed post there is no run, so its cap cannot have been checked either.
  assert.deepEqual((await run()).failures.sort(), ['cap_unchecked', 'no_conversion', 'no_place', 'no_recentre', 'no_removal', 'too_short']);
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
  // Only the settings it uses are parsed: a malformed one it does not use never blocks it.
  lines.length = 0;
  const env = { MONGODB_URI: mongo.uri, MONGODB_DB: 'elymm_test', SLIPPAGE_BPS: 'lots', TRADING_PRIVATE_KEY: 'not a key', BAND_COUNT: '9', BAND_MIN_RECENTER_SEC: '600', BAND_PAPER_LATENCY_SEC: '10' };
  assert.equal(await main({ env, print: (l) => lines.push(l) }), 0);
  assert.ok(lines.some((l) => /, 670 s above 1\.1 × the cap allowed /.test(l)), lines.join('\n'));
  await assert.rejects(main({ env: { MONGODB_URI: mongo.uri, BAND_MIN_RECENTER_SEC: 'soon' }, print: () => {} }), /BAND_MIN_RECENTER_SEC/);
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

test('the failure line scrubs the host after any errno-like code, host and user fields, and an SRV URI', () => {
  const lines = [
    'queryTxt ETIMEOUT cluster0.abc.mongodb.net',
    'querySrv ESERVFAIL _mongodb._tcp.cluster0.abc.mongodb.net',
    'querySrv ENODATA _mongodb._tcp.cluster0.abc.mongodb.net',
    'getaddrinfo EAI_FAIL db.internal.example',
    'queryA EREFUSED db.internal.example',
    'connect ECONNREFUSED [fd00::5]:27017',
    'Authentication failed. user=admin host db.internal.example',
    'mongodb+srv://u:p@cluster0.abc.mongodb.net/x?retryWrites=true',
    `private key 0x${'ab'.repeat(32)}`,
  ].map((m) => failureLine(new Error(m)));
  assert.deepEqual(lines, [
    'bands:check failed: queryTxt ETIMEOUT [host]',
    'bands:check failed: querySrv ESERVFAIL [host]',
    'bands:check failed: querySrv ENODATA [host]',
    'bands:check failed: getaddrinfo EAI_FAIL [host]',
    'bands:check failed: queryA EREFUSED [host]',
    'bands:check failed: connect ECONNREFUSED [host]',
    'bands:check failed: Authentication failed. user=[redacted] host [host]',
    'bands:check failed: [url]',
    'bands:check failed: private key [redacted]',
  ]);
});

test('the README names every failure code bands:check can give', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.ok(FAILURE_CODES.length >= 15);
  for (const code of FAILURE_CODES) assert.ok(readme.includes(`\`${code}\``), `${code} is missing from the README`);
});

test('fills before the first landed post or live paper band are outside the window: 500 stage 1/2 paper fills with no path pass', async () => {
  await seed();
  const legacy = [];
  for (let i = 0; i < 500; i += 1) legacy.push({ id: 1000 + i, mode: 'paper', status: 'filled', side: 'buy', blockTime: T0 - 30 * 86400 + i * 600 });
  legacy.push({ id: 1500, mode: 'shadow', status: 'filled', side: 'buy', blockTime: T0 - 101 });
  await db.collection('trades').insertMany(legacy);
  const out = await run();
  assert.deepEqual(out.failures, []);
  assert.deepEqual([out.report.crosses.unchecked, out.report.crosses.shadowUnchecked, out.report.paperFills], [0, 0, 2]);
  assert.equal(out.report.checkedFrom, T0 - 100, 'band #69 was live before the first landed post, so the window starts there');
  // A fill at the window's first second is in it: band #69 is live from then.
  await db.collection('trades').insertOne({ id: 9, mode: 'paper', status: 'filled', side: 'buy', blockTime: T0 - 100, startSqrtPriceX96: s(105900), endSqrtPriceX96: s(106100) });
  assert.deepEqual((await run()).report.crosses.paper, [{ tradeId: 9, bandIds: [69], handled: false }]);
});

test('unchecked paper fills in the window fail past max(3, 1% of the window\'s paper fills); the count and reasons are always printed', async () => {
  await seed();
  const unchecked = (id) => ({ id, mode: 'paper', status: 'filled', side: 'buy', blockTime: T0 + 5000 + id, startSqrtPriceX96: null, endSqrtPriceX96: null, pathError: 'read: timeout' });
  // Fills before the window are not in the 1%: 500 of them would allow 5.
  const legacy = [];
  for (let i = 0; i < 500; i += 1) legacy.push({ id: 1000 + i, mode: 'paper', status: 'filled', side: 'buy', blockTime: T0 - 30 * 86400 + i * 600, startSqrtPriceX96: s(105004), endSqrtPriceX96: s(105200) });
  await db.collection('trades').insertMany([...legacy, unchecked(10), unchecked(11), unchecked(12)]);
  const lines = [];
  let out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, [], '3 of 5: at the floor of 3');
  assert.ok(lines.includes('unchecked  3 × read: timeout'), lines.join('\n'));
  await db.collection('trades').insertOne(unchecked(13));
  out = await run();
  assert.deepEqual(out.failures, ['unchecked_fills']);
  // 1% of 600 is 6.
  const checked = [];
  for (let i = 0; i < 592; i += 1) checked.push({ id: 100 + i, mode: 'paper', status: 'filled', side: 'sell', blockTime: T0 + 6000 + i, startSqrtPriceX96: s(105004), endSqrtPriceX96: s(105200) });
  await db.collection('trades').insertMany([...checked, unchecked(14), unchecked(15)]);
  out = await run();
  assert.deepEqual([out.report.paperFills, out.report.crosses.unchecked, out.failures], [600, 6, []]);
  await db.collection('trades').insertOne(unchecked(16));
  out = await run();
  assert.deepEqual([out.report.paperFills, out.report.crosses.unchecked, out.failures], [601, 7, ['unchecked_fills']]);
});

test('the run counts the hours paper bands were live, not the time elapsed; bands live together count once', async () => {
  await seed();
  await db.collection('bands').updateMany({}, { $set: { removedAt: at(T0 + HOUR) } });
  let lines = [];
  let out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, ['too_short']);
  assert.match(lines[0], /^bands:check FAIL over 1\.0 h of paper swaps with paper bands live \(80\.0 h elapsed from the first landed post to the last paper trade; at least 72 h\)$/);
  await db.collection('bands').updateOne({ id: 74 }, { $set: { liveAt: at(T0 + 3), removedAt: at(T0 + 36 * HOUR) } });
  // Before the run counts for nothing: #70 was live from 20 h before the first landed post.
  await db.collection('bands').updateOne({ id: 70 }, { $set: { liveAt: at(T0 - 20 * HOUR), removedAt: at(T0 + 36 * HOUR) } });
  await db.collection('bands').updateOne({ id: 69 }, { $set: { liveAt: at(T0 + 40 * HOUR), removedAt: at(T0 + 75 * HOUR) } });
  lines = [];
  out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, ['too_short']);
  assert.match(lines[0], /^bands:check FAIL over 71\.0 h /);
  await db.collection('bands').updateOne({ id: 69 }, { $set: { removedAt: at(T0 + 77 * HOUR) } });
  out = await run();
  assert.deepEqual(out.failures, []);
  assert.equal(out.report.bandHours.toFixed(2), '73.00');
  assert.ok(out.report.hours > 79.9);
});

test('a landing time that is not a number fails the run, and posts landed with no paper row fail reconcile', async () => {
  await seed();
  await db.collection('band_posts').updateOne({ id: 1 }, { $set: { landsAt: 'soon' } });
  assert.ok((await run()).failures.includes('too_short'));
  await db.collection('band_posts').updateOne({ id: 1 }, { $set: { landsAt: T0 + 3 } });
  await db.collection('portfolio').deleteMany({});
  const out = await run();
  assert.deepEqual(out.failures, ['reconcile']);
  assert.equal(out.report.movesUndocumented, null);
});

test('removal history: a removal that landed more than 60 s past its landing time fails, and so does a self-cross whose bands went more than 300 s + the paper latency after it', async () => {
  await seed();
  await db.collection('band_posts').updateOne({ id: 3 }, { $set: { resolvedAt: at(T0 + 79 * HOUR + 3 + 60) } });
  assert.deepEqual((await run()).failures, []);
  await db.collection('band_posts').updateOne({ id: 3 }, { $set: { resolvedAt: at(T0 + 79 * HOUR + 3 + 61) } });
  assert.deepEqual((await run()).failures, ['removal_stuck']);
  await db.collection('band_posts').updateOne({ id: 3 }, { $set: { resolvedAt: at(T0 + 79 * HOUR + 10) } });

  // Marked at T0 + 7201: band #74 removed 303 s later is in time, 304 s is late.
  await db.collection('trades').insertOne({ id: 3, mode: 'paper', status: 'filled', side: 'sell', blockTime: T0 + 7200, startSqrtPriceX96: s(105500), endSqrtPriceX96: s(105700), selfCross: { bandIds: [74], at: at(T0 + 7201) } });
  await db.collection('bands').updateOne({ id: 74 }, { $set: { status: 'removed', removedAt: at(T0 + 7201 + 303) } });
  assert.deepEqual((await run()).failures, []);
  await db.collection('bands').updateOne({ id: 74 }, { $set: { removedAt: at(T0 + 7201 + 304) } });
  const lines = [];
  const out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures, ['removal_late']);
  assert.ok(lines.some((l) => l.startsWith("FAIL removal_late: paper trade #3's self-cross at")), lines.join('\n'));
});

test('the band_moves rows are read before the paper row, so a move booked meanwhile can only show as undocumented', async () => {
  await seed();
  const order = [];
  const spied = dbWithMethods(db, ['band_moves', 'portfolio'], (prop, call) => {
    if (prop === 'find') {
      return (...args) => {
        const cursor = call(...args);
        const toArray = cursor.toArray.bind(cursor);
        cursor.toArray = async () => { const rows = await toArray(); order.push('band_moves read'); return rows; };
        return cursor;
      };
    }
    if (prop === 'findOne') return (...args) => { order.push('portfolio asked'); return call(...args); };
    return null;
  });
  await runBandsCheck({ db: spied, nowMs: NOW, print: () => {} });
  assert.deepEqual(order, ['band_moves read', 'portfolio asked']);
});

// --- Final review fix wave ---

test('agent downtime does not count toward the 72 h: a run whose agent was down 70 of its 80 h fails too_short and cap_unchecked (final review, T16)', async () => {
  await seed();
  // The agent stopped from +5 h to +75 h: no snapshot and no paper decision in between.
  const down = { $gt: T0 + 5 * HOUR, $lt: T0 + 75 * HOUR };
  await db.collection('snapshots').deleteMany({ blockTime: down });
  await db.collection('decisions').deleteMany({ at: { $gt: at(T0 + 5 * HOUR), $lt: at(T0 + 75 * HOUR) } });
  const lines = [];
  const out = await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.deepEqual(out.failures.sort(), ['cap_unchecked', 'too_short']);
  // The heartbeats are 600 s apart: the last before the stop is at +4.83 h, the first after it at +75.0 h.
  assert.equal(out.report.bandHours.toFixed(2), '9.82');
  assert.equal(out.report.capHours.toFixed(2), '9.82');
  assert.ok(out.report.hours > 79.9, 'the time elapsed is still reported');
  assert.match(lines[0], /^bands:check FAIL over 9\.8 h of paper swaps with paper bands live \(80\.0 h elapsed/);
});

test('the heartbeat: paper decisions alone keep the run covered while no more than 10 min apart (snapshots expire after 7 days); a longer gap is downtime (final review, T16)', async () => {
  await seed();
  await db.collection('snapshots').deleteMany({});
  await db.collection('decisions').deleteMany({});
  const decisions = (step) => grid(T0 + 3, T0 + 80 * HOUR - 60, step).map((t, i) => ({ id: 100 + i, mode: 'paper', at: at(t), outcome: 'wait', proposal: { reason: 'no signal' } }));
  await db.collection('decisions').insertMany(decisions(600));
  assert.deepEqual((await run()).failures, ['cap_unchecked'], '600 s apart: the agent ran; only the cap is unchecked without snapshots');
  await db.collection('decisions').deleteMany({});
  await db.collection('decisions').insertMany(decisions(601));
  assert.deepEqual((await run()).failures.sort(), ['cap_unchecked', 'too_short'], '601 s apart: downtime');
  // Shadow decisions are no heartbeat of the paper run.
  await db.collection('decisions').deleteMany({});
  await db.collection('decisions').insertMany(decisions(600).map((d) => ({ ...d, mode: 'shadow' })));
  assert.ok((await run()).failures.includes('too_short'));
});

test('the tick slack is max(60 s, 2 × TICK_MS): with 45 s ticks a removal may land 90 s past its time, and an over-cap book may stay 300 + 3 + 90 s (final review, T16)', async () => {
  await seed();
  const nowSec = NOW / 1000;
  const slow = (o = {}) => runBandsCheck({ db, nowMs: NOW, print: () => {}, tickMs: 45_000, ...o });
  await db.collection('band_posts').insertOne({ id: 5, mode: 'paper', purpose: 'remove', status: 'pending', decidedAt: at(nowSec - 100), landsAt: nowSec - 90, bandsIn: [], bandsOut: [74], gasWei: null });
  assert.deepEqual((await slow()).failures, []);
  assert.deepEqual((await run()).failures, ['removal_stuck'], 'with 5 s ticks 60 s is the slack');
  await db.collection('band_posts').updateOne({ id: 5 }, { $set: { landsAt: nowSec - 91 } });
  assert.deepEqual((await slow()).failures, ['removal_stuck']);
  await db.collection('band_posts').deleteOne({ id: 5 });
  // Over the cap (44) for 393 s, then for 394 s.
  await db.collection('snapshots').deleteMany({ blockTime: { $gt: T0 + 3, $lt: T0 + 1300 } });
  await db.collection('snapshots').insertMany([snap(T0 + 100, 45), snap(T0 + 493, 45), snap(T0 + 600, 20)]);
  assert.deepEqual((await slow()).failures, []);
  assert.deepEqual((await run()).failures, ['over_cap_held']);
  await db.collection('snapshots').updateOne({ blockTime: T0 + 493 }, { $set: { blockTime: T0 + 494 } });
  assert.deepEqual((await slow()).failures, ['over_cap_held']);
});

test('npm run bands:check reads TICK_MS for its slack (final review, T16)', async () => {
  await seed();
  const lines = [];
  assert.equal(await main({ env: { MONGODB_URI: mongo.uri, MONGODB_DB: 'elymm_test', TICK_MS: '45000' }, print: (l) => lines.push(l) }), 0);
  assert.ok(lines.some((l) => /, 393 s above 1\.1 × the cap allowed /.test(l)), lines.join('\n'));
});

test('an all-caps word starting with E is scrubbed as a network code only when what follows looks like a host (has ".", ":" or "["): a symbol like EHYPE is kept (final review, T16)', async () => {
  assert.equal(failureLine(new Error('a swap of 3 EHYPE for 5 ETOKEN reverted')), 'bands:check failed: a swap of 3 EHYPE for 5 ETOKEN reverted');
  assert.equal(failureLine(new Error('getaddrinfo ENOTFOUND db.internal.example')), 'bands:check failed: getaddrinfo ENOTFOUND [host]');
  // ENOTFOUND and EAI_AGAIN always name a host, a one-label one (a container's name) too.
  assert.equal(failureLine(new Error('getaddrinfo ENOTFOUND mongo')), 'bands:check failed: getaddrinfo ENOTFOUND [host]');
  assert.equal(failureLine(new Error('getaddrinfo EAI_AGAIN mongo-primary')), 'bands:check failed: getaddrinfo EAI_AGAIN [host]');
  await seed();
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { 'info.pool': { ...pool, quoteSymbol: 'EHYPE', quoteDecimals: 18, tokenSymbol: 'TKN', tokenDecimals: 18 } } });
  const lines = [];
  await runBandsCheck({ db, nowMs: NOW, print: (l) => lines.push(l) });
  assert.ok(lines.some((l) => /^fees {7}collected [\d.e-]+ EHYPE and [\d.e-]+ TKN;/.test(l)), lines.join('\n'));
});
