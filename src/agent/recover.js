'use strict';
const { settleSend, observeSend } = require('../send/steps');
const { createSendsRepo } = require('../db/sends');
const { runningFunding, updateFunding } = require('../db/funding');
const { emitEvent } = require('../db/events');
const { bookLandedFunding, landedRecord } = require('../funding/claim');

const ABANDONED = 'interrupted before it finished; abandoned once its sends were settled. Anything claimed but not forwarded stays in the wallet that claimed it.';

// Recovery (spec 10), before the first tick and again at step 2 of every live tick:
// 1. every live send that was signed or sent but never settled is settled by its own bytes
//    (receipt, or the two-phase drop rule), with the context of the wallet that signed it. Held
//    bytes are re-broadcast only when `mayResend(row)` says so (the agent passes: the row's own
//    switch is fully on and the agent is not killed). Otherwise the row is only observed: its
//    receipt, or a confirmed drop, settles it, and nothing is ever re-sent;
// 2. a funding cycle still 'running' whose sends are all settled is marked failed (abandoned). First,
//    each of its steps that landed after the cycle stopped (held, then mined) is booked on the live
//    row, once (bookLandedFunding): that needs the pool (`poolInfo`); without it nothing is booked,
//    and a warning says so. Its record then shows each step as its send settled (a held one that
//    landed reads mined) and what its transfers moved (landedRecord: final review I1, L35).
// Pause and kill are left as stored. Returns { settled, unsettled, abandoned }: the tick trades
// only when `unsettled` is 0.
async function recover({ db, ctxs = {}, log, mayResend = () => false, poolInfo = null, now = Date.now }) {
  const repo = createSendsRepo(db);
  const byAddress = new Map();
  for (const c of [ctxs.trading, ctxs.fee]) if (c && c.wallet) byAddress.set(c.wallet.address.toLowerCase(), c);
  let settled = 0;
  for (const row of await repo.getUnsettledSends()) {
    const where = `${row.cycle_id} ${row.leg}/${row.step} (${row.hash})`;
    const ctx = byAddress.get(String(row.from || '').toLowerCase());
    if (!ctx) {
      log.warn(`unsettled send ${where} from ${row.from}: no key for that wallet in this process`);
      continue;
    }
    const resend = !ctx.dryRun && mayResend(row) === true;
    try {
      const out = resend ? await settleSend(ctx, row) : await observeSend(ctx, row);
      if (!out) {
        const why = ctx.dryRun
          ? 'live sending is off in the environment, so it cannot be settled now'
          : 'its switch is off or the agent is killed, so it is only watched';
        log.warn(`send ${where} is still unsettled: ${why}; it is never re-sent from here`);
        continue;
      }
      settled += 1;
      log.info(out.dropped ? `send ${where} was dropped: it never ran` : `send ${where} settled${resend ? '' : ' from its receipt'}`);
    } catch (err) {
      log.warn(`send ${where} is still unsettled: ${err.message}`);
    }
  }
  const left = await repo.getUnsettledSends();
  const abandoned = [];
  for (const f of await runningFunding(db)) {
    if (left.some((r) => r.cycle_id === `funding:${f.id}`)) continue;
    if (poolInfo) await bookLandedFunding({ db, poolInfo, doc: f, repo, nowMs: now() });
    else log.warn(`funding cycle ${f.id}: the pool is not known here, so a step of it that landed late is not booked`);
    const doc = await updateFunding(db, f.id, { status: 'failed', error: f.error ? `${f.error}; ${ABANDONED}` : ABANDONED, ...(await landedRecord({ doc: f, repo })) });
    await emitEvent(db, 'funding', doc);
    abandoned.push(f.id);
    log.warn(`funding cycle ${f.id} ${ABANDONED}`);
  }
  return { settled, unsettled: left.length, abandoned };
}

module.exports = { recover };
