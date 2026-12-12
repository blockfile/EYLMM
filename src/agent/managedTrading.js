'use strict';
const { assessManagedMarket } = require('../engine/managedMarket');
const { managedBalances } = require('../engine/managedSignal');
const { newManagedLedger } = require('../engine/managedLedger');
const { ownTradesOf, counterTraders } = require('../engine/candles');
const { toNum, toRaw } = require('../market/price');
const { filledTradesSince } = require('../db/trades');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { patchState } = require('../db/state');
const { newPortfolio, utcDay } = require('../exec/portfolio');

function paperFeeCredit(config, decimals) {
  const requested = toRaw(config.managed.paperFeeQuote, decimals);
  const capital = toRaw(config.paper.startQuote, decimals);
  return requested > capital ? capital : requested;
}

async function reviewManagedMarket({ db, config, previous, m, mode, moduleB, poolInfo, ourAddress, excluded }) {
  const nowSec = m?.read.blockTime;
  const { counterReactSec, counterMinHits, counterLookbackMin } = config.candle;
  const lookbackSec = counterLookbackMin * 60;
  const sinceSec = nowSec - lookbackSec;
  const trades = m ? await filledTradesSince(db, { mode, sinceSec, quoteDecimals: poolInfo.quoteDecimals }) : [];
  const ownTrades = ownTradesOf(trades, { quoteOf: (t) => t.quote, sinceSec });
  const counters = m ? counterTraders({ swaps: m.tape.swaps, ownTrades, nowSec, reactSec: counterReactSec, minHits: counterMinHits, lookbackSec, ourAddress, excluded }) : new Set();
  const market = assessManagedMarket({
    previous, tape: m?.tape, read: m?.read, moduleBMode: moduleB?.mode, anomalies: m?.anomalies ?? [],
    ownTrades, ourAddress, excluded, counters, minOutsideQuote: config.outsideSwapMinQuote,
    counterSettings: { counterReactSec, counterMinHits, counterLookbackMin },
  });
  return { market, counters };
}

async function prepareManagedTrading({ db, config, state, mode, moduleB, m, poolInfo, ourAddress, excluded, nowMs, settled, fundLive, lockOrStop }) {
  const { market, counters } = await reviewManagedMarket({
    db, config, previous: state.managedTrading?.market, m, mode, moduleB, poolInfo, ourAddress, excluded,
  });
  await lockOrStop();
  if (config.managed.mode === 'trade' && settled) {
    if (mode === 'paper' && m && !m.portfolio.managed) {
      const paperCredit = paperFeeCredit(config, poolInfo.quoteDecimals);
      m.portfolio = { ...m.portfolio, managed: newManagedLedger(nowMs, paperCredit) };
      await savePortfolio(db, mode, m.portfolio);
    }
    if (ourAddress && (mode === 'live' || fundLive)) {
      const row = (mode === 'live' ? m?.portfolio : null) ?? await getPortfolio(db, 'live');
      if (!row?.managed) {
        const ledger = { ...newManagedLedger(nowMs), wallet: ourAddress.toLowerCase() };
        const portfolio = { ...(row ?? newPortfolio({ startQuoteRaw: 0n, day: utcDay(nowMs) })), managed: ledger };
        await savePortfolio(db, 'live', portfolio);
        if (mode === 'live' && m) m.portfolio = portfolio;
      }
    }
  }
  const ledger = m?.portfolio.managed ?? (mode === 'paper' && config.managed.mode === 'observe'
    ? newManagedLedger(nowMs, paperFeeCredit(config, poolInfo.quoteDecimals)) : null);
  const funds = m ? managedBalances({ ledger, balances: m.balances, poolInfo, config }) : null;
  const averageEntry = funds?.heldRaw > 0n
    ? toNum(ledger.costQuoteRaw, poolInfo.quoteDecimals) / toNum(funds.heldRaw, poolInfo.tokenDecimals)
    : null;
  const { buyPaused, sellPaused, buyReason, sellReason, high24h, drawdownPct, recovery } = market;
  const summary = {
    mode, profile: config.managed.mode, asOfBlock: market.asOfBlock, eligible: market.eligible,
    buyPaused, sellPaused, buyReason, sellReason, high24h, drawdownPct, recovery,
    buyEligible: market.eligible && recovery?.recovered === true && !buyPaused,
    fundingAvailable: funds?.fundingAvailable ?? false,
    eligibleFeeQuote: funds ? toNum(funds.feeRaw, poolInfo.quoteDecimals) : null,
    averageEntry, claudeIntelId: m?.effective.intelId ?? null,
    liquidity: state.managedTrading?.summary?.liquidity ?? null,
  };
  await patchState(db, { managedTrading: { market, summary } });
  return { market, counters, summary, funds, ledger };
}

module.exports = { prepareManagedTrading };
