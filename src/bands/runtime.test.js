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

{
  const { sqrtAtTick } = require('../market/v4math');
  const { insertTrade } = require('../db/trades');
  const { insertSwaps } = require('../db/swaps');
  const { getState } = require('../db/state');
  const D = 1_800_000_000;
  const bid = { id: 74, mode: 'paper', status: 'live', side: 'bid', tickLower: 105600, tickUpper: 105800, liquidity: '1', liveAt: new Date((D - 10) * 1000), removedAt: null };

  test('a paper fill whose stored path crossed a live band raises band_self_cross, removes and holds every band (spec §A5.8)', async () => {
    const rt = make();
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const crossing = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, txHash: null, startSqrtPriceX96: sqrtAtTick(105500).toString(), endSqrtPriceX96: sqrtAtTick(105700).toString() });
    const touching = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, startSqrtPriceX96: sqrtAtTick(105500).toString(), endSqrtPriceX96: sqrtAtTick(105600).toString() });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: touching, nowMs: D * 1000 }), { crossed: [] });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: crossing, nowMs: D * 1000 }), { crossed: [74] });
    const st = await getState(db, config);
    assert.deepEqual([st.bands.hold.reason, st.bands.hold.by, st.bands.removeDue.reason], ['self_cross', 'agent', 'self_cross']);
    assert.deepEqual((await db.collection('trades').findOne({ id: crossing.id })).selfCross.bandIds, [74]);
    const [ev] = (await db.collection('events').find({ type: 'band_self_cross' }).toArray()).map((e) => e.data);
    assert.deepEqual(ev, { mode: 'paper', tradeId: crossing.id, txHash: null, startTick: 105500, endTick: 105700, bandIds: [74] });
  });

  test('a fill is checked against the bands live at its time: one removed since counts, one live since or removed at it does not (Plan ruling 17)', async () => {
    const rt = make();
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [
      { ...bid, id: 80, status: 'removed', removedAt: new Date((D + 5) * 1000) },
      { ...bid, id: 81, liveAt: new Date((D + 1) * 1000) },
      { ...bid, id: 82, status: 'removed', removedAt: new Date(D * 1000) },
    ]);
    const trade = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, txHash: null, startSqrtPriceX96: sqrtAtTick(105500).toString(), endSqrtPriceX96: sqrtAtTick(105700).toString() });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade, nowMs: D * 1000 }), { crossed: [80] });
  });

  test('a self-cross sets the hold and the removal before it marks the trade: a failed mark loses neither (fix round 1, Important 1, S2)', async () => {
    // The trades collection refuses writes; the state does not.
    const flaky = new Proxy(db, { get(t, prop) {
      if (prop === 'collection') {
        return (n) => {
          const c = t.collection(n);
          if (n !== 'trades') return c;
          return new Proxy(c, { get(ct, p) {
            if (p === 'updateOne') return async () => { throw new Error('transient write error'); };
            const v = Reflect.get(ct, p, ct);
            return typeof v === 'function' ? v.bind(ct) : v;
          } });
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === 'function' ? v.bind(t) : v;
    } });
    const rt = make({ db: flaky });
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const trade = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, txHash: null, startSqrtPriceX96: sqrtAtTick(105500).toString(), endSqrtPriceX96: sqrtAtTick(105700).toString() });
    await assert.rejects(rt.detectFill({ mode: 'paper', trade, nowMs: D * 1000 }), /transient write error/);
    const st = await getState(db, config);
    assert.deepEqual([st.bands.hold && st.bands.hold.reason, st.bands.removeDue && st.bands.removeDue.reason], ['self_cross', 'self_cross']);
  });

  test('a paper fill with no stored path is answered unchecked, with a warning naming the trade and its pathError (fix round 1, Minor 2, S5)', async () => {
    const log = quietLog();
    const rt = make({ log });
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const t = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, txHash: null, startSqrtPriceX96: null, endSqrtPriceX96: null, pathError: 'read: x' });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: t, nowMs: D * 1000 }), { crossed: [], unchecked: true });
    const warned = log.lines.filter((l) => l.level === 'warn');
    assert.equal(warned.length, 1);
    assert.match(warned[0].message, new RegExp(`#${t.id}\\b.*read: x`));
    const startOnly = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, txHash: null, startSqrtPriceX96: sqrtAtTick(105500).toString(), endSqrtPriceX96: null });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: startOnly, nowMs: D * 1000 }), { crossed: [], unchecked: true });
    const reverted = await insertTrade(db, { mode: 'paper', status: 'reverted', side: 'sell', blockTime: D, txHash: null });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: reverted, nowMs: D * 1000 }), { crossed: [] }, 'a reverted trade moved no price');
    assert.equal((await getState(db, config)).bands.hold, null);
  });

  test('an OURS_ADDRESS swap that crossed a paper band is reported only: no hold, no removal (re-review N8)', async () => {
    const rt = make();
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const sw = (logIndex, tick, o = {}) => ({ txHash: `0x${String(logIndex).padStart(64, '0')}`, logIndex, blockNumber: 50, blockTime: D, side: 'sell', quote: 1, sqrtPriceX96: sqrtAtTick(tick).toString(), ours: false, ...o });
    await insertSwaps(db, [sw(0, 105500), sw(1, 105700, { ours: true })]);
    const out = await rt.detectSwaps({ swaps: [sw(1, 105700, { ours: true })], tradingKey: false, nowMs: D * 1000 });
    assert.deepEqual(out.map((x) => [x.bandIds, x.acted]), [[[74], false]]);
    const st = await getState(db, config);
    assert.equal(st.bands.hold, null);
    assert.equal(st.bands.removeDue, null);
  });

  test('with a trading key, an own swap that crossed a live-mode band is acted on; a swap not ours, or with no swap before it, is not checked (spec §A5.8)', async () => {
    const rt = make();
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid, { ...bid, id: 75, mode: 'live' }]);
    const sw = (blockNumber, logIndex, tick, o = {}) => ({ txHash: `0x${String(blockNumber * 10 + logIndex).padStart(64, '0')}`, logIndex, blockNumber, blockTime: D, side: 'sell', quote: 1, sqrtPriceX96: sqrtAtTick(tick).toString(), ours: true, ...o });
    const first = sw(40, 0, 105700);
    const theirs = sw(50, 0, 105500, { ours: false });
    const ours = sw(50, 1, 105700);
    await insertSwaps(db, [first, theirs, ours]);
    const out = await rt.detectSwaps({ swaps: [first, theirs, ours], tradingKey: true, nowMs: D * 1000 });
    assert.deepEqual(out, [{ txHash: ours.txHash, logIndex: 1, bandIds: [75], acted: true }], 'checked against live-mode bands only');
    const st = await getState(db, config);
    assert.deepEqual([st.bands.hold.reason, st.bands.removeDue.reason], ['self_cross', 'self_cross']);
    const [ev] = (await db.collection('events').find({ type: 'band_self_cross' }).toArray()).map((e) => e.data);
    assert.deepEqual(ev, { mode: 'live', tradeId: null, txHash: ours.txHash, startTick: 105500, endTick: 105700, bandIds: [75] });
  });
}

// Task 14 fix round 1 (Minor 1): a self-cross writes its removal through removalPatch, so it never
// replaces a removal bands_on cannot lift (a later bands_on would drop it with the self-cross's).
{
  const { sqrtAtTick: at } = require('../market/v4math');
  const { insertTrade } = require('../db/trades');
  const { getState, patchState } = require('../db/state');
  const D = 1_800_000_000;
  const bid = { id: 74, mode: 'paper', status: 'live', side: 'bid', tickLower: 105600, tickUpper: 105800, liquidity: '1', liveAt: new Date((D - 10) * 1000), removedAt: null };
  const crossing = () => insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, txHash: null, startSqrtPriceX96: at(105500).toString(), endSqrtPriceX96: at(105700).toString() });

  test('a self-cross holds the bands but keeps a removal due that bands_on cannot lift; it replaces one bands_on lifts', async () => {
    const rt = make();
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const pauseDue = { reason: 'operator_pause', at: new Date(D * 1000 - 5000), alertedAt: null, returnCapital: false };
    await patchState(db, { 'bands.removeDue': pauseDue });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: await crossing(), nowMs: D * 1000 }), { crossed: [74] });
    let st = await getState(db, config);
    assert.deepEqual([st.bands.hold.reason, st.bands.removeDue], ['self_cross', pauseDue]);

    await patchState(db, { 'bands.removeDue': { reason: 'bands_off', at: new Date(D * 1000 - 5000), alertedAt: null, returnCapital: true } });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: await crossing(), nowMs: D * 1000 }), { crossed: [74] });
    st = await getState(db, config);
    assert.deepEqual(st.bands.removeDue, { reason: 'self_cross', at: new Date(D * 1000), alertedAt: null, returnCapital: false });
  });
}

// Task 13 fix round 2: the step 2 check of stored fills (detectUnchecked).
{
  const { sqrtAtTick: at } = require('../market/v4math');
  const { insertTrade } = require('../db/trades');
  const { getState, patchState } = require('../db/state');
  const { dbOverriding } = require('../../test/helpers/dbProxy');
  const D = 1_800_000_000;
  const bid = { id: 74, mode: 'paper', status: 'live', side: 'bid', tickLower: 105600, tickUpper: 105800, liquidity: '1', liveAt: new Date((D - 10) * 1000), removedAt: null };
  const fill = (o = {}) => insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, txHash: null, crossChecked: false, startSqrtPriceX96: at(105500).toString(), endSqrtPriceX96: at(105700).toString(), ...o });

  // Minor 1: a cross whose own writes all landed is never raised again. Here the write that marks the
  // fill checked fails once, after the cross was raised (hold, removal, the trade's mark, the event);
  // a bands_on then lifts the hold. The next check finds the fill marked and only marks it checked.
  test('a fill whose cross was raised but not marked checked is only marked checked on the next check: one event, and the hold is not set again', async () => {
    let armed = true;
    const flaky = dbOverriding(db, 'trades', 'updateOne', (call, args) => {
      const set = args[1] && args[1].$set;
      if (armed && set && set.crossChecked === true && !set.selfCross) {
        armed = false;
        return Promise.reject(new Error('injected: the check mark failed'));
      }
      return call(...args);
    });
    const rt = make({ db: flaky });
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const trade = await fill();
    await assert.rejects(rt.detectFill({ mode: 'paper', trade, nowMs: D * 1000 }), /injected: the check mark failed/);
    let stored = await db.collection('trades').findOne({ id: trade.id });
    assert.deepEqual([stored.selfCross.bandIds, stored.crossChecked], [[74], false]);
    const first = (await getState(db, config)).bands;
    assert.equal(first.hold.reason, 'self_cross');
    await patchState(db, { 'bands.hold': null }); // bands_on, in that window

    const out = await rt.detectUnchecked({ mode: 'paper', nowMs: D * 1000 + 5000 });
    assert.equal(await db.collection('events').countDocuments({ type: 'band_self_cross' }), 1, 'raised once');
    stored = await db.collection('trades').findOne({ id: trade.id });
    assert.equal(stored.crossChecked, true);
    assert.deepEqual(stored.selfCross.at, first.removeDue.at, 'the trade\'s mark is the first one');
    const after = (await getState(db, config)).bands;
    assert.deepEqual([after.hold, after.removeDue.at], [null, first.removeDue.at], 'the bands_on stands, and the removal is not written again');
    assert.deepEqual(out, { checked: 1, failed: 0 });
  });

  // Minor 2: one fill whose check always fails holds up no other, and is warned about at most every
  // 5 min while it keeps failing.
  test('a stored fill whose check always fails holds up no other, and is warned about at most every 5 minutes', async () => {
    const log = quietLog();
    const rt = make({ log });
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const broken = await fill({ startSqrtPriceX96: 'not a price' });
    const crossing = await fill();
    const clear = await fill({ startSqrtPriceX96: at(105300).toString(), endSqrtPriceX96: at(105500).toString() });
    const warned = () => log.lines.filter((l) => l.level === 'warn' && l.message.startsWith(`checking trade #${broken.id} for a self-cross failed: `));

    assert.deepEqual(await rt.detectUnchecked({ mode: 'paper', nowMs: D * 1000 }), { checked: 2, failed: 1 });
    const crossed = await db.collection('trades').findOne({ id: crossing.id });
    assert.deepEqual([crossed.crossChecked, crossed.selfCross.bandIds], [true, [74]], 'the fill after the broken one was checked');
    assert.equal((await db.collection('trades').findOne({ id: clear.id })).crossChecked, true);
    assert.equal((await db.collection('trades').findOne({ id: broken.id })).crossChecked, false, 'left for the next check');
    assert.equal(warned().length, 1);

    assert.deepEqual(await rt.detectUnchecked({ mode: 'paper', nowMs: D * 1000 + 60_000 }), { checked: 0, failed: 1 });
    assert.deepEqual(await rt.detectUnchecked({ mode: 'paper', nowMs: D * 1000 + 299_999 }), { checked: 0, failed: 1 });
    assert.equal(warned().length, 1, 'not again within 5 min');
    await rt.detectUnchecked({ mode: 'paper', nowMs: D * 1000 + 300_000 });
    assert.equal(warned().length, 2, 'again after 5 min');
    assert.equal(await db.collection('events').countDocuments({ type: 'band_self_cross' }), 1);
  });

  // Final review (T13): the trade's mark landed, then the band_self_cross event failed. The event is
  // not sent again, so the next check logs an error naming the trade and its bands for the operator.
  test('a fill marked a self-cross whose event was lost is logged as an error, naming the trade and its bands, when it is next checked (final review, T13)', async () => {
    let armed = true;
    const flaky = dbOverriding(db, 'events', 'insertOne', (call, args) => {
      if (armed && args[0] && args[0].type === 'band_self_cross') {
        armed = false;
        return Promise.reject(new Error('injected: the event write failed'));
      }
      return call(...args);
    });
    const log = quietLog();
    const rt = make({ db: flaky, log });
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const trade = await fill();
    await assert.rejects(rt.detectFill({ mode: 'paper', trade, nowMs: D * 1000 }), /injected: the event write failed/);
    assert.deepEqual((await db.collection('trades').findOne({ id: trade.id })).selfCross.bandIds, [74], 'the mark landed');
    assert.equal(log.lines.filter((l) => l.level === 'error').length, 0, 'selfCross\'s own error log comes after the event');

    assert.deepEqual(await rt.detectUnchecked({ mode: 'paper', nowMs: D * 1000 + 5000 }), { checked: 1, failed: 0 });
    const errors = log.lines.filter((l) => l.level === 'error');
    assert.equal(errors.length, 1, JSON.stringify(log.lines));
    assert.match(errors[0].message, new RegExp(`trade #${trade.id}\\b.*#74`));
    assert.equal((await db.collection('trades').findOne({ id: trade.id })).crossChecked, true);
    assert.equal(await db.collection('events').countDocuments({ type: 'band_self_cross' }), 0, 'the event is not sent again');
  });
}
