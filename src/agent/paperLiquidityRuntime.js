'use strict';
const { managedLiquidityStep } = require('./managedLiquidityStep');
const { managedBalances } = require('../engine/managedSignal');
const { bookManagedFunding } = require('../engine/managedLedger');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { paperBalances } = require('./checkContext');
const { toRaw } = require('../market/price');
const { strip } = require('./strip');

const min = (a, b) => a < b ? a : b;
const above = (a, b) => a > b ? a - b : 0n;

function transferLiquidity(portfolio, next) {
  const row = { ...portfolio, managedLiquidity: next.state };
  if (!next.movement) return row;
  const movement = next.movement;
  const gas = BigInt(movement.gasWei);
  const funds = BigInt(row.quoteRaw) + BigInt(movement.quoteDeltaRaw) - gas;
  const tokens = BigInt(row.tokenRaw) + BigInt(movement.tokenDeltaRaw);
  if (funds < 0n || tokens < 0n || !row.managed) throw new Error('managed paper liquidity exceeds the portfolio');
  row.quoteRaw = funds.toString();
  row.tokenRaw = tokens.toString();
  row.gasWei = (BigInt(row.gasWei) + gas).toString();
  row.today = { ...row.today, gasWei: (BigInt(row.today.gasWei) + gas).toString() };

  const held = BigInt(row.managed.tokenRaw);
  const cost = BigInt(row.managed.costQuoteRaw);
  if (next.action === 'place') {
    const placed = -BigInt(movement.tokenDeltaRaw);
    if (placed > held || held <= 0n) throw new Error('managed paper liquidity exceeds purchased inventory');
    const placedCost = cost * placed / held;
    row.managed = {
      ...bookManagedFunding(row.managed, BigInt(movement.quoteDeltaRaw)),
      tokenRaw: (held - placed).toString(), costQuoteRaw: (cost - placedCost).toString(),
    };
    row.managedLiquidity = { ...next.state, position: { ...next.state.position, depositedCostQuoteRaw: placedCost.toString() } };
  } else {
    const position = portfolio.managedLiquidity.position;
    const returned = BigInt(movement.tokenPrincipalReturnedRaw);
    const returnedCost = BigInt(position.depositedCostQuoteRaw) * returned / BigInt(position.depositTokenRaw);
    row.managed = {
      ...bookManagedFunding(row.managed, BigInt(movement.quotePrincipalReturnedRaw)),
      tokenRaw: (held + returned).toString(), costQuoteRaw: (cost + returnedCost).toString(),
    };
  }
  return row;
}

async function runManagedLiquidity({ db, config, mode, m, observation, market, poolInfo, placementAllowed, settled, excluded, tradingAddress, lockOrStop }) {
  const maxQuoteRaw = toRaw(config.managed.lpMaxQuote, poolInfo.quoteDecimals);
  const quietSwaps = config.managed.quietSwapQuote > 0;
  const wantPaper = mode === 'paper' && config.managed.mode === 'trade' && maxQuoteRaw > 0n && !quietSwaps;
  const portfolio = mode === 'paper' && m ? m.portfolio : strip(await getPortfolio(db, 'paper'));
  const was = portfolio?.managedLiquidity;
  if (!m && !was) return { action: 'wait', reason: 'market_data_unavailable', open: false, moved: false };
  if (!wantPaper && !was?.position) {
    const reason = quietSwaps ? 'quiet_swaps_selected' : mode === 'live' && maxQuoteRaw > 0n ? 'live_route_unverified' : 'disabled';
    return { action: 'wait', reason, open: false, moved: false };
  }
  if (!portfolio?.managed) return { action: 'wait', reason: 'fee_ledger_unavailable', open: Boolean(was?.position), moved: false };
  const balances = paperBalances(portfolio, { config, poolInfo });
  const funds = managedBalances({ ledger: portfolio.managed, balances, poolInfo, config });
  const cap = min(maxQuoteRaw, funds.feeRaw / 10n);
  const usableQuote = min(above(funds.feeRaw, funds.minTradeRaw), cap);
  const spareGas = above(balances.hypeRaw, config.gas.reserveHype);
  const marketRead = m ?? observation;
  const { state, suggest } = marketRead?.effective ?? {};
  const safety = placementAllowed && market && !market.buyPaused && market.sellPausedAtSec === null && funds.inventoryKnown
    && state !== 'manipulated' && state !== 'unknown' && state !== 'trending_down'
    && suggest?.allow_buys && suggest.allow_sells && suggest.pause_minutes === 0;
  const result = managedLiquidityStep({
    state: was, mode: 'paper', read: marketRead?.read, tape: marketRead?.tape, poolInfo, tradingAddress, excluded,
    settings: {
      enabled: wantPaper, maxQuoteRaw: cap, minPositionQuoteRaw: funds.minTradeRaw,
      minOutsideQuoteRaw: toRaw(config.outsideSwapMinQuote, poolInfo.quoteDecimals),
    },
    reserves: {
      creatorFeeQuoteRaw: usableQuote, tokenRaw: min(funds.heldRaw, balances.tokenRaw),
      gasQuoteRaw: was?.position ? spareGas : above(spareGas, usableQuote),
    },
    safe: Boolean(safety), fundingAvailable: funds.fundingAvailable, settlementAvailable: settled,
  });
  if (JSON.stringify(was) !== JSON.stringify(result.state)) {
    await lockOrStop();
    await savePortfolio(db, 'paper', transferLiquidity(portfolio, result));
  }
  return { action: result.action, reason: result.reason, open: Boolean(result.state.position), moved: Boolean(result.movement) };
}

module.exports = { runManagedLiquidity, transferLiquidity };
