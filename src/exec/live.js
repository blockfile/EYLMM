'use strict';
const { MaxUint256, toQuantity } = require('ethers');
const { ERC20, HOOK, POOL_MANAGER } = require('../montra/abi');
const { GAS, buildApprove, buildBuy, buildSell } = require('../montra/trade');
const { callView, latestBlock } = require('../montra/call');
const { runStep, findLogs, refuseZeroQuote, signedDeadline, expiredUnsent, LegError } = require('../send/steps');
const { SendError } = require('../send/sender');
const { tradeSendKey } = require('../db/sends');
const { toNum } = require('../market/price');

// The 2026-11-27 Montra RPC held an account's sends for an hour after 3 drops of its own doing
// (old docs 2228; its 2026-12-03 docs have no such answer). An RPC that still answers `barred`
// pauses the agent for an hour: the tick turns this into pauses.barred.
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
// A block time a fill may be booked at: seconds, finite and over 0 (a node's 0 is no time: 1970).
const knownTime = (sec) => Number.isFinite(sec) && sec > 0;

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
// receipt or its block cannot be read as a fill. A fill is never booked without its block's time
// (final review item 1): the integrity checks count a trade by it, so a block the node does not
// return (null) leaves the trade pending, to be read again.
async function filledFields(ctx, { poolInfo, side, receipt, ...facts }) {
  const fill = parseFill(receipt, { poolInfo, side });
  const blockTime = await blockTimeOf(ctx, receipt.blockNumber);
  if (!knownTime(blockTime)) throw new LegError(`the swap was mined, but its block ${Number(BigInt(receipt.blockNumber))} could not be read`);
  return fillFields({
    poolInfo, side, fill, ...facts,
    blockNumber: Number(BigInt(receipt.blockNumber)), blockTime, gasWei: gasWeiOf(receipt),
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

// `resolveError`, when given, says why the trade was left pending (as resolvePendingTrades records
// each failed read).
function pendingFields({ side, amountInRaw, expectedOutRaw, minOutRaw, impactBps, hash, resolveError = null }) {
  return {
    side, status: 'pending', blockNumber: null, blockTime: null, amountInRaw: String(amountInRaw), amountOutRaw: null,
    quoteRaw: null, tokenRaw: null, price: null, expectedOutRaw: String(expectedOutRaw), minOutRaw: String(minOutRaw),
    slippageBps: null, impactBps, feeRaw: null, creatorPartRaw: null, gasWei: '0', txHash: hash || null,
    ...(resolveError ? { resolveError } : {}),
  };
}

// A refusal before broadcast: an RPC's bar becomes BarredError, anything else is thrown as it is.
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
// Throws BarredError on an RPC's bar, and any other refusal (nothing went out) as it is.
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
      const approval = await runStep(ctx, {
        ...keyOf(decisionId, 'approve'), kind: 'approval', cap: GAS.approve,
        build: async () => ((await allowanceOf(ctx, input, me, router)) >= amountIn
          ? null
          : buildApprove({ token: input, spender: router, amount: config.approveUnlimited ? MaxUint256 : amountIn })),
      });
      if (approval && proposal.managed) return { approvalOnly: true };
    } catch (err) {
      throw refusal(err);
    }
  }

  let r;
  try {
    r = await runStep(ctx, {
      ...keyOf(decisionId, 'swap'), kind: 'trade', cap: GAS.swapCap,
      // A managed approval gets its own tick. Managed swap bytes also expire from the market read
      // that authorized them, even if signing or simulation takes longer.
      build: async () => {
        const { timestamp } = await latestBlock(ctx.read);
        const deadline = (proposal.managed ? proposal.blockTime : timestamp) + config.engine.deadlineSec;
        if (!Number.isSafeInteger(deadline) || deadline <= timestamp) throw new LegError('the proposal expired before signing');
        const common = { router, key: poolInfo.key, quoteIsCurrency0: poolInfo.quoteIsCurrency0, amountIn, minOut, recipient: me, deadline: BigInt(deadline) };
        return side === 'buy' ? buildBuy({ ...common, quote: poolInfo.quote }) : buildSell(common);
      },
    });
  } catch (err) {
    if (err instanceof SendError && err.action === 'reverted' && err.hash) {
      // Mined and reverted. Until its receipt can be read the trade stays pending, so
      // resolvePendingTrades books the revert with the gas it really paid.
      try {
        const receipt = await ctx.read.call('eth_getTransactionReceipt', [err.hash]);
        if (!receipt) return trade(pendingFields({ ...facts, hash: err.hash, resolveError: 'mined and reverted, but the node returned no receipt yet' }));
        return trade(await revertedFields(ctx, { ...facts, hash: err.hash, receipt }));
      } catch (readErr) {
        return trade(pendingFields({ ...facts, hash: err.hash, resolveError: `mined and reverted, but its receipt could not be read: ${readErr.message}` }));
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
  } catch (readErr) {
    // Mined, but the fill could not be read now: pending, so resolvePendingTrades re-reads and books it.
    return trade(pendingFields({ ...facts, hash: r.hash, resolveError: `mined, but its fill could not be read now: ${readErr.message}` }));
  }
}

// After this many failed attempts to read a pending trade's fill, it is marked `stuck` (it stays
// pending, and so keeps trading blocked: tradeStats counts a pending trade as landing now).
const STUCK_AFTER = 10;

// Live trades left 'pending' are finished once their swap's ledger row is settled (step 2 of the
// tick settles it first). Each finished trade is updated in `trades` and returned with the
// decision outcome it earns. A row still signed or sent stays pending.
// One trade whose fill cannot be read (a receipt with no Swap log, a receipt the node does not
// return, a node error) never stops the others or the tick: it stays pending, its attempts are
// counted on the trade (resolveAttempts, resolveError), and at STUCK_AFTER it is marked `stuck:
// true` with an `error`. A reverted swap whose receipt is still not returned then is booked
// reverted instead, from its ledger row (hd-1). `onError` (optional)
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
        // Its hash is of bytes signed but never broadcast, which no explorer has: the public API serves
        // a trade marked so with none (rehearsal E, 2026-12-08; src/api/serialize.js tradeView).
        fields.notSent = true;
        if (!row) note = 'no ledger row for the swap: it never went out';
        else note = expiredUnsent(row) ? 'the swap expired unsent: it never ran and cost nothing' : `the swap was ${row.status}: it never ran and cost nothing`;
      } else if (row.status === 'mined' || row.status === 'reverted') {
        const receipt = await ctx.read.call('eth_getTransactionReceipt', [row.hash]);
        if (receipt) {
          fields = row.status === 'mined'
            ? await filledFields(ctx, { poolInfo, ...facts, hash: row.hash, receipt })
            : await revertedFields(ctx, { ...facts, hash: row.hash, receipt });
        } else if (row.status === 'reverted' && (t.resolveAttempts || 0) + 1 >= STUCK_AFTER) {
          // A reverted swap moved nothing but its gas, and the sender saw its failed receipt before it
          // wrote the row: after STUCK_AFTER reads that return none, it is booked reverted from the
          // ledger row, gas 0, and the note says so (a settle only takes a mined swap).
          fields = await revertedFields(ctx, { ...facts, hash: row.hash, receipt: null });
          note = `the swap reverted (its send ledger row says so), but the node returned no receipt in ${STUCK_AFTER} reads: gas is booked as 0`;
        } else {
          // Counted below; at STUCK_AFTER a mined swap is marked stuck, and trade_settle can reach it.
          throw new LegError(`its swap is ${row.status} in the send ledger, but the node returns no receipt for ${row.hash}`);
        }
      } else {
        continue;
      }
      if (fields.blockTime) fields.at = atOf(fields, null);
      // Written with its final fields, not yet booked: the caller books it onto the live row once
      // (src/agent/pendingTrades.js), and step 2 books it later should that fail part way, with the
      // note its decision is to carry (bookNote: final review L15).
      fields.booked = false;
      fields.bookNote = note;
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

// Whether a held swap the node returns in a block, with no receipt (final review M2: the send row's
// `included`), succeeded: the pool manager's Swap log for this pool from that very transaction, in
// that block, proves it (a reverted transaction leaves no log). → true when the log is there; false
// when it is not, which proves nothing (the node may lack the logs as it lacks the receipt).
async function swapLogged(ctx, poolInfo, row) {
  const n = toQuantity(row.included.blockNumber);
  const logs = await ctx.read.call('eth_getLogs', [{ address: poolInfo.addresses.poolManager, topics: [POOL_MANAGER.getEvent('Swap').topicHash, poolInfo.poolId], fromBlock: n, toBlock: n }]);
  return (logs || []).some((l) => String(l.transactionHash).toLowerCase() === String(row.hash).toLowerCase());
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

// The time a settle books its trade at when the swap's block time cannot be read (final review
// item 1): never earlier than the swap can have been mined. The later of the latest block's time
// (a lagging node's can be earlier than the swap's) and the swap's deadline bound: its signed
// deadline, else its own time plus DEADLINE_SEC. → { blockTime, how }, or null when neither is known.
async function settleTimeOf(ctx, trade, row, deadlineSec) {
  let latest = null;
  try {
    const { timestamp } = await latestBlock(ctx.read);
    if (knownTime(timestamp)) latest = timestamp;
  } catch {
    latest = null;
  }
  let bound = signedDeadline(row);
  let boundHow = bound === null ? null : 'its signed deadline';
  if (bound === null) {
    const atMs = trade.at instanceof Date ? trade.at.getTime() : NaN;
    if (Number.isFinite(atMs) && atMs > 0 && Number.isSafeInteger(deadlineSec) && deadlineSec > 0) {
      bound = Math.ceil(atMs / 1000) + deadlineSec;
      boundHow = `its own time plus DEADLINE_SEC, ${deadlineSec} s`;
    }
  }
  if (latest !== null && (bound === null || latest >= bound)) return { blockTime: latest, how: 'the latest block\'s time (it was mined no later)' };
  if (bound === null) return null;
  return { blockTime: bound, how: `${boundHow} (the router mines it no later)${latest === null ? '' : ', later than the latest block\'s time'}` };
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
// It is never booked without a time (final review item 1): with its block's time unknown, it is
// booked at settleTimeOf's (from the swap's ledger row; `deadlineSec` is config.engine.deadlineSec,
// for a row whose signed deadline cannot be read), marked blockTimeFrom 'settle' (the learner takes
// no markouts from it), and the note says so. With no time at all it is refused settle_failed, and
// the operator sends it again.
// → { trade, outcome: 'live_filled', note } for the tick to book as it books resolvePendingTrades'
// trades, or { refused: { code, message } } with nothing written: already_settled when the trade
// is no longer pending and stuck (it settled meanwhile), swap_not_mined, settle_failed.
async function settleStuckTrade({ ctx, db, poolInfo, tradeId, amountOutRaw, reason, deadlineSec }) {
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
  const estimate = knownTime(chain.blockTime) ? null : await settleTimeOf(ctx, t, row, deadlineSec);
  if (!knownTime(chain.blockTime) && !estimate) {
    return refused('settle_failed', 'cannot be given a time: its block and the latest block could not be read, nor its signed deadline or its own time with DEADLINE_SEC, and a trade with no time would count in no integrity check; nothing was booked; send the settle again once the node answers');
  }
  let note = read ? 'settled by the operator; gas from its receipt' : 'settled by the operator; its receipt could not be read, so gas is booked as 0';
  if (estimate) note += `, and ${read ? 'its block\'s time could not be read, so ' : ''}it is booked at ${estimate.how}`;
  const fields = {
    ...fillFields({
      poolInfo, side: t.side, fill, expectedOutRaw: t.expectedOutRaw, minOutRaw: t.minOutRaw, impactBps: t.impactBps, hash: row.hash,
      ...chain, blockTime: estimate ? estimate.blockTime : chain.blockTime,
    }),
    ...(estimate ? { blockTimeFrom: 'settle' } : {}),
    settledBy: 'operator',
    settleReason: reason,
    booked: false, // as resolvePendingTrades writes it: the caller books it once, with this note
    bookNote: note,
  };
  fields.at = atOf(fields, null);
  const r = await col.updateOne(open, { $set: fields, $unset: { stuck: '', error: '' } });
  if (r.matchedCount !== 1) return settledMeanwhile();
  const { stuck: _stuck, error: _error, ...rest } = t;
  return { trade: { ...rest, ...fields }, outcome: 'live_filled', note };
}

module.exports = { liveSwap, resolvePendingTrades, settleStuckTrade, swapLogged, parseFill, pendingFields, BarredError, STUCK_AFTER };
