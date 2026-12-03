'use strict';
const { toRaw } = require('../market/price');
const { quoteExactInAt, readPool } = require('../market/pool');
const { updateRef } = require('../engine/reference');
const { decideSignal } = require('../engine/signal');
const { buildProposal } = require('../engine/propose');
const { newPortfolio, applyFill, valuation, rollDay, utcDay, bookTradeOnce } = require('../exec/portfolio');
const { paperFill } = require('../exec/paper');
const { fillPath } = require('../bands/paper');
const { activePauses } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertDecision, updateDecision } = require('../db/decisions');
const { insertTradeOnce, unbookedTrades, markBooked } = require('../db/trades');
const { validateParams, strategyOf } = require('../strategy/params');
const { REPEAT_MS, paperBalances, fitProposal, checkProposal, lossEffects, lossTrips, decisionSig } = require('./checkContext');

// Stage 2 spec 4.2, the shadow trial: a second decision each tick with another version's
// parameters, on the same market read and effective state as the active version, on paper only.
// Its rows are its own: the `portfolio` row `_id: 'shadow'`, and `decisions` and `trades` with
// `mode: 'shadow'` and the version's id. It is given the read RPC only (no send context), never
// reads or writes the paper or live rows, and never writes the agent's `state`: what its loss
// limits trip stays on its own row. During probation (spec 4.3) the previous version runs here the
// same way.

const SHADOW = 'shadow';
// Plan ruling 25: the shadow never sends; the tick always passes the active row's guard.
const NO_BANDS = Object.freeze({ known: true, why: null, bands: Object.freeze([]) });

const { strip } = require('./strip');
const timeOf = (d) => (d === null || d === undefined ? null : new Date(d).getTime());

// A stored version as the shadow's runtime view, validated on read (spec 3.1) against `ranges`:
// the agent's, from baselineRanges (around the stored v1.0), the same the active version is
// validated against. → { ok, strategy, errors }.
function strategyForVersion(version, ranges) {
  if (!version || !version.params || typeof version.params !== 'object') return { ok: false, strategy: null, errors: ['no such version, or it has no params'] };
  let checked;
  try {
    checked = validateParams(version.params, ranges);
  } catch (err) {
    checked = { ok: false, errors: [`validation failed: ${err.message}`] };
  }
  if (!checked.ok) return { ok: false, strategy: null, errors: checked.errors };
  return { ok: true, strategy: strategyOf(version.params), errors: [] };
}

// The pause and kill the shadow's `paused` check reads: its own, never the agent's.
const shadowStateOf = (row) => ({ kill: (row && row.kill) || null, pauses: { daily_loss: (row && row.pause) || null } });

// A fresh shadow portfolio for one trial (spec 4.2): the balances of the row the agent trades on at
// the trial's start (`quoteRaw` and `tokenRaw`: the paper row's, or the live row's when it trades
// live), which the caller passes, so the shadow starts where the row it is compared against stands
// (final review item 3). A version with another targetTokenPct trades toward it at real cost; it
// is never handed its own split for free at mid, which made a trial's score follow the price. With
// neither given, the paper row's own start (PAPER_START_QUOTE and PAPER_START_TOKEN). The token
// is booked at `mid`. Replaces any earlier trial's row. → the row as stored, without _id.
async function seedShadow({ db, config, poolInfo, versionId, startedAt = null, mid, nowMs, quoteRaw = null, tokenRaw = null }) {
  if (!(Number.isFinite(mid) && mid > 0)) throw new Error(`seedShadow: no mid to book the token at (${mid})`);
  const given = [quoteRaw, tokenRaw].filter((x) => x !== null && x !== undefined).length;
  if (given === 1) throw new Error('seedShadow: give both quoteRaw and tokenRaw, or neither');
  const quote = given ? BigInt(quoteRaw) : toRaw(config.paper.startQuote, poolInfo.quoteDecimals);
  const token = given ? BigInt(tokenRaw) : toRaw(config.paper.startToken, poolInfo.tokenDecimals);
  if (quote < 0n || token < 0n) throw new Error(`seedShadow: balances must be 0 or more, got ${quote} quote and ${token} token`);
  const row = {
    ...newPortfolio({ startQuoteRaw: quote, startTokenRaw: token, day: utcDay(nowMs), avgCost: mid }),
    mode: SHADOW,
    versionId,
    startedAt: new Date(startedAt ?? nowMs),
    seededAt: new Date(nowMs),
    ref: null,
    pause: null,
    kill: null,
    lastWritten: null,
    trial: null,
  };
  return strip(await savePortfolio(db, SHADOW, row));
}

// Spec 8.4's inputs for the learner, kept as the trial runs (now()'s clock): the capital it started
// with and has now, its peak and worst fall from it (in percent of the starting capital, as spec
// 7.4 and the replay score it: final review item 9), and the time-weighted deviation of its token
// share from the version's target (percent × ms, over `ms`). `breaches` lists each loss limit it
// hit (keepEffects, by the limits' own measures).
function trialAfter(trial, { capitalQuote, tokenValueShare, targetTokenPct, nowMs }) {
  if (!Number.isFinite(capitalQuote)) return trial;
  const t = trial || { startCapitalQuote: capitalQuote, peakCapitalQuote: capitalQuote, maxDrawdownPct: 0, inventoryDevPctMs: 0, ms: 0, atMs: nowMs, breaches: [] };
  const peak = Math.max(t.peakCapitalQuote, capitalQuote);
  const drawdownPct = t.startCapitalQuote > 0 ? ((peak - capitalQuote) / t.startCapitalQuote) * 100 : 0;
  const dt = Math.max(0, nowMs - t.atMs);
  const devPct = Math.abs(tokenValueShare - targetTokenPct / 100) * 100;
  return {
    ...t,
    capitalQuote,
    tokenValueShare,
    peakCapitalQuote: peak,
    maxDrawdownPct: Math.max(t.maxDrawdownPct, drawdownPct),
    inventoryDevPctMs: t.inventoryDevPctMs + devPct * dt,
    ms: t.ms + dt,
    atMs: nowMs,
  };
}

// What the shadow's loss checks trip (lossTrips, the agent's rule), kept on its own row (never the
// agent's state): the daily loss pauses it to 00:00 UTC, the drawdown kills it for the rest of the
// trial, and each new trip is listed in trial.breaches (spec 8.4: a trial that breached a loss
// limit fails). → the row.
function keepEffects(row, effects, nowMs) {
  const at = new Date(nowMs);
  const breach = (r, code) => ({ ...r, trial: { ...r.trial, breaches: [...((r.trial && r.trial.breaches) || []), { code, at }] } });
  const trips = lossTrips({ pause: row.pause, kill: row.kill }, effects, nowMs);
  let out = row;
  if (trips.pause) out = breach({ ...out, pause: trips.pause }, 'daily_loss');
  if (trips.kill) out = breach({ ...out, kill: trips.kill }, 'drawdown');
  return out;
}

// A shadow trade booked onto the shadow row once, as step 12 books a paper fill (final review C1,
// the shadow's twin): its decision names it (idempotent), the fill goes on the row with its id in
// the row's bookedTradeIds, the row is saved at once, then the trade is marked booked. A throw or a
// crash before the save leaves the trade `booked: false` for the next tick (finishShadowTrades); one
// after it leaves the id in the row, so the trade is only marked then, never booked twice. Only the
// shadow row is read or written here. → { row, decision }.
async function bookShadowTrade(db, row, trade, poolInfo) {
  const decision = strip(await updateDecision(db, trade.decisionId, { tradeId: trade.id }));
  const booked = bookTradeOnce(row, trade, (p) => applyFill(p, trade, { poolInfo }));
  if (booked !== row) await savePortfolio(db, SHADOW, booked);
  await markBooked(db, trade.id);
  return { row: booked, decision };
}

// The shadow trades a throw or a crash left `booked: false`, booked onto this trial's row, oldest
// first. A shadow trade names its trial (`versionId` and `trialStartedAt`); one of an earlier trial,
// whose row a new trial replaced, is left as it is. → the row.
async function finishShadowTrades(db, row, poolInfo) {
  let out = row;
  for (const t of await unbookedTrades(db, SHADOW)) {
    if (t.versionId !== row.versionId || timeOf(t.trialStartedAt) !== timeOf(row.startedAt)) continue;
    ({ row: out } = await bookShadowTrade(db, out, t, poolInfo));
  }
  return out;
}

// A wait, block or error is written when it differs from the trial's last one, or every
// REPEAT_MS: the tick's rule, with the last one kept on the shadow's row. → { row, decision }.
async function writeOnce(db, row, fields, nowMs) {
  const sig = decisionSig(fields);
  const last = row.lastWritten;
  if (last && last.sig === sig && nowMs - last.atMs < REPEAT_MS) return { row, decision: null };
  const decision = strip(await insertDecision(db, { at: new Date(nowMs), tradeId: null, error: null, checks: [], ...fields }));
  return { row: { ...row, lastWritten: { sig, atMs: nowMs } }, decision };
}

// The tick's step 12 for the shadow: propose with its strategy, fit to own bands, check, fill on
// paper. `guard` is the active row's (stage 3 spec §A5.2): the shadow sees the bands the active
// version's swap sees. → { row, decision }.
async function decide({ db, config, poolInfo, read, readAt, effective, strategy, versionId, limits, row, val, ref, nowMs, now, readRpc, waitForBlock, from, guard }) {
  const base = { mode: SHADOW, versionId, blockNumber: read.blockNumber, mid: read.mid, ref: ref ? ref.value : null, effective };
  const balances = paperBalances(row, { poolInfo, config });
  let proposal;
  try {
    const signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits, strategy });
    proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
    // The same fit as the active version's (stage 3 spec §A5.6, re-review N11).
    proposal = await fitProposal({ config, poolInfo, readRpc, read, proposal, guard });
  } catch (err) {
    return writeOnce(db, row, { ...base, proposal: null, outcome: 'error', error: err.message }, nowMs);
  }
  if (proposal.action === 'wait') return writeOnce(db, row, { ...base, proposal, outcome: 'wait' }, nowMs);

  // Every check (spec 4.2), as the agent's step 12 runs them: on the shadow's own history (this
  // version's shadow trades), its own row and pause, the operator's limits, the pool's recorded
  // volume, the shadow version's state table and the active row's guard. What its loss checks trip
  // is kept on its row. Its row has no band book, so its trading part is its whole capital.
  const checks = await checkProposal({
    db, config, poolInfo, mode: SHADOW, versionId, read, readAt, now, proposal, limits, state: shadowStateOf(row), effective,
    capitalQuote: val.capitalQuote, tradingCapitalQuote: val.capitalQuote, portfolio: row, balances, stateTable: strategy.table, guard,
  });
  const checked = keepEffects(row, checks.effects || [], nowMs);
  if (!checks.ok) return writeOnce(db, checked, { ...base, proposal, checks: checks.results, outcome: 'blocked' }, nowMs);

  // Stage 1's paper fill (spec 5.3): the same latency, the same quote. Nothing is sent. Its path is
  // stored, for bands:check only: a shadow fill is reported, never a removal trigger (re-review N10).
  let fill = null;
  let error = null;
  try {
    fill = await paperFill({ rpc: readRpc, poolInfo, proposal, latencySec: config.paper.latencySec, waitForBlock, from, readPathAt: (n) => readPool(readRpc, poolInfo, { blockTag: n }), fillPath });
  } catch (err) {
    error = err.message;
  }
  const outcome = fill ? `${SHADOW}_${fill.status}` : 'error';
  let decision = strip(await insertDecision(db, { ...base, at: new Date(nowMs), proposal, checks: checks.results, outcome, tradeId: null, error }));
  let out = { ...checked, lastWritten: { sig: null, atMs: nowMs } };
  if (fill) {
    // A paper fill has settled (filled or reverted): written `booked: false`, then booked once.
    const once = await insertTradeOnce(db, { ...fill, mode: SHADOW, versionId, trialStartedAt: out.startedAt, decisionId: decision.id, booked: false, bookNote: null });
    if (once.changed) ({ row: out, decision } = await bookShadowTrade(db, out, strip(once.trade), poolInfo));
    else decision = strip(await updateDecision(db, decision.id, { tradeId: once.trade.id }));
  }
  return { row: out, decision };
}

// One shadow tick (spec 4.2). `read`, `readAt` and `effective` are the active version's (this
// tick's market read and effective state); `paused` is true while the agent itself is paused or
// killed, or its row could not be valued this tick (step 12 does not run then, and neither does the
// shadow's decision). `seedBalances`
// ({ quoteRaw, tokenRaw }) are the balances of the row the agent trades on (paper, or live when it
// trades live), used only when a trial starts. `guard` is the band runtime's guardFor of the row the
// agent trades on (paper or live), read after step 12a: the shadow is fitted and checked against the
// same own bands (re-review N11). → the decision written, or null.
async function runShadow({
  db, config, poolInfo, read, readAt, effective, shadowStrategy, versionId, startedAt = null, limits, paused = false,
  seedBalances = null, nowMs, now = () => nowMs, readRpc, waitForBlock, from = null, guard = NO_BANDS,
}) {
  if (!versionId || !shadowStrategy) return null;
  // The row of this trial, seeded on its first tick: a trial is its version and its start.
  const stored = strip(await getPortfolio(db, SHADOW));
  const newTrial = !stored || stored.versionId !== versionId
    || (startedAt !== null && startedAt !== undefined && timeOf(stored.startedAt) !== timeOf(startedAt));
  let row = stored;
  if (newTrial) {
    const seed = seedBalances ? { quoteRaw: seedBalances.quoteRaw, tokenRaw: seedBalances.tokenRaw } : {};
    row = await seedShadow({ db, config, poolInfo, versionId, startedAt, mid: read.mid, nowMs, ...seed });
  }
  // A fill of this trial that a throw or a crash left unbooked, before the row is valued.
  row = await finishShadowTrades(db, row, poolInfo);

  // Its own reference price: an EMA with the shadow version's half-life, seeded from the first mid it sees.
  const ref = updateRef(row.ref || null, read.mid, read.blockTime, shadowStrategy.refHalflifeMin);

  // Valued as the tick values the paper row (step 9): at liquidation, never at mid. Then the UTC
  // day, the trial's measures, and its own loss limits.
  const tokenRaw = BigInt(row.tokenRaw);
  const liquidationQuoteRaw = tokenRaw > 0n ? await quoteExactInAt(readRpc, poolInfo, { side: 'sell', amountInRaw: tokenRaw, blockTag: read.blockNumber }) : 0n;
  const val = valuation(row, { liquidationQuoteRaw, poolInfo });
  const rolled = rollDay(row, { day: utcDay(nowMs), capitalQuote: val.capitalQuote });
  // A closed shadow day is not written to pnl_daily: its unique { mode, day } index would make two
  // trials on one UTC day share (and overwrite) one row, and a trial replaced mid-day never closes
  // its partial day. A trial's evidence is its portfolio row's `trial` and GET /api/performance?mode=shadow.
  row = {
    ...rolled.portfolio,
    ref,
    trial: trialAfter(row.trial, { capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, targetTokenPct: shadowStrategy.targetTokenPct, nowMs }),
  };
  row = keepEffects(row, lossEffects({ capitalQuote: val.capitalQuote, portfolio: row, limits, nowMs }), nowMs);

  let decision = null;
  if (!paused && !activePauses(shadowStateOf(row), nowMs).length) {
    ({ row, decision } = await decide({
      db, config, poolInfo, read, readAt, effective, strategy: shadowStrategy, versionId, limits, row, val, ref, nowMs, now, readRpc, waitForBlock, from, guard,
    }));
  }
  await savePortfolio(db, SHADOW, row);
  return decision;
}

module.exports = { SHADOW, seedShadow, runShadow, strategyForVersion, shadowStateOf };
