'use strict';
const { MaxUint256 } = require('ethers');
const { ERC20, HOOK, POOL_MANAGER } = require('../montra/abi');
const { GAS, buildApprove, buildBuy, buildSell } = require('../montra/trade');
const { callView, latestBlock } = require('../montra/call');
const { runStep, findLogs, refuseZeroQuote, LegError } = require('../send/steps');
const { SendError } = require('../send/sender');
const { tradeSendKey } = require('../db/sends');
const { toNum } = require('../market/price');

// Montra holds an account's sends for an hour after 3 drops of its own doing (docs 2224). The tick
// turns this into pauses.barred for an hour.
class BarredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BarredError';
  }
}

const keyOf = tradeSendKey; // (decisionId, step): the trade's swap leg in the send ledger
const abs = (x) => (x < 0n ? -x : x);
const atOf = (fields, nowMs) => (fields.blockTime ? new Date(fields.blockTime * 1000) : new Date(nowMs));
const gasWeiOf = (receipt) => BigInt(receipt.gasUsed || 0) * BigInt(receipt.effectiveGasPrice || 0);

async function allowanceOf(ctx, token, owner, spender) {
  const [a] = await callView(ctx.read, { to: token, iface: ERC20, fn: 'allowance', args: [owner, spender] });
  return BigInt(a);
}

async function blockTimeOf(ctx, blockNumber) {
  const b = await ctx.read.call('eth_getBlockByNumber', [blockNumber, false]);
  return b ? Number(BigInt(b.timestamp)) : null;
}

// The fill, from the receipt's own logs (spec 5.3), never from balance changes. The pool manager's
// Swap gives what the pool swapped and the price after; the hook's FeeAccrued (one per Swap, docs
// 1445) gives the fee, in the quote, and the protocol's part of it (the rest is the creator's). A buy names the quote, so the hook took its fee before the
// pool swapped: we paid the pool's quote plus the fee. A sell's fee came out of the quote the pool
// paid: we got the pool's quote less the fee. Absolute values, so the sign convention is moot.
function parseFill(receipt, { poolInfo, side }) {
  const poolId = String(poolInfo.poolId).toLowerCase();
  const swaps = findLogs(receipt, { address: poolInfo.addresses.poolManager, iface: POOL_MANAGER, event: 'Swap' })
    .filter((l) => String(l.args.id).toLowerCase() === poolId);
  const fees = findLogs(receipt, { address: poolInfo.hook, iface: HOOK, event: 'FeeAccrued' })
    .filter((l) => String(l.args.poolId).toLowerCase() === poolId);
  if (swaps.length !== 1 || fees.length !== 1) {
    throw new LegError(`the swap was mined, but its receipt has ${swaps.length} Swap and ${fees.length} FeeAccrued logs for this pool, not one of each`);
  }
  const sw = swaps[0].args;
  const a0 = abs(BigInt(sw.amount0));
  const a1 = abs(BigInt(sw.amount1));
  const poolQuote = poolInfo.quoteIsCurrency0 ? a0 : a1;
  const tokenRaw = poolInfo.quoteIsCurrency0 ? a1 : a0;
  const feeRaw = BigInt(fees[0].args.fee);
  const protocolPartRaw = BigInt(fees[0].args.protocolPart);
  const quoteRaw = side === 'buy' ? poolQuote + feeRaw : poolQuote - feeRaw;
  return { quoteRaw, tokenRaw, feeRaw, creatorPartRaw: feeRaw - protocolPartRaw };
}

// The trades-document fields of a filled swap (Mongo shape: raw amounts as strings), from what it
// paid and received by asset (`fill`: quoteRaw, tokenRaw, feeRaw, creatorPartRaw as bigints; a
// fee not known is null) and what its receipt gives (`blockNumber`, `blockTime`, `gasWei`; null,
// null and 0n when not known). A fill read from its receipt and one the operator settles both come
// through here.
function fillFields({ poolInfo, side, fill, expectedOutRaw, minOutRaw, impactBps, hash, blockNumber, blockTime, gasWei }) {
  const amountInRaw = side === 'buy' ? fill.quoteRaw : fill.tokenRaw;
  const amountOutRaw = side === 'buy' ? fill.tokenRaw : fill.quoteRaw;
  const expected = BigInt(expectedOutRaw);
  const q = toNum(fill.quoteRaw, poolInfo.quoteDecimals);
  const t = toNum(fill.tokenRaw, poolInfo.tokenDecimals);
  const known = (x) => (x === null ? null : String(x));
  return {
    side,
    status: 'filled',
    blockNumber,
    blockTime,
    amountInRaw: String(amountInRaw),
    amountOutRaw: String(amountOutRaw),
    quoteRaw: String(fill.quoteRaw),
    tokenRaw: String(fill.tokenRaw),
    price: t > 0 ? q / t : null,
    expectedOutRaw: String(expected),
    minOutRaw: String(minOutRaw),
    // Positive: we got less than the decision expected.
    slippageBps: expected > 0n ? Number(((expected - amountOutRaw) * 1_000_000n) / expected) / 100 : 0,
    impactBps,
    feeRaw: known(fill.feeRaw),
    // The creator's part of our own fee: the tick books our share of it as self-rebate (spec 5.3).
    creatorPartRaw: known(fill.creatorPartRaw),
    gasWei: String(gasWei),
    txHash: hash,
  };
}

// The fields of a mined swap whose fill its receipt's logs give (parseFill). Throws when the
// receipt or its block cannot be read as a fill.
async function filledFields(ctx, { poolInfo, side, receipt, ...facts }) {
  const fill = parseFill(receipt, { poolInfo, side });
  return fillFields({
    poolInfo, side, fill, ...facts,
    blockNumber: Number(BigInt(receipt.blockNumber)), blockTime: await blockTimeOf(ctx, receipt.blockNumber), gasWei: gasWeiOf(receipt),
  });
}

async function revertedFields(ctx, { side, amountInRaw, expectedOutRaw, minOutRaw, impactBps, hash, receipt }) {
  return {
    side,
    status: 'reverted',
    blockNumber: receipt ? Number(BigInt(receipt.blockNumber)) : null,
    blockTime: receipt ? await blockTimeOf(ctx, receipt.blockNumber) : null,
    amountInRaw: String(amountInRaw),
    amountOutRaw: '0',
    quoteRaw: '0',
    tokenRaw: '0',
    price: null,
    expectedOutRaw: String(expectedOutRaw),
    minOutRaw: String(minOutRaw),
    slippageBps: null,
    impactBps,
    feeRaw: '0',
    creatorPartRaw: '0',
    gasWei: receipt ? String(gasWeiOf(receipt)) : '0',
    txHash: hash,
  };
}

function pendingFields({ side, amountInRaw, expectedOutRaw, minOutRaw, impactBps, hash }) {
  return {
    side, status: 'pending', blockNumber: null, blockTime: null, amountInRaw: String(amountInRaw), amountOutRaw: null,
    quoteRaw: null, tokenRaw: null, price: null, expectedOutRaw: String(expectedOutRaw), minOutRaw: String(minOutRaw),
    slippageBps: null, impactBps, feeRaw: null, creatorPartRaw: null, gasWei: '0', txHash: hash || null,
  };
}

// A refusal before broadcast: Montra's bar becomes BarredError, anything else is thrown as it is.
function refusal(err) {
  if (err instanceof SendError && err.code === 'barred') return new BarredError(err.message);
  return err;
}

// One live swap of a proposal that passed every check. `db` is not written here: the tick writes
// the trade and the decision. Returns the trade in the trades-document shape, as paperFill does
// (id null until insertTrade, mode 'live', the decisionId, at = the block's time or now):
// - status 'filled': read from the receipt;
// - status 'reverted': mined but reverted, paying only gas;
// - status 'pending': the send may have gone out; the tick settles it on a later tick.
// Throws BarredError on Montra's bar, and any other refusal (nothing went out) as it is.
async function liveSwap({ ctx, db, poolInfo, proposal, decisionId, config }) {
  if (ctx.dryRun) throw new Error('liveSwap needs a live send context; this one is a dry run');
  const side = proposal.action;
  if (side !== 'buy' && side !== 'sell') throw new Error(`liveSwap needs a buy or a sell, not "${side}"`);
  const me = ctx.wallet.address;
  const router = poolInfo.addresses.router;
  const amountIn = BigInt(proposal.amountInRaw);
  const minOut = BigInt(proposal.minOutRaw);
  const facts = { side, amountInRaw: amountIn, expectedOutRaw: proposal.expectedOutRaw, minOutRaw: minOut, impactBps: proposal.impactBps };
  const trade = (fields) => ({ id: null, mode: 'live', decisionId, ...fields, at: atOf(fields, ctx.now()) });
  await refuseZeroQuote(ctx, keyOf(decisionId, 'swap'), BigInt(proposal.expectedOutRaw));

  // An ERC-20 input is approved to LaunchRouter first: exactly this trade's amount, or unlimited
  // with APPROVE_UNLIMITED. An approval that may be out leaves no trade: the next tick settles it.
  const input = side === 'buy' ? (poolInfo.quoteIsNative ? null : poolInfo.quote) : poolInfo.token;
  if (input) {
    try {
      await runStep(ctx, {
        ...keyOf(decisionId, 'approve'), kind: 'approval', cap: GAS.approve,
        build: async () => ((await allowanceOf(ctx, input, me, router)) >= amountIn
          ? null
          : buildApprove({ token: input, spender: router, amount: config.approveUnlimited ? MaxUint256 : amountIn })),
      });
    } catch (err) {
      throw refusal(err);
    }
  }

  let r;
  try {
    r = await runStep(ctx, {
      ...keyOf(decisionId, 'swap'), kind: 'trade', cap: GAS.swapCap,
      // The deadline counts from the latest block, read when the swap is built (after any approval).
      build: async () => {
        const { timestamp } = await latestBlock(ctx.read);
        const common = { router, key: poolInfo.key, quoteIsCurrency0: poolInfo.quoteIsCurrency0, amountIn, minOut, recipient: me, deadline: BigInt(timestamp + config.engine.deadlineSec) };
        return side === 'buy' ? buildBuy({ ...common, quote: poolInfo.quote }) : buildSell(common);
      },
    });
  } catch (err) {
    if (err instanceof SendError && err.action === 'reverted' && err.hash) {
      // The send is mined: if reading it back fails, leave the trade pending so resolvePendingTrades books it.
      try {
        const receipt = await ctx.read.call('eth_getTransactionReceipt', [err.hash]);
        return trade(await revertedFields(ctx, { ...facts, hash: err.hash, receipt }));
      } catch {
        return trade(pendingFields({ ...facts, hash: err.hash }));
      }
    }
    if (err && err.maybeSent) {
      const row = await ctx.repo.findSend(keyOf(decisionId, 'swap'));
      return trade(pendingFields({ ...facts, hash: err.hash || (row && row.hash) || null }));
    }
    throw refusal(err);
  }
  try {
    return trade(await filledFields(ctx, { poolInfo, ...facts, hash: r.hash, receipt: r.receipt }));
  } catch {
    // Mined, but the fill could not be read now: pending, so resolvePendingTrades re-reads and books it.
    return trade(pendingFields({ ...facts, hash: r.hash }));
  }
}

// After this many failed attempts to read a pending trade's fill, it is marked `stuck` (it stays
// pending, and so keeps trading blocked: tradeStats counts a pending trade as landing now).
const STUCK_AFTER = 10;

// Live trades left 'pending' are finished once their swap's ledger row is settled (step 2 of the
// tick settles it first). Each finished trade is updated in `trades` and returned with the
// decision outcome it earns. A row still signed or sent stays pending.
// One trade whose fill cannot be read (a receipt with no Swap log, a node error) never stops the
// others or the tick: it stays pending, its attempts are counted on the trade (resolveAttempts,
// resolveError), and at STUCK_AFTER it is marked `stuck: true` with an `error`. `onError` (optional)
// hears of each failure: ({ trade, err, attempts, stuck }), `stuck` true only on the attempt that
// made it so.
async function resolvePendingTrades({ ctx, db, poolInfo, onError = null }) {
  const col = db.collection('trades');
  const pending = await col.find({ mode: 'live', status: 'pending' }).sort({ id: 1 }).toArray();
  const done = [];
  for (const t of pending) {
    try {
      const row = await ctx.repo.findSend(keyOf(t.decisionId, 'swap'));
      const facts = { side: t.side, amountInRaw: t.amountInRaw, expectedOutRaw: t.expectedOutRaw, minOutRaw: t.minOutRaw, impactBps: t.impactBps };
      let fields = null;
      let note = null;
      if (!row || row.status === 'refused' || row.status === 'dropped') {
        fields = await revertedFields(ctx, { ...facts, hash: (row && row.hash) || t.txHash, receipt: null });
        note = row ? `the swap was ${row.status}: it never ran and cost nothing` : 'no ledger row for the swap: it never went out';
      } else if (row.status === 'mined' || row.status === 'reverted') {
        const receipt = await ctx.read.call('eth_getTransactionReceipt', [row.hash]);
        if (!receipt) continue;
        fields = row.status === 'mined'
          ? await filledFields(ctx, { poolInfo, ...facts, hash: row.hash, receipt })
          : await revertedFields(ctx, { ...facts, hash: row.hash, receipt });
      } else {
        continue;
      }
      if (fields.blockTime) fields.at = atOf(fields, null);
      // Only from pending: a trade another pass already finished is never booked again. A trade
      // that was stuck and settles after all is no longer stuck (its attempts stay as history).
      const r = await col.updateOne({ id: t.id, status: 'pending' }, { $set: fields, $unset: { stuck: '', error: '' } });
      if (r.matchedCount !== 1) continue;
      const { stuck: _stuck, error: _error, ...rest } = t;
      const trade = { ...rest, ...fields };
      done.push({ trade, outcome: fields.status === 'filled' ? 'live_filled' : 'live_reverted', note });
    } catch (err) {
      const message = (err && err.message) || String(err);
      const counted = await col.findOneAndUpdate(
        { id: t.id, status: 'pending' },
        { $inc: { resolveAttempts: 1 }, $set: { resolveError: message } },
        { returnDocument: 'after' },
      );
      if (!counted) continue;
      const attempts = counted.resolveAttempts;
      let trade = counted;
      let stuck = false;
      if (attempts >= STUCK_AFTER && !counted.stuck) {
        const error = `its fill could not be read after ${attempts} attempts: ${message}`;
        trade = (await col.findOneAndUpdate({ id: t.id, status: 'pending' }, { $set: { stuck: true, error } }, { returnDocument: 'after' })) || { ...counted, stuck: true, error };
        stuck = true;
      }
      if (onError) await onError({ trade, err, attempts, stuck });
    }
  }
  return done;
}

// The sender's own test of a receipt (src/send/sender.js): the swap succeeded.
const succeeded = (receipt) => receipt.status === '0x1' || receipt.status === 1 || receipt.status === 1n;

// What a settle reads from its swap's receipt. It never throws on what the node answers.
// → null when the receipt cannot be read now, or its block number or gas do not parse;
// { failed: true } when it says the swap did not succeed; else { blockNumber, blockTime, gasWei }
// (blockTime null when its block cannot be read).
async function receiptFacts(ctx, hash) {
  let receipt = null;
  try {
    receipt = await ctx.read.call('eth_getTransactionReceipt', [hash]);
  } catch {
    return null;
  }
  if (!receipt) return null;
  if (!succeeded(receipt)) return { failed: true };
  let blockNumber;
  let gasWei;
  try {
    blockNumber = Number(BigInt(receipt.blockNumber));
    gasWei = gasWeiOf(receipt);
  } catch {
    return null;
  }
  let blockTime = null;
  try {
    blockTime = await blockTimeOf(ctx, receipt.blockNumber);
  } catch {
    blockTime = null;
  }
  return { blockNumber, blockTime, gasWei };
}

// trade_settle, the operator's command for a stuck live trade (its swap succeeded, but its fill
// cannot be read from the receipt). It is filled with what the wallet received, `amountOutRaw`,
// which the operator read on the explorer, for the amount the trade recorded paying. Its fields are
// a fill's (fillFields). The fee is not known (null). The block and the gas are the receipt's when
// it can be read; otherwise there is no block and gas is 0, and the note says so. The trade is
// marked settledBy 'operator' with `reason` as settleReason, and is no longer stuck (its attempts
// stay as history). Only from pending and stuck, as resolvePendingTrades books, and only a swap
// that succeeded: its ledger row is mined (as settleRefusal checked it when the command was
// planned; a mined row never changes), and its receipt, when it can be read, says so too.
// → { trade, outcome: 'live_filled', note } for the tick to book as it books resolvePendingTrades'
// trades, or { refused: { code, message } } with nothing written: already_settled when the trade
// is no longer pending and stuck (it settled meanwhile), swap_not_mined.
async function settleStuckTrade({ ctx, db, poolInfo, tradeId, amountOutRaw, reason }) {
  const col = db.collection('trades');
  const open = { id: tradeId, mode: 'live', status: 'pending', stuck: true };
  const refused = (code, why) => ({ refused: { code, message: `trade #${tradeId} ${why}` } });
  const settledMeanwhile = () => refused('already_settled', 'is no longer pending and stuck: it settled meanwhile, and nothing was booked');
  const t = await col.findOne(open);
  if (!t) return settledMeanwhile();
  const row = await ctx.repo.findSend(keyOf(t.decisionId, 'swap'));
  if (!row || row.status !== 'mined') return refused('swap_not_mined', `has no mined swap in the send ledger (${row ? row.status : 'no row'}): only a swap that succeeded is settled`);
  const read = await receiptFacts(ctx, row.hash);
  if (read && read.failed) return refused('swap_not_mined', 'has a receipt that says its swap did not succeed: the agent books it reverted, and only a swap that succeeded is settled');
  const paid = BigInt(t.amountInRaw);
  const got = BigInt(amountOutRaw);
  const fill = t.side === 'buy'
    ? { quoteRaw: paid, tokenRaw: got, feeRaw: null, creatorPartRaw: null }
    : { quoteRaw: got, tokenRaw: paid, feeRaw: null, creatorPartRaw: null };
  const chain = read || { blockNumber: null, blockTime: null, gasWei: 0n };
  const fields = {
    ...fillFields({ poolInfo, side: t.side, fill, expectedOutRaw: t.expectedOutRaw, minOutRaw: t.minOutRaw, impactBps: t.impactBps, hash: row.hash, ...chain }),
    settledBy: 'operator',
    settleReason: reason,
  };
  if (fields.blockTime) fields.at = atOf(fields, null);
  const r = await col.updateOne(open, { $set: fields, $unset: { stuck: '', error: '' } });
  if (r.matchedCount !== 1) return settledMeanwhile();
  const { stuck: _stuck, error: _error, ...rest } = t;
  const note = read ? 'settled by the operator; gas from its receipt' : 'settled by the operator; its receipt could not be read, so gas is booked as 0';
  return { trade: { ...rest, ...fields }, outcome: 'live_filled', note };
}

module.exports = { liveSwap, resolvePendingTrades, settleStuckTrade, parseFill, BarredError, STUCK_AFTER };
