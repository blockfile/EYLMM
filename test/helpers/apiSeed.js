'use strict';
// What a running agent leaves in MongoDB, written through the real repository functions, for the
// API tests. NOW is the clock the tests give createApp. Native HYPE quote, 18 decimals both sides.
const { Wallet } = require('ethers');
const { getState, patchState } = require('../../src/db/state');
const { insertSnapshot, insertAnomalies } = require('../../src/db/market');
const { insertSwaps } = require('../../src/db/swaps');
const { insertIntel } = require('../../src/db/intel');
const { insertDecision } = require('../../src/db/decisions');
const { insertTrade } = require('../../src/db/trades');
const { savePortfolio, upsertDaily } = require('../../src/db/portfolio');
const { insertFunding, updateFunding } = require('../../src/db/funding');
const { newPortfolio } = require('../../src/exec/portfolio');
const { W, TRADING_KEY } = require('./liveWorld');

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const TRADING = new Wallet(TRADING_KEY).address;
const STRANGER = '0x5e5e000000000000000000000000000000005e5e';
const POOL_ID = '0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091';
const hash = (n) => `0x${String(n).padStart(64, 'a')}`;
const at = (msAgo) => new Date(NOW - msAgo);
const BLOCK = 11_600_000;
const BLOCK_TIME = Math.floor(NOW / 1000);

const POOL = {
  token: W.token, poolId: POOL_ID, hook: W.hook, quote: '0x0000000000000000000000000000000000000000', quoteIsNative: true,
  quoteIsCurrency0: true, quoteSymbol: 'HYPE', tokenSymbol: 'TKN', quoteDecimals: 18, tokenDecimals: 18,
};

const windowMetrics = (over = {}) => ({
  priceChangePct: -1.5, volatility: 0.004, trades: 2, buyVolQuote: 149.7, sellVolQuote: 150.3, imbalance: -0.002,
  uniqueTraders: 2, topTraderShare: 0.501, ourShare: 0, poolVolQuote: 300, ourVolQuote: 0, ...over,
});
const METRICS = { w5m: windowMetrics(), w15m: windowMetrics(), w1h: windowMetrics(), w24h: windowMetrics({ priceChangePct: 2.1 }) };
const EFFECTIVE = { state: 'calm', source: 'rules', reasons: ['no rule fired'], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: 3 };
const DEPTH = [{ mult: 0.25, buyImpactBps: 0.1, sellImpactBps: 0.1 }, { mult: 1, buyImpactBps: 0.5, sellImpactBps: 0.5 }, { mult: 4, buyImpactBps: 2, sellImpactBps: 2 }];

function snapshot(msAgo, { mid = 0.000985, depth = null } = {}) {
  return {
    at: at(msAgo), blockNumber: BLOCK - msAgo / 1000, blockTime: BLOCK_TIME - msAgo / 1000, mid, ref: 0.0009999, d: (mid - 0.0009999) / 0.0009999,
    totalFee: 2000, buyFee: 2000, earlyBuyFeeUntil: 0, tick: -69078, activeLiquidity: '1000000000000000000000000', depth, metrics: METRICS,
    rulesState: 'calm', effectiveState: 'calm', effective: { source: EFFECTIVE.source, reasons: EFFECTIVE.reasons, suggest: EFFECTIVE.suggest, intelId: 3 },
    valuation: { mode: 'paper', capitalQuote: 999.98, tokenValueShare: 0.0414, unrealizedQuote: -0.08, liquidationQuoteRaw: '41400000000000000000' },
  };
}

const PROPOSAL = {
  action: 'buy', reason: 'd -1.49% beyond t 0.90%, skew -0.50', d: -0.0149, t: 0.009, amountInRaw: 41388888888888888888n, amountInQuote: 41.388888888888886,
  expectedOutRaw: 41936425014203082236311n, minOutRaw: 41726742889132066825129n, impactBps: 0.41, blockNumber: BLOCK - 3, blockTime: BLOCK_TIME - 3, state: 'calm', feePips: 2000,
};
const CHECKS = ['paused', 'stale_data', 'anti_snipe', 'opposite_side_gap', 'min_trade_gap', 'trades_per_hour', 'trade_size', 'price_impact', 'window_move',
  'volume_share', 'net_buy', 'balance', 'daily_loss', 'drawdown', 'state', 'band_in_range'].map((code) => ({ ok: true, code, detail: 'ok' }));

async function seedApi(db, config) {
  await getState(db, config);
  await patchState(db, {
    info: { version: '0.1.0', tradingAddress: TRADING, pool: POOL },
    lastTickAt: at(2000), lastGoodReadAt: at(2000), startedAt: at(3_600_000), ref: { value: 0.0009999, blockTime: BLOCK_TIME },
  });
  await insertSnapshot(db, snapshot(30_000, { mid: 0.001, depth: DEPTH }));
  await insertSnapshot(db, snapshot(25_000, { mid: 0.001 }));
  await insertSnapshot(db, snapshot(2_000));
  await insertSwaps(db, [
    { txHash: hash(1), logIndex: 4, blockNumber: BLOCK - 20, blockTime: BLOCK_TIME - 20, trader: STRANGER.toLowerCase(), side: 'buy', quoteRaw: '149700000000000000000', tokenRaw: '149700000000000000000000', quote: 149.7, token: 149700, priceAfter: 0.001, feeRaw: '300000000000000000', protocolPartRaw: '75000000000000000', ours: false },
    { txHash: hash(2), logIndex: 7, blockNumber: BLOCK - 2, blockTime: BLOCK_TIME - 2, trader: TRADING.toLowerCase(), side: 'buy', quoteRaw: '41306111111111111111', tokenRaw: '41936425014203082236311', quote: 41.306, token: 41936.425, priceAfter: 0.000985, feeRaw: '82777777777777777', protocolPartRaw: '20694444444444444', ours: true },
  ]);
  await insertAnomalies(db, [{
    type: 'round_trip', severity: 'warn', key: `round_trip:${STRANGER}:${hash(9)}`,
    evidence: { trader: STRANGER, buyTx: hash(8), sellTx: hash(9), blocks: 2, seconds: 3, buyQuote: 10, sellQuote: 10.1 },
    at: at(60_000), expiresAt: new Date(NOW + 3_540_000),
  }]);
  await insertIntel(db, {
    at: at(120_000), model: 'claude-opus-5-5', input: { rulesState: 'calm', summary: {} }, output: '{"state":"calm"}',
    parsed: { state: 'calm', confidence: 0.8, reasons: ['two-way flow, no anomalies'], risk_flags: [], suggest: EFFECTIVE.suggest },
    error: null, usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 }, costUsd: 0.0148, latencyMs: 8400, trigger: 'schedule',
  });
  const wait = await insertDecision(db, {
    at: at(25_000), mode: 'paper', blockNumber: BLOCK - 25, mid: 0.001, ref: 0.001, effective: EFFECTIVE,
    proposal: { ...PROPOSAL, action: 'wait', reason: 'inside_band', amountInRaw: 0n, amountInQuote: 0, expectedOutRaw: 0n, minOutRaw: 0n, impactBps: 0, d: 0, feePips: 2000 },
    checks: [], outcome: 'wait', tradeId: null, error: null,
  });
  const filled = await insertDecision(db, {
    at: at(5_000), mode: 'paper', blockNumber: BLOCK - 3, mid: 0.000985, ref: 0.0009999, effective: EFFECTIVE, proposal: PROPOSAL, checks: CHECKS,
    outcome: 'paper_filled', tradeId: null, error: null,
  });
  const trade = await insertTrade(db, {
    mode: 'paper', decisionId: filled.id, side: 'buy', status: 'filled', blockNumber: BLOCK, blockTime: BLOCK_TIME, at: at(2_000),
    amountInRaw: '41388888888888888888', amountOutRaw: '41936425014203082236311', quoteRaw: '41388888888888888888', tokenRaw: '41936425014203082236311',
    price: 0.000986969, expectedOutRaw: '41936425014203082236311', minOutRaw: '41726742889132066825129', slippageBps: 0, impactBps: 0.41,
    feeRaw: '82777777777777777', gasWei: '30000000000000', txHash: null,
  });
  await db.collection('decisions').updateOne({ id: filled.id }, { $set: { tradeId: trade.id } });
  const p = newPortfolio({ startQuoteRaw: 1000n * 10n ** 18n, day: '2026-12-01' });
  await savePortfolio(db, 'paper', {
    ...p, quoteRaw: '958611081111111111112', tokenRaw: '41936425014203082236311', avgCost: 0.000986969, feesQuote: 0.0828, gasWei: '30000000000000',
    peakCapitalQuote: 1000, dayStartCapitalQuote: 1000, today: { realizedQuote: 0, feesQuote: 0.0828, gasWei: '30000000000000', trades: 1 },
  });
  await upsertDaily(db, 'paper', { day: '2026-11-30', startCapitalQuote: 1000, endCapitalQuote: 1000, realizedQuote: 0, feesQuote: 0, gasWei: '0', trades: 0 });
  await upsertDaily(db, 'paper', { day: '2026-11-29', startCapitalQuote: 1000, endCapitalQuote: 1000, realizedQuote: 0, feesQuote: 0, gasWei: '0', trades: 0 });
  await insertFunding(db, { id: 1, mode: 'splitter', at: at(1_800_000) });
  await updateFunding(db, 1, {
    status: 'done', claimedRaw: '2000000000000000000', toTradingRaw: '2000000000000000000', toOwnerRaw: '0',
    steps: [{ name: 'distribute', hash: hash(11), status: 'mined' }, { name: 'collect', hash: hash(12), status: 'mined' }, { name: 'holders', hash: hash(13), status: 'mined' }],
  });
  return { wait, filled, trade };
}

module.exports = { seedApi, NOW, TRADING, STRANGER, POOL, POOL_ID, BLOCK, BLOCK_TIME, hash, snapshot, PROPOSAL, EFFECTIVE };
