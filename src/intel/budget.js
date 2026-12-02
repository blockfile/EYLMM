'use strict';

// Spec section 4, rule 5. Prices are per million tokens; check them against Anthropic's
// pricing page when deploying.
const n = (x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);

function costOf(usage, intelConfig) {
  if (!usage) return 0;
  const inputEquivalent = n(usage.input_tokens) + 0.1 * n(usage.cache_read_input_tokens) + 1.25 * n(usage.cache_creation_input_tokens);
  return (inputEquivalent * intelConfig.priceInPerMtok + n(usage.output_tokens) * intelConfig.priceOutPerMtok) / 1e6;
}

// What a timed-out call may still cost. Aborting stops our wait, not the API's work: the call may be
// processed and billed in full, so a timeout counts against the daily budget at an upper bound.
// Input: one token per UTF-8 byte of the system prompt, the messages and the output schema (a token
// is at least one byte), at the full input price; output: the call's max_tokens (thinking included)
// at the output price. Shared by the market read and the learner's researcher.
const bytesOf = (x) => Buffer.byteLength(typeof x === 'string' ? x : JSON.stringify(x), 'utf8');
function timeoutCostUsd(request, intelConfig) {
  const inputTokens = request.system.reduce((sum, b) => sum + bytesOf(b.text), 0)
    + request.messages.reduce((sum, m) => sum + bytesOf(m.content), 0)
    + bytesOf(request.output_config);
  return costOf({ input_tokens: inputTokens, output_tokens: request.max_tokens }, intelConfig);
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

module.exports = { costOf, timeoutCostUsd, spentToday };
