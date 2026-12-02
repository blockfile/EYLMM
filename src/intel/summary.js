'use strict';
const { shortHash } = require('../market/price');
const { STATE_ORDER } = require('../engine/states');

// Spec section 4 "Input": a compact, JSON-safe market summary with no full addresses.
const MAX_SWAPS = 20;
const MAX_DECISIONS = 5;
const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

// bigint → string, Date → ISO, any address inside a string → its short hash, _id dropped.
function sanitize(v) {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return v.replace(ADDRESS, (a) => shortHash(a));
  if (Array.isArray(v)) return v.map(sanitize);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (k !== '_id' && x !== undefined) out[k] = sanitize(x);
    return out;
  }
  return v;
}

const TRACK_FIELDS = ['confirmedPct', 'meanVol', 'meanChangePct', 'pnlQuote'];

// Claude's own track record (src/learn/trackRecord.js) as numbers only: the states in STATE_ORDER
// with a positive count and finite figures, and the window in hours. null when nothing is usable.
function trackRecordView(tr) {
  const by = tr && typeof tr === 'object' && tr.byState && typeof tr.byState === 'object' ? tr.byState : null;
  if (!by) return null;
  const byState = {};
  for (const state of STATE_ORDER) {
    const row = by[state];
    if (!row || !Number.isInteger(row.n) || row.n < 1 || !TRACK_FIELDS.every((k) => Number.isFinite(row[k]))) continue;
    byState[state] = { n: row.n, ...Object.fromEntries(TRACK_FIELDS.map((k) => [k, row[k]])) };
  }
  if (!Object.keys(byState).length) return null;
  const hours = Math.round((tr.to - tr.from) / 3_600_000);
  return { windowHours: Number.isFinite(hours) && hours > 0 ? hours : null, byState };
}

function buildSummary({ poolInfo, snapshot, metrics, anomalies = [], recentSwaps = [], portfolioView = null, decisions = [], limits = null, engine = null, trackRecord = null }) {
  const s = snapshot || null;
  return sanitize({
    pool: { tokenSymbol: poolInfo.tokenSymbol, quoteSymbol: poolInfo.quoteSymbol, quoteIsNative: poolInfo.quoteIsNative },
    market: s && {
      blockNumber: s.blockNumber,
      blockTime: s.blockTime,
      mid: s.mid,
      ref: s.ref,
      d: s.d,
      totalFee: s.totalFee,
      buyFee: s.buyFee,
      earlyBuyFeeUntil: s.earlyBuyFeeUntil,
      antiSnipeOpen: Number(s.buyFee) > Number(s.totalFee),
      tick: s.tick,
      activeLiquidity: s.activeLiquidity,
      depth: s.depth ?? null,
    },
    metrics: metrics || null,
    anomalies: anomalies.map((a) => ({ type: a.type, severity: a.severity, evidence: a.evidence, at: a.at, expiresAt: a.expiresAt })),
    swaps: recentSwaps.slice(-MAX_SWAPS).map((w) => ({
      blockNumber: w.blockNumber,
      blockTime: w.blockTime,
      side: w.side,
      quote: w.quote,
      token: w.token,
      priceAfter: w.priceAfter,
      trader: w.trader ? shortHash(w.trader) : null,
      ours: Boolean(w.ours),
    })),
    inventory: portfolioView,
    decisions: decisions.slice(0, MAX_DECISIONS).map((d) => ({
      id: d.id,
      at: d.at,
      mode: d.mode,
      action: d.proposal ? d.proposal.action : null,
      reason: d.proposal ? d.proposal.reason : null,
      state: d.effective ? d.effective.state : null,
      outcome: d.outcome,
      blockedBy: (d.checks || []).filter((c) => !c.ok).map((c) => c.code),
      error: d.error ?? null,
    })),
    limits,
    engine,
    trackRecord: trackRecordView(trackRecord) || undefined,
  });
}

module.exports = { buildSummary, sanitize, MAX_SWAPS, MAX_DECISIONS };
