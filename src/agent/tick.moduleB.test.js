'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { traderA, traderB, agentFor, lock, setupDb, statusCount } = require('../../test/helpers/agentHarness');
const { insertCommand } = require('../db/commands');

// Module B's modes in the tick, end to end on the fake chain, on paper (Module B plan, Task 8;
// V2.0 8.2, 8.3, 8.9 rules 3 and 5, 16.6). The clock starts at 12:00:00 UTC.
let db;
setupDb((d) => { db = d; });

// The candle strategy as tick.candle.test.js runs it, then the same with Module B on. Ticks a
// minute apart probe the depth on every tick: an older probe is stale, the market state is then
// unknown, and that is a RISK cause.
const CANDLE = { STRATEGY_MODE: 'candle', CANDLE_DELAY_MAX_SEC: '0', CANDLE_SIZE_JITTER_PCT: '0', DEPTH_EVERY_TICKS: '1' };
// B_MODES=true needs a flow minimum (Task 1): 0.5, V2.0's B_MIN_FLOW_HYPE.
const MODES = { ...CANDLE, B_MODES: 'true', CANDLE_MIN_FLOW_QUOTE: '0.5' };
// A young pool reads LOW under WARMUP (an L1 not yet known, or under 3 swaps in 30 minutes), so with
// the owner's default (B_LOW_SHARE_SCALE_PCT=0) WARMUP buys nothing. V2.0's 50 lets it buy at half size.
const MODES_LOW50 = { ...MODES, B_LOW_SHARE_SCALE_PCT: '50' };
const OPERATOR = 'ab12cd34';
// Ticks `stride` seconds apart until `sec` seconds have passed.
async function run(a, sec, stride = 5) {
  for (let t = 0; t < sec; t += stride) {
    await a.agent.tick();
    a.clock.advance(stride * 1000);
  }
}
const at = (hhmm) => Date.parse(`2026-12-01T${hhmm}:00Z`) / 1000;
const trades = () => db.collection('trades').find().sort({ id: 1 }).toArray();
const lastDecision = () => db.collection('decisions').find().sort({ id: -1 }).limit(1).next();
const stored = async () => ((await db.collection('state').findOne({ _id: 'agent' })) || {}).moduleB;
const moduleBLines = (a) => a.log.lines.map((l) => l.message).filter((x) => x.startsWith('module B'));
// Others sell 400 in this block, and the price falls to `mid`.
function dip(a, mid) {
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(mid);
}
// The agent from 12:00 to `untilMin` minutes later, a tick a minute. One small outside buy first:
// with a swap stored, the tape is whole from the first tick.
async function startedFor(env, untilMin) {
  const a = await agentFor({ env });
  await lock(a);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 20 });
  await run(a, untilMin * 60, 60);
  return a;
}
// 12:00 to 12:36, then a dip at 12:37:10, bought once its candle has closed (12:38:00).
async function dipAt1237(env) {
  const a = await startedFor(env, 37);
  await run(a, 10);
  dip(a, 0.00099);
  await run(a, 55);
  return a;
}

test('B_MODES on, B_LOW_SHARE_SCALE_PCT 50: RISK (restart) until the 30-minute window is covered, 5 minutes more, then WARMUP buys a dip at half size', async () => {
  const a = await dipAt1237(MODES_LOW50);
  const doc = await stored();
  assert.deepEqual([doc.mode, doc.since, doc.tradeFromSec], ['warmup', new Date(at('12:36') * 1000), at('12:36')], 'covered from 12:31, held to 12:36');
  const rows = await trades();
  assert.equal(rows.length, 1);
  const bought = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(bought.proposal.reason, /^1 red candle fell 1\.00% on outside selling: buying 50% of it \(warmup: 50% size\)$/);
  assert.equal(bought.proposal.amountInQuote, 25, 'B_WARMUP_SCALE_PCT 50 of the 50 bought with B_MODES off (test 2)');
  assert.ok(bought.checks.every((c) => c.ok));
  assert.deepEqual(bought.moduleB, { mode: 'warmup', group: null, causes: [] });
  const before = await db.collection('decisions').find({ at: { $lt: new Date(at('12:36') * 1000) } }).toArray();
  assert.ok(before.length > 0);
  for (const d of before) assert.deepEqual([d.outcome, d.moduleB.mode, d.moduleB.group], ['wait', 'risk', 'stop']);
  assert.equal(await statusCount('module_b'), 2);
  assert.deepEqual(moduleBLines(a), ['module B: start -> risk (stop: restart)', 'module B: risk -> warmup']);
});

test('B_MODES off: the same dip is bought in full, and nothing of Module B is stored, written or sent', async () => {
  const a = await dipAt1237(CANDLE);
  const rows = await trades();
  assert.equal(rows.length, 1);
  const bought = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(bought.proposal.reason, /^1 red candle fell 1\.00% on outside selling: buying 50% of it$/);
  assert.equal(bought.proposal.amountInQuote, 50);
  assert.equal(await db.collection('decisions').countDocuments({ moduleB: { $exists: true } }), 0);
  assert.equal(await stored(), undefined);
  assert.equal(await statusCount('module_b'), 0);
  assert.deepEqual(moduleBLines(a), []);
});

test('B_MODES on with the owner\'s defaults: the pool under WARMUP reads LOW, so the same dip is not bought (Module B plan, "Spec points" 14)', async () => {
  await dipAt1237(MODES);
  assert.equal((await trades()).length, 0);
  const last = await lastDecision();
  assert.deepEqual([last.outcome, last.proposal.reason, last.moduleB.mode], ['wait', 'buys_off', 'warmup']);
  const doc = await stored();
  assert.deepEqual([doc.mode, doc.market.below], ['warmup', 'low']);
});

test('a trade Module B shrank is checked at its full size first: volume_share refuses the full 50, so its half is not traded either ("Spec points" 24)', async () => {
  // Others traded 420 in the hour (20 + 300 + 100). At MAX_VOLUME_SHARE_PCT 8 a buy of 50 would be
  // 50 / 470 = 10.6% of it: refused. Its WARMUP half, 25 / 445 = 5.6%, would pass on its own.
  await dipAt1237({ ...MODES_LOW50, MAX_VOLUME_SHARE_PCT: '8' });
  assert.equal((await trades()).length, 0);
  const last = await lastDecision();
  assert.equal(last.outcome, 'blocked');
  assert.equal(last.proposal.amountInQuote, 50);
  assert.match(last.proposal.reason, /^1 red candle fell 1\.00% on outside selling: buying 50% of it$/);
  assert.equal(last.moduleB.mode, 'warmup');
  assert.deepEqual(last.checks.filter((c) => !c.ok).map((c) => c.code), ['volume_share']);
});

test('16.6: a pause is RISK (Stop); after the resume, 5 minutes with no cause; a candle from before then is never traded (V2.0 8.9 rule 3)', async () => {
  const a = await startedFor(MODES_LOW50, 40); // WARMUP from 12:36
  await insertCommand(db, { type: 'pause', body: { reason: 'failed transactions' }, by: OPERATOR });
  await run(a, 10 * 60, 60); // 12:40 to 12:49
  const paused = await stored();
  assert.deepEqual([paused.mode, paused.group, paused.causes], ['risk', 'stop', ['paused']]);
  assert.equal(await db.collection('decisions').countDocuments({ at: { $gte: new Date(at('12:40') * 1000) } }), 0, 'paused: no decision, no trade');
  await insertCommand(db, { type: 'resume', body: {}, by: OPERATOR });
  await run(a, 4 * 60, 60); // 12:50 to 12:53: no cause since 12:50, held
  await run(a, 10);
  dip(a, 0.00099); // 12:54:10, still in the hold
  await run(a, 50);
  assert.equal((await stored()).mode, 'risk');
  await run(a, 5); // 12:55:00: the hold is over, and the 12:54 candle has just closed
  const back = await stored();
  assert.deepEqual([back.mode, back.causes, back.tradeFromSec], ['warmup', [], at('12:55')]);
  const missed = await lastDecision();
  assert.deepEqual([missed.outcome, missed.proposal.reason, missed.moduleB.mode], ['wait', 'missed_candles', 'warmup']);
  await run(a, 65); // to 12:56:05: the 12:55 candle is flat
  assert.equal((await lastDecision()).proposal.reason, 'no_move');
  dip(a, 0.00098); // 12:56:10: a fresh candle
  await run(a, 55);
  const rows = await trades();
  assert.equal(rows.length, 1, 'the fresh dip only');
  const bought = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(bought.proposal.reason, /^1 red candle fell 1\.01% on outside selling: buying 50% of it \(warmup: 50% size\)$/);
  assert.equal(bought.proposal.amountInQuote, 25);
  assert.equal(bought.at.getTime(), at('12:57') * 1000);
  assert.deepEqual(moduleBLines(a), [
    'module B: start -> risk (stop: restart)', 'module B: risk -> warmup', 'module B: warmup -> risk (stop: paused)', 'module B: risk -> warmup',
  ]);
  assert.equal(await statusCount('module_b'), 4);
});

// Final review, Important 2 (Task 2's and Task 8's open item): the tick builds the step with every
// wallet organic flow leaves out. The fee wallet is only in the tick's own list (tick.js
// excludedWallets), so a step built with `excluded: []` or config.excludedWallets fails here.
const { fee } = require('../../test/helpers/agentHarness');

test('B_MODES on: the owner\'s, EXCLUDED_WALLETS\' and the fee wallet\'s swaps are no organic flow in the mode\'s inputs', async () => {
  const OWNER_WALLET = '0x0000000000000000000000000000000000000e01';
  const DEV_WALLET = '0x0000000000000000000000000000000000000d02';
  const a = await agentFor({ env: { ...MODES, OWNER_ADDRESS: OWNER_WALLET, EXCLUDED_WALLETS: DEV_WALLET }, withFee: true });
  await lock(a);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 20 }); // 12:00: the tape is whole from the first tick
  await run(a, 20 * 60, 60); // 12:00 to 12:19
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 30 });
  a.world.externalSwap({ trader: OWNER_WALLET, side: 'buy', quote: 100 });
  a.world.externalSwap({ trader: DEV_WALLET, side: 'sell', quote: 70 });
  a.world.externalSwap({ trader: fee.address, side: 'sell', quote: 50 });
  await run(a, 13 * 60, 60); // 12:20 to 12:32: the last tick reads the window [12:02, 12:32)
  const doc = await stored();
  assert.equal(doc.inputs.at, at('12:32'));
  const inWindow = await db.collection('swaps').find({ blockTime: { $gte: at('12:02'), $lt: at('12:32') } }).toArray();
  const traders = inWindow.map((s) => s.trader.toLowerCase()).sort();
  assert.deepEqual(traders, [traderA, OWNER_WALLET, DEV_WALLET, fee.address.toLowerCase()].sort(), 'all four swaps are in the window');
  const bought = inWindow.find((s) => s.trader.toLowerCase() === traderA).quote;
  assert.deepEqual([doc.inputs.v30, doc.inputs.n30, doc.inputs.sellers30, doc.inputs.ns30], [bought, 1, 0, -bought], 'the stranger\'s buy alone');
});
