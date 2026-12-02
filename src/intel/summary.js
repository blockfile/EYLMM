'use strict';
const { shortHash } = require('../market/price');
const { ownTrade } = require('../market/metrics');
const { STATE_ORDER } = require('../engine/states');

// Spec section 4 "Input": a compact, JSON-safe market summary with no full addresses.
const MAX_SWAPS = 20;
const MAX_DECISIONS = 5;
const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

// (?!0{20}): a 64-hex word whose address part starts with 20 zero hex digits is a small number (an
// amount) or a hash that happens to start with zeros, not a padded address. A real EOA or
// CREATE/CREATE2 address is below 2^80 with probability about 2^-80, so only zero, precompile and
// system-style public addresses pass, and small uint256 words are not mangled.
const PADDED_TOPIC = /0x0{24}(?!0{20})([0-9a-fA-F]{40})(?![0-9a-fA-F])/g;
const BARE_ADDRESS = /(?<![0-9a-fA-Fx])[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

// A hex run longer than a 64-hex word (calldata, revert data), as safeError's LONG_HEX: an address
// inside it has no hex boundary on either side, so it is cut whole first (final review M6).
const LONG_HEX = /(?:0x)?[0-9a-fA-F]{65,}/g;

// An address in any form becomes its short hash: a left-padded topic, a 0x address, a bare 40-hex.
// A 64-hex hash has no 40-hex run with both boundaries, so it stays. A longer hex run is '[hex]'.
function hideAddresses(s) {
  return s
    .replace(LONG_HEX, '[hex]')
    .replace(PADDED_TOPIC, (_, a) => shortHash(`0x${a}`))
    .replace(ADDRESS, (a) => shortHash(a))
    .replace(BARE_ADDRESS, (a) => shortHash(`0x${a}`));
}

// bigint → string, Date → ISO, any address inside a string value or an object key → its short hash, _id dropped.
function sanitize(v) {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return hideAddresses(v);
  if (Array.isArray(v)) return v.map(sanitize);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (k !== '_id' && x !== undefined) out[hideAddresses(k)] = sanitize(x);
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
      ours: ownTrade(w), // the trading address's own trades only (Plan ruling 18)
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
