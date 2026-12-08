'use strict';
const { Transaction, getAddress, toQuantity } = require('ethers');
const { ROUTER } = require('../montra/abi');
const { latestBlock } = require('../montra/call');
const { decodeRevert } = require('../montra/errors');
const { SendError } = require('./sender');
const { NotAllowedError } = require('./allowlist');

class LegError extends Error {
  constructor(message) { super(message); this.name = 'LegError'; }
}

// The ledger's name for a send: a dry run's hash is prefixed so that no public total or feed,
// which count only real 0x… hashes, can ever include it.
function ledgerSignature(r) {
  if (!r || !r.hash) return null;
  return r.dryRun ? `dry_${r.hash}` : r.hash;
}

// A live send's gas limit is the node's estimate plus 30% (docs 913). A dry run broadcasts
// nothing, and a later leg's estimate would revert for want of the funds a claim would have
// brought, so the cap stands in.
async function gasLimitFor(ctx, tx, cap) {
  if (ctx.dryRun) return cap;
  try {
    const est = BigInt(await ctx.read.call('eth_estimateGas', [{ from: ctx.wallet.address, to: tx.to, data: tx.data, value: toQuantity(tx.value || 0n) }]));
    return (est * 13n) / 10n;
  } catch (err) {
    const revert = decodeRevert(err && err.data);
    if (revert) throw new LegError(`the node says this send would fail: ${revert.name}`);
    throw new LegError(`could not estimate gas for this send: ${err && err.message}`);
  }
}

async function receiptOf(ctx, hash) {
  const r = await ctx.read.call('eth_getTransactionReceipt', [hash]);
  if (!r) throw new LegError(`no receipt for ${hash}`);
  return r;
}

function findLogs(receipt, { address, iface, event }) {
  const topic = iface.getEvent(event).topicHash;
  return ((receipt && receipt.logs) || [])
    .filter((l) => getAddress(l.address) === getAddress(address) && l.topics && l.topics[0] === topic)
    .map((l) => iface.parseLog({ topics: l.topics, data: l.data }));
}

// Whatever leaves runStep after a send may have gone out must leave the cycle unfinished.
function unfinished(err) {
  const e = err instanceof Error ? err : new Error(String(err));
  e.maybeSent = true;
  return e;
}

// A row that moved nothing: Montra refused the bytes, or they can never land (dropped).
const MOVED_NOTHING = new Set(['refused', 'dropped']);
const movedNothing = (row) => MOVED_NOTHING.has(row.status);

// The swap's own deadline, from its signed bytes in the send ledger: LaunchRouter refuses the swap
// after it, so it was mined no later. null when the bytes are missing or do not decode as a swap.
function signedDeadline(row) {
  try {
    if (!row || typeof row.raw !== 'string') return null;
    const [p] = ROUTER.decodeFunctionData('swapExactIn', Transaction.from(row.raw).data);
    const d = Number(p.deadline);
    return Number.isSafeInteger(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

// What a confirmed expiry starts its row's note with (resolvePendingTrades books its trade by it).
const EXPIRED_UNSENT = 'expired unsent';
const expiredUnsent = (row) => Boolean(row) && row.status === 'dropped' && String(row.note || '').startsWith(`${EXPIRED_UNSENT}:`);

// Whether the latest block is past a trade's swap's signed deadline (the row's ledger key a trade's
// swap, and its bytes LaunchRouter.swapExactIn). LaunchRouter reverts a swap mined after its deadline
// (Expired, docs 1841), and block times never go back, so such bytes can never fill whatever becomes
// of them: at worst they are mined as a reverted no-op. A node behind can only show an earlier
// block, never a later one. → { deadline, blockTime }, or null: not yet past it, or any other row
// (no guess is made for it). A block read that fails throws: no verdict.
async function pastDeadline(ctx, row) {
  if (!(String(row.cycle_id).startsWith('trade:') && row.leg === 'swap' && row.step === 'swap')) return null;
  const deadline = signedDeadline(row);
  if (deadline === null) return null;
  const { timestamp } = await latestBlock(ctx.read);
  return timestamp > deadline ? { deadline, blockTime: timestamp } : null;
}

// Held bytes can never land once another transaction has taken their nonce. But Montra's RPC
// serves each read from one of several nodes, which can be a block apart (docs 2026-12-03 2505), so the count
// and the receipt may come from different nodes. A drop is therefore decided in two phases:
//   suspicion     the mined count is past the row's nonce, and then (read after the count) the
//                 node has neither a receipt nor the transaction: the row is marked drop_suspect
//                 and stays held;
//   confirmation  on a resume at least DROP_CONFIRM_MS later, the same three reads say the same:
//                 only then is it dropped and the step rebuilt.
// A trade's swap past its signed deadline (pastDeadline) goes the same two phases with its nonce
// still unused: its bytes may never have reached the chain, and re-sent now they are only refused
// Expired, which would hold the row (and every live trade, funding and burn with it) for good.
// Confirmed, it is dropped as expired unsent (suspect.expired); its leg is not rebuilt (runStep).
// A suspicion counts only for the rule that made it.
// A receipt or a known transaction at any point clears the suspicion and the bytes are settled
// or re-sent as they are. Any read that fails is no verdict: the step stays held.
const DROP_CONFIRM_MS = 60_000;

async function dropVerdict(ctx, key, row) {
  if (row.nonce === null || row.nonce === undefined) return { act: 'resend' };
  const clear = async () => { if (row.drop_suspect) await ctx.repo.markDropSuspect(key, null); };
  const count = Number(BigInt(await ctx.read.call('eth_getTransactionCount', [ctx.wallet.address, 'latest'])));
  const expired = count <= Number(row.nonce) ? await pastDeadline(ctx, row) : null;
  if (count <= Number(row.nonce) && !expired) { await clear(); return { act: 'resend' }; }
  const prior = row.drop_suspect;
  const suspect = prior && prior.hash === row.hash && Boolean(prior.expired) === Boolean(expired) ? prior : null;
  if (await ctx.read.call('eth_getTransactionReceipt', [row.hash])) { await clear(); return { act: 'resend' }; }
  const tx = await ctx.read.call('eth_getTransactionByHash', [row.hash]);
  if (tx && tx.blockNumber !== null && tx.blockNumber !== undefined) {
    // In a block, with no receipt (final review M2): it can never be dropped or replaced, so it is
    // held, never sent again (a re-send only meets "nonce too low" and a confirm wait), and each
    // such answer is counted on the row. recover() takes it from there once the count is high.
    await clear();
    const seen = row.included && row.included.hash === row.hash ? row.included : null;
    const included = { hash: row.hash, blockNumber: Number(BigInt(tx.blockNumber)), count: (seen ? seen.count : 0) + 1, at: seen ? seen.at : new Date(ctx.now()).toISOString(), ...(seen && seen.reported ? { reported: true } : {}) };
    await ctx.repo.markIncluded(key, included);
    return { act: 'wait', included };
  }
  if (tx) { await clear(); return { act: 'resend' }; }
  if (!suspect) {
    const fresh = { at: new Date(ctx.now()).toISOString(), count, hash: row.hash, ...(expired ? { expired } : {}) };
    await ctx.repo.markDropSuspect(key, fresh);
    return { act: 'wait', suspect: fresh };
  }
  if (ctx.now() - Date.parse(suspect.at) < DROP_CONFIRM_MS) return { act: 'wait', suspect };
  return { act: 'drop', suspect, count };
}

// The note a confirmed drop records on its row, and what settleHeld and observeSend return for it.
function dropNote(row, v) {
  const confirmed = `suspected at ${v.suspect.at} and confirmed with the account's mined count at ${v.count}, no receipt and no such transaction`;
  if (v.suspect.expired) return `${EXPIRED_UNSENT}: the swap ${row.hash} at nonce ${row.nonce} is past its deadline ${v.suspect.expired.deadline} with its nonce unused, so it can never fill (at worst its bytes are mined as a reverted no-op); ${confirmed}`;
  return `dropped: the bytes ${row.hash} at nonce ${row.nonce} can never land; ${confirmed}`;
}
const dropOut = (v) => (v.suspect.expired ? { dropped: true, expired: true } : { dropped: true });

// Settles a live signed/sent row that carries its bytes, exactly as a resume does, and never
// builds anything: { hash, receipt } once settled, { dropped: true } once a drop is confirmed (the
// row is then recorded 'dropped'; expired: true too for a swap that expired unsent), else it
// throws marked maybeSent (the send may still land).
async function settleHeld(ctx, key, row, { kind = 'trade', persist }) {
  let v;
  try { v = await dropVerdict(ctx, key, row); } catch (err) { throw unfinished(err); }
  if (v.act === 'wait' && v.included) {
    // One more look for its receipt (a node a block behind answers the next read), settled as a
    // receipt settles it when it may not be re-sent; it is never broadcast again.
    const seen = await receiptSettles(ctx, key, row).catch(() => null);
    if (seen) return seen;
    const err = new LegError(`${key.leg}/${key.step}: ${row.hash} is in block ${v.included.blockNumber}, but the node returns no receipt for it (seen ${v.included.count} times); it is never sent again`);
    err.hash = row.hash;
    throw unfinished(err);
  }
  if (v.act === 'wait') {
    const late = v.suspect.expired;
    const err = new LegError(late
      ? `${key.leg}/${key.step}: ${row.hash} at nonce ${row.nonce} looks expired unsent (the latest block is past its deadline ${late.deadline}, its nonce is unused, and the node has no receipt and no such transaction since ${v.suspect.at}); it is recorded dropped only if that still holds ${DROP_CONFIRM_MS / 1000} s on`
      : `${key.leg}/${key.step}: ${row.hash} at nonce ${row.nonce} looks dropped (its nonce is used, and the node has no receipt and no such transaction since ${v.suspect.at}); it is rebuilt only if that still holds ${DROP_CONFIRM_MS / 1000} s on`);
    err.hash = row.hash;
    throw unfinished(err);
  }
  if (v.act === 'drop') {
    try {
      await ctx.repo.recordSend({ ...key, status: 'dropped', hash: row.hash, nonce: row.nonce, dryRun: false, from: ctx.wallet.address, note: dropNote(row, v) });
      await ctx.repo.markDropSuspect(key, null);
    } catch (err) { throw unfinished(err); }
    return dropOut(v);
  }
  try {
    const r = await ctx.sender.resend({ address: ctx.wallet.address, raw: row.raw, hash: row.hash, nonce: row.nonce, kind, persist });
    return { hash: r.hash, receipt: r.receipt || null };
  } catch (err) {
    // The allowlist changed since these bytes were signed: they are never broadcast again, but a
    // receipt or a confirmed drop still settles the row (observeSend: reads only).
    if (err instanceof NotAllowedError) {
      const seen = await observeSend(ctx, row).catch(() => null);
      if (seen) return seen;
    }
    throw unfinished(err);
  }
}

const persistFor = (ctx, key) => (p) => ctx.repo.recordSend({ ...key, status: p.status, raw: p.raw, hash: p.hash, nonce: p.nonce, dryRun: Boolean(p.dryRun), from: ctx.wallet.address });

async function runStep(ctx, { cycleId, leg, step, kind = 'trade', cap, build }) {
  const key = { cycleId, leg, step };
  const persist = persistFor(ctx, key);
  const prior = await ctx.repo.findSend(key);
  const live = prior && !prior.dry_run;
  if (ctx.dryRun) {
    // A dry run must never write over a live row: it would hide a real send.
    if (live && !movedNothing(prior)) throw unfinished(new Error(`a live send exists for ${leg}/${step}; a dry run must not touch it`));
  } else if (live && !movedNothing(prior)) {
    if (prior.status === 'mined') {
      try {
        return { hash: prior.hash, receipt: await receiptOf(ctx, prior.hash), dryRun: false, resumed: true };
      } catch (err) { throw unfinished(err); }
    }
    if (prior.status === 'reverted') throw new LegError(`${leg}/${step} was mined but reverted (${prior.hash})`);
    if (!((prior.status === 'signed' || prior.status === 'sent') && prior.raw)) {
      throw unfinished(new LegError(`cannot tell whether ${leg}/${step} went out (status ${prior.status})`));
    }
    const out = await settleHeld(ctx, key, prior, { kind, persist });
    if (!out.dropped) return { hash: out.hash, receipt: out.receipt, dryRun: false, resumed: true };
    // A swap that expired unsent moved nothing, but its amount and minimum are a decision's of a
    // minute or more ago, and building it again would trade on them with no fresh decision or check:
    // the leg fails instead, and the next tick decides afresh.
    if (out.expired) throw new LegError(`${leg}/${step} ${EXPIRED_UNSENT}: it moved nothing, and is never built again from its stale decision; the next tick decides afresh`);
    // A confirmed drop moved nothing: the step is built afresh below, at a new nonce.
  }
  const body = await build();
  if (!body) return null;
  const gasLimit = await gasLimitFor(ctx, body, cap);
  try {
    const r = await ctx.sender.send({ wallet: ctx.wallet, tx: { ...body, gasLimit }, kind, persist });
    return { hash: r.hash, receipt: r.receipt || null, dryRun: Boolean(r.dryRun), resumed: false };
  } catch (err) {
    if (err instanceof SendError && !err.maybeSent) {
      // The nonce its bytes were signed at, when they were (none for a refusal before signing).
      await ctx.repo.recordSend({ ...key, status: 'refused', hash: err.hash || null, nonce: err.nonce, dryRun: ctx.dryRun, error: err.message, from: ctx.wallet.address });
      throw err;
    }
    throw unfinished(err);
  }
}

// A swap quoted at 0 has no price: refused before any of its sends, approvals included. A swap
// already on the ledger (a resume) is settled from that row instead, whatever the quote says now.
const ZERO_QUOTE = 'the quote for this swap is 0; not trading without a price';
async function refuseZeroQuote(ctx, swapKey, expectedOut) {
  if (expectedOut !== 0n) return;
  const row = await ctx.repo.findSend(swapKey);
  if (row && !row.dry_run && !movedNothing(row)) return;
  throw new LegError(ZERO_QUOTE);
}

// A send settled outside any leg (an orphaned recovery send, its cycle no longer running): the
// same rules as a resume, and nothing else is recorded. `kind` only paces a re-send.
async function settleSend(ctx, row) {
  const key = { cycleId: row.cycle_id, leg: row.leg, step: row.step };
  return settleHeld(ctx, key, row, { kind: 'trade', persist: persistFor(ctx, key) });
}

// A held row's receipt, when the node returns it: the row is recorded mined or reverted. → { hash,
// receipt }, or null when there is none.
async function receiptSettles(ctx, key, row) {
  const receipt = await ctx.read.call('eth_getTransactionReceipt', [row.hash]);
  if (!receipt) return null;
  const ok = receipt.status === '0x1' || receipt.status === 1 || receipt.status === 1n;
  await ctx.repo.recordSend({ ...key, status: ok ? 'mined' : 'reverted', hash: row.hash, nonce: row.nonce, dryRun: false, from: row.from });
  if (row.drop_suspect) await ctx.repo.markDropSuspect(key, null);
  return { hash: row.hash, receipt };
}

// The same row settled by looking only, for when it may not be re-sent (its switch is off, or the
// agent is killed): its receipt marks it mined or reverted, and the two-phase drop rule (reads
// only) can mark it dropped. It never broadcasts and never builds. → { hash, receipt } once
// settled, { dropped: true } once a drop is confirmed (expired: true too for a swap that expired
// unsent), else null: still unsettled.
async function observeSend(ctx, row) {
  const key = { cycleId: row.cycle_id, leg: row.leg, step: row.step };
  const seen = await receiptSettles(ctx, key, row);
  if (seen) return seen;
  const v = await dropVerdict(ctx, key, row);
  if (v.act !== 'drop') return null;
  await ctx.repo.recordSend({ ...key, status: 'dropped', hash: row.hash, nonce: row.nonce, dryRun: false, from: row.from, note: dropNote(row, v) });
  await ctx.repo.markDropSuspect(key, null);
  return dropOut(v);
}

// A live send for this step that is signed or sent, so may still be on its way. A leg settles such
// a row (its approvals) before anything that could stop the leg: a quote, a ceiling, a zero check.
async function heldRow(ctx, key) {
  const row = await ctx.repo.findSend({ cycleId: key.cycleId, leg: key.leg, step: key.step });
  return row && !row.dry_run && (row.status === 'signed' || row.status === 'sent') ? row : null;
}

module.exports = { runStep, settleSend, observeSend, heldRow, ledgerSignature, findLogs, gasLimitFor, LegError, movedNothing, refuseZeroQuote, ZERO_QUOTE, DROP_CONFIRM_MS, signedDeadline, expiredUnsent };
