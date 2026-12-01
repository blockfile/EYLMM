'use strict';
const { settleSend } = require('../send/steps');
const { createSendsRepo } = require('../db/sends');
const { runningFunding, updateFunding } = require('../db/funding');
const { emitEvent } = require('../db/events');

const ABANDONED = 'interrupted before it finished; abandoned once its sends were settled. Anything claimed but not forwarded stays in the wallet that claimed it.';

// Recovery (spec 10), before the first tick and again at step 2 of every live tick:
// 1. every live send that was signed or sent but never settled is settled by its own bytes
//    (receipt, or the two-phase drop rule), with the context of the wallet that signed it;
// 2. a funding cycle still 'running' whose sends are all settled is marked failed (abandoned).
// Pause and kill are left as stored. Returns { settled, unsettled, abandoned }: the tick trades
// only when `unsettled` is 0.
async function recover({ db, ctxs = {}, log }) {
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
    if (ctx.dryRun) {
      log.warn(`unsettled send ${where}: live sending is off in the environment, so it cannot be settled now`);
      continue;
    }
    try {
      const out = await settleSend(ctx, row);
      settled += 1;
      log.info(out.dropped ? `send ${where} was dropped: it never ran` : `send ${where} settled`);
    } catch (err) {
      log.warn(`send ${where} is still unsettled: ${err.message}`);
    }
  }
  const left = await repo.getUnsettledSends();
  const abandoned = [];
  for (const f of await runningFunding(db)) {
    if (left.some((r) => r.cycle_id === `funding:${f.id}`)) continue;
    const doc = await updateFunding(db, f.id, { status: 'failed', error: f.error ? `${f.error}; ${ABANDONED}` : ABANDONED });
    await emitEvent(db, 'funding', doc);
    abandoned.push(f.id);
    log.warn(`funding cycle ${f.id} ${ABANDONED}`);
  }
  return { settled, unsettled: left.length, abandoned };
}

module.exports = { recover };
