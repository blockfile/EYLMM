'use strict';
// One pool's history for the backtest (spec part 3): Swap logs decoded the way src/market/ingest.js
// decodes them, the hook's fee paired, exact times for the replayed span. Logs are made with the real
// ABIs (encodeEventLog); the chain is the stub in test/helpers/backtestChain.js. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../scripts/backtest/history');
const { makeTimeline } = require('../scripts/backtest/chain');
const { midFromSqrt } = require('../src/market/price');
const { fakeChain, swapLog, feeLog } = require('./helpers/backtestChain');

const PM = '0x00000000000000000000000000000000000000a1';
const HOOK = '0x00000000000000000000000000000000000000b2';
const POOL = `0x${'ab'.repeat(32)}`;
const OTHER = `0x${'cd'.repeat(32)}`;
const META = { quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 };
const E18 = 10n ** 18n;
const SQRT = 1000n << 96n; // mid 1e-6 HYPE a token
const tx = (n) => `0x${n.toString(16).padStart(64, '0')}`;

test('a buy and a sell decode as ingest.js reads them: the sign says who paid, the quote side says buy or sell', () => {
  const buy = H.decodeSwapLog(swapLog({ poolManager: PM, poolId: POOL, block: 7, logIndex: 3, time: 1_700_000_100, tx: tx(1), amount0: -97n * 10n ** 15n, amount1: 96_000n * E18, sqrtPriceX96: SQRT, liquidity: 5n * 10n ** 24n, fee: 0 }), META);
  assert.deepEqual(
    { block: buy.block, logIndex: buy.logIndex, time: buy.time, timeExact: buy.timeExact, tx: buy.tx, side: buy.side, quoteRaw: buy.quoteRaw, tokenRaw: buy.tokenRaw, lpFeePips: buy.lpFeePips, feePips: buy.feePips },
    { block: 7, logIndex: 3, time: 1_700_000_100, timeExact: true, tx: tx(1), side: 'buy', quoteRaw: 97n * 10n ** 15n, tokenRaw: 96_000n * E18, lpFeePips: 0, feePips: null },
  );
  assert.equal(buy.poolQuoteHype, 0.097);
  assert.equal(buy.tokens, 96_000);
  assert.equal(buy.sqrtPriceX96, SQRT);
  assert.equal(buy.liquidity, 5n * 10n ** 24n);
  assert.equal(buy.price, midFromSqrt(SQRT, META));
  assert.ok(Math.abs(buy.price - 1e-6) < 1e-18);
  const sell = H.decodeSwapLog(swapLog({ poolManager: PM, poolId: POOL, block: 8, tx: tx(2), amount0: 5n * 10n ** 16n, amount1: -50_000n * E18, sqrtPriceX96: SQRT, liquidity: 1n, fee: 2500 }), META);
  assert.equal(sell.side, 'sell');
  assert.equal(sell.lpFeePips, 2500);
  assert.equal(sell.time, null, 'no blockTimestamp on the log: no time yet');
  assert.equal(sell.timeExact, false);
  // The quote as currency1: paying currency1 in is the buy.
  const flipped = { quoteIsCurrency0: false, quoteDecimals: 18, tokenDecimals: 18 };
  const b1 = H.decodeSwapLog(swapLog({ poolManager: PM, poolId: POOL, block: 9, tx: tx(3), amount0: 10n * E18, amount1: -E18, sqrtPriceX96: SQRT, liquidity: 1n }), flipped);
  assert.equal(b1.side, 'buy');
  assert.equal(b1.poolQuoteHype, 1);
  assert.equal(b1.tokens, 10);
});

test('the hook\'s fee pairs with its swap (k-th with k-th in a transaction) and reads as pips; a mismatch or a missing fee stays null', () => {
  const mk = (n, logIndex, amount0, amount1, t) => H.decodeSwapLog(swapLog({ poolManager: PM, poolId: POOL, block: n, logIndex, time: 1_700_000_000 + n, tx: t, amount0, amount1, sqrtPriceX96: SQRT, liquidity: 1n }), META);
  const swaps = [
    mk(10, 1, -97n * 10n ** 15n, 96_000n * E18, tx(10)), // a buy of 0.1 gross, 3% to the hook first
    mk(10, 3, 5n * 10n ** 16n, -50_000n * E18, tx(10)), // a sell, same transaction
    mk(11, 1, -E18, 1n, tx(11)), // a buy whose fee log says it was a sell: no fee
    mk(12, 1, -E18, 1n, tx(12)), // no fee log at all
  ];
  const fees = [
    feeLog({ hook: HOOK, poolId: POOL, block: 10, logIndex: 0, tx: tx(10), zeroForOne: true, fee: 3n * 10n ** 15n }),
    feeLog({ hook: HOOK, poolId: POOL, block: 10, logIndex: 2, tx: tx(10), zeroForOne: false, fee: 15n * 10n ** 14n }),
    feeLog({ hook: HOOK, poolId: POOL, block: 11, logIndex: 0, tx: tx(11), zeroForOne: false, fee: 1n }),
  ];
  const out = H.attachFees(swaps, fees);
  assert.deepEqual(out.map((s) => s.feePips), [30000, 30000, null, null]);
  assert.deepEqual(out.map((s) => s.feeRaw), [3n * 10n ** 15n, 15n * 10n ** 14n, null, null]);
  assert.equal(swaps[0].feePips, null, 'the input is not changed');
});

test('readSwaps reads the pool\'s Swap logs by its pool id, 100,000 blocks a query, in chain order; a log with no time gets the coarse one', async () => {
  const s = (block, logIndex, time, poolId = POOL) => swapLog({ poolManager: PM, poolId, block, logIndex, time, tx: tx(block * 10 + logIndex), amount0: -E18, amount1: E18, sqrtPriceX96: SQRT, liquidity: 1n });
  const chain = fakeChain({ head: 250_000, logs: [s(230_000, 0, 1_700_025_555), s(10, 1, 1_700_000_001), s(10, 0, 1_700_000_001), s(120_000, 0, null), s(120_000, 1, 1_700_013_333, OTHER)] });
  const timeline = makeTimeline([{ block: 0, time: 1_700_000_000 }, { block: 250_000, time: 1_700_027_777 }]);
  const swaps = await H.readSwaps(chain, { poolManager: PM, poolId: POOL, meta: META, fromBlock: 0, toBlock: 250_000, timeline });
  assert.deepEqual(swaps.map((x) => [x.block, x.logIndex, x.time, x.timeExact]), [
    [10, 0, 1_700_000_001, true], [10, 1, 1_700_000_001, true], [120_000, 0, timeline.timeAt(120_000), false], [230_000, 0, 1_700_025_555, true],
  ]);
  const queries = chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => r.params[0]);
  assert.deepEqual(queries.map((q) => [Number(q.fromBlock), Number(q.toBlock)]), [[0, 99_999], [100_000, 199_999], [200_000, 250_000]]);
  for (const q of queries) assert.deepEqual(q.topics, [H.SWAP_TOPIC, POOL]);
});

test('refineSpan: the replayed span (with an hour either side) gets exact block times and the hook\'s fees; the rest is left as it was', async () => {
  const sw = (block, time) => swapLog({ poolManager: PM, poolId: POOL, block, time, tx: tx(block), amount0: -97n * 10n ** 15n, amount1: E18, sqrtPriceX96: SQRT, liquidity: 1n });
  const fe = (block) => feeLog({ hook: HOOK, poolId: POOL, block, tx: tx(block), zeroForOne: true, fee: 3n * 10n ** 15n });
  const timeOf = (n) => 1_700_000_000 + n;
  const chain = fakeChain({ head: 20_000, timeOf, logs: [sw(100, null), sw(5_000, 1_700_005_000), sw(9_000, null), sw(12_000, null), sw(19_000, 1_700_019_000), fe(100), fe(5_000), fe(9_000), fe(12_000), fe(19_000)] });
  const timeline = makeTimeline([{ block: 0, time: 1_700_000_000 }, { block: 20_000, time: 1_700_020_500 }]);
  const swaps = await H.readSwaps(chain, { poolManager: PM, poolId: POOL, meta: META, fromBlock: 0, toBlock: 20_000, timeline });
  chain.requests.length = 0;
  // The span: 1,700,008,000 to 1,700,010,000, so the swaps timed 1,700,004,400 to 1,700,013,600 (coarse).
  const out = await H.refineSpan(chain, { swaps, fromSec: 1_700_008_000, toSec: 1_700_010_000, hook: HOOK, poolId: POOL });
  assert.deepEqual(out.map((x) => [x.block, x.time, x.timeExact, x.feePips]), [
    [100, timeline.timeAt(100), false, null],
    [5_000, 1_700_005_000, true, 30000],
    [9_000, 1_700_009_000, true, 30000],
    [12_000, 1_700_012_000, true, 30000],
    [19_000, 1_700_019_000, true, null],
  ]);
  const blockReads = chain.requests.filter((r) => r.method === 'eth_getBlockByNumber').map((r) => Number(r.params[0]));
  assert.deepEqual(blockReads, [9_000, 12_000], 'only the span\'s coarse times are read');
  const feeQuery = chain.requests.find((r) => r.method === 'eth_getLogs').params[0];
  assert.deepEqual([feeQuery.address, feeQuery.topics, Number(feeQuery.fromBlock), Number(feeQuery.toBlock)], [HOOK, [H.FEE_TOPIC, POOL], 5_000, 12_000]);
});

// Montra's -32603 "nodes cannot be reached", a timeout of a slow log query (scripts/backtest/scan.js).
const { RpcError } = require('../src/rpc/client');
const timeout = () => new RpcError({ code: -32603, message: 'Elysium\'s nodes cannot be reached right now; try again shortly' });

test('a refused history range is asked again at once in half-size ranges, oldest first from the range refused, every log read once', async () => {
  const blocks = [5_000, 120_000, 160_000, 260_000, 340_000];
  const logs = blocks.map((b, k) => swapLog({ poolManager: PM, poolId: POOL, block: b, time: 1_700_000_000 + b, tx: tx(b), amount0: -E18, amount1: 1000n * E18, sqrtPriceX96: SQRT, liquidity: 1n, logIndex: k }));
  let n = 0; // the second query (blocks 100,000 to 199,999) is refused once
  const chain = fakeChain({ head: 350_000, logs, logFault: () => ((n += 1) === 2 ? timeout() : undefined) });
  const lines = [];
  const got = await H.readSwaps(chain, { poolManager: PM, poolId: POOL, meta: META, fromBlock: 0, toBlock: 349_999, timeline: makeTimeline([{ block: 0, time: 1_700_000_000 }, { block: 350_000, time: 1_700_350_000 }]), log: (m) => lines.push(m), sleep: async () => { throw new Error('no wait for a range that can be cut'); } });
  assert.deepEqual(got.map((s) => s.block), blocks, 'every swap, once, in chain order');
  const ranges = chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => [Number(r.params[0].fromBlock), Number(r.params[0].toBlock)]);
  assert.deepEqual(ranges, [[0, 99_999], [100_000, 199_999], [100_000, 149_999], [150_000, 199_999], [200_000, 249_999], [250_000, 299_999], [300_000, 349_999]]);
  assert.ok(lines.some((l) => /^swap history: the RPC refused \(.*\), asking for 50000 blocks at a time$/.test(l)), lines.join('\n'));
});
