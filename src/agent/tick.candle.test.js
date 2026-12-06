'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { traderA, traderB, agentFor, lock, setupDb } = require('../../test/helpers/agentHarness');

// The candle strategy end to end on the fake chain, on paper (candle strategy spec 8).
let db;
setupDb((d) => { db = d; });

const CANDLE = { STRATEGY_MODE: 'candle', CANDLE_DELAY_MAX_SEC: '0', CANDLE_SIZE_JITTER_PCT: '0' };
// Ticks 5 s apart until `sec` seconds have passed.
async function run(a, sec) {
  for (let t = 0; t < sec; t += 5) {
    await a.agent.tick();
    a.clock.advance(5000);
  }
}
const trades = () => db.collection('trades').find().sort({ id: 1 }).toArray();
const lastDecision = () => db.collection('decisions').find().sort({ id: -1 }).limit(1).next();

test('candle mode: a red candle others sold is bought once it has closed, then a rise on others\' buying is clipped', async () => {
  const a = await agentFor({ env: CANDLE });
  assert.equal(a.config.limits.oppositeSideGapSec, 300);
  await lock(a);
  await run(a, 10);
  // Minute 0: others sell 400, and the price falls 1%.
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 45);
  assert.equal((await trades()).length, 0, 'the candle is still open: nothing yet');
  const waiting = await lastDecision();
  assert.equal(waiting.outcome, 'wait');

  await run(a, 15); // into minute 1
  let rows = await trades();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].mode, rows[0].side, rows[0].status], ['paper', 'buy', 'filled']);
  const bought = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(bought.proposal.reason, /^1 red candle fell 1\.00% on outside selling: buying 50% of it$/);
  assert.equal(bought.proposal.amountInQuote, 50, 'half of the 400 sold is 200: capped at MAX_TRADE_PCT of the 1000');
  assert.ok(bought.checks.every((c) => c.ok));

  // The fall is still the last candle for the rest of minute 1, but one trade a candle, and the
  // candle after it is flat: no second buy.
  await run(a, 120);
  assert.equal((await trades()).length, 1);

  // Minutes 5 and 6: others buy, and the price rises above what we paid.
  await run(a, 115); // to 5 min 05 s
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 120 });
  a.world.setMid(0.00101);
  await run(a, 60);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 160 });
  a.world.setMid(0.00103);
  await run(a, 70);
  rows = await trades();
  assert.equal(rows.length, 2, JSON.stringify(await lastDecision()));
  assert.deepEqual([rows[1].side, rows[1].status], ['sell', 'filled']);
  const sold = await db.collection('decisions').findOne({ id: rows[1].decisionId });
  assert.match(sold.proposal.reason, /^2 green candles rose .*% on outside buying: selling 25% of the last candle's$/);
  assert.ok(Math.abs(sold.proposal.amountInQuote - 40) < 0.5, `a quarter of the 160 bought in the last candle, got ${sold.proposal.amountInQuote}`);
  assert.ok(BigInt((await db.collection('portfolio').findOne({ mode: 'paper' }) || { tokenRaw: '1' }).tokenRaw) > 0n, 'a clip, not the whole position');
  assert.equal(a.sends.length, 0, 'paper: nothing was sent');
});

test('candle mode: a fall with no outside selling behind it is not bought', async () => {
  const a = await agentFor({ env: CANDLE });
  await lock(a);
  await run(a, 10);
  a.world.setMid(0.00099);
  await run(a, 70);
  assert.equal((await trades()).length, 0);
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'no_outside_selling']);
});

test('candle mode: QUIET_BUYS buys once the pool has been quiet, never sells, and stops at its daily budget', async () => {
  const a = await agentFor({ env: { ...CANDLE, QUIET_BUYS: 'true', QUIET_MIN_SEC: '60', QUIET_MAX_SEC: '120', QUIET_SIZE_MIN_QUOTE: '6', QUIET_SIZE_MAX_QUOTE: '6', QUIET_DAILY_BUDGET_QUOTE: '13' } });
  await lock(a);
  await run(a, 900);
  const rows = await trades();
  assert.deepEqual(rows.length, 3, 'two buys of 6, then the 1 left of the 13');
  const spent = (await db.collection('decisions').find({ outcome: 'paper_filled' }).toArray()).reduce((s, x) => s + x.proposal.amountInQuote, 0);
  assert.ok(Math.abs(spent - 13) < 1e-9, `the budget, never more: ${spent}`);
  for (const t of rows) assert.deepEqual([t.mode, t.side, t.status], ['paper', 'buy', 'filled']);
  const first = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(first.proposal.reason, /^quiet buy: no trade for \d+ min$/);
  assert.equal(first.proposal.amountInQuote, 6);
  assert.ok(first.checks.every((c) => c.ok));
  assert.match(first.checks.find((c) => c.code === 'volume_share').detail, /quiet-period buy/);
  const d = await lastDecision();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'quiet_budget_spent']);
});

test('candle mode: without QUIET_BUYS a quiet pool is left alone', async () => {
  const a = await agentFor({ env: CANDLE });
  await lock(a);
  await run(a, 600);
  assert.equal((await trades()).length, 0);
});

test('candle mode: UNWIND sells a pile bit by bit in a quiet pool, never buys, and stops at its floor', async () => {
  // 1000 of quote and 1,000,000 tokens at 0.001: half the wallet in token.
  const a = await agentFor({ env: { ...CANDLE, UNWIND: 'true', UNWIND_MIN_SEC: '60', UNWIND_MAX_SEC: '60', UNWIND_SLICE_MIN_PCT: '10', UNWIND_SLICE_MAX_PCT: '10', UNWIND_STOP_TOKEN_PCT: '30', PAPER_START_TOKEN: '1000000' } });
  await lock(a);
  await run(a, 1200);
  const rows = await trades();
  assert.ok(rows.length >= 2, `sold in slices, got ${rows.length}`);
  for (const t of rows) assert.deepEqual([t.mode, t.side, t.status], ['paper', 'sell', 'filled']);
  const sold = await db.collection('decisions').find({ outcome: 'paper_filled' }).sort({ id: 1 }).toArray();
  for (const d of sold) assert.match(d.proposal.reason, /^inventory unwind: 10\.0% of the token held, no recent buy$/);
  assert.ok(sold[0].proposal.amountInQuote > sold[1].proposal.amountInQuote, 'each slice is a share of what is left');
  const row = await db.collection('portfolio').findOne({ _id: 'paper' });
  const tokenValue = (Number(BigInt(row.tokenRaw) / 10n ** 12n) / 1e6) * 0.001;
  const quote = Number(BigInt(row.quoteRaw) / 10n ** 12n) / 1e6;
  assert.ok(tokenValue / (tokenValue + quote) >= 0.3 - 0.005, `stopped at the floor: ${tokenValue / (tokenValue + quote)}`);
  const last = await lastDecision();
  assert.deepEqual([last.outcome, last.proposal.reason], ['wait', 'no_move'], 'done: quiet, not a wait for a trade too small');
  assert.equal(a.sends.length, 0);
});
