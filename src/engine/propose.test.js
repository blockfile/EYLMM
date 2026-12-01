'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildProposal } = require('./propose');
const { poolInfoFixture, routerRpc } = require('../../test/helpers/poolFixture');

const E18 = 10n ** 18n;
const poolInfo = poolInfoFixture();
const poolRead = { blockNumber: 4242, blockTime: 1_800_000_000, sqrtPriceX96: 0n, tick: 0, activeLiquidity: 0n, totalFee: 10000, creatorFee: 5000, buyFee: 10000, earlyBuyFeeUntil: 0, mid: 0.001 };
const ENGINE = { refHalflifeMin: 30, edgeBps: 50, targetTokenPct: 50, minTradeQuote: '0.1', slippageBps: 50, deadlineSec: 60 };
// Mid 0.001, a 1% fee and exactly 100 bps of impact at any size.
const quote = (side, amountIn) => (side === 'buy' ? (amountIn * 9801n) / 10n : (amountIn * 9801n) / 10_000_000n);
const signal = (o = {}) => ({ action: 'buy', reason: 'test', d: -0.05, t: 0.025, sizeQuote: 1, state: 'calm', ...o });
const balances = (tokens = 5000n) => ({ quoteRaw: 50n * E18, tokenRaw: tokens * E18, hypeRaw: 50n * E18 });
const propose = (rpc, o = {}) => buildProposal({ rpc, poolInfo, poolRead, signal: signal(), balances: balances(), engine: ENGINE, ...o });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test('a wait signal is a wait proposal with zero amounts and no quote', async () => {
  const { rpc, quotes } = routerRpc({ quote });
  const p = await propose(rpc, { signal: signal({ action: 'wait', reason: 'inside_band', sizeQuote: 0 }) });
  assert.equal(p.action, 'wait');
  assert.equal(p.reason, 'inside_band');
  assert.equal(p.amountInRaw, 0n);
  assert.equal(p.expectedOutRaw, 0n);
  assert.equal(p.minOutRaw, 0n);
  assert.equal(p.blockNumber, 4242);
  assert.equal(p.state, 'calm');
  assert.equal(quotes.length, 0);
});

test('a buy spends sizeQuote of the quote, quoted at the read block, with slippage and impact', async () => {
  const { rpc, quotes } = routerRpc({ quote });
  const p = await propose(rpc);
  assert.equal(p.action, 'buy');
  assert.equal(p.amountInRaw, E18);
  assert.equal(p.amountInQuote, 1);
  assert.equal(p.expectedOutRaw, 980_100_000_000_000_000_000n);
  assert.equal(p.minOutRaw, (980_100_000_000_000_000_000n * 9950n) / 10000n);
  close(p.impactBps, 100);
  assert.equal(BigInt(quotes[0].blockTag), 4242n);
  assert.equal(quotes[0].side, 'buy');
  assert.equal(p.blockTime, poolRead.blockTime);
  assert.equal(p.feePips, 10000);
  assert.equal(p.d, -0.05);
  assert.equal(p.t, 0.025);
});

test('a sell converts sizeQuote to tokens at mid', async () => {
  const { rpc, quotes } = routerRpc({ quote });
  const p = await propose(rpc, { signal: signal({ action: 'sell', d: 0.05 }) });
  assert.equal(p.amountInRaw, 1000n * E18);
  close(p.amountInQuote, 1);
  assert.equal(p.expectedOutRaw, 980_100_000_000_000_000n);
  close(p.impactBps, 100);
  assert.equal(quotes[0].side, 'sell');
  assert.equal(p.feePips, 10000);
});

test('a sell is capped at the token balance', async () => {
  const { rpc } = routerRpc({ quote });
  const p = await propose(rpc, { signal: signal({ action: 'sell' }), balances: balances(400n) });
  assert.equal(p.amountInRaw, 400n * E18);
  close(p.amountInQuote, 0.4);
});

test('a sell with no tokens waits, and one capped below MIN_TRADE_QUOTE waits, both without a quote', async () => {
  const { rpc, quotes } = routerRpc({ quote });
  assert.equal((await propose(rpc, { signal: signal({ action: 'sell' }), balances: balances(0n) })).reason, 'no_tokens');
  const capped = await propose(rpc, { signal: signal({ action: 'sell' }), balances: balances(400n), engine: { ...ENGINE, minTradeQuote: '0.5' } });
  assert.equal(capped.action, 'wait');
  assert.equal(capped.reason, 'below_min_trade');
  assert.equal(quotes.length, 0);
});

test('a buy carries the buy fee it pays, which is higher inside an anti-snipe window', async () => {
  const { rpc } = routerRpc({ quote });
  const p = await propose(rpc, { poolRead: { ...poolRead, buyFee: 30000 } });
  assert.equal(p.feePips, 30000);
});

test('a buy of 0.1 quote is exactly 0.1 in raw units, not rounded up by the double', async () => {
  const { rpc } = routerRpc({ quote });
  const p = await propose(rpc, { signal: signal({ sizeQuote: 0.1 }) });
  assert.equal(p.amountInRaw, 10n ** 17n);
});

test('a buy sized at exactly MAX_TRADE_QUOTE never exceeds that cap in raw units', async () => {
  const { toRaw } = require('../market/price');
  const { rpc } = routerRpc({ quote });
  const cap = 50.1;
  const p = await propose(rpc, { signal: signal({ sizeQuote: cap }) });
  assert.ok(p.amountInRaw <= toRaw(cap, poolInfo.quoteDecimals), `${p.amountInRaw} exceeds the cap`);
  assert.equal(p.amountInRaw, toRaw(cap, poolInfo.quoteDecimals));
});
