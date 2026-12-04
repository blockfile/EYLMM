'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertCommand } = require('../db/commands');
const { newPortfolio } = require('../exec/portfolio');
const { W } = require('../../test/helpers/liveWorld');
const { trading, E18, traderA, traderB, agentFor, lock, FUND_ENV, FUND_WORLD, seedPaper, statusCount, setupDb } = require('../../test/helpers/agentHarness');

let db;
setupDb((d) => { db = d; });

// TREND_PCT 3: a 4% fall in the hour reads trending_down.
const SUPPORT_ENV = { SUPPORT_MODE_ALLOWED: 'true', TREND_PCT: '3' };
const supportOn = () => insertCommand(db, { type: 'support', body: { on: true }, by: 'ab12cd34' });
const lastDecision = () => db.collection('decisions').find().sort({ id: -1 }).limit(1).next();
const supportOf = async (a) => (await getState(db, a.config)).support;
const supportEvents = () => db.collection('events').find({ type: 'support' }).sort({ seq: 1 }).toArray();
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} is not ${b}`);

// Three quiet ticks at the start price, with other traders' volume (for the volume-share check),
// then a 4% sell-off: the market reads trending_down.
async function sellOff(a) {
  await lock(a);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.setMid(0.00096);
  await a.agent.tick();
}

test('a sell-off in trending_down: today the agent waits, buys_off', async () => {
  const a = await agentFor({ env: { TREND_PCT: '3' } });
  await sellOff(a);
  const d = await lastDecision();
  assert.deepEqual([d.effective.state, d.outcome, d.proposal.reason], ['trending_down', 'wait', 'buys_off']);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('the same sell-off in support mode: it buys the dip in trending_down at half size, passing all 17 checks; a second buy 5 s later is blocked by the trade gap', async () => {
  const a = await agentFor({ env: SUPPORT_ENV });
  await supportOn();
  await sellOff(a);
  const support = await supportOf(a);
  assert.deepEqual([support.on, support.startQuote, support.mode, support.budgetPct], [true, 1000, 'paper', 10]);
  const t = await db.collection('trades').findOne();
  assert.equal(t && t.side, 'buy', 'support mode bought the dip');
  const d = await db.collection('decisions').findOne({ id: t.decisionId });
  assert.deepEqual([d.effective.state, d.outcome], ['trending_down', 'paper_filled']);
  assert.match(d.proposal.reason, /, support mode$/);
  near(d.proposal.t, 0.0045, 'the band: (1 x 0.2% + 10 bps) x 1.5');
  near(d.proposal.amountInQuote, 25, 'half of a full 50 (5% of 1000)');
  assert.equal(d.checks.length, 17);
  assert.deepEqual(d.checks.filter((c) => !c.ok), []);
  assert.deepEqual(d.checks.find((c) => c.code === 'state'), { ok: true, code: 'state', detail: 'trending_down' });
  assert.equal(d.checks.findIndex((c) => c.code === 'frontrun_guard'), d.checks.findIndex((c) => c.code === 'window_move') + 1);

  a.clock.advance(5000);
  await a.agent.tick();
  const next = await lastDecision();
  assert.equal(next.outcome, 'blocked');
  assert.ok(next.checks.filter((c) => !c.ok).map((c) => c.code).includes('min_trade_gap'), 'MIN_TRADE_GAP_SEC still holds');
  assert.equal(await db.collection('trades').countDocuments(), 1);
});

test('the budget spent: support mode turns itself off, says so, and the same tick decides with today\'s strategy', async () => {
  const a = await agentFor({ env: SUPPORT_ENV });
  await supportOn();
  await lock(a);
  await a.agent.tick(); // the start is fixed at 1000
  assert.equal((await supportOf(a)).startQuote, 1000);
  // 890 left: under the floor of 900. The day start and the peak follow it, so no loss limit trips.
  await seedPaper({ quoteRaw: String(890n * E18), dayStartCapitalQuote: 890, peakCapitalQuote: 890 });
  a.clock.advance(5000);
  // 1% under the reference: past today's 0.9% band too, so this tick's decision differs from the
  // last one (an inside_band wait) and is written.
  a.world.setMid(0.00099);
  const offAt = new Date(a.clock.now());
  await a.agent.tick();
  const s = await supportOf(a);
  assert.deepEqual([s.on, s.offReason, s.offAt, s.capitalQuote], [false, 'budget_spent', offAt, 890]);
  assert.deepEqual((await supportEvents()).map((e) => [e.data.support.on, e.data.support.offReason]), [[true, null], [false, 'budget_spent']]);
  assert.equal(await statusCount('support'), 2);
  const d = await lastDecision();
  assert.deepEqual([d.proposal.action, d.proposal.reason], ['buy', 'd -1.00% beyond t 0.90%, skew -0.50'], 'today\'s band and target, no support mode');
  near(d.proposal.t, 0.009, 'today\'s band: 2 x 0.2% + 50 bps');
  assert.equal(d.checks.length, 16, 'no frontrun_guard');
});

test('a funding claim while support mode is on, in paper mode: feesInQuote and the live day start rise, and so does the live peak (a paper start leaves the live peak as today)', async () => {
  const a = await agentFor({ env: { ...FUND_ENV, SUPPORT_MODE_ALLOWED: 'true' }, world: FUND_WORLD, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1000 });
  await supportOn();
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'done');
  const s = await supportOf(a);
  assert.deepEqual([s.on, s.mode, s.startQuote, s.feesInQuote, s.outQuote], [true, 'paper', 1000, 2, 0]);
  const live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, 2);
  near(live.dayStartCapitalQuote, 1002, 'the day start');
  // A paper start keeps the live peak as without support mode (interpretation 13; claim.support.test.js pins it).
  assert.equal(live.peakCapitalQuote, 1002, 'a paper start: the booking moves the live peak by the amount, as today');
});

test('the drawdown kill turns support mode off in the same write', async () => {
  const a = await agentFor({ env: SUPPORT_ENV });
  await supportOn();
  await lock(a);
  await a.agent.tick();
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 }); // 20% under the peak
  a.clock.advance(5000);
  const at = new Date(a.clock.now());
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.kill.by, 'agent');
  assert.deepEqual([state.support.on, state.support.offReason, state.support.offAt], [false, 'kill', at]);
  assert.deepEqual((await supportEvents()).map((e) => e.data.support.offReason), [null, 'kill']);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('the fee-recipient kill turns support mode off in the same write', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', SUPPORT_MODE_ALLOWED: 'true' }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await supportOn();
  await lock(a);
  await a.agent.tick();
  assert.deepEqual([(await supportOf(a)).on, (await supportOf(a)).mode], [true, 'live']);
  a.world.state.recipient = trading.address;
  a.clock.advance(10 * 60_000);
  await lock(a);
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.match(state.kill.reason, /fee recipient .*trading wallet/);
  assert.deepEqual([state.support.on, state.support.offReason], [false, 'kill']);
  assert.equal(await statusCount('recipient_is_trading'), 1);
  assert.deepEqual((await supportEvents()).map((e) => e.data.support.offReason), [null, 'kill']);
});

test('a switch from paper to live turns support mode off (mode_changed): its start was the paper row\'s capital', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', SUPPORT_MODE_ALLOWED: 'true' } });
  a.world.setHype(trading.address, 1000n * E18);
  await supportOn();
  await lock(a);
  await a.agent.tick();
  assert.equal((await supportOf(a)).mode, 'paper');
  await patchState(db, { 'switches.swaps': true });
  a.clock.advance(5000);
  await a.agent.tick();
  const s = await supportOf(a);
  assert.deepEqual([s.on, s.offReason], [false, 'mode_changed']);
});
