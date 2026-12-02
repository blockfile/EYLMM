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

// The pure parts of buildProposal, which the learner's replay (src/learn/replay/run.js) calls too.
const { orderSize, minOutOf, tradeProposal, waitProposal } = require('./propose');

test('orderSize: a buy spends sizeQuote of the quote; a sell its worth in tokens at mid, at most the tokens held; nothing to trade, or under MIN_TRADE_QUOTE, waits', () => {
  const size = (o, tokenRaw = 5000n * E18, engine = ENGINE) => orderSize({ signal: signal(o), mid: 0.001, tokenRaw, poolInfo, engine });
  assert.deepEqual(size({}), { amountInRaw: E18, amountInQuote: 1 });
  assert.deepEqual(size({ action: 'sell' }), { amountInRaw: 1000n * E18, amountInQuote: 1 });
  assert.deepEqual(size({ action: 'sell' }, 400n * E18), { amountInRaw: 400n * E18, amountInQuote: 0.4 });
  assert.deepEqual(size({ action: 'sell' }, 400n * E18, { ...ENGINE, minTradeQuote: '0.5' }), { wait: 'below_min_trade' });
  assert.deepEqual(size({ action: 'sell' }, 0n), { wait: 'no_tokens' });
  assert.deepEqual(size({ action: 'sell' }, '400000000000000000000'), { amountInRaw: 400n * E18, amountInQuote: 0.4 }, 'a stored decimal string');
  assert.deepEqual(size({ sizeQuote: 0.05 }), { wait: 'below_min_trade' });
  assert.deepEqual(size({ sizeQuote: 0 }), { wait: 'below_min_trade' });
});

test('minOutOf: the expected out less SLIPPAGE_BPS, rounded down', () => {
  assert.equal(minOutOf(1000n, 50), 995n);
  assert.equal(minOutOf(999n, 50), 994n);
  assert.equal(minOutOf('1000', 0), 1000n);
});

test('buildProposal is orderSize, the quote at the read block, then tradeProposal (or waitProposal)', async () => {
  const { rpc } = routerRpc({ quote });
  for (const s of [signal(), signal({ action: 'sell' })]) {
    const order = orderSize({ signal: s, mid: poolRead.mid, tokenRaw: balances().tokenRaw, poolInfo, engine: ENGINE });
    const expectedOutRaw = quote(s.action, order.amountInRaw);
    assert.deepEqual(await propose(rpc, { signal: s }), tradeProposal({ signal: s, poolRead, poolInfo, order, expectedOutRaw, engine: ENGINE }));
  }
  const sell = tradeProposal({ signal: signal({ action: 'sell' }), poolRead: { ...poolRead, buyFee: 30000 }, poolInfo, order: { amountInRaw: E18, amountInQuote: 0.001 }, expectedOutRaw: 1000n, engine: ENGINE });
  assert.equal(sell.feePips, 10000, 'a sell pays the total fee, never the buy fee');
  assert.equal(sell.minOutRaw, 995n);
  const w = signal({ action: 'wait', reason: 'inside_band', sizeQuote: 0 });
  assert.deepEqual(await propose(rpc, { signal: w }), waitProposal(w, poolRead));
});

test('orderSize: a sell sized exactly at MIN_TRADE_QUOTE is not refused for the truncation of its raw amount', () => {
  const { toNum, toRaw } = require('../market/price');
  const mid = 9 / 7919;
  assert.ok(toNum(toRaw(10 / mid, 18), 18) * mid < 10, 'precondition: truncation lands the float under 10');
  const r = orderSize({ signal: signal({ action: 'sell', sizeQuote: 10 }), mid, tokenRaw: 10n ** 30n, poolInfo, engine: { ...ENGINE, minTradeQuote: '10' } });
  assert.equal(r.wait, undefined);
  assert.ok(r.amountInRaw > 0n);
});

{
  const { requoteProposal } = require('./propose');
  const { poolInfoFixture: fixture, routerRpc: router } = require('../../test/helpers/poolFixture');
  const RQ_E18 = 10n ** 18n;
  test('requoteProposal re-quotes a smaller amount at the read\'s block and says it was fit to own bands', async () => {
    const { rpc, quotes } = router({ quote: (side, amountIn) => amountIn * 990n });
    const read = { blockNumber: 4242, blockTime: 1_800_000_000, mid: 0.001, totalFee: 10000, buyFee: 10000 };
    const p = { action: 'buy', reason: 'd -2.00% beyond t 1.00%, skew 0.00', d: -0.02, t: 0.01, amountInRaw: 12n * RQ_E18, amountInQuote: 12, expectedOutRaw: 11880n * RQ_E18, minOutRaw: 0n, impactBps: 0, blockNumber: 4242, blockTime: 1_800_000_000, state: 'calm', feePips: 10000 };
    const out = await requoteProposal({ rpc, poolInfo: fixture(), poolRead: read, proposal: p, amountInRaw: 5n * RQ_E18, engine: { slippageBps: 50 } });
    assert.equal(BigInt(quotes[0].blockTag), 4242n);
    assert.equal(out.action, 'buy');
    assert.equal(out.amountInRaw, 5n * RQ_E18);
    assert.equal(out.amountInQuote, 5);
    assert.equal(out.expectedOutRaw, 4950n * RQ_E18);
    assert.equal(out.minOutRaw, (4950n * RQ_E18 * 9950n) / 10000n);
    assert.equal(out.reason, 'd -2.00% beyond t 1.00%, skew 0.00; fit to own bands');
    assert.equal(out.feePips, 10000);
  });
  test('requoteProposal re-quotes a sale: its tokens\' worth at mid, the total fee (never the buy fee), and its impact', async () => {
    // Mid 0.001, a 1% fee and exactly 100 bps of impact: 2000 tokens are worth 2 and fetch 1.9602.
    const { rpc, quotes } = router({ quote: (side, amountIn) => (amountIn * 9801n) / 10_000_000n });
    const read = { blockNumber: 4243, blockTime: 1_800_000_000, mid: 0.001, totalFee: 10000, buyFee: 30000 };
    const p = { action: 'sell', reason: 'd 2.00% beyond t 1.00%, skew 0.00', d: 0.02, t: 0.01, amountInRaw: 5000n * RQ_E18, amountInQuote: 5, expectedOutRaw: 4900n * 10n ** 15n, minOutRaw: 0n, impactBps: 0, blockNumber: 4243, blockTime: 1_800_000_000, state: 'calm', feePips: 10000 };
    const out = await requoteProposal({ rpc, poolInfo: fixture(), poolRead: read, proposal: p, amountInRaw: 2000n * RQ_E18, engine: { slippageBps: 50 } });
    assert.equal(quotes[0].side, 'sell');
    assert.equal(BigInt(quotes[0].blockTag), 4243n);
    assert.equal(out.action, 'sell');
    assert.equal(out.amountInRaw, 2000n * RQ_E18);
    assert.ok(Math.abs(out.amountInQuote - 2) < 1e-9, `amountInQuote ${out.amountInQuote} is not 2`);
    assert.equal(out.expectedOutRaw, 1_960_200_000_000_000_000n);
    assert.equal(out.minOutRaw, (1_960_200_000_000_000_000n * 9950n) / 10000n);
    assert.equal(out.feePips, 10000, 'a sale pays the total fee, never the buy fee');
    assert.ok(Math.abs(out.impactBps - 100) < 1e-6, `impactBps ${out.impactBps} is not 100`);
    assert.equal(out.reason, 'd 2.00% beyond t 1.00%, skew 0.00; fit to own bands');
  });
}
