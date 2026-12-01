'use strict';

// Spec section 4, rule 5. Prices are per million tokens; check them against Anthropic's
// pricing page when deploying.
const n = (x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);

function costOf(usage, intelConfig) {
  if (!usage) return 0;
  const inputEquivalent = n(usage.input_tokens) + 0.1 * n(usage.cache_read_input_tokens) + 1.25 * n(usage.cache_creation_input_tokens);
  return (inputEquivalent * intelConfig.priceInPerMtok + n(usage.output_tokens) * intelConfig.priceOutPerMtok) / 1e6;
}

async function spentToday(db, nowMs) {
  const d = new Date(nowMs);
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const end = new Date(start.getTime() + 86400000);
  const [row] = await db.collection('intel').aggregate([
    { $match: { at: { $gte: start, $lt: end } } },
    { $group: { _id: null, usd: { $sum: '$costUsd' } } },
  ]).toArray();
  return row ? row.usd : 0;
}

module.exports = { costOf, spentToday };
