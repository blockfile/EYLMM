'use strict';
const { computeMetrics } = require('../market/metrics');
const { toNum } = require('../market/price');
const { STATE_ORDER } = require('../engine/states');

// Spec section 6, "Claude's track record": for each of Claude's market reads, what followed over
// the next 30 minutes. Read-only: it reads `intel`, `snapshots` and `trades` and writes nothing.
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
const HORIZON_MS = 30 * MIN_MS; // how long a read is followed, and how long its fills count for it
const MAX_WINDOW_MS = 7 * DAY_MS; // snapshots expire after 7 days (the TTL index in src/db/index.js)
const FILL_MODES = ['paper', 'live']; // never 'shadow'

const round = (x, dp) => Math.round(x * 10 ** dp) / 10 ** dp + 0; // + 0 turns -0 into 0

// First index in the sorted numbers `xs` whose value is > x (or >= x with `inclusive`).
function bound(xs, x, inclusive = false) {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (inclusive ? xs[mid] >= x : xs[mid] > x) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// -> { byState: { [state]: { n, confirmedPct, meanVol, meanChangePct, pnlQuote } }, from, to }
// (from/to in ms). Only states Claude stated at least once appear. A read counts once 30 minutes
// of ticks have followed it: it is confirmed when the rules' state on at least a third of those
// ticks was its state or a more careful one by STATE_ORDER. meanVol is the 15 min volatility and
// meanChangePct the 1 h price change (percent), both at +30 min (computeMetrics on the snapshots).
// pnlQuote is the realised P&L of the paper and live sells made while a read was in force (from
// the read until 30 minutes later or the next read); the cost basis is replayed from the fills,
// and tokens sold beyond the tracked holdings book no P&L.
async function trackRecord({ db, fromMs, toMs, quoteDecimals = 18, tokenDecimals = 18 }) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) throw new Error('trackRecord: fromMs and toMs must be numbers with fromMs < toMs');
  const from = Math.max(fromMs, toMs - MAX_WINDOW_MS);

  const reads = await db.collection('intel')
    .find({ at: { $gte: new Date(from), $lte: new Date(toMs) }, 'parsed.state': { $in: [...STATE_ORDER] } })
    .sort({ at: 1, id: 1 }).toArray();
  const snaps = await db.collection('snapshots')
    .find({ at: { $gte: new Date(from - HOUR_MS), $lte: new Date(toMs) } }, { projection: { _id: 0, at: 1, blockTime: 1, mid: 1, rulesState: 1 } })
    .sort({ at: 1, _id: 1 }).toArray();
  const snapMs = snaps.map((s) => new Date(s.at).getTime());

  const acc = new Map(); // state -> { n, confirmed, vol, change, pnl }
  const allReads = []; // every successful read in the window, { atMs, state, evaluated }, in time order
  for (const read of reads) {
    const t = new Date(read.at).getTime();
    const entry = { atMs: t, state: read.parsed.state, evaluated: false };
    allReads.push(entry);
    if (t > toMs - HORIZON_MS) continue; // 30 minutes have not followed it yet
    const end = bound(snapMs, t + HORIZON_MS); // ticks in (t, t + 30 min] are snaps[first, end)
    const first = bound(snapMs, t);
    if (end <= first) continue;
    const stated = STATE_ORDER.indexOf(read.parsed.state);
    const ticks = snaps.slice(first, end);
    const reached = ticks.filter((s) => {
      const r = STATE_ORDER.indexOf(s.rulesState);
      return r >= 0 && r <= stated;
    }).length;
    const lead = bound(snapMs, t + HORIZON_MS - HOUR_MS, true);
    const m = computeMetrics({ swaps: [], snapshots: snaps.slice(lead, end), nowSec: snaps[end - 1].blockTime });
    const a = acc.get(read.parsed.state) || { n: 0, confirmed: 0, vol: 0, change: 0, pnl: 0 };
    a.n += 1;
    if (reached * 3 >= ticks.length) a.confirmed += 1;
    a.vol += m.w15m.volatility;
    a.change += m.w1h.priceChangePct;
    acc.set(read.parsed.state, a);
    entry.evaluated = true;
  }

  if (allReads.some((r) => r.evaluated)) {
    const trades = await db.collection('trades')
      .find({ mode: { $in: FILL_MODES }, status: 'filled', blockTime: { $lte: Math.floor(toMs / 1000) } })
      .sort({ blockTime: 1, id: 1 }).toArray();
    const readMs = allReads.map((e) => e.atMs);
    const books = new Map(); // mode -> { tokens, avgCost }
    for (const t of trades) {
      const book = books.get(t.mode) || { tokens: 0, avgCost: 0 };
      books.set(t.mode, book);
      const quote = toNum(t.quoteRaw, quoteDecimals);
      const tokens = toNum(t.tokenRaw, tokenDecimals);
      let realized = null;
      if (t.side === 'buy') {
        book.avgCost = book.tokens + tokens > 0 ? (book.avgCost * book.tokens + quote) / (book.tokens + tokens) : 0;
        book.tokens += tokens;
      } else if (t.side === 'sell' && tokens > 0) {
        const tracked = Math.min(tokens, book.tokens);
        realized = quote * (tracked / tokens) - tracked * book.avgCost;
        book.tokens -= tracked;
      }
      const ms = t.blockTime * 1000;
      if (realized === null || ms < from) continue;
      const i = bound(readMs, ms) - 1; // the latest read at or before the fill
      // the latest read decides, so a fill after a read that got no verdict is credited to nobody
      if (i >= 0 && allReads[i].evaluated && ms - readMs[i] <= HORIZON_MS) acc.get(allReads[i].state).pnl += realized;
    }
  }

  const byState = {};
  for (const state of STATE_ORDER) {
    const a = acc.get(state);
    if (!a) continue;
    byState[state] = {
      n: a.n,
      confirmedPct: round((100 * a.confirmed) / a.n, 1),
      meanVol: round(a.vol / a.n, 6),
      meanChangePct: round(a.change / a.n, 2),
      pnlQuote: round(a.pnl, 6),
    };
  }
  return { byState, from, to: toMs };
}

// The latest finished learning cycle that carries a track record, as { _id, finishedAt, trackRecord },
// or null. Read-only, by collection name (the cycles are written by the learner). Claude's market
// read is given its table (latestTrackRecord), and GET /api/intel/track-record shows the same one.
function latestTrackRecordCycle(db) {
  return db.collection('learning_cycles').findOne(
    { status: 'finished', 'trackRecord.byState': { $type: 'object' } },
    { sort: { seq: -1 }, projection: { _id: 1, finishedAt: 1, trackRecord: 1 } },
  );
}

// The track record of the latest finished learning cycle, or null when there is no cycle or it carries none.
async function latestTrackRecord(db) {
  const cycle = await latestTrackRecordCycle(db);
  return cycle ? cycle.trackRecord : null;
}

module.exports = { trackRecord, latestTrackRecord, latestTrackRecordCycle, HORIZON_MS };
