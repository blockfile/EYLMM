'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBandRuntime, createLiveStub } = require('./runtime');
const { insertBands } = require('../db/bands');
const { bandCross } = require('./selfCross');
const { sqrtAtTick } = require('../market/v4math');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { STATE_TABLE } = require('../engine/states');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const config = liveConfig({ BANDS_MAX_PCT: '40' });
const make = (o = {}) => createBandRuntime({ config, db, readRpc: null, now: () => 0, log: quietLog(), ...o });
const band = (id, o = {}) => ({ id, mode: 'paper', status: 'live', tickLower: 104400, tickUpper: 104600, liquidity: '1', ...o });

test('the live stub answers as spec §A1.3 says, and Part A never sends', async () => {
  const live = createLiveStub();
  assert.equal(live.allowed, false);
  assert.deepEqual(await live.init({}), { ok: true });
  assert.deepEqual(await live.settle({ nowMs: 0 }), { moved: false });
  assert.equal(await live.valueBook({ read: {} }), null);
  await assert.rejects(live.submit({}), /live bands are not built/);
  assert.equal(await live.housekeeping(), undefined);
  assert.equal(live.removalPossible(), false);
});

test('the guard is unknown until init has loaded the band state, then reads the collections on every call', async () => {
  const rt = make();
  assert.deepEqual(await rt.guardFor('paper'), { known: false, why: 'the band runtime has not loaded its state yet', bands: [] });
  await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
  assert.deepEqual(await rt.guardFor('paper'), { known: true, why: null, bands: [] });
  await insertBands(db, [band(1, { status: 'pending_mint' }), band(2, { status: 'pending_burn' }), band(3, { status: 'removed' }), band(4, { mode: 'live' })]);
  const g = await rt.guardFor('paper');
  assert.deepEqual(g.bands.map((b) => [b.id, b.mode, b.status]), [[1, 'paper', 'pending_mint'], [2, 'paper', 'pending_burn'], [4, 'live', 'live']], 'the row\'s counted bands and every live-mode band (§A5.2)');
});

test('an unknown counted band or an unreadable collection makes the guard unknown (fail closed)', async () => {
  const rt = make();
  await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
  await insertBands(db, [band(9, { status: 'unknown' })]);
  const g = await rt.guardFor('paper');
  assert.equal(g.known, false);
  assert.equal(g.why, 'own band #9 is unknown');
  const broken = new Proxy(db, { get(t, prop) {
    if (prop === 'collection') return (name) => { if (name === 'bands') throw new Error('database down'); return t.collection(name); };
    const v = Reflect.get(t, prop, t);
    return typeof v === 'function' ? v.bind(t) : v;
  } });
  const rt2 = createBandRuntime({ config, db: broken, readRpc: null, now: () => 0, log: quietLog() });
  await assert.rejects(rt2.init(poolInfoFixture(), { v1Table: STATE_TABLE }), /database down/);
  assert.equal((await rt2.guardFor('paper')).known, false, 'a failed load leaves the guard unknown');
});

test('settle and housekeeping are Part B\'s and move nothing in Part A; own active liquidity is 0 without live bands', async () => {
  const rt = make();
  await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
  assert.deepEqual(await rt.settle({ nowMs: 0 }), { moved: false });
  assert.equal(await rt.housekeeping(), undefined);
  await insertBands(db, [band(1, { tickLower: 104800, tickUpper: 105200, liquidity: '7' })]);
  assert.equal(await rt.ownActiveLiquidity({ tick: 105004 }), 0n, 'paper bands are not in the pool');
});

test('the guard\'s band list is what bandCross checks: a pending band with whole ticks is placed, and one around the price refuses the swap (spec §A5.2)', async () => {
  const rt = make();
  const poolInfo = poolInfoFixture();
  await rt.init(poolInfo, { v1Table: STATE_TABLE });
  const read = { tick: 105004, sqrtPriceX96: sqrtAtTick(105004), seedLiquidity: 205600513195795932137885n, lpFee: 0 };
  const proposal = { action: 'buy', amountInRaw: '1000', feePips: 0 };
  await insertBands(db, [band(1, { status: 'pending_mint', tickLower: 105600, tickUpper: 105800 }), band(2, { status: 'pending_burn', tickLower: 104000, tickUpper: 104200 })]);
  const guard = await rt.guardFor('paper');
  assert.ok(Array.isArray(guard.bands));
  assert.deepEqual(guard.bands, [
    { id: 1, mode: 'paper', status: 'pending_mint', tickLower: 105600, tickUpper: 105800 },
    { id: 2, mode: 'paper', status: 'pending_burn', tickLower: 104000, tickUpper: 104200 },
  ]);
  const clear = bandCross({ proposal, read, poolInfo, guard, settings: config.bands });
  assert.deepEqual([clear.known, clear.count, clear.inside, clear.reaches], [true, 2, false, false]);
  await insertBands(db, [band(3, { status: 'pending_mint', tickLower: 104800, tickUpper: 105200 })]);
  const inside = bandCross({ proposal, read, poolInfo, guard: await rt.guardFor('paper'), settings: config.bands });
  assert.deepEqual([inside.known, inside.inside, inside.bandId], [true, true, 3], 'read fresh: the band decided since the last call is there');
});

test('a guard for a swap mode other than paper or live is unknown: it would count no band of any row (review Important 1)', async () => {
  const rt = make();
  await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
  await insertBands(db, [band(1, { tickLower: 104800, tickUpper: 105200 })]);
  for (const m of [undefined, null, '', 'shadow', 'off', 'PAPER']) {
    assert.deepEqual(await rt.guardFor(m), { known: false, why: `unknown swap mode ${String(m)}`, bands: [] }, String(m));
  }
  assert.deepEqual((await rt.guardFor('paper')).bands.map((b) => b.id), [1]);
  assert.deepEqual(await rt.guardFor('live'), { known: true, why: null, bands: [] }, 'a live swap counts live-mode bands only');
});

test('init takes its options as optional (review Minor 8)', async () => {
  const rt = make();
  await rt.init(poolInfoFixture());
  assert.equal(rt.loaded(), true);
  assert.equal(rt.v1Table(), null);
});
