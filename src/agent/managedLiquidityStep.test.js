'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ZeroAddress, parseEther } = require('ethers');
const { managedLiquidityStep, managedLiquidityHoldings } = require('./managedLiquidityStep');
const { QUIET_SEC } = require('../engine/managedLiquidity');
const { sqrtAtTick, quoteValue } = require('../engine/managedLiquidityMath');

const OUTSIDE = '0x0000000000000000000000000000000000000001';
const OWNER = '0x0000000000000000000000000000000000000002';
const US = '0x0000000000000000000000000000000000000003';
const POOL = { poolId: `0x${'1'.repeat(64)}`, quoteIsCurrency0: true, quoteIsNative: true, key: { tickSpacing: 200 } };
const CAP = parseEther('0.5');
const SETTINGS = { enabled: true, maxQuoteRaw: CAP, minOutsideQuoteRaw: parseEther('0.05') };
const RESERVES = { creatorFeeQuoteRaw: parseEther('2'), tokenRaw: parseEther('2'), gasQuoteRaw: parseEther('0.01') };
const BLOCK = 100_000;
const TIME = 1_800_000_000;

function readAt(sec, tick = 0, overrides = {}) {
  return {
    blockNumber: BLOCK + sec * 6, blockTime: TIME + sec, tick, sqrtPriceX96: sqrtAtTick(tick), baseFeePerGas: 1_000_000_000n,
    lpStage: 4, lpFeePips: 5_000, lpLineTick: 500, liquiditySealed: false, liquidityPolicy: ZeroAddress,
    coreProtocolFeeZeroForOne: 0, coreProtocolFeeOneForZero: 0, activeLiquidity: parseEther('30'),
    seedLiquidity: parseEther('30'), seedTickLower: -20_000, seedTickUpper: 20_000, ...overrides,
  };
}

function swapAt(sec, tick, side, options = {}) {
  const read = readAt(sec, tick);
  return {
    blockNumber: read.blockNumber, blockTime: read.blockTime, sqrtPriceX96: read.sqrtPriceX96.toString(),
    side, lpFeePips: read.lpFeePips, quoteRaw: parseEther('1').toString(), tokenRaw: parseEther('1').toString(),
    txHash: `0x${sec.toString(16).padStart(64, '0')}`, logIndex: 0, trader: OUTSIDE, ...options,
  };
}

function step(state, sec, options = {}) {
  return managedLiquidityStep({
    state, read: readAt(sec), tape: { complete: true, swaps: [] }, mode: 'paper', poolInfo: POOL,
    settings: SETTINGS, reserves: RESERVES, safe: true, fundingAvailable: true, tradingAddress: US, excluded: [OWNER],
    ...options,
  });
}

function throughQuietPeriod(options = {}) {
  let running = step(null, 0, options);
  for (let sec = 60; sec <= QUIET_SEC; sec += 60) running = step(running.state, sec, options);
  return running;
}

test('paper waits for 30 observed quiet minutes and locks only one tick-aligned, quote-capped position', () => {
  let prior = step(null, 0);
  for (let sec = 60; sec < QUIET_SEC; sec += 60) {
    prior = step(prior.state, sec);
    assert.equal(prior.action, 'wait');
    assert.equal(prior.movement, null);
  }
  const open = step(prior.state, QUIET_SEC);
  assert.equal(open.action, 'place');
  const { position } = open.state;
  assert.ok(Number.isInteger(position.tickLower / 200));
  assert.ok(Number.isInteger(position.tickUpper / 200));
  assert.ok(position.tickUpper - position.tickLower >= 200);
  const deposit = { quoteRaw: -BigInt(open.movement.quoteDeltaRaw), tokenRaw: -BigInt(open.movement.tokenDeltaRaw) };
  assert.ok(deposit.quoteRaw > 0n && deposit.tokenRaw > 0n);
  assert.ok(quoteValue(deposit, sqrtAtTick(0), true) <= CAP);
  assert.equal(open.movement.gasWei, '350000000000000');
  const held = step(open.state, QUIET_SEC + 60);
  assert.equal(held.action, 'hold');
  assert.deepEqual(held.state.position, position);
  assert.equal(held.movement, null);
});

test('qualifying outside trades restart quiet time while owned, older and dust swaps do not', () => {
  const first = step(null, 0);
  const ownerSell = swapAt(60, 1, 'sell', { trader: OWNER });
  const outsideSell = swapAt(120, 2, 'sell');
  const outsideDust = swapAt(180, 3, 'sell', { quoteRaw: '1' });
  const rows = [ownerSell, outsideSell, outsideDust];
  const afterOwner = step(first.state, 60, { read: readAt(60, 1), tape: { complete: true, swaps: rows } });
  assert.equal(afterOwner.state.quietSinceSec, TIME);
  const afterOutside = step(afterOwner.state, 120, { read: readAt(120, 2), tape: { complete: true, swaps: rows } });
  assert.equal(afterOutside.state.quietSinceSec, TIME + 120);
  const afterDust = step(afterOutside.state, 180, { read: readAt(180, 3), tape: { complete: true, swaps: rows } });
  assert.equal(afterDust.state.quietSinceSec, TIME + 120);
  const missingTape = step(afterDust.state, 240, { read: readAt(240, 3), tape: { complete: false, swaps: rows } });
  assert.equal(missingTape.state.quietSinceSec, null);
  const recovered = step(missingTape.state, 300, { read: readAt(300, 3), tape: { complete: true, swaps: rows } });
  assert.equal(recovered.state.quietSinceSec, TIME + 300);
});

test('paper buys no token, records fee share from real outside swaps and attributes only original principal still present', () => {
  const open = throughQuietPeriod();
  const initial = managedLiquidityHoldings(open.state.position, sqrtAtTick(0));
  const sell = swapAt(QUIET_SEC + 60, 50, 'sell');
  const afterSell = step(open.state, QUIET_SEC + 60, { read: readAt(QUIET_SEC + 60, 50), tape: { complete: true, swaps: [sell] } });
  const marked = managedLiquidityHoldings(afterSell.state.position, sqrtAtTick(50));
  assert.equal(afterSell.action, 'hold');
  assert.ok(marked.quotePrincipalRaw < initial.quotePrincipalRaw);
  assert.ok(marked.tokenPrincipalRaw > initial.tokenPrincipalRaw);
  assert.ok(marked.feeTokenRaw > 0n);
  assert.equal(marked.feeQuoteRaw, 0n);
  assert.equal(afterSell.movement, null);

  const buy = swapAt(QUIET_SEC + 120, 0, 'buy', { quoteRaw: '1' });
  const afterBuy = step(afterSell.state, QUIET_SEC + 120, { tape: { complete: true, swaps: [sell, buy] } });
  assert.equal(afterBuy.action, 'withdraw');
  assert.equal(afterBuy.reason, 'outside_buy');
  assert.equal(afterBuy.state.position, null);
  assert.equal(BigInt(afterBuy.movement.quoteDeltaRaw), initial.quotePrincipalRaw + BigInt(afterBuy.movement.feeQuoteRaw));
  assert.equal(BigInt(afterBuy.movement.tokenDeltaRaw), initial.tokenPrincipalRaw + marked.feeTokenRaw);
  assert.equal(BigInt(afterBuy.movement.quotePrincipalReturnedRaw), marked.quotePrincipalRaw);
  assert.equal(BigInt(afterBuy.movement.tokenPrincipalReturnedRaw), initial.tokenPrincipalRaw);
  assert.equal(afterBuy.movement.gasWei, '220000000000000');
  assert.equal(step(afterBuy.state, QUIET_SEC + 180).action, 'wait');
});

test('a 2% intratick excursion withdraws even when the closing price returns to entry', () => {
  const open = throughQuietPeriod();
  const sec = QUIET_SEC + 60;
  const away = swapAt(sec, -202, 'buy', { trader: OWNER });
  const back = swapAt(sec, 0, 'sell', { trader: OWNER, logIndex: 1 });
  const result = step(open.state, sec, { tape: { complete: true, swaps: [away, back] } });
  assert.equal(result.action, 'withdraw');
  assert.equal(result.reason, 'price_move');
  assert.equal(result.movement.feeQuoteRaw, '0');
  assert.equal(result.movement.feeTokenRaw, '0');
});

test('a withdrawal latches through a funding outage, blocked settlement or unavailable market data', () => {
  const open = throughQuietPeriod();
  const blocked = step(open.state, QUIET_SEC + 60, { fundingAvailable: false, settlementAvailable: false });
  assert.equal(blocked.state.status, 'suspended');
  assert.equal(blocked.state.removeReason, 'funding_unavailable');
  assert.equal(blocked.movement, null);

  const unavailable = step(blocked.state, QUIET_SEC + 120, { read: null, tape: null, fundingAvailable: false });
  assert.equal(unavailable.state.status, 'suspended');
  assert.equal(unavailable.movement, null);

  const funds = { ...RESERVES, creatorFeeQuoteRaw: '0', tokenRaw: '0' };
  const closed = step(unavailable.state, QUIET_SEC + 180, { reserves: funds, fundingAvailable: false });
  assert.equal(closed.action, 'withdraw');
  assert.equal(closed.reason, 'funding_unavailable');
  assert.equal(closed.movement.quotePrincipalReturnedRaw, '0');
  assert.equal(closed.movement.tokenPrincipalReturnedRaw, '0');
});

test('paper requires the LP line, active fees, open policy, eligible reserves and the full quiet period again after loss of coverage', () => {
  const closedPools = [{ lpLineTick: 0 }, { lpFeePips: 0 }, { lpStage: 3 }, { liquiditySealed: true }, { liquidityPolicy: OWNER }];
  for (const flags of closedPools) assert.equal(step(null, 0, { read: readAt(0, 0, flags) }).reason, 'pool_lp_unavailable');
  assert.equal(step(null, 0, { reserves: { ...RESERVES, creatorFeeQuoteRaw: '0' } }).reason, 'reserves_unavailable');
  assert.equal(step(null, 0, { reserves: { ...RESERVES, gasQuoteRaw: '1' } }).reason, 'reserves_unavailable');
  assert.equal(step(null, 0, { reserves: { ...RESERVES, tokenRaw: '0' } }).reason, 'reserves_unavailable');
  const before = step(null, 0);
  const afterGap = step(before.state, QUIET_SEC + 60);
  assert.equal(afterGap.action, 'wait');
  assert.equal(afterGap.state.quietSinceSec, TIME + QUIET_SEC + 60);
  const live = step(null, QUIET_SEC + 60, { mode: 'live', settings: { ...SETTINGS, routeProof: true } });
  assert.equal(live.reason, 'live_route_unverified');
  assert.equal(live.movement, null);
});
