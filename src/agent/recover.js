'use strict';
const { settleSend, observeSend } = require('../send/steps');
const { createSendsRepo } = require('../db/sends');
const { runningFunding, updateFunding } = require('../db/funding');
const { emitEvent } = require('../db/events');
const { bookLandedFunding, landedRecord, fundingFailure } = require('../funding/claim');
const { swapLogged, STUCK_AFTER } = require('../exec/live');
const { emitStatus } = require('./commands');

const ABANDONED = 'interrupted before it finished; abandoned once its sends were settled. Anything claimed but not forwarded stays in the wallet that claimed it.';

// Recovery (spec 10), before the first tick and again at step 2 of every live tick:
// 1. every live send that was signed or sent but never settled is settled by its own bytes
//    (receipt, or the two-phase drop rule), with the context of the wallet that signed it. Held
//    bytes are re-broadcast only when `mayResend(row)` says so (the agent passes: the row's own
//    switch is fully on and the agent is not killed). Otherwise the row is only observed: its
//    receipt, or a confirmed drop, settles it, and nothing is ever re-sent. A row of a wallet
//    whose key this process does not hold (live funding off in the environment leaves the fee
//    key unloaded) is only observed too, through `read` (the read RPC): reads need no key, and
//    left unsettled it would block every live trade and burn until the key came back (review
//    2026-12-08, keyless-fee-row-blocks). Bytes that never reached the chain leave their nonce
//    unused, and are then settled only by a start with the key, or by another transaction at that
//    nonce: the warning for such a row says so. Without `read` such a row is left as it is;
// 2. a funding cycle still 'running' whose sends are all settled is marked failed (abandoned). First,
//    each of its steps that landed after the cycle stopped (held, then mined) is booked on the live
//    row, once (bookLandedFunding): that needs the pool (`poolInfo`); without it nothing is booked,
//    and a warning says so. Its record then shows each step as its send settled (a held one that
//    landed reads mined) and what its transfers moved (landedRecord: final review I1, L35).
// 3. a held send the node has returned in a block STUCK_AFTER times with no receipt (its row's
//    `included`: final review M2) is never sent again. A trade's swap whose Swap log from that
//    transaction is in that block succeeded: its row is recorded mined, and the trade then goes the
//    stuck -> trade_settle way (no receipt: step 2 counts its reads). Any other such send (a funding
//    send, a swap with no such log) is logged as an error with one status event (`send_stuck`):
//    nothing settles it without its receipt; a read RPC that returns receipts does.
// Pause and kill are left as stored. Returns { settled, unsettled, abandoned }: the tick trades
// only when `unsettled` is 0.
async function recover({ db, ctxs = {}, log, mayResend = () => false, poolInfo = null, now = Date.now, config = null, read = null }) {
  const repo = createSendsRepo(db);
  const byAddress = new Map();
  for (const c of [ctxs.trading, ctxs.fee]) if (c && c.wallet) byAddress.set(c.wallet.address.toLowerCase(), c);
  // What observeSend reads with, for a wallet whose key is not here: no sender, never a re-send.
  const watcherOf = (address) => ({ read, repo, wallet: { address }, now, dryRun: true });
  let settled = 0;
  for (const row of await repo.getUnsettledSends()) {
    const where = `${row.cycle_id} ${row.leg}/${row.step} (${row.hash})`;
    const keyed = byAddress.get(String(row.from || '').toLowerCase());
    const ctx = keyed || (read && row.from ? watcherOf(row.from) : null);
    if (!ctx) {
      log.warn(`unsettled send ${where} from ${row.from}: no key for that wallet in this process`);
      continue;
    }
    const resend = Boolean(keyed) && !ctx.dryRun && mayResend(row) === true;
    try {
      const out = resend ? await settleSend(ctx, row) : await observeSend(ctx, row);
      if (!out) {
        // Bytes that never reached the chain leave their nonce unused, and then nothing here settles
        // them: the line says what does (review 2026-12-08, KW-1).
        const why = !keyed
          ? `there is no key for that wallet (${row.from}) in this process, so it is only watched, never re-sent from here; a start with that wallet's key and its switch on sends it again`
          : ctx.dryRun
            ? 'live sending is off in the environment, so it cannot be settled now, and is never re-sent from here; it is sent again once live sending and its switch are on'
            : 'its switch is off or the agent is killed, so it is only watched, never re-sent while that lasts; it is sent again once its switch is on and the agent is not killed';
        log.warn(`send ${where} is still unsettled: ${why}. No live trade or burn goes until it settles: its receipt settles it, and so does another transaction from ${row.from} at its nonce ${row.nonce}, a minute after it lands (the send is then dropped: it never ran)`);
        continue;
      }
      settled += 1;
      log.info(out.dropped ? `send ${where} ${out.expired ? 'expired unsent' : 'was dropped'}: it never ran` : `send ${where} settled${resend ? '' : ' from its receipt'}`);
    } catch (err) {
      log.warn(`send ${where} is still unsettled: ${err.message}`);
    }
  }
  settled += await stalledSends({ db, repo, byAddress, log, poolInfo, config });
  const left = await repo.getUnsettledSends();
  const abandoned = [];
  for (const f of await runningFunding(db)) {
    if (left.some((r) => r.cycle_id === `funding:${f.id}`)) continue;
    if (poolInfo) await bookLandedFunding({ db, poolInfo, doc: f, repo, nowMs: now(), read: ctxs.trading?.read ?? read, splitter: config?.funding?.splitter });
    else log.warn(`funding cycle ${f.id}: the pool is not known here, so a step of it that landed late is not booked`);
    const doc = await updateFunding(db, f.id, { status: 'failed', error: f.error ? `${f.error}; ${ABANDONED}` : ABANDONED, ...(await landedRecord({ doc: f, repo })) });
    await emitEvent(db, 'funding', doc);
    abandoned.push(f.id);
    // The line a cycle that fails at once gets (tick.js): the step it stopped at, and why.
    log.warn(fundingFailure(doc));
  }
  return { settled, unsettled: left.length, abandoned };
}

// The variable naming the RPC a held send's receipt is read through: the read RPC, READ_RPC_URL
// when it is set apart, else MONTRA_RPC_URL, where every read then goes (final re-review N1).
const receiptRpcName = (config) => (config && config.readRpcUrl && config.readRpcUrl !== config.montraRpcUrl ? 'READ_RPC_URL' : 'MONTRA_RPC_URL');

// Step 3 of recover(). → how many rows it settled.
async function stalledSends({ db, repo, byAddress, log, poolInfo, config }) {
  let settled = 0;
  for (const row of await repo.getUnsettledSends()) {
    if (!(row.included && row.included.hash === row.hash && row.included.count >= STUCK_AFTER)) continue;
    const key = { cycleId: row.cycle_id, leg: row.leg, step: row.step };
    const where = `${row.cycle_id} ${row.leg}/${row.step} (${row.hash})`;
    const ctx = byAddress.get(String(row.from || '').toLowerCase());
    const isSwap = String(row.cycle_id).startsWith('trade:') && row.leg === 'swap' && row.step === 'swap';
    let proven = false;
    if (isSwap && ctx && poolInfo) {
      try {
        proven = await swapLogged(ctx, poolInfo, row);
      } catch (err) {
        log.warn(`send ${where}: its Swap log could not be read: ${err.message}`);
      }
    }
    if (proven) {
      const note = `mined in block ${row.included.blockNumber}: its Swap log shows it succeeded, but the node returned no receipt in ${row.included.count} reads`;
      await repo.recordSend({ ...key, status: 'mined', hash: row.hash, nonce: row.nonce, dryRun: false, from: row.from, note });
      settled += 1;
      log.warn(`send ${where} ${note}: its trade is settled from here as a fill with no receipt`);
      continue;
    }
    if (row.included.reported) continue;
    await repo.markIncluded(key, { ...row.included, reported: true });
    log.error(`send ${where} is in block ${row.included.blockNumber}, but the node returned no receipt for it in ${row.included.count} reads: nothing new is sent until it settles; point ${receiptRpcName(config)} (where the receipts are read) at a node that returns its receipt`);
    if (config) await emitStatus(db, config, { reason: 'send_stuck' });
  }
  return settled;
}

module.exports = { recover };
