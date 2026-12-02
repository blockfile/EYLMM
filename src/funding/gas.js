'use strict';
const { MaxUint256, ZeroAddress } = require('ethers');
const { ERC20 } = require('../montra/abi');
const { callView, latestBlock } = require('../montra/call');
const { tokenView, buildApprove } = require('../montra/trade');
const { PERMIT2, MAX_UINT160, gasPath, encodeExactIn, buildExecute, quoteRoute } = require('../montra/universal');
const { runStep, LegError, ZERO_QUOTE } = require('../send/steps');
const { getState, patchState } = require('../db/state');
const { toRaw } = require('../market/price');
const { nextSeq } = require('../db/counters');
const { RpcError } = require('../rpc/client');

// Gas top-up (spec 6.2): with a quote that is not HYPE, when the trading wallet's HYPE falls under
// GAS_RESERVE_HYPE, swap quote for GAS_TOPUP_HYPE through the Universal Router, at most once an hour.
const HOUR_MS = 3_600_000;
const PERMIT_FOR_SEC = 30 * 24 * 3600; // a month
const RENEW_UNDER_SEC = 24 * 3600;
const PLAIN_POOL = { fee: 3000, tickSpacing: 60 }; // moontra's default for the last hop to HYPE

// The node's own answer that a call reverted. The RPC client's HTTP failures (a 5xx, a 429) are
// RpcErrors too, but no answer from the node, so they are told apart by the revert.
const isRevert = (err) => err instanceof RpcError && (err.code === 3 || Boolean(err.revert) || /revert/i.test(String(err.message)));

// The path from the quote to HYPE: GAS_ROUTE when set; else, for a quote that is itself a Montra
// token (MONTRA), its own Montra pool to its quote (KNTQ), then a plain v4 pool to HYPE. null for a
// HYPE quote, or when the lens reverts (a quote not launched on Montra, src/market/pool.js): no
// route. Any other failure throws: init() builds the allowlist from this answer for the process's
// life, so a failed read fails init() instead (retried as any failed start or tick is), and in
// topUpGas the throw is a logged refusal.
async function gasRouteFor({ rpc, poolInfo, config }) {
  if (poolInfo.quoteIsNative) return null;
  if (config.gas.route) return config.gas.route;
  try {
    const view = await tokenView(rpc, poolInfo.addresses.lens, poolInfo.quote);
    return gasPath({ quote: view.quote, key: view.key }, PLAIN_POOL);
  } catch (err) {
    if (isRevert(err)) return null;
    throw err;
  }
}

// Returns null when nothing was needed, else the swap's step: { name, cycleId, hash, amountInRaw,
// expectedOutRaw, minOutRaw }. Each send is a runStep with cycle_id `gas:<n>`.
async function topUpGas({ ctxTrading: ctx, poolInfo, config, db, balances }) {
  if (poolInfo.quoteIsNative) return null; // fees are already gas
  if (BigInt(balances.hypeRaw) >= config.gas.reserveHype) return null;
  const nowMs = ctx.now();
  const state = await getState(db, config);
  if (state.lastGasTopupAt && nowMs - new Date(state.lastGasTopupAt).getTime() < HOUR_MS) return null;
  // The hour counts from the attempt, patched before anything can refuse: a missing route (or any
  // later refusal) is then tried, and warned about, once an hour rather than on every tick.
  await patchState(db, { lastGasTopupAt: new Date(nowMs) });
  const path = await gasRouteFor({ rpc: ctx.read, poolInfo, config });
  if (!path) throw new LegError('the trading wallet is short of HYPE and no gas route is known: set GAS_ROUTE');

  const { permit2, universalRouter, quoter } = poolInfo.addresses;
  const quote = poolInfo.quote;
  const me = ctx.wallet.address;
  // What GAS_TOPUP_HYPE costs: one quote unit's worth, scaled, plus 2% for the price impact.
  const unit = 10n ** BigInt(poolInfo.quoteDecimals);
  const perUnit = await quoteRoute(ctx.read, quoter, { currencyIn: quote, path, amountIn: unit });
  if (perUnit === 0n) throw new LegError(ZERO_QUOTE);
  const amountIn = (config.gas.topupHype * unit * 102n) / (perUnit * 100n);
  if (BigInt(balances.quoteRaw) < amountIn) throw new LegError(`a gas top-up needs ${amountIn} raw quote and the wallet holds ${balances.quoteRaw}`);
  // A ceiling on what one top-up may spend: GAS_TOPUP_MAX_QUOTE, else 1% of the wallet's quote. A thin or
  // skewed route must not drain the wallet unattended. lastGasTopupAt is already patched: no retry this hour.
  const ceiling = config.gas.topupMaxQuote ? toRaw(config.gas.topupMaxQuote.toFixed(poolInfo.quoteDecimals), poolInfo.quoteDecimals) : BigInt(balances.quoteRaw) / 100n;
  if (amountIn > ceiling) {
    throw new LegError(`gas top-up refused: it would spend ${amountIn} raw quote, over the ${config.gas.topupMaxQuote ? 'GAS_TOPUP_MAX_QUOTE' : '1% of the quote balance'} ceiling of ${ceiling}`);
  }
  const expectedOut = await quoteRoute(ctx.read, quoter, { currencyIn: quote, path, amountIn });
  if (expectedOut === 0n) throw new LegError(ZERO_QUOTE);
  const minOut = (expectedOut * BigInt(10000 - config.engine.slippageBps)) / 10000n;

  const cycleId = `gas:${await nextSeq(db, 'gas')}`;
  const { timestamp } = await latestBlock(ctx.read);
  await runStep(ctx, {
    cycleId, leg: 'gas', step: 'approve-permit2', kind: 'approval', cap: 100_000n,
    build: async () => {
      const [a] = await callView(ctx.read, { to: quote, iface: ERC20, fn: 'allowance', args: [me, permit2] });
      return BigInt(a) >= amountIn ? null : buildApprove({ token: quote, spender: permit2, amount: config.approveUnlimited ? MaxUint256 : amountIn });
    },
  });
  await runStep(ctx, {
    cycleId, leg: 'gas', step: 'permit2-allow', kind: 'approval', cap: 100_000n,
    build: async () => {
      const [amt, exp] = await callView(ctx.read, { to: permit2, iface: PERMIT2, fn: 'allowance', args: [me, quote, universalRouter] });
      if (BigInt(amt) >= amountIn && Number(exp) > timestamp + RENEW_UNDER_SEC) return null;
      const amount = config.approveUnlimited ? MAX_UINT160 : amountIn;
      return { to: permit2, data: PERMIT2.encodeFunctionData('approve', [quote, universalRouter, amount, timestamp + PERMIT_FOR_SEC]), value: 0n };
    },
  });
  const swapInput = encodeExactIn({ currencyIn: quote, path, amountIn, minOut, currencyOut: ZeroAddress });
  const r = await runStep(ctx, {
    cycleId, leg: 'gas', step: 'swap', kind: 'trade', cap: 600_000n,
    build: async () => {
      const { timestamp: t } = await latestBlock(ctx.read); // read again: the approvals may have taken a while
      return buildExecute({ universalRouter, swapInput, deadline: BigInt(t + config.engine.deadlineSec) });
    },
  });
  return { name: 'gas', cycleId, hash: r ? r.hash : null, amountInRaw: String(amountIn), expectedOutRaw: String(expectedOut), minOutRaw: String(minOut) };
}

module.exports = { topUpGas, gasRouteFor };
