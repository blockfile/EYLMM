'use strict';
// A riskCtx that passes every check. Tests override one field to make one check fail.
const E18 = 10n ** 18n;
const NOW_MS = Date.UTC(2026, 11, 1, 15, 30);
const BLOCK_TIME = NOW_MS / 1000;
const LIMITS = Object.freeze({
  maxTradePct: 5, maxTradeQuote: null, maxImpactBps: 100, maxWindowMoveBps: 300, maxVolumeSharePct: 20,
  maxNetBuyPct24h: 20, oppositeSideGapSec: 600, minTradeGapSec: 60, maxTradesPerHour: 20,
  maxDailyLossPct: 5, maxDrawdownPct: 15,
});
const NEUTRAL = Object.freeze({ threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 });

function riskCtx(over = {}) {
  const base = {
    now: NOW_MS,
    poolRead: { blockNumber: 5000, blockTime: BLOCK_TIME, sqrtPriceX96: 0n, tick: 0, activeLiquidity: 0n, totalFee: 10000, creatorFee: 5000, buyFee: 10000, earlyBuyFeeUntil: 0, mid: 0.001 },
    snapshotAt: new Date(NOW_MS),
    proposal: { action: 'buy', reason: 'test', d: -0.05, t: 0.025, amountInRaw: E18, amountInQuote: 1, expectedOutRaw: 990n * E18, minOutRaw: 985n * E18, impactBps: 20, blockNumber: 5000, blockTime: BLOCK_TIME, state: 'calm', feePips: 10000 },
    limits: { ...LIMITS },
    state: { pauses: { operator: null, daily_loss: null, barred: null, claude: null }, kill: null, switches: { swaps: false, funding: false } },
    effective: { state: 'calm', source: 'rules', reasons: [], suggest: { ...NEUTRAL }, intelId: null },
    lastBuyAt: null,
    lastSellAt: null,
    lastTradeAt: null,
    // OUTSIDE_TRADES_BETWEEN, and the outside swaps since our last trade of the other side.
    outsideTradesBetween: 1,
    outsideSwapsSinceOpposite: 1,
    tradesLastHour: 0,
    poolVol60mQuote: 1000,
    ourVol60mQuote: 0,
    ourImpact60mBps: 0,
    netBuy24hQuote: 0,
    capitalQuote: 100,
    peakCapitalQuote: 100,
    dayStartCapitalQuote: 100,
    balances: { quoteRaw: 50n * E18, tokenRaw: 50000n * E18, hypeRaw: 50n * E18 },
    gasReserveHype: 5n * 10n ** 16n,
    quoteIsNative: true,
    bandInRange: false,
  };
  const out = { ...base, ...over };
  for (const k of ['poolRead', 'proposal', 'limits', 'state', 'effective', 'balances']) out[k] = { ...base[k], ...(over[k] || {}) };
  out.effective.suggest = { ...base.effective.suggest, ...((over.effective && over.effective.suggest) || {}) };
  return out;
}

// A Date `sec` seconds before the chain time of the read.
const ago = (sec) => new Date((BLOCK_TIME - sec) * 1000);

module.exports = { riskCtx, ago, NOW_MS, BLOCK_TIME, E18, LIMITS };
