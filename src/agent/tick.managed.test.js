'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { agentFor, setupDb, lock, traderA, traderB, sendCalls, seedPaper, E18 } = require('../../test/helpers/agentHarness');
const { getPortfolio } = require('../db/portfolio');
const { statusView } = require('../api/serialize');

let db;
setupDb((value) => { db = value; });

const env = {
  STRATEGY_MODE: 'candle', MANAGED_TRADING_MODE: 'trade', MANAGED_PAPER_FEE_QUOTE: '40',
  DEPTH_EVERY_TICKS: '1', BURN_PCT: '0',
};

async function tick(a) {
  await lock(a);
  await a.agent.tick();
}

function outside(a, trader, side, mid, quote = 100) {
  a.world.setMid(mid);
  a.world.externalSwap({ trader, side, quote });
}

const decisions = () => db.collection('decisions').find().sort({ id: 1 }).toArray();

test('managed observe records a candidate without activating funds or trading', async () => {
  const a = await agentFor({ env: { ...env, MANAGED_TRADING_MODE: 'observe' } });
  outside(a, traderA, 'buy', 0.001);
  await tick(a);
  const state = await db.collection('state').findOne({ _id: 'agent' });
  const status = statusView({ config: a.config, state, nowMs: a.clock.now() });
  assert.equal(status.managed.profile, 'observe');
  assert.equal(status.managed.candidate, 'wait');
  assert.equal(status.managed.buyEligible, false);
  assert.equal((await decisions()).at(-1).proposal.reason, 'managed_observe');
  assert.equal((await getPortfolio(db, 'paper')).managed, undefined);
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.deepEqual(sendCalls(a.world), []);
});

test('managed paper trades share the normal checks and book one recovery buy and a gradual 2x exit', async () => {
  const a = await agentFor({ env });
  outside(a, traderA, 'buy', 0.001);
  await tick(a);
  a.clock.advance(22 * 3600_000);
  outside(a, traderB, 'sell', 0.00060);
  await tick(a);
  assert.equal(await db.collection('trades').countDocuments(), 0);

  a.clock.advance(85 * 60_000);
  outside(a, traderA, 'buy', 0.000620);
  await tick(a);
  for (let n = 0; n < 37; n += 1) {
    a.clock.advance(60_000);
    if (n === 20) outside(a, traderB, 'buy', 0.000621);
    await tick(a);
  }
  const buys = await db.collection('trades').find({ side: 'buy' }).toArray();
  const entry = (await decisions()).find((d) => d.id === buys[0]?.decisionId);
  const saved = await db.collection('state').findOne({ _id: 'agent' });
  assert.equal(buys.length, 1, JSON.stringify({
    coverage: saved.managedCoverage, market: saved.managedTrading?.market,
    decisions: (await decisions()).slice(-3).map((d) => [d.proposal?.reason, d.managed?.buyReason, d.checks?.filter((x) => !x.ok)]),
    swaps: await db.collection('swaps').find().project({ blockTime: 1, blockNumber: 1, priceAfter: 1, _id: 0 }).toArray(),
    warnings: a.log.lines.filter((line) => line.level === 'warn').slice(-6).map((line) => line.message),
  }));
  assert.ok(entry.checks.every((check) => check.ok));
  assert.equal(entry.proposal.managed.kind, 'entry');
  const bought = (await getPortfolio(db, 'paper')).managed;
  assert.equal(bought.lastEntryEpisodeId, entry.proposal.managed.episodeId);
  assert.ok(BigInt(bought.availableQuoteRaw) >= 30n * E18);

  for (let n = 0; n < 35; n += 1) {
    a.clock.advance(60_000);
    if (n === 0 || n === 3) outside(a, n === 3 ? traderB : traderA, 'buy', 0.00140);
    await tick(a);
  }
  const sells = await db.collection('trades').find({ side: 'sell' }).toArray();
  assert.equal(sells.length, 1, JSON.stringify((await decisions()).slice(-3).map((d) => [d.proposal?.reason, d.managed?.sellReason, d.checks?.filter((x) => !x.ok)])));
  assert.ok(BigInt(sells[0].tokenRaw) <= BigInt(bought.tokenRaw) / 10n);
  const after = (await getPortfolio(db, 'paper')).managed;
  assert.equal(after.availableQuoteRaw, bought.availableQuoteRaw, 'proceeds are not creator revenue');
  assert.equal(after.lastSellSec, sells[0].blockTime);
  assert.deepEqual(sendCalls(a.world), []);
});

test('managed paper starts without fee funds unless a simulated allocation is configured', async () => {
  const a = await agentFor({ env: { ...env, MANAGED_PAPER_FEE_QUOTE: '0' } });
  outside(a, traderA, 'buy', 0.001);
  await tick(a);
  assert.equal((await getPortfolio(db, 'paper')).managed.availableQuoteRaw, '0');
  assert.equal((await decisions()).at(-1).proposal.reason, 'managed_fee_funds_low');
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('managed quiet swaps vary the buy run, with an outside buy pausing the cycle', async () => {
  const a = await agentFor({ env: {
    ...env, MANAGED_QUIET_SWAP_QUOTE: '0.05', MIN_TRADE_QUOTE: '0.01',
    OPPOSITE_SIDE_GAP_SEC: '300', MANAGED_QUIET_INTERVAL_MIN_SEC: '60', MANAGED_QUIET_INTERVAL_MAX_SEC: '60',
    MANAGED_PORTFOLIO_LOSS_STOPS: 'false',
  } });
  await seedPaper({ dayStartCapitalQuote: 2000, peakCapitalQuote: 2000 });
  const orders = () => db.collection('trades').find().sort({ id: 1 }).toArray();
  const nextMinute = async () => {
    a.clock.advance(60_000);
    await tick(a);
  };
  outside(a, traderA, 'buy', 0.001);
  await tick(a);
  for (let minute = 0; minute < 29; minute += 1) await nextMinute();
  assert.equal((await orders()).length, 0);
  for (let attempt = 0; attempt < 8 && !(await orders()).length; attempt += 1) await nextMinute();
  const [first] = await orders();
  assert.equal(first?.side, 'buy', JSON.stringify((await decisions()).slice(-3)));
  assert.ok(BigInt(first.quoteRaw) <= E18 / 20n);
  const held = (await getPortfolio(db, 'paper')).managed;
  assert.equal(held.quiet.tokenRaw, first.tokenRaw);
  assert.equal(held.quiet.buys, 1);
  assert.equal(held.tokenRaw, '0');

  a.clock.advance(60_000);
  outside(a, traderB, 'buy', 0.001);
  await tick(a);
  for (let minute = 0; minute < 29; minute += 1) await nextMinute();
  assert.equal((await orders()).length, 1);
  for (let attempt = 0; attempt < 8 && (await orders()).length === 1; attempt += 1) await nextMinute();
  const [, second] = await orders();
  assert.ok(second, JSON.stringify((await decisions()).slice(-3)));
  a.clock.advance(30_000);
  await tick(a);
  assert.equal((await orders()).length, 2);
  await nextMinute();
  const [, , third] = await orders();
  assert.ok(third, JSON.stringify((await decisions()).slice(-3)));
  const gapSec = third.blockTime - second.blockTime;
  assert.ok(gapSec >= 60 && gapSec < 180, `quiet fill gap was ${gapSec} seconds`);
  for (let attempt = 0; attempt < 8 && (await orders()).length < 7; attempt += 1) await nextMinute();
  const trades = await orders();
  const firstSell = trades.findIndex((trade) => trade.side === 'sell');
  assert.ok(firstSell >= 1 && firstSell <= 3, JSON.stringify(trades.map((trade) => trade.side)));
  const nextBuy = trades.findIndex((trade, index) => index > firstSell && trade.side === 'buy');
  assert.ok(nextBuy > firstSell);
  const tokenSum = (list) => list.reduce((sum, trade) => sum + BigInt(trade.tokenRaw), 0n);
  assert.equal(tokenSum(trades.slice(firstSell, nextBuy)), tokenSum(trades.slice(0, firstSell)));
  const fills = (await decisions()).filter((x) => x.outcome === 'paper_filled');
  for (const row of fills) {
    assert.equal(row.proposal.managed.kind, 'quiet');
    assert.ok(row.checks.some((check) => check.code === 'volume_share' && check.ok));
    assert.ok(!row.checks.some((check) => ['daily_loss', 'drawdown'].includes(check.code)));
  }
  assert.deepEqual(sendCalls(a.world), []);
});

test('managed quiet sizing can use a fixed 40% with a matching fee cap', async () => {
  const a = await agentFor({ env: {
    ...env, MANAGED_PAPER_FEE_QUOTE: '0.2', MANAGED_QUIET_SWAP_QUOTE: '0.1', MIN_TRADE_QUOTE: '0.01',
    MANAGED_QUIET_SIZE_MIN_PCT: '40', MANAGED_QUIET_SIZE_MAX_PCT: '40', MANAGED_QUIET_FEE_CAP_PCT: '40',
    MANAGED_QUIET_INTERVAL_MIN_SEC: '60', MANAGED_QUIET_INTERVAL_MAX_SEC: '60',
  } });
  const orders = () => db.collection('trades').find().sort({ id: 1 }).toArray();
  outside(a, traderA, 'buy', 0.001);
  await tick(a);
  let batch = await orders();
  for (let minute = 0; minute < 45 && !batch.some((t) => t.side === 'sell'); minute += 1) {
    a.clock.advance(60_000);
    await tick(a);
    batch = await orders();
  }
  const firstSell = batch.findIndex((trade) => trade.side === 'sell');
  assert.ok(firstSell >= 1 && firstSell <= 3, JSON.stringify((await decisions()).slice(-2)));
  let credit = E18 / 5n;
  let inventory = 0n;
  for (const buy of batch.slice(0, firstSell)) {
    const quote = BigInt(buy.quoteRaw);
    assert.equal(quote, (credit - E18 / 100n) * 2n / 5n);
    credit -= quote;
    inventory += BigInt(buy.tokenRaw);
  }
  const sold = BigInt(batch[firstSell].tokenRaw);
  assert.equal(sold, inventory * 2n / 5n);
  assert.deepEqual(sendCalls(a.world), []);
});
