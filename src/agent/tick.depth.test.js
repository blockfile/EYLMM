'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ROUTER } = require('../montra/abi');
const { toNum } = require('../market/price');
const { getState, patchState } = require('../db/state');
const { baselineParams, withParam, diffParams } = require('../strategy/params');
const { ensureBaseline, insertCandidate, setVersionStatus } = require('../strategy/versions');
const { createAgent } = require('./tick');
const { statusView } = require('../api/serialize');
const { W, liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { NOT_SEEDED, trading, OWNER, traderA, agentFor, dipAndTick, lock, setupDb } = require('../../test/helpers/agentHarness');

let db;
setupDb((d) => { db = d; });

// Depth sizing (depth sizing spec 5.2, 5.3, 9). The fake pool's price impact is linear: a trade of q
// quote moves it q / depthQuote, so a pool of depthQuote 1000 takes 7 quote at 70 bps. The paper
// capital is 1000 at MAX_TRADE_PCT 5: today's probe and largest trade are 50, 500 bps on that pool,
// past THIN_IMPACT_BPS and MAX_IMPACT_BPS (both 100). One probe per tick here (DEPTH_EVERY_TICKS 1),
// but dipAndTick sets its dip with no swap behind it: the dip tick's read fails the swaps check, so
// it takes no probe and reads the one before (rehearsal E, 2026-12-08).
const ON = { SIZE_TO_DEPTH: 'true', DEPTH_EVERY_TICKS: '1' };
const OFF = { DEPTH_EVERY_TICKS: '1' };
const SMALL = { depthQuote: 1000 };

// The 1x amount of every depth probe (the third of its six quotes, the 1x buy), in quote units.
const isProbe = (reqs) => reqs.length === 6 && reqs.every((r) => r.method === 'eth_call' && String(r.params[0].to).toLowerCase() === W.router.toLowerCase());
const oneX = (reqs) => toNum(ROUTER.decodeFunctionData('quoteExactIn', reqs[2].params[0].data)[2], 18);
const probing = (into) => (rpc) => ({ ...rpc, call: (m, p) => rpc.call(m, p), batch: (reqs) => { if (isProbe(reqs)) into.push(oneX(reqs)); return rpc.batch(reqs); } });

const near = (a, b, why, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${why}: ${a} is not ${b}`);
const lastDecision = () => db.collection('decisions').find({ mode: 'paper' }).sort({ id: -1 }).limit(1).next();
const ownSnapshots = () => db.collection('snapshots').find(NOT_SEEDED).sort({ at: 1 }).toArray();
const failing = (d) => d.checks.filter((c) => !c.ok).map((c) => c.code);
const ticks = async (a, n) => { for (let i = 0; i < n; i += 1) { a.clock.advance(5000); await a.agent.tick(); } };

test('off: every probe is today\'s amount and no snapshot carries a probeQuote; the small pool reads thin and today\'s dip trade fails price_impact', async () => {
  const probes = [];
  const a = await agentFor({ env: OFF, world: SMALL, readRpc: probing(probes) });
  await dipAndTick(a);
  await a.agent.tick();
  assert.deepEqual(probes, [50, 50, 50], 'none on the dip tick');
  const snaps = await ownSnapshots();
  assert.ok(snaps.every((s) => !('probeQuote' in s)), 'no probeQuote is stored with the setting off');
  assert.ok(snaps.every((s) => s.rulesState === 'thin'));
  const d = await lastDecision();
  assert.deepEqual([d.proposal.action, d.outcome, failing(d)], ['buy', 'blocked', ['price_impact']]);
  assert.ok(!('depthCapQuote' in d));
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('on: the first probe is today\'s amount, the next is taken at the fitted amount; the pool then reads calm and the dip trade passes every check', async () => {
  const probes = [];
  const a = await agentFor({ env: ON, world: SMALL, readRpc: probing(probes) });
  await dipAndTick(a);
  await a.agent.tick();
  // 50 moves this pool 500 bps; its 0.25x probe (12.5) 125 bps: past the 70 bps target, so the cap is
  // the straight line through the origin, 12.5 x 70 / 125 = 7.
  assert.equal(probes.length, 3, 'none on the dip tick');
  assert.equal(probes[0], 50);
  for (const p of probes.slice(1)) near(p, 7, 'the fitted probe');
  const snaps = await ownSnapshots();
  assert.equal(snaps[0].probeQuote, 50, 'the stored depth carries the amount it was taken at');
  near(snaps[1].probeQuote, 7, 'the second probe');
  assert.equal(snaps[0].rulesState, 'thin', '1x at 50: 500 bps');
  assert.ok(snaps.slice(1).every((s) => s.rulesState === 'calm'), snaps.map((s) => s.rulesState).join(','));
  const t = await db.collection('trades').findOne();
  assert.ok(t, 'a trade');
  const d = await db.collection('decisions').findOne({ id: t.decisionId });
  assert.deepEqual([d.proposal.action, d.outcome, failing(d)], ['buy', 'paper_filled', []]);
  // The cap of 7 times |d| / 2t at calm (d is about -1.5%, t 0.9%).
  near(d.proposal.t, 0.009, 'calm\'s band', 1e-12);
  near(d.proposal.amountInQuote, 7 * Math.min(1, Math.abs(d.proposal.d) / (2 * d.proposal.t)), 'the capped size', 1e-5);
  assert.ok(d.proposal.impactBps < 100, `impact ${d.proposal.impactBps} bps is under MAX_IMPACT_BPS`);
});

test('on: the probe never goes under MIN_TRADE_QUOTE, and a pool where even that is thin stays thin and waits pool_too_thin', async () => {
  const probes = [];
  // A pool of 50: 50 is all of it, 12.5 moves it 2500 bps, so the cap is 0.35, under the minimum of 1.
  const a = await agentFor({ env: ON, world: { depthQuote: 50 }, readRpc: probing(probes) });
  await dipAndTick(a);
  await a.agent.tick();
  assert.deepEqual(probes, [50, 1, 1], 'none on the dip tick');
  const snaps = await ownSnapshots();
  assert.ok(snaps.every((s) => s.rulesState === 'thin'), '1x at 1 still moves it 200 bps');
  const d = await lastDecision();
  assert.deepEqual([d.effective.state, d.outcome, d.proposal.reason], ['thin', 'wait', 'pool_too_thin']);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('on: the fitted size grows back at most 4 times per probe when liquidity returns, and never past today\'s amount', async () => {
  const probes = [];
  const a = await agentFor({ env: ON, world: SMALL, readRpc: probing(probes) });
  await lock(a);
  await a.agent.tick();
  await ticks(a, 1);
  a.world.state.depthQuote = 1e6; // deep again
  await ticks(a, 4);
  assert.equal(probes.length, 6);
  assert.equal(probes[0], 50);
  near(probes[1], 7, 'fitted to the small pool');
  near(probes[2], 7, 'taken at the small pool\'s cap');
  near(probes[3], 28, 'that probe read every size under the target: 4 x 7');
  assert.equal(probes[4], 50, '4 x 28 is past today\'s amount');
  assert.equal(probes[5], 50);
});

test('on: the target follows the effective MAX_IMPACT_BPS limit (a runtime value the operator set)', async () => {
  const probes = [];
  const a = await agentFor({ env: ON, world: SMALL, readRpc: probing(probes) });
  await patchState(db, { 'limits.maxImpactBps': 50 }); // 35 bps: 12.5 x 35 / 125
  await lock(a);
  await a.agent.tick();
  await ticks(a, 1);
  assert.equal(probes[0], 50);
  near(probes[1], 3.5, 'MAX_IMPACT_BPS 50');
});

test('on: the target follows the classifier\'s THIN_IMPACT_BPS (the active version\'s)', async () => {
  const probes = [];
  const a = await agentFor({ env: { ...ON, THIN_IMPACT_BPS: '60' }, world: SMALL, readRpc: probing(probes) });
  await lock(a);
  await a.agent.tick();
  await ticks(a, 1);
  near(probes[1], 12.5 * (42 / 125), 'THIN_IMPACT_BPS 60: 42 bps');
});

// An active strategy version whose classifier reads THIN_IMPACT_BPS 60, with the env left at its 100.
async function withThinVersion(a, thinImpactBps) {
  await ensureBaseline(db, a.config);
  const base = baselineParams(a.config);
  const params = withParam(base, 'thinImpactBps', thinImpactBps);
  const v = await insertCandidate(db, { config: a.config, params, parentId: 'v1.0', cycleId: null, changes: diffParams(base, params) });
  await setVersionStatus(db, 'v1.0', 'retired');
  await setVersionStatus(db, v._id, 'active');
  await patchState(db, { strategy: { activeId: v._id, shadowId: null, shadowStartedAt: null, probation: null } });
}

test('on: the target uses the ACTIVE version\'s THIN_IMPACT_BPS, not only the env value (the probe\'s size and the tick\'s cap)', async () => {
  const probes = [];
  const a = await agentFor({ env: ON, world: SMALL, readRpc: probing(probes) });
  await withThinVersion(a, 60); // env THIN_IMPACT_BPS stays 100: target 70 bps; the version's 60 gives 42 bps
  await dipAndTick(a);
  await a.agent.tick();
  assert.equal(probes[0], 50);
  for (const p of probes.slice(1)) near(p, 12.5 * (42 / 125), 'the probe is fitted to 42 bps (the env alone would give 7)');
  const t = await db.collection('trades').findOne();
  assert.ok(t, 'a trade');
  const d = await db.collection('decisions').findOne({ id: t.decisionId });
  near(d.depthCapQuote, 4.2, 'the tick\'s cap is the version\'s: 4.2, not the env\'s 7');
  near(d.proposal.amountInQuote, 4.2 * Math.min(1, Math.abs(d.proposal.d) / (2 * d.proposal.t)), 'the capped size', 1e-5);
});

test('on: a probe that throws leaves the stored depth and its probeQuote the last good pair', async () => {
  const probes = [];
  let probeCalls = 0;
  const throwing = (rpc) => ({
    ...rpc,
    call: (m, p) => rpc.call(m, p),
    batch: (reqs) => {
      if (isProbe(reqs)) { probes.push(oneX(reqs)); probeCalls += 1; if (probeCalls === 2) throw new Error('probe down'); }
      return rpc.batch(reqs);
    },
  });
  const a = await agentFor({ env: ON, world: SMALL, readRpc: throwing });
  await lock(a);
  await a.agent.tick(); // probe 1, at 50: good
  await ticks(a, 1); // probe 2, fitted to 7: throws
  await ticks(a, 1); // probe 3
  assert.equal(probes.length, 3);
  assert.equal(probes[0], 50);
  near(probes[1], 7, 'the attempt that threw');
  near(probes[2], 7, 'sized from the last good pair (depth at 50, amount 50): 7. A failed probe\'s amount recorded with the old depth would give 0.98, floored to 1');
  const snaps = await ownSnapshots();
  assert.equal(snaps[0].probeQuote, 50);
  assert.ok(snaps[0].depth, 'the first probe is stored');
  assert.equal(snaps[1].depth, null, 'the failed probe stored no depth');
  assert.equal(snaps[1].probeQuote, null, 'and no amount');
  near(snaps[2].probeQuote, 7, 'the next good probe stores its own amount');
});

// Rehearsal E, 2026-12-08: on the fork, a probe went out on a tick whose pool read had failed the
// swaps check, and its quotes and its mid came from states about 159 bps apart: the caps it gave
// were about 3 times and a tenth of normal until the next probe. A probe is taken only from a read
// that agrees with the stored swaps. Here a probe every 2 ticks (ticks 1, 3, 5).
test('on: a scheduled probe tick whose read fails the swaps check takes no probe and keeps the last; the next scheduled tick whose read agrees probes', async () => {
  const probes = [];
  const a = await agentFor({ env: { ...ON, DEPTH_EVERY_TICKS: '2' }, world: SMALL, readRpc: probing(probes) });
  await lock(a);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 1 }); // stored at the price the reads show
  await a.agent.tick(); // tick 1: probes at today's 50
  await ticks(a, 1); // tick 2: off the schedule
  // The price moves with no swap behind it: tick 3's read shows a swap the log node did not return.
  a.world.setMid(0.0009999);
  await ticks(a, 1);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /^swaps behind the pool read at block \d+: its price is not the one the newest stored swap/.test(l.message)), 'the warning names the tick');
  assert.deepEqual(probes, [50], 'no probe from a read that fails the swaps check');
  assert.ok(!a.log.lines.some((l) => /probe/.test(l.message)), 'and no line of its own');
  let snaps = await ownSnapshots();
  assert.deepEqual([snaps[2].depth, snaps[2].probeQuote], [null, null], 'its snapshot stores no probe, as a tick off the schedule');
  assert.equal(snaps[2].rulesState, 'thin', 'the rules still read the last probe: 1x at 50 moves this pool 500 bps');
  const s = (await getState(db, a.config)).depthSizing;
  assert.equal(s.probeQuote, 50, 'depth sizing still reads the last probe too');
  near(s.buyCapQuote, 7, 'its buy cap');
  near(s.sellCapQuote, 7, 'its sell cap');

  // The swap that moved it is stored: the reads agree again. Tick 4 is off the schedule: no probe.
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 1 });
  await ticks(a, 1);
  assert.deepEqual(probes, [50], 'the schedule is unchanged: no probe off it');
  await ticks(a, 1); // tick 5: scheduled, and its read agrees
  assert.equal(probes.length, 2);
  near(probes[1], 7, 'sized from the probe it kept');
  snaps = await ownSnapshots();
  near(snaps[4].probeQuote, 7, 'stored with its amount');
  assert.ok(snaps[4].depth, 'and its depth');
});

// A fresh database has no stored swap to check a read against. A read whose price is still this
// run's first probes (nothing it disagrees with); one whose price has moved shows the pool's first
// swaps left out, and takes no probe until the swap that moved it is stored (review of rehearsal E,
// 2026-12-08). One probe per tick here.
test('on a fresh database: a read at this run\'s first price probes; one whose price moved with no swap stored takes none until that swap is', async () => {
  const probes = [];
  const a = await agentFor({ env: ON, world: SMALL, readRpc: probing(probes) });
  await lock(a);
  await a.agent.tick(); // tick 1: no swap stored, this run's first read
  await ticks(a, 1); // tick 2: the same price
  assert.equal(probes.length, 2, 'both probe');
  // The price moves with no swap stored: the log node left out the pool's first swaps.
  a.world.setMid(0.0009999);
  await ticks(a, 2); // ticks 3 and 4
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /^swaps behind the pool read at block \d+: its price moved, and no swap that moved it is stored yet/.test(l.message)), 'the warning names the tick');
  assert.equal(probes.length, 2, 'no probe from a read whose price moved with no swap stored');
  const snaps = await ownSnapshots();
  assert.deepEqual([snaps[2].depth, snaps[2].probeQuote, snaps[3].depth, snaps[3].probeQuote], [null, null, null, null], 'their snapshots store none');
  // The swap that moved it is stored: the reads agree, and the next tick probes.
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 1 });
  await ticks(a, 1);
  assert.equal(probes.length, 3);
});

test('on, with no usable cap (MAX_IMPACT_BPS 0 leaves no target): the dip waits no_depth, where off it would be refused by price_impact', async () => {
  const a = await agentFor({ env: { SIZE_TO_DEPTH: 'true' } });
  await patchState(db, { 'limits.maxImpactBps': 0 });
  await dipAndTick(a);
  await a.agent.tick();
  const d = await lastDecision();
  assert.deepEqual([d.effective.state, d.outcome, d.proposal.reason], ['calm', 'wait', 'no_depth']);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

// A restart: the agent before it stored its depth probes; the new one, with the setting on, starts
// from the newest stored probe when it can read its amount and it is fresh (spec 5.2).
async function restarted(a, env, probes) {
  const config = liveConfig({ ...ON, ...env });
  return createAgent({ config, db, readRpc: probing(probes)(a.world.rpc), wallets: { trading }, now: a.clock.now, sleep: a.clock.sleep, log: quietLog(), owner: OWNER });
}

test('restart with a stored depth that has no probeQuote (stored with the setting off): the first probe is today\'s amount, the next is fitted', async () => {
  const a = await agentFor({ env: OFF, world: SMALL });
  await lock(a);
  await a.agent.tick();
  await ticks(a, 1);
  const probes = [];
  const b = await restarted(a, {}, probes);
  await ticks({ clock: a.clock, agent: b }, 2);
  assert.equal(probes[0], 50, 'no cap until the next probe');
  near(probes[1], 7, 'then fitted');
});

test('restart with a stored depth and its probeQuote: the first probe is already fitted; one older than the depth age limit is not trusted', async () => {
  const a = await agentFor({ env: ON, world: SMALL });
  await lock(a);
  await a.agent.tick();
  await ticks(a, 1);
  const fresh = [];
  const b = await restarted(a, {}, fresh);
  await ticks({ clock: a.clock, agent: b }, 1);
  near(fresh[0], 7, 'a restart does not lose it');

  // Down for 10 minutes: the newest stored probe is past depthMaxAgeSec (5 min here).
  a.clock.advance(10 * 60_000);
  await lock(a);
  const old = [];
  const c = await restarted(a, {}, old);
  await ticks({ clock: a.clock, agent: c }, 1);
  assert.equal(old[0], 50, 'a stale stored probe gives no cap');
});

test('restart with the setting off never reads the stored probe: today\'s amount', async () => {
  const a = await agentFor({ env: ON, world: SMALL });
  await lock(a);
  await a.agent.tick();
  await ticks(a, 1);
  const probes = [];
  const b = await restarted(a, { SIZE_TO_DEPTH: 'false' }, probes);
  await ticks({ clock: a.clock, agent: b }, 2);
  assert.deepEqual(probes, [50, 50]);
});

test('on: the shadow gets the same cap as the main decision', async () => {
  const a = await agentFor({ env: ON, world: SMALL });
  await ensureBaseline(db, a.config);
  const base = baselineParams(a.config);
  const params = withParam(base, 'edgeBps', 60); // t = 2 x 0.2% + 60 bps = 1%
  const v = await insertCandidate(db, { config: a.config, params, parentId: 'v1.0', cycleId: null, changes: diffParams(base, params) });
  await setVersionStatus(db, v._id, 'shadow');
  await patchState(db, { strategy: { activeId: 'v1.0', shadowId: v._id, shadowStartedAt: new Date(a.clock.now()), probation: null } });
  await dipAndTick(a);
  await a.agent.tick();
  const st = await db.collection('trades').findOne({ mode: 'shadow' });
  assert.ok(st, 'the shadow traded');
  const sd = await db.collection('decisions').findOne({ id: st.decisionId });
  assert.deepEqual([sd.outcome, failing(sd)], ['shadow_filled', []]);
  near(sd.proposal.t, 0.01, 'the shadow\'s own band', 1e-12);
  near(sd.proposal.amountInQuote, 7 * Math.min(1, Math.abs(sd.proposal.d) / (2 * sd.proposal.t)), 'the shadow\'s size from the same cap of 7', 1e-5);
});

// ---- What it shows: the status and the decision document (depth sizing spec 6) ----

test('off: the state gets no depthSizing block and no decision document a depthCapQuote', async () => {
  const a = await agentFor({ env: OFF, world: SMALL });
  await dipAndTick(a);
  await a.agent.tick();
  assert.ok(!('depthSizing' in (await getState(db, a.config))));
  const decisions = await db.collection('decisions').find().toArray();
  assert.ok(decisions.length > 0);
  assert.ok(decisions.every((d) => !('depthCapQuote' in d)));
  assert.deepEqual(statusView({ config: a.config, state: await getState(db, a.config), nowMs: a.clock.now() }).depthSizing, {
    on: false, targetBps: null, probeQuote: null, buyCapQuote: null, sellCapQuote: null,
  });
});

test('on: each tick stores the target, the probe amount and the caps the status shows', async () => {
  const a = await agentFor({ env: ON, world: SMALL });
  await lock(a);
  await a.agent.tick();
  let s = (await getState(db, a.config)).depthSizing;
  assert.deepEqual(Object.keys(s), ['targetBps', 'probeQuote', 'buyCapQuote', 'sellCapQuote']);
  assert.deepEqual([s.targetBps, s.probeQuote], [70, 50], 'the first probe, at today\'s amount');
  near(s.buyCapQuote, 7, 'its buy cap');
  near(s.sellCapQuote, 7, 'its sell cap');
  await ticks(a, 1);
  s = (await getState(db, a.config)).depthSizing;
  near(s.probeQuote, 7, 'the fitted probe');
  near(s.buyCapQuote, 7, 'its cap');
  const view = statusView({ config: a.config, state: await getState(db, a.config), nowMs: a.clock.now() }).depthSizing;
  assert.deepEqual(view, { on: true, ...s });
});

test('on: the decision document records the cap it applied, the shadow\'s the same; a wait for no cap records none', async () => {
  const a = await agentFor({ env: ON, world: SMALL });
  await ensureBaseline(db, a.config);
  const base = baselineParams(a.config);
  const params = withParam(base, 'edgeBps', 60);
  const v = await insertCandidate(db, { config: a.config, params, parentId: 'v1.0', cycleId: null, changes: diffParams(base, params) });
  await setVersionStatus(db, v._id, 'shadow');
  await patchState(db, { strategy: { activeId: 'v1.0', shadowId: v._id, shadowStartedAt: new Date(a.clock.now()), probation: null } });
  await dipAndTick(a);
  await a.agent.tick();
  const t = await db.collection('trades').findOne({ mode: 'paper' });
  const d = await db.collection('decisions').findOne({ id: t.decisionId });
  near(d.depthCapQuote, 7, 'the main decision\'s cap');
  const st = await db.collection('trades').findOne({ mode: 'shadow' });
  const sd = await db.collection('decisions').findOne({ id: st.decisionId });
  assert.equal(sd.depthCapQuote, d.depthCapQuote, 'the shadow\'s cap is the same');
  // The inside_band waits of the first ticks applied no cap (the band came first).
  const waits = await db.collection('decisions').find({ mode: 'paper', outcome: 'wait' }).toArray();
  assert.ok(waits.length > 0 && waits.every((w) => w.proposal.reason === 'inside_band' && !('depthCapQuote' in w)));
});

test('on: a pool_too_thin wait records the cap', async () => {
  const a = await agentFor({ env: ON, world: { depthQuote: 50 } });
  await dipAndTick(a);
  await a.agent.tick();
  const thin = await lastDecision();
  assert.equal(thin.proposal.reason, 'pool_too_thin');
  near(thin.depthCapQuote, 0.35, 'what the probe at 1 says the pool takes at 70 bps');
});

// Its own test, on a database of its own: an agent after another on the same one would read its
// fresh fake chain as a node behind the swaps the first stored, and take no probe (rehearsal E).
test('on: a no_depth wait has none to record', async () => {
  const b = await agentFor({ env: { SIZE_TO_DEPTH: 'true' } });
  await patchState(db, { 'limits.maxImpactBps': 0 });
  await dipAndTick(b);
  await b.agent.tick();
  const none = await lastDecision();
  assert.equal(none.proposal.reason, 'no_depth');
  assert.ok(!('depthCapQuote' in none));
});
