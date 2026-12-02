'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { keccak256 } = require('ethers');
const { createSendsRepo } = require('../db/sends');
const { acquireLock } = require('../db/lock');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertCommand, listCommands, finishCommand } = require('../db/commands');
const { applyCommands } = require('./commands');
const { newPortfolio } = require('../exec/portfolio');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { W } = require('../../test/helpers/liveWorld');
const { dbOverriding } = require('../../test/helpers/dbProxy');
const { NOT_SEEDED, trading, fee, E18, OWNER, traderA, traderB, agentFor, dipAndTick, lock, waitFor, seedPaper, unbroadcast, swapRow, startOnce, statusCount, setupDb } = require('../../test/helpers/agentHarness');

let db;
setupDb((d) => { db = d; });

test('the loss limits are checked on every tick with a valuation, even when nothing is proposed: a daily loss pauses until 00:00 UTC, a drawdown kills', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 }); // 9% down today, 9% from the peak
  await a.agent.tick(); // the first tick seeds the reference: the engine would wait
  let state = await getState(db, a.config);
  assert.deepEqual(state.pauses.daily_loss.until, new Date('2026-12-02T00:00:00Z'));
  assert.equal(state.kill, null);
  assert.equal(await db.collection('decisions').countDocuments(), 0, 'no proposal was checked');
  assert.deepEqual((await db.collection('events').find({ type: 'status' }).toArray()).map((e) => e.data.reason), ['risk']);

  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await db.collection('events').find({ type: 'status' }).toArray()).length, 1, 'a pause already in force is not written again');

  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 }); // flat today, 20% from the peak
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.kill.by, 'agent');
  assert.match(state.kill.reason, /drawdown/);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('a confirmed resume after a drawdown kill re-baselines the peak: the next tick does not kill again, and the agent can trade', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill.by, 'agent');
  const cmd = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  const at = new Date(a.clock.now());
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.kill, null, 'not killed again');
  assert.equal(state.rebaseline.drawdown, null, 'done once');
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1000);
  const [row] = await listCommands(db, { limit: 1 });
  assert.equal(row.id, cmd.id);
  assert.deepEqual(row.result, {
    cleared: ['kill'], rebaseline: ['drawdown'],
    rebaselined: { paper: { drawdown: { field: 'peakCapitalQuote', from: 1250, to: 1000, at } } },
  });
  const status = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'rebaseline');
  assert.equal(status.length, 1);
  assert.deepEqual(status[0].data.command.result.rebaselined.paper.drawdown.to, 1000);

  a.clock.advance(5000);
  a.world.setMid(0.000985);
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 1);
  assert.equal((await getState(db, a.config)).kill, null);
});

test('each confirmed resume allows a further MAX_DRAWDOWN_PCT loss from the capital it re-baselined to', async () => {
  const a = await agentFor({ env: { HARD_MAX_DAILY_LOSS_PCT: '50', MAX_DAILY_LOSS_PCT: '50' } }); // the daily limit stays out of the way
  const capital = (q) => db.collection('portfolio').updateOne({ _id: 'paper' }, { $set: { quoteRaw: String(BigInt(q) * E18) } });
  const resume = () => insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  const step = async () => { a.clock.advance(5000); await a.agent.tick(); return getState(db, a.config); };
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await a.agent.tick();
  await resume();
  assert.equal((await step()).kill, null);
  await capital(860); // 14% under the new peak of 1000
  assert.equal((await step()).kill, null);
  await capital(840); // 16%
  assert.equal((await step()).kill.by, 'agent');
  await resume();
  assert.equal((await step()).kill, null);
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 840);
});

test('a resume after a daily-loss pause still in force clears it and re-baselines the day start: no new pause, and the agent trades', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 });
  await a.agent.tick();
  assert.ok((await getState(db, a.config)).pauses.daily_loss);
  const cmd = await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  const at = new Date(a.clock.now());
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).pauses.daily_loss, null);
  assert.equal((await getPortfolio(db, 'paper')).dayStartCapitalQuote, 1000);
  const [row] = await listCommands(db, { limit: 1 });
  assert.equal(row.id, cmd.id);
  assert.deepEqual(row.result, {
    cleared: ['daily_loss'], rebaseline: ['daily'],
    rebaselined: { paper: { daily: { field: 'dayStartCapitalQuote', from: 1100, to: 1000, at } } },
  });

  a.clock.advance(5000);
  a.world.setMid(0.000985);
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.deepEqual([t.mode, t.side, t.status], ['paper', 'buy', 'filled']);
  assert.equal((await db.collection('decisions').findOne({ id: t.decisionId })).outcome, 'paper_filled');
  assert.equal((await getState(db, a.config)).pauses.daily_loss, null, 'and no new pause after it');
});

test('a live row killed by its drawdown is re-baselined at its own next valuation, so it does not kill again when swaps return', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await lock(a);
  await a.agent.tick(); // live: 20% under the peak
  assert.equal((await getState(db, a.config)).kill.by, 'agent');

  // Swaps off, then a confirmed resume: the paper tick that follows has no live valuation.
  await insertCommand(db, { type: 'live', body: { swaps: false }, by: 'ab12cd34' });
  const cmd = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.equal(state.kill, null);
  assert.deepEqual(state.rebaseline.drawdown.modes, ['live'], 'kept for the live row until it is valued');
  assert.equal((await getPortfolio(db, 'live')).peakCapitalQuote, 1250);

  // Swaps back on: the live row is re-baselined before its loss limits run.
  await insertCommand(db, { type: 'live', body: { swaps: true }, by: 'ab12cd34' });
  a.clock.advance(5000);
  const at = new Date(a.clock.now());
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.kill, null, 'not killed again');
  assert.equal(state.rebaseline.drawdown, null);
  assert.equal((await getPortfolio(db, 'live')).peakCapitalQuote, 1000);
  const [row] = (await listCommands(db, { limit: 10 })).filter((c) => c.id === cmd.id);
  assert.deepEqual(row.result.rebaselined, { live: { drawdown: { field: 'peakCapitalQuote', from: 1250, to: 1000, at } } });
  const status = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'rebaseline');
  assert.equal(status.length, 1);
  assert.equal(status[0].data.command.result.rebaselined.live.drawdown.to, 1000);
});

// s1b-44: the flag is cleared and its status sent only once the re-baselined row is saved.
test('a re-baseline whose row could not be saved keeps its flag: the next tick re-baselines and clears it', async () => {
  let failNext = false;
  const agentDb = dbOverriding(db, 'portfolio', 'replaceOne', async (call, args) => {
    if (failNext) { failNext = false; throw new Error('portfolio write failed'); }
    return call(...args);
  });
  const a = await agentFor({ agentDb });
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill.by, 'agent');
  const cmd = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  failNext = true;
  await assert.rejects(a.agent.tick(), /portfolio write failed/);
  let state = await getState(db, a.config);
  assert.deepEqual(state.rebaseline.drawdown.modes, ['paper'], 'the flag is still there');
  assert.deepEqual(state.rebaseline.drawdown.commandIds, [cmd.id]);
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1250, 'the old row was kept');
  assert.equal((await listCommands(db, { limit: 1 }))[0].result.rebaselined, undefined, 'no note yet');
  assert.equal((await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'rebaseline').length, 0);

  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.rebaseline.drawdown, null);
  assert.equal(state.kill, null);
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1000);
  assert.equal((await listCommands(db, { limit: 1 }))[0].result.rebaselined.paper.drawdown.to, 1000);
});

// s1b-46: a mode not valued within 24 h of the resume keeps its old baseline.
test('a re-baseline flag 25 h old is dropped with a warning, and no re-baseline is applied', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1100 });
  const cmd = await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  await patchState(db, { 'rebaseline.drawdown': { commandIds: [cmd.id], at: new Date(a.clock.now() - 25 * 3_600_000), modes: ['paper', 'live'] } });
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.rebaseline.drawdown, null, 'cleared');
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1100, 'the old baseline stays');
  const warn = a.log.lines.find((l) => l.level === 'warn' && /re-baseline/.test(l.message));
  assert.ok(warn, 'warned');
  assert.match(warn.message, new RegExp(`#${cmd.id}`));
  assert.match(warn.message, /paper, live/);
  assert.equal((await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'rebaseline').length, 0, 'nothing was re-baselined');
});

test('a flag just under 24 h old is still applied', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1100 });
  await patchState(db, { 'rebaseline.drawdown': { commandIds: [999], at: new Date(a.clock.now() - 23 * 3_600_000), modes: ['paper'] } });
  await a.agent.tick();
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1000);
  assert.equal((await getState(db, a.config)).rebaseline.drawdown, null);
});

// s1b-47: two resumes before the next valuation are both noted.
test('two confirmed resumes before the next valuation: both commands carry rebaselined.paper', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill.by, 'agent');
  const first = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  await applyCommands({ db, config: a.config, nowMs: a.clock.now() });
  await patchState(db, { kill: { reason: 'again', at: new Date(a.clock.now()), by: 'agent' } });
  const second = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.rebaseline.drawdown, null);
  const rows = (await listCommands(db, { limit: 10 })).filter((c) => [first.id, second.id].includes(c.id));
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(row.result.rebaselined.paper.drawdown.to, 1000, `command ${row.id}`);
});

// Task 4's hold: while a live funding send is unsettled the row is kept as stored and nothing is
// re-baselined, so the flag stays and no note is made until a tick that is not held.
test('while a live funding send is unsettled the re-baseline waits, flag and note both, and happens once it settles', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1100 });
  const cmd = await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  await finishCommand(db, cmd.id, { status: 'applied', result: { cleared: ['kill'], rebaseline: ['drawdown'] } });
  await patchState(db, { 'rebaseline.drawdown': { commandIds: [cmd.id], at: new Date(a.clock.now()), modes: ['live'] } });
  const raw = await fee.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await createSendsRepo(db).recordSend({ cycleId: 'funding:1', leg: 'collect', step: 'collect', status: 'sent', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: fee.address });
  await lock(a);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.deepEqual(state.rebaseline.drawdown.modes, ['live'], 'the flag waits');
  assert.equal((await getPortfolio(db, 'live')).peakCapitalQuote, 1100);
  assert.equal((await listCommands(db, { limit: 1 }))[0].result.rebaselined, undefined, 'no note');

  await db.collection('sends').deleteMany({ cycle_id: 'funding:1' });
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.rebaseline.drawdown, null);
  assert.equal((await getPortfolio(db, 'live')).peakCapitalQuote, 1000);
  assert.equal((await listCommands(db, { limit: 1 }))[0].result.rebaselined.live.drawdown.to, 1000);
});

test('start() applies commands queued while the agent was down before recovery: a queued kill means nothing is re-sent', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await unbroadcast('trade:9');
  await insertCommand(db, { type: 'kill', body: { reason: 'stop everything' }, by: 'ab12cd34' });
  await a.agent.start();
  assert.equal((await getState(db, a.config)).kill.reason, 'stop everything');
  assert.equal((await listCommands(db, { limit: 1 }))[0].status, 'applied');
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:9')).status, 'sent');
});

test('start() applies a queued swaps-off before recovery: nothing is re-sent', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await unbroadcast('trade:10');
  await insertCommand(db, { type: 'live', body: { swaps: false }, by: 'ab12cd34' });
  await a.agent.start();
  assert.equal((await getState(db, a.config)).switches.swaps, false);
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:10')).status, 'sent');
});

test('item 1: stored limits are re-clamped to the environment at start; a missing key is filled; a status event says so', async () => {
  // An earlier deploy let the operator set maxTradePct 9; this one lowers HARD_MAX_TRADE_PCT to 6.
  const a = await startOnce({ env: { HARD_MAX_TRADE_PCT: '6', OPPOSITE_SIDE_GAP_SEC: '900' } });
  const { maxDrawdownPct, ...older } = a.config.limits;
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { limits: { ...older, maxTradePct: 9, oppositeSideGapSec: 600 } } });
  await a.agent.start();
  const { limits } = await getState(db, a.config);
  assert.equal(limits.maxTradePct, 6);
  assert.equal(limits.oppositeSideGapSec, 900);
  assert.equal(limits.maxDrawdownPct, 15, 'filled from MAX_DRAWDOWN_PCT');
  assert.equal(limits.maxTradeQuote, null);
  const clamped = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'limits_clamped');
  assert.equal(clamped.length, 1);
  assert.equal(clamped[0].data.state.limits.maxTradePct, 6);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /maxTradePct 9 -> 6/.test(l.message)));
});

test('item 5: start() waits for a crashed agent\'s lease (plus 5 s), polling every 5 s, then takes the lock', async () => {
  let agent = null;
  const sleeps = [];
  const a = await agentFor({
    sleep: async (ms) => {
      sleeps.push(ms);
      a.clock.advance(ms);
      if (a.log.lines.some((l) => /^tick 1 /.test(l.message))) agent.stop();
    },
  });
  agent = a.agent;
  const t0 = a.clock.now();
  await acquireLock(db, 'crashed-agent', 60_000, { nowMs: t0 - 50_000 }); // its lease ends 10 s from now
  await a.agent.start();
  assert.ok(a.log.lines.some((l) => /^tick 1 /.test(l.message)), 'it started and ticked');
  const waited = sleeps.filter((ms) => ms <= 5000);
  assert.ok(waited.length >= 3 && waited.every((ms) => ms > 0 && ms <= 5000), `polled every 5 s: ${waited}`);
  const lockedAt = a.log.lines.find((l) => /took the agent lock/.test(l.message));
  assert.ok(lockedAt, 'it says it took the lock after waiting');
  assert.ok(a.log.lines.some((l) => /waiting for the agent lock/.test(l.message)));
});

test('item 5: start() gives up after two leases when another agent keeps the lock', async () => {
  const sleeps = [];
  const a = await agentFor({ sleep: async (ms) => { sleeps.push(ms); a.clock.advance(ms); } });
  const t0 = a.clock.now();
  await acquireLock(db, 'live-agent', 60_000, { nowMs: t0 + 10 * 60_000 }); // renewed far ahead, as a live agent's would be
  await assert.rejects(a.agent.start(), /another ELYMM agent holds the lock .*120 s/);
  const waited = a.clock.now() - t0;
  assert.ok(waited >= 120_000 && waited <= 125_000, `gave up after ${waited} ms`);
  assert.equal((await db.collection('locks').findOne({ _id: 'agent' })).owner, 'live-agent');
});

test('item 8: a TOKEN other than the one this database was used for refuses to start, naming MONGODB_DB', async () => {
  const a = await startOnce();
  await patchState(db, { info: { version: '0.1.0', tradingAddress: null, pool: { token: '0x1111111111111111111111111111111111111111', poolId: '0x01' } } });
  await assert.rejects(a.agent.start(), /TOKEN .*MONGODB_DB/);
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 0);
  assert.equal((await getState(db, a.config)).info.pool.token, '0x1111111111111111111111111111111111111111', 'the stored pool is not overwritten');
  // The same token, in another case: it starts.
  await patchState(db, { 'info.pool.token': W.token.toUpperCase().replace('0X', '0x') });
  await a.agent.start();
  assert.ok(a.log.lines.some((l) => /^tick 1 /.test(l.message)));
});

test('item 5: stop() while start() waits for the lock: start() returns without taking it, and nothing runs', async () => {
  let agent = null;
  const a = await agentFor({ sleep: async (ms) => { a.clock.advance(ms); if (a.clock.now() - t0 >= 10_000) agent.stop(); } });
  agent = a.agent;
  const t0 = a.clock.now();
  await acquireLock(db, 'crashed-agent', 60_000, { nowMs: t0 - 30_000 }); // 30 s of its lease left
  await a.agent.start();
  assert.equal((await db.collection('locks').findOne({ _id: 'agent' })).owner, 'crashed-agent', 'never taken');
  assert.ok(!a.log.lines.some((l) => /^tick 1 /.test(l.message)), 'no tick');
  assert.equal(a.world.rpc.calls.length, 0, 'no pool read, no recovery');
  assert.ok(a.clock.now() - t0 < 30_000, 'it stopped waiting at once');
});

// The test's db, with the first `op` on the `locks` collection held open: the operation itself runs
// (a lock it takes is in the database), and only its answer waits for release(). `reached`
// resolves once it is held.
function heldLocksDb(op) {
  let release = null;
  let reachedNow = null;
  const gate = new Promise((r) => { release = r; });
  const reached = new Promise((r) => { reachedNow = r; });
  let first = true;
  const proxy = dbOverriding(db, 'locks', op, async (call, args) => {
    const out = await call(...args);
    if (first) { first = false; reachedNow(); await gate; }
    return out;
  });
  return { db: proxy, reached, release: () => release() };
}

// What start() must not have done after init: no command applied, no recovery, no start.
async function assertNothingStarted(a, { cycleId, op }) {
  assert.equal((await listCommands(db, { limit: 1 }))[0].status, 'pending', `${op}: the queued command is not applied`);
  assert.equal(a.resends.length, 0, `${op}: nothing re-sent`);
  assert.equal((await swapRow(cycleId)).status, 'sent', `${op}: the held send is not settled`);
  const s = await getState(db, a.config);
  assert.equal(s.startedAt, null, `${op}: not started`);
  assert.equal(await db.collection('events').countDocuments({ type: 'status' }), 0, `${op}: no status event`);
}

for (const op of ['findOne', 'findOneAndUpdate']) {
  test(`M-1: stop() while start()'s lock ${op} is in flight: no init, command or recovery runs, and no lock is left`, async () => {
    const held = heldLocksDb(op);
    const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false }, agentDb: held.db });
    a.world.setHype(trading.address, 1000n * E18);
    await unbroadcast('trade:12'); // recovery would re-send it
    await insertCommand(db, { type: 'pause', body: { reason: 'queued while it was down' }, by: 'ab12cd34' });
    const started = a.agent.start();
    await held.reached; // findOneAndUpdate: the lock is already ours in the database
    const stopped = a.agent.stop();
    held.release();
    assert.equal(await started, undefined, 'start() returns without starting');
    await stopped;
    assert.equal(await db.collection('locks').countDocuments(), 0, 'no lock is left');
    assert.equal(a.world.rpc.calls.length, 0, 'no init: the pool was never read');
    assert.equal((await getState(db, a.config)).info, undefined, 'init wrote nothing');
    await assertNothingStarted(a, { cycleId: 'trade:12', op });
  });
}

test('M-1: stop() while start() runs init: the lock stays held until start() comes to rest, and no command or recovery runs', async () => {
  let release = null;
  let reachedNow = null;
  const gate = new Promise((r) => { release = r; });
  const reached = new Promise((r) => { reachedNow = r; });
  let first = true;
  // init's first chain read is held open.
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false },
    readRpc: (rpc) => overlayRpc(rpc, { eth_call: async (p, next) => { if (first) { first = false; reachedNow(); await gate; } return next(); } }),
  });
  a.world.setHype(trading.address, 1000n * E18);
  await unbroadcast('trade:13');
  await insertCommand(db, { type: 'pause', body: { reason: 'queued while it was down' }, by: 'ab12cd34' });
  const started = a.agent.start();
  await reached;
  let stopDone = false;
  const stopped = a.agent.stop().then(() => { stopDone = true; });
  await waitFor(() => stopDone);
  assert.equal(stopDone, false, 'stop() waits for start() to come to rest');
  assert.equal((await db.collection('locks').findOne({ _id: 'agent' })).owner, OWNER, 'the lock is not released under init');
  release();
  assert.equal(await started, undefined, 'start() returns without starting');
  await stopped;
  assert.equal(await db.collection('locks').countDocuments(), 0, 'then the lock is given back');
  assert.ok(a.log.lines.some((l) => /stopped while starting/.test(l.message)));
  await assertNothingStarted(a, { cycleId: 'trade:13', op: 'init' });
  assert.equal(a.world.attempts.length, 0, 'nothing broadcast');
});

test('M-3: a corrupt stored limit is never replaced by the environment: an error, a limits_corrupt status and pause until a limits command sets it; a valid one above its ceiling is still clamped', async () => {
  const a = await agentFor({ env: { HARD_MAX_TRADE_PCT: '6' } });
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { 'limits.maxTradePct': 9, 'limits.maxImpactBps': 'lots' } });
  await dipAndTick(a); // the first tick's init re-clamps the stored limits
  let state = await getState(db, a.config);
  assert.equal(state.limits.maxTradePct, 6, 'valid, above the lowered ceiling: clamped as before');
  assert.equal(state.limits.maxImpactBps, 'lots', 'corrupt: left as it is, not replaced by MAX_IMPACT_BPS');
  assert.deepEqual([state.pauses.limits_corrupt.until, state.pauses.limits_corrupt.at], [null, new Date(Date.parse('2026-12-01T12:00:00Z'))]);
  assert.match(state.pauses.limits_corrupt.reason, /not valid: maxImpactBps;/);
  assert.equal(await statusCount('limits_clamped'), 1);
  assert.equal(await statusCount('limits_corrupt'), 1);
  const [corrupt] = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'limits_corrupt');
  assert.equal(corrupt.data.state.pauses.limits_corrupt.reason, state.pauses.limits_corrupt.reason);
  assert.ok(a.log.lines.some((l) => l.level === 'error' && /maxImpactBps 'lots'/.test(l.message)));
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /maxTradePct 9 -> 6/.test(l.message)));
  assert.ok(!a.log.lines.some((l) => l.level === 'warn' && /maxImpactBps .*->/.test(l.message)), 'never logged as a clamp');
  // The price has dipped: a buy, but the pause holds, and a resume does not clear it.
  await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.ok((await getState(db, a.config)).pauses.limits_corrupt);
  // The operator sets it: the pause is cleared, and the agent trades.
  await insertCommand(db, { type: 'limits', body: { maxImpactBps: 100 }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.pauses.limits_corrupt, null);
  assert.equal(state.limits.maxImpactBps, 100);
  assert.equal(await db.collection('trades').countDocuments({ mode: 'paper', status: 'filled' }), 1);
});

// Final review of stage 2.1, item 2: the tick read state.limits.maxTradePct (the depth probe) and
// passed state.limits to the loss checks, so stored limits of null threw on every tick: "tick
// failed", and no snapshot, tick event or lastTickAt, so /api/status showed the agent dead. The
// tick reads limits that are not an object as none: each check fails closed, and the pause holds.
test('M-3: stored limits of null never fail a tick: each writes its snapshot, tick event and lastTickAt, and trading stays paused limits_corrupt', async () => {
  const a = await agentFor();
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { limits: null } });
  await lock(a);
  await a.agent.tick(); // init sets the pause; this tick probes the depth
  for (let i = 0; i < 2; i += 1) {
    a.clock.advance(5000);
    await lock(a);
    await a.agent.tick();
  }
  const state = await getState(db, a.config);
  assert.equal(state.limits, null, 'left as it is');
  assert.match(state.pauses.limits_corrupt.reason, /^stored runtime limits not valid: maxTradePct, /);
  assert.equal(state.lastTickAt.getTime(), a.clock.now());
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 3);
  assert.equal(await db.collection('events').countDocuments({ type: 'tick' }), 3);
  assert.equal(await db.collection('decisions').countDocuments(), 0, 'paused: nothing is proposed');
  assert.ok(!a.log.lines.some((l) => l.level === 'warn' && /shadow|depth probe failed/.test(l.message)));
});

test('M-3: a restart with the limits_corrupt pause already in force keeps it from when it was set, naming what is corrupt now', async () => {
  const a = await agentFor();
  const since = new Date(Date.parse('2026-11-30T08:00:00Z'));
  await db.collection('state').updateOne({ _id: 'agent' }, {
    $set: { 'limits.maxDrawdownPct': null, 'pauses.limits_corrupt': { reason: 'stored runtime limits not valid: maxImpactBps; trading is paused until a limits command sets them', at: since, until: null } },
  });
  await lock(a);
  await a.agent.tick(); // init, as after a restart
  const { pauses } = await getState(db, a.config);
  assert.deepEqual([pauses.limits_corrupt.at, pauses.limits_corrupt.until], [since, null], 'in force since it was first set');
  assert.match(pauses.limits_corrupt.reason, /not valid: maxDrawdownPct;/);
  assert.equal(await statusCount('limits_corrupt'), 1);
  assert.ok(a.log.lines.some((l) => l.level === 'error' && /maxDrawdownPct null \(a number is required\)/.test(l.message)));
});
