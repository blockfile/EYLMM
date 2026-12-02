'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookValuer } = require('./valueBook');
const { createLiveStub } = require('./runtime');
const repo = require('../db/bands');
const { insertSwaps } = require('../db/swaps');
const { getState, patchState } = require('../db/state');
const { savePortfolio } = require('../db/portfolio');
const { sqrtAtTick } = require('../market/v4math');
const { newPortfolio, bandsOf, tradingOf, rollTrading, valuation } = require('../exec/portfolio');
const { feeShare, holdings } = require('./book');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const SEED = 205600513195795932137885n;
const T = 1_800_000_000; // chain seconds
const NOW = T * 1000;
const config = liveConfig({ BANDS_MAX_PCT: '40' });

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); await getState(db, config); });
test.after(async () => { await mongo.stop(); });
const pool = poolInfoFixture();
const s = (tick) => sqrtAtTick(tick);
const read = (o = {}) => ({ blockNumber: 105, blockTime: T + 5, tick: 105004, sqrtPriceX96: s(105004), seedLiquidity: SEED, lpFee: 0, stage: 0, baseFeePerGas: GWEI, ...o });
const BID = { id: 74, mode: 'paper', ladderId: 12, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000', status: 'pending_mint', liveAt: null, removedAt: null, convertedAt: null };
const swap = (blockNumber, logIndex, o = {}) => ({
  txHash: `0x${String(blockNumber * 1000 + logIndex).padStart(64, '0')}`, logIndex, blockNumber, blockTime: T + (blockNumber - 100), trader: '0xabc', side: 'sell',
  quoteRaw: '1', tokenRaw: (1000000n * E18).toString(), quote: 1, token: 1, sqrtPriceX96: s(105004).toString(), liquidity: SEED.toString(), tick: 105004, lpFeePips: 0, ours: false, ...o,
});
const row = (o = {}) => ({
  ...newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: 0n, day: '2026-12-03', avgCost: 0.00003 }),
  bands: { ...bandsOf({}), quoteRaw: (20n * E18).toString(), feeCursor: { blockNumber: 100, logIndex: 0 } }, ...o,
});
const post = (o = {}) => ({
  id: 5, mode: 'paper', purpose: 'place', ladderId: 12, bandsIn: [74], bandsOut: [], reason: 'no_bands', decidedAt: new Date(NOW), decidedSec: T, decidedBlock: 100,
  decidedSqrtPriceX96: s(105004).toString(), landsAt: T + 3, status: 'pending', centreTick: 105000, prevLadder: null, gasWei: null, revert: null, ...o,
});
const valuer = (o = {}) => {
  const v = createBookValuer({ config, db, now: () => NOW, log: quietLog(), live: createLiveStub(), ...o });
  v.setPool(pool);
  return v;
};
// One step 9: value, save the row, commit. Step 4 has recorded every swap up to the read's block
// (ingestCursor), unless a test says otherwise.
async function value(o = {}) {
  const state = await getState(db, config);
  const out = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: o.portfolio || row(), state, nowMs: NOW, ingestCursor: 105, ...o });
  if (out.ok) {
    await savePortfolio(db, 'paper', out.portfolio);
    await out.commit();
  }
  return out;
}
const events = async (type) => (await db.collection('events').find({ type }).toArray()).map((e) => e.data);
// A db whose `name` collection throws on `method` (or on any use, without one).
function breaking(name, method = null, err = 'database down') {
  return new Proxy(db, { get(t, prop) {
    if (prop === 'collection') {
      return (n) => {
        if (n !== name) return t.collection(n);
        if (!method) throw new Error(err);
        const c = t.collection(n);
        return new Proxy(c, { get(ct, p) {
          if (p === method) return async () => { throw new Error(err); };
          const v = Reflect.get(ct, p, ct);
          return typeof v === 'function' ? v.bind(ct) : v;
        } });
      };
    }
    const v = Reflect.get(t, prop, t);
    return typeof v === 'function' ? v.bind(t) : v;
  } });
}

test('a row with no book, no band and no post comes back unchanged and writes nothing', async () => {
  const p = newPortfolio({ startQuoteRaw: 100n * E18, day: '2026-12-03' });
  const out = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: p, state: await getState(db, config), nowMs: NOW });
  assert.equal(out.ok, true);
  assert.equal(out.hasBook, false);
  assert.equal(out.portfolio, p);
  assert.equal(await db.collection('band_fills').countDocuments(), 0);
});

test('a post due lands at the last recorded price: the band goes live, idle pays it, gas is charged, band_placed follows', async () => {
  await patchState(db, { 'bands.ladder': { id: 12, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW), landedAt: null, returnPending: false } });
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  await insertSwaps(db, [swap(100, 0), swap(102, 0)]);
  const out = await value();
  assert.equal(out.hasBook, true);
  const b = bandsOf(out.portfolio);
  assert.equal(b.quoteRaw, (20n * E18 - 6666600000000000000n).toString());
  assert.ok(b.marks['74']);
  assert.deepEqual(b.booked, [{ id: 5, status: 'landed', revert: null }]);
  assert.deepEqual(b.feeCursor, { blockNumber: 102, logIndex: 0 });
  const landed = await repo.getPost(db, 5);
  assert.deepEqual([landed.status, landed.gasWei], ['landed', (260000n * GWEI).toString()]);
  const live = await repo.getBand(db, 74);
  assert.equal(live.status, 'live');
  assert.equal(live.liveAt.getTime(), (T + 3) * 1000);
  assert.equal((await getState(db, config)).bands.ladder.landedAt.getTime(), (T + 3) * 1000);
  assert.deepEqual((await events('band_placed')).map((e) => [e.postId, e.purpose, e.bands.map((x) => x.id)]), [[5, 'place', [74]]]);
  assert.deepEqual(out.book.idle, { quoteRaw: 20n * E18 - 6666600000000000000n, tokenRaw: 0n });
});

test('a mint the price reached before landing reverts: the band fails, the ladder is restored, band_post_failed follows', async () => {
  const prev = { id: 11, mode: 'paper', centreTick: 104000, decidedAt: new Date(0), landedAt: new Date(0), returnPending: false };
  await patchState(db, { 'bands.ladder': { id: 12, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW), landedAt: null, returnPending: false } });
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post({ prevLadder: prev }));
  await insertSwaps(db, [swap(102, 0, { sqrtPriceX96: s(105700).toString() })]);
  const out = await value();
  assert.deepEqual(bandsOf(out.portfolio).booked, [{ id: 5, status: 'reverted', revert: 'MaximumAmountExceeded' }]);
  assert.equal(bandsOf(out.portfolio).quoteRaw, (20n * E18).toString());
  assert.equal((await repo.getBand(db, 74)).status, 'failed');
  assert.equal((await repo.getPost(db, 5)).revert, 'MaximumAmountExceeded');
  assert.equal((await getState(db, config)).bands.ladder.id, 11);
  assert.deepEqual(await events('band_post_failed'), [{ mode: 'paper', postId: 5, purpose: 'place', reason: 'reverted', revert: 'MaximumAmountExceeded', retrying: false }]);
});

test('a live band\'s conversion is one band fill at the read\'s price, and band_converted follows the first full conversion', async () => {
  await repo.insertBands(db, [{ ...BID, status: 'live', liveAt: new Date(NOW) }]);
  const minted = { ...row(), bands: { ...row().bands, marks: { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' } } } };
  const out = await value({ portfolio: minted, read: read({ tick: 105850, sqrtPriceX96: s(105850) }) });
  const fills = await db.collection('band_fills').find().toArray();
  assert.equal(fills.length, 1);
  assert.deepEqual([fills[0].bandId, fills[0].side, fills[0].quoteRaw, fills[0].source], [74, 'buy', '6666599999999999999', 'paper']);
  assert.equal(out.portfolio.today.bandFills, 1);
  assert.ok((await repo.getBand(db, 74)).convertedAt);
  assert.equal((await events('band_converted')).length, 1);
  await value({ portfolio: out.portfolio, read: read({ tick: 105850, sqrtPriceX96: s(105850) }) });
  assert.equal((await events('band_converted')).length, 1, 'only the first time');
});

test('LP fees accrue per recorded swap from LpActive on, never before, never from ours swaps (spec §A7.4)', async () => {
  await repo.insertBands(db, [{ ...BID, status: 'live', liveAt: new Date((T - 100) * 1000) }]);
  const mark = { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' } };
  const start = { ...row(), bands: { ...row().bands, marks: mark } };
  await insertSwaps(db, [
    swap(100, 0, { sqrtPriceX96: s(105500).toString() }),
    swap(101, 0, { sqrtPriceX96: s(105700).toString(), lpFeePips: 3000 }),
    swap(102, 0, { sqrtPriceX96: s(105500).toString(), side: 'buy', quoteRaw: (10n * E18).toString(), lpFeePips: 3000, ours: true }),
    swap(103, 0, { sqrtPriceX96: s(105700).toString(), lpFeePips: 0 }),
  ]);
  const out = await value({ portfolio: start, read: read({ tick: 105700, sqrtPriceX96: s(105700) }) });
  const expected = feeShare({ band: BID, swap: { side: 'sell', tokenRaw: (1000000n * E18).toString(), sqrtPriceX96: s(105700).toString(), liquidity: SEED.toString(), lpFeePips: 3000 }, prev: { sqrtPriceX96: s(105500).toString() }, seedLiquidity: SEED, poolInfo: pool });
  const b = bandsOf(out.portfolio);
  assert.equal(b.marks['74'].feesTokenRaw, expected.feeRaw.toString());
  assert.equal(b.marks['74'].feesQuoteRaw, '0', 'the ours buy earns nothing');
  assert.equal(b.displacedSeedTokenRaw, expected.displacedSeedRaw.toString());
  assert.deepEqual(b.feeCursor, { blockNumber: 103, logIndex: 0 });
  assert.equal(out.book.uncollected.tokenRaw, expected.feeRaw);
});

test('a post already booked before a crash is not booked twice: its documents are written again', async () => {
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  const first = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: row(), state: await getState(db, config), nowMs: NOW, ingestCursor: 105 });
  // the row was saved, then the process stopped before commit()
  const again = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: first.portfolio, state: await getState(db, config), nowMs: NOW, ingestCursor: 105 });
  assert.equal(bandsOf(again.portfolio).quoteRaw, bandsOf(first.portfolio).quoteRaw);
  assert.equal(bandsOf(again.portfolio).gasWei, bandsOf(first.portfolio).gasWei);
  await again.commit();
  assert.equal((await repo.getBand(db, 74)).status, 'live');
  assert.equal((await repo.getPost(db, 5)).status, 'landed');
});

test('a book that cannot be valued (spec §A8.6, Plan ruling 2): no valuation at first, the alert at 60 s, then principal counted and unreadable fees at 0', async () => {
  await repo.insertBands(db, [{ ...BID, status: 'unknown', liveAt: new Date(NOW) }]);
  const marked = { ...row(), bands: { ...row().bands, marks: { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: E18.toString(), feesTokenRaw: '0' } } } };
  const v = valuer();
  const first = await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW });
  assert.deepEqual([first.ok, first.why], [false, 'own band #74 unknown']);
  assert.equal((await getState(db, config)).bands.unvaluedSince.getTime(), NOW);
  assert.equal((await events('status')).length, 0, 'no alert before 60 s');
  await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW + 60_000 });
  assert.deepEqual((await events('status')).map((e) => e.reason), ['band_book_unvalued']);
  await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW + 120_000 });
  assert.equal((await events('status')).length, 1, 'the alert repeats only every 10 min');
  const late = await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW + 600_000 });
  assert.deepEqual([late.ok, late.degraded], [true, true]);
  assert.deepEqual(late.book.positions, { quoteRaw: 6666599999999999999n, tokenRaw: 0n }, 'principal from the band\'s liquidity and the price');
  assert.deepEqual(late.book.uncollected, { quoteRaw: 0n, tokenRaw: 0n }, 'its fees cannot be read: 0');
});

test('once the book values normally again, unvaluedSince clears', async () => {
  await patchState(db, { 'bands.unvaluedSince': new Date(NOW - 1000) });
  await repo.insertBands(db, [{ ...BID, status: 'live', liveAt: new Date(NOW) }]);
  const marked = { ...row(), bands: { ...row().bands, marks: { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' } } } };
  const out = await value({ portfolio: marked });
  assert.equal(out.degraded, false);
  assert.equal((await getState(db, config)).bands.unvaluedSince, null);
});

// Task 10 amendment: when to land.

test('a post due on a read without a positive bigint base fee waits, and the fee walk stops at its landing time: the next read lands it at the last swap at or before then (Plan ruling 8)', async () => {
  for (const baseFeePerGas of [undefined, null, 0n, -1n, 1, '1000000000']) {
    await clearDatabase(db);
    await getState(db, config);
    await repo.insertBands(db, [BID]);
    await repo.insertPost(db, post());
    // swap 103 is at the landing second (T + 3), so before the landing; swap 104 comes after it, at a
    // price inside the band
    await insertSwaps(db, [swap(100, 0), swap(102, 0), swap(103, 0), swap(104, 0, { sqrtPriceX96: s(105700).toString() })]);
    const held = await value({ read: read({ baseFeePerGas }) });
    const label = `base fee ${String(baseFeePerGas)}`;
    assert.equal(held.ok, true, label);
    assert.deepEqual(bandsOf(held.portfolio).booked, [], label);
    assert.equal(bandsOf(held.portfolio).gasWei, '0', label);
    assert.deepEqual(bandsOf(held.portfolio).feeCursor, { blockNumber: 103, logIndex: 0 }, `${label}: swap 104 waits for the landing`);
    assert.equal((await repo.getPost(db, 5)).status, 'pending', label);
    assert.equal((await repo.getBand(db, 74)).status, 'pending_mint', label);
    const landed = await value({ portfolio: held.portfolio, read: read({ blockNumber: 106, blockTime: T + 6 }), ingestCursor: 106 });
    assert.deepEqual(bandsOf(landed.portfolio).booked, [{ id: 5, status: 'landed', revert: null }], `${label}: at swap 103's price, not swap 104's (which would revert it)`);
    assert.deepEqual(bandsOf(landed.portfolio).feeCursor, { blockNumber: 104, logIndex: 0 }, label);
    assert.equal((await repo.getPost(db, 5)).gasWei, (260000n * GWEI).toString(), `${label}: gas at the landing read's base fee`);
    assert.equal((await repo.getBand(db, 74)).liveAt.getTime(), (T + 3) * 1000, label);
  }
});

test('a post due waits until step 4 has recorded every swap up to its landing time (amendment)', async () => {
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  await insertSwaps(db, [swap(100, 0), swap(102, 0)]);
  for (const ingestCursor of [undefined, null, 102, 104, 104.5]) {
    const out = await value({ ingestCursor });
    assert.deepEqual(bandsOf(out.portfolio).booked, [], `step 4 at ${ingestCursor}: the swaps up to T + 3 may not all be recorded`);
    assert.equal((await repo.getPost(db, 5)).status, 'pending');
  }
  // Step 4 is still short of the read's block, but a recorded swap after the landing time shows it
  // has passed it (swaps are recorded in block order).
  await insertSwaps(db, [swap(104, 0, { sqrtPriceX96: s(105700).toString() })]);
  const out = await value({ ingestCursor: 104 });
  assert.deepEqual(bandsOf(out.portfolio).booked, [{ id: 5, status: 'landed', revert: null }], 'at swap 102\'s price');
  assert.equal((await repo.getPost(db, 5)).status, 'landed');
});

test('a swap in the landing second comes before the landing: its price is the landing price', async () => {
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  await insertSwaps(db, [swap(100, 0), swap(102, 0), swap(103, 0, { sqrtPriceX96: s(105700).toString() })]);
  const out = await value();
  assert.deepEqual(bandsOf(out.portfolio).booked, [{ id: 5, status: 'reverted', revert: 'MaximumAmountExceeded' }], 'swap 103 (T + 3) entered the band first');
});

test('a band earns only from the swaps after it went live, and a band with no liveAt earns nothing', async () => {
  await repo.insertBands(db, [{ ...BID, status: 'live', liveAt: new Date((T + 3) * 1000) }, { ...BID, id: 77, status: 'live', liveAt: null }]);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' };
  const start = { ...row(), bands: { ...row().bands, marks: { 74: mark, 77: mark } } };
  const back = swap(102, 0, { side: 'buy', quoteRaw: (10n * E18).toString(), lpFeePips: 3000 });
  const after = swap(104, 0, { sqrtPriceX96: s(105700).toString(), lpFeePips: 3000 });
  await insertSwaps(db, [swap(100, 0), swap(101, 0, { sqrtPriceX96: s(105700).toString(), lpFeePips: 3000 }), back, after]);
  const out = await value({ portfolio: start, read: read({ tick: 105700, sqrtPriceX96: s(105700) }) });
  const expected = feeShare({ band: BID, swap: after, prev: back, seedLiquidity: SEED, poolInfo: pool });
  const b = bandsOf(out.portfolio);
  assert.deepEqual([b.marks['74'].feesQuoteRaw, b.marks['74'].feesTokenRaw], ['0', expected.feeRaw.toString()], 'swaps 101 and 102 came before T + 3');
  assert.deepEqual([b.marks['77'].feesQuoteRaw, b.marks['77'].feesTokenRaw], ['0', '0']);
});

test('a post booked before a crash has its documents written on the next read even when that read could not land a post: the book counts the minted band', async () => {
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  await insertSwaps(db, [swap(100, 0), swap(102, 0)]);
  const first = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: row(), state: await getState(db, config), nowMs: NOW, ingestCursor: 105 });
  // the row was saved, then a crash before commit(); the next read has no base fee and step 4 is behind
  const again = await valuer().valueBook({ mode: 'paper', read: read({ baseFeePerGas: null }), portfolio: first.portfolio, state: await getState(db, config), nowMs: NOW, ingestCursor: 101 });
  assert.ok(first.book.positions.quoteRaw > 0n);
  assert.deepEqual(again.book, first.book, 'the minted band\'s principal is in the book, not lost between idle and a pending band');
  await again.commit();
  assert.equal((await repo.getBand(db, 74)).status, 'live');
  assert.equal((await repo.getPost(db, 5)).status, 'landed');
});

test('a commit cut short leaves the post pending, so the next read writes every document again', async () => {
  await patchState(db, { 'bands.ladder': { id: 12, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW), landedAt: null, returnPending: false } });
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  await insertSwaps(db, [swap(100, 0), swap(102, 0)]);
  const cut = valuer({ db: breaking('events', 'insertOne', 'events down') });
  const first = await cut.valueBook({ mode: 'paper', read: read(), portfolio: row(), state: await getState(db, config), nowMs: NOW, ingestCursor: 105 });
  await savePortfolio(db, 'paper', first.portfolio);
  await assert.rejects(first.commit(), /events down/);
  assert.equal((await repo.getBand(db, 74)).status, 'live', 'the band was written');
  assert.equal((await repo.getPost(db, 5)).status, 'pending', 'the post is written last');
  const again = await value({ portfolio: first.portfolio });
  assert.deepEqual(again.book, first.book);
  assert.equal((await repo.getPost(db, 5)).status, 'landed');
  assert.deepEqual((await events('band_placed')).map((e) => e.postId), [5]);
});

// Task 10 amendment: `returned` at a landed burn.

const OLD = { ...BID, id: 70, ladderId: 11, tickLower: 105200, tickUpper: 105400, liquidity: '100000000000000000000000', status: 'pending_burn', liveAt: new Date((T - 100) * 1000), burnPostId: 6, returned: false };
const NEW = { ...BID, id: 75, ladderId: 13 };
async function recentreWorld() {
  await patchState(db, { 'bands.ladder': { id: 13, mode: 'paper', centreTick: 105300, decidedAt: new Date(NOW), landedAt: null, returnPending: false } });
  await repo.insertBands(db, [OLD, NEW]);
  await repo.insertPost(db, post({ id: 6, purpose: 'recentre', ladderId: 13, bandsIn: [75], bandsOut: [70], reason: 'converted', centreTick: 105300 }));
  // A sale through OLD's range before the landing: its fee is in OLD's mark when the burn lands.
  const through = swap(102, 0, { sqrtPriceX96: s(105300).toString(), lpFeePips: 3000 });
  await insertSwaps(db, [swap(100, 0), through]);
  const old = holdings(OLD, s(105004), pool);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: old.quoteRaw.toString(), tokenRaw: old.tokenRaw.toString(), feesQuoteRaw: '5000', feesTokenRaw: '7000' };
  const fee = feeShare({ band: OLD, swap: through, prev: swap(100, 0), seedLiquidity: SEED, poolInfo: pool });
  assert.equal(fee.currency, 'token');
  const at = holdings(OLD, s(105300), pool);
  assert.ok(at.quoteRaw > 0n && at.tokenRaw > 0n, 'the landing price is inside OLD');
  return {
    start: { ...row(), bands: { ...row().bands, marks: { 70: mark } } },
    returned: { quoteRaw: at.quoteRaw.toString(), tokenRaw: at.tokenRaw.toString(), feesQuoteRaw: '5000', feesTokenRaw: (7000n + fee.feeRaw).toString() },
    read: read({ tick: 105300, sqrtPriceX96: s(105300) }),
  };
}

test('a landed burn fills the band\'s returned: principal at the landing price, fees from its mark just before the landing (amendment)', async () => {
  const w = await recentreWorld();
  const out = await value({ portfolio: w.start, read: w.read });
  assert.deepEqual(bandsOf(out.portfolio).booked.map((x) => [x.id, x.status]), [[6, 'landed']]);
  const old = await repo.getBand(db, 70);
  assert.equal(old.status, 'removed');
  assert.equal(old.removedAt.getTime(), (T + 3) * 1000);
  assert.equal(old.reason, 'converted');
  assert.deepEqual(old.returned, w.returned);
  const b = bandsOf(out.portfolio);
  assert.equal(b.quoteRaw, (20n * E18 + BigInt(w.returned.quoteRaw) + 5000n - BigInt(NEW.amountRaw)).toString(), 'what returned went to idle, less the new mint');
  assert.equal(b.tokenRaw, (BigInt(w.returned.tokenRaw) + BigInt(w.returned.feesTokenRaw)).toString());
  assert.equal(b.marks['70'], undefined);
  assert.equal((await repo.getBand(db, 75)).status, 'live');
  assert.equal((await repo.getPost(db, 6)).gasWei, (350000n * GWEI).toString(), '130k + 130k per mint + 90k per burn');
  assert.deepEqual(await events('band_removed'), [{ mode: 'paper', postId: 6, reason: 'converted', bands: [{ id: 70, side: 'bid', index: 0, tickLower: 105200, tickUpper: 105400, status: 'removed' }] }]);
  assert.deepEqual((await events('band_placed')).map((e) => [e.postId, e.purpose]), [[6, 'recentre']]);
  assert.equal((await getState(db, config)).bands.ladder.returnPending, true);
  const fills = await db.collection('band_fills').find({ bandId: 70 }).toArray();
  assert.deepEqual(fills.map((f) => [f.side, f.sqrtAfter]), [['buy', s(105300).toString()]], 'the burn\'s conversion up to the landing price');
});

test('a landed burn booked before a crash gets the same returned when its documents are written again', async () => {
  const w = await recentreWorld();
  const first = await valuer().valueBook({ mode: 'paper', read: w.read, portfolio: w.start, state: await getState(db, config), nowMs: NOW, ingestCursor: 105 });
  // saved, then a crash before commit(); the next read is a later one, at another price
  await savePortfolio(db, 'paper', first.portfolio);
  await insertSwaps(db, [swap(106, 0, { sqrtPriceX96: s(105100).toString() })]);
  await value({ portfolio: first.portfolio, read: read({ blockNumber: 107, blockTime: T + 7, tick: 105100, sqrtPriceX96: s(105100) }), ingestCursor: 107 });
  const old = await repo.getBand(db, 70);
  assert.equal(old.status, 'removed');
  assert.deepEqual(old.returned, w.returned);
});

test('a burn with no mark on the row (a corrupted row) returns nothing to idle, and its returned says so', async () => {
  const w = await recentreWorld();
  const out = await value({ portfolio: row(), read: w.read });
  assert.deepEqual(bandsOf(out.portfolio).booked.map((x) => [x.id, x.status]), [[6, 'landed']]);
  assert.equal(bandsOf(out.portfolio).quoteRaw, (20n * E18 - BigInt(NEW.amountRaw)).toString());
  const old = await repo.getBand(db, 70);
  assert.equal(old.status, 'removed');
  assert.deepEqual(old.returned, { quoteRaw: '0', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' });
});

// Task 10 amendment: band gas never reaches the trading measure.

test('a landing\'s gas leaves the trading part\'s day and peak percentages unchanged once rollTrading scales it out (spec §A8.5)', async () => {
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  await insertSwaps(db, [swap(100, 0), swap(102, 0)]);
  const trading = { day: '2026-12-03', dayStartCapitalQuote: 110, peakCapitalQuote: 125 };
  const start = { ...row(), trading };
  const measureOf = (p, book) => valuation(p, { liquidationQuoteRaw: 0n, poolInfo: pool, book, tradingLiquidationQuoteRaw: 0n }).tradingMeasureQuote;
  const pct = (p, m) => [m / tradingOf(p).dayStartCapitalQuote - 1, m / tradingOf(p).peakCapitalQuote - 1];
  const before = pct(start, measureOf(start, { quoteRaw: 0n, tokenRaw: 0n }));
  const out = await value({ portfolio: start });
  assert.deepEqual(bandsOf(out.portfolio).booked, [{ id: 5, status: 'landed', revert: null }]);
  assert.equal(out.portfolio.quoteRaw, (100n * E18 - 260000n * GWEI).toString(), 'the gas came from the trading quote');
  assert.equal(bandsOf(out.portfolio).tradingGasPendingQuote, 0.00026);
  const m = measureOf(out.portfolio, out.book);
  const unscaled = pct(out.portfolio, m);
  assert.ok(before[0] - unscaled[0] > 1e-7, 'unscaled, the gas would read as a trading loss');
  const rolled = rollTrading(out.portfolio, { day: trading.day, measureQuote: m, hasBook: true });
  const after = pct(rolled, m);
  assert.ok(Math.abs(after[0] - before[0]) < 1e-12 && Math.abs(after[1] - before[1]) < 1e-12, `${after} vs ${before}`);
  assert.equal(bandsOf(rolled).tradingGasPendingQuote, 0);
});

test('a revert\'s gas is charged the same way: off the trading quote, pending for rollTrading', async () => {
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  await insertSwaps(db, [swap(102, 0, { sqrtPriceX96: s(105700).toString() })]);
  const out = await value();
  assert.deepEqual(bandsOf(out.portfolio).booked, [{ id: 5, status: 'reverted', revert: 'MaximumAmountExceeded' }]);
  assert.equal(out.portfolio.quoteRaw, (100n * E18 - 260000n * GWEI).toString());
  assert.equal(bandsOf(out.portfolio).tradingGasPendingQuote, 0.00026);
  assert.equal((await repo.getPost(db, 5)).gasWei, (260000n * GWEI).toString());
});

// Plan ruling 2: a bands collection that cannot be read.

test('a bands collection unreadable for 600 s: the positions count 0, and no swap is walked past while their fees cannot be booked', async () => {
  await patchState(db, { 'bands.unvaluedSince': new Date(NOW - 600_000) });
  await insertSwaps(db, [swap(100, 0), swap(102, 0, { sqrtPriceX96: s(105700).toString(), lpFeePips: 3000 })]);
  const marked = { ...row(), bands: { ...row().bands, marks: { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' } } } };
  const v = valuer({ db: breaking('bands') });
  const early = await valuer({ db: breaking('bands') }).valueBook({ mode: 'paper', read: read(), portfolio: marked, state: { ...(await getState(db, config)), bands: { unvaluedSince: new Date(NOW - 1000) } }, nowMs: NOW, ingestCursor: 105 });
  assert.deepEqual([early.ok, early.why], [false, 'own bands could not be read: database down']);
  const out = await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW, ingestCursor: 105 });
  assert.deepEqual([out.ok, out.degraded], [true, true]);
  assert.deepEqual(out.book.positions, { quoteRaw: 0n, tokenRaw: 0n });
  assert.deepEqual(out.book.idle, { quoteRaw: 20n * E18, tokenRaw: 0n });
  assert.deepEqual(bandsOf(out.portfolio).feeCursor, { blockNumber: 100, logIndex: 0 });
  assert.equal(bandsOf(out.portfolio).marks['74'].feesTokenRaw, '0');
});
