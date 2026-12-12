'use strict';
const { decideManagedLiquidity } = require('../engine/managedLiquidity');
const { managedLiquidityHoldings, paperReserves, mintPaperPosition, markPaperPosition } = require('../engine/managedLiquidityPaper');

function result(state, action, reason, movement = null) {
  const status = state.position ? (state.removeReason ? 'suspended' : 'open') : 'waiting';
  return { action, reason, state: { ...state, status, reason }, movement };
}

function movementOf(quote, token, gas, extras = {}) {
  return {
    quoteDeltaRaw: quote.toString(), tokenDeltaRaw: token.toString(), gasWei: gas.toString(),
    quotePrincipalReturnedRaw: '0', tokenPrincipalReturnedRaw: '0', feeQuoteRaw: '0', feeTokenRaw: '0', ...extras,
  };
}

// Paper state and its wallet movement are one accounting operation. The caller persists both
// together, holds conflicting trades and supplies gas funds above the wallet's ordinary reserve.
function managedLiquidityStep({ state, mode, read, tape, poolInfo, settings = {}, reserves, safe, fundingAvailable,
  settlementAvailable = true, tradingAddress, excluded }) {
  const prior = state ?? {};
  if (mode !== 'paper') return result(prior, 'wait', 'live_route_unverified');
  if (prior.position && (!poolInfo?.poolId || prior.position.poolId !== poolInfo.poolId.toLowerCase() ||
    prior.position.quoteIsCurrency0 !== poolInfo.quoteIsCurrency0)) {
    return result({ ...prior, removeReason: 'pool_mismatch' }, 'wait', 'pool_mismatch');
  }

  const budget = paperReserves({ settings, reserves, read });
  const decision = decideManagedLiquidity({ state: prior, read, tape, poolInfo, settings, safe, fundingAvailable,
    settlementAvailable, tradingAddress, excluded, reserveAvailable: budget.canMint });
  const next = decision.state;
  if (decision.action === 'place') {
    const position = mintPaperPosition({ read, poolInfo, budget });
    if (!position) return result(next, 'wait', 'position_size_unavailable');
    const movement = movementOf(-BigInt(position.depositQuoteRaw), -BigInt(position.depositTokenRaw), budget.mintGas);
    return result({ ...next, position, quietSinceSec: null }, 'place', decision.reason, movement);
  }
  if (!next.position) return result(next, decision.action, decision.reason);

  const position = markPaperPosition(next.position, { swaps: decision.swaps, read });
  if (!position) return result({ ...next, removeReason: 'invalid_position' }, 'wait', 'invalid_position');
  if (decision.action !== 'withdraw') return result({ ...next, position }, decision.action, decision.reason);
  if (!budget.canBurn) return result({ ...next, position }, 'wait', 'withdrawal_gas_unavailable');
  const holdings = managedLiquidityHoldings(position, read.sqrtPriceX96);
  const movement = movementOf(holdings.quoteRaw, holdings.tokenRaw, budget.burnGas, {
    quotePrincipalReturnedRaw: position.originalQuoteRaw, tokenPrincipalReturnedRaw: position.originalTokenRaw,
    feeQuoteRaw: holdings.feeQuoteRaw.toString(), feeTokenRaw: holdings.feeTokenRaw.toString(),
  });
  return result({ ...next, position: null, removeReason: null, quietSinceSec: null }, 'withdraw', decision.reason, movement);
}

module.exports = { managedLiquidityStep, managedLiquidityHoldings };
