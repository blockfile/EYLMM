'use strict';
const { toNum, toRaw } = require('../market/price');
const { quoteExactInAt } = require('../market/pool');
const { updateRef } = require('../engine/reference');
const { decideSignal } = require('../engine/signal');
const { buildProposal } = require('../engine/propose');
const { runChecks } = require('../risk');
const { CHECKS } = require('../risk/checks');
const { newPortfolio, applyFill, valuation, rollDay, utcDay } = require('../exec/portfolio');
const { paperFill } = require('../exec/paper');
const { activePauses } = require('../db/state');
const { getPortfolio, savePortfolio, upsertDaily } = require('../db/portfolio');
const { insertDecision, updateDecision } = require('../db/decisions');
const { insertTradeOnce, tradeStats } = require('../db/trades');
const { poolVolumeSince } = require('../db/swaps');
const { validateParams, strategyOf } = require('../strategy/params');

// Stage 2 spec 4.2, the shadow trial: a second decision each tick with another version's
// parameters, on the same market read and effective state as the active version, on paper only.
// Its rows are its own: the `portfolio` row `_id: 'shadow'`, and `decisions` and `trades` with
// `mode: 'shadow'` and the version's id. It is given the read RPC only (no send context), never
// reads or writes the paper or live rows, and never writes the agent's `state`: what its loss
// limits trip stays on its own row. During probation (spec 4.3) the previous version runs here the
// same way.

const SHADOW = 'shadow';
const REPEAT_MS = 5 * 60_000; // the tick's rule: the same wait or block is written again at most this often

const strip = (doc) => {
  if (!doc) return doc;
  const { _id, ...rest } = doc;
  return rest;
};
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

// A fresh shadow portfolio for one trial: `startQuoteRaw` of capital (the paper row's, which the
// caller passes; PAPER_START_QUOTE when it has none), split at the version's targetTokenPct at
// `mid`, the token share bought notionally at mid. Replaces any earlier trial's row.
// → the row as stored, without _id.
async function seedShadow({ db, config, poolInfo, versionId, startedAt = null, targetTokenPct, mid, nowMs, startQuoteRaw = null }) {
  if (!(Number.isFinite(mid) && mid > 0)) throw new Error(`seedShadow: no mid to split the capital at (${mid})`);
  if (!(Number.isFinite(targetTokenPct) && targetTokenPct >= 0 && targetTokenPct <= 100)) throw new Error(`seedShadow: targetTokenPct must be 0 to 100, got ${targetTokenPct}`);
  const capitalRaw = startQuoteRaw === null || startQuoteRaw === undefined ? toRaw(config.paper.startQuote, poolInfo.quoteDecimals) : BigInt(startQuoteRaw);
  const forTokenRaw = (capitalRaw * BigInt(Math.round(targetTokenPct * 100))) / 10000n;
  const tokenRaw = toRaw(toNum(forTokenRaw, poolInfo.quoteDecimals) / mid, poolInfo.tokenDecimals);
  const row = {
    ...newPortfolio({ startQuoteRaw: capitalRaw - forTokenRaw, startTokenRaw: tokenRaw, day: utcDay(nowMs), avgCost: mid }),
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
// with and has now, its peak and worst fall from it (percent), and the time-weighted deviation of
// its token share from the version's target (percent × ms, over `ms`). `breaches` lists each loss
// limit it hit (keepEffects).
function trialAfter(trial, { capitalQuote, tokenValueShare, targetTokenPct, nowMs }) {
  if (!Number.isFinite(capitalQuote)) return trial;
  const t = trial || { startCapitalQuote: capitalQuote, peakCapitalQuote: capitalQuote, maxDrawdownPct: 0, inventoryDevPctMs: 0, ms: 0, atMs: nowMs, breaches: [] };
  const peak = Math.max(t.peakCapitalQuote, capitalQuote);
  const drawdownPct = peak > 0 ? ((peak - capitalQuote) / peak) * 100 : 0;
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

// The loss checks the tick runs on its rows every tick (lossLimits), here on the shadow's row.
function lossEffects(row, { capitalQuote, limits, nowMs }) {
  const ctx = { now: nowMs, capitalQuote, dayStartCapitalQuote: row.dayStartCapitalQuote ?? null, peakCapitalQuote: row.peakCapitalQuote, limits };
  return [CHECKS.daily_loss(ctx), CHECKS.drawdown(ctx)].filter((r) => r.effect).map((r) => r.effect);
}

// What the shadow's loss checks trip, kept on its own row (never the agent's state): the daily
// loss pauses it to 00:00 UTC, the drawdown kills it for the rest of the trial, and each new trip
// is listed in trial.breaches (spec 8.4: a trial that breached a loss limit fails). → the row.
function keepEffects(row, effects, nowMs) {
  const at = new Date(nowMs);
  const breach = (r, code) => ({ ...r, trial: { ...r.trial, breaches: [...((r.trial && r.trial.breaches) || []), { code, at }] } });
  let out = row;
  for (const e of effects) {
    if (e.pause === 'daily_loss') {
      const holds = out.pause && out.pause.until && new Date(out.pause.until).getTime() >= new Date(e.until).getTime();
      if (!holds) out = breach({ ...out, pause: { reason: 'the daily loss limit was reached', at, until: new Date(e.until) } }, 'daily_loss');
    }
    if (e.kill && !out.kill) out = breach({ ...out, kill: { reason: 'the drawdown limit was reached', at } }, 'drawdown');
  }
  return out;
}

// A wait, block or error is written when it differs from the trial's last one, or every
// REPEAT_MS: the tick's rule, with the last one kept on the shadow's row. → { row, decision }.
async function writeOnce(db, row, fields, nowMs) {
  const failing = (fields.checks || []).filter((c) => !c.ok).map((c) => c.code).join(',');
  const sig = `${fields.outcome}:${fields.proposal ? `${fields.proposal.action}:${fields.proposal.reason}` : ''}:${failing}:${fields.error || ''}`;
  const last = row.lastWritten;
  if (last && last.sig === sig && nowMs - last.atMs < REPEAT_MS) return { row, decision: null };
  const decision = strip(await insertDecision(db, { at: new Date(nowMs), tradeId: null, error: null, checks: [], ...fields }));
  return { row: { ...row, lastWritten: { sig, atMs: nowMs } }, decision };
}

// The tick's step 12 for the shadow: propose with its strategy, check, fill on paper.
// → { row, decision }.
async function decide({ db, config, poolInfo, read, readAt, effective, strategy, versionId, limits, row, val, ref, nowMs, now, readRpc, waitForBlock, from }) {
  const base = { mode: SHADOW, versionId, blockNumber: read.blockNumber, mid: read.mid, ref: ref ? ref.value : null, effective };
  const quoteRaw = BigInt(row.quoteRaw);
  const balances = { quoteRaw, tokenRaw: BigInt(row.tokenRaw), hypeRaw: poolInfo.quoteIsNative ? quoteRaw : config.gas.reserveHype };
  let proposal;
  try {
    const signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits, strategy });
    proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
  } catch (err) {
    return writeOnce(db, row, { ...base, proposal: null, outcome: 'error', error: err.message }, nowMs);
  }
  if (proposal.action === 'wait') return writeOnce(db, row, { ...base, proposal, outcome: 'wait' }, nowMs);

  // Every check (spec 4.2), on the shadow's own history (this version's shadow trades) and its own
  // row, with the operator's limits, the pool's recorded volume and the shadow version's state
  // table. What its loss checks trip is kept on its row.
  const stats = await tradeStats(db, { mode: SHADOW, versionId, nowMs, blockTimeNow: read.blockTime, quoteDecimals: poolInfo.quoteDecimals });
  const vol = await poolVolumeSince(db, read.blockTime - 3600);
  const checks = runChecks({
    now: now(), poolRead: read, snapshotAt: new Date(readAt), proposal, limits, state: shadowStateOf(row), effective,
    lastBuyAt: stats.lastBuyAt, lastSellAt: stats.lastSellAt, lastTradeAt: stats.lastTradeAt, tradesLastHour: stats.tradesLastHour,
    poolVol60mQuote: vol.poolVolQuote, ourVol60mQuote: stats.ourVol60mQuote, ourImpact60mBps: stats.ourImpact60mBps, netBuy24hQuote: stats.netBuy24hQuote,
    capitalQuote: val.capitalQuote, peakCapitalQuote: row.peakCapitalQuote, dayStartCapitalQuote: row.dayStartCapitalQuote,
    balances, gasReserveHype: config.gas.reserveHype, quoteIsNative: poolInfo.quoteIsNative, bandInRange: false, stateTable: strategy.table,
  });
  const checked = keepEffects(row, checks.effects || [], nowMs);
  if (!checks.ok) return writeOnce(db, checked, { ...base, proposal, checks: checks.results, outcome: 'blocked' }, nowMs);

  // Stage 1's paper fill (spec 5.3): the same latency, the same quote. Nothing is sent.
  let fill = null;
  let error = null;
  try {
    fill = await paperFill({ rpc: readRpc, poolInfo, proposal, latencySec: config.paper.latencySec, waitForBlock, from });
  } catch (err) {
    error = err.message;
  }
  const outcome = fill ? `${SHADOW}_${fill.status}` : 'error';
  let decision = strip(await insertDecision(db, { ...base, at: new Date(nowMs), proposal, checks: checks.results, outcome, tradeId: null, error }));
  let out = { ...checked, lastWritten: { sig: null, atMs: nowMs } };
  if (fill) {
    const once = await insertTradeOnce(db, { ...fill, mode: SHADOW, versionId, decisionId: decision.id });
    if (once.changed) out = applyFill(out, fill, { poolInfo });
    decision = strip(await updateDecision(db, decision.id, { tradeId: once.trade.id }));
  }
  return { row: out, decision };
}

// One shadow tick (spec 4.2). `read`, `readAt` and `effective` are the active version's (this
// tick's market read and effective state); `paused` is true while the agent itself is paused or
// killed (step 12 does not run then, and neither does the shadow's decision). `seedCapitalQuote`
// is the paper row's capital, used only when a trial starts. → the decision written, or null.
async function runShadow({
  db, config, poolInfo, read, readAt, effective, shadowStrategy, versionId, startedAt = null, limits, paused = false,
  seedCapitalQuote = null, nowMs, now = () => nowMs, readRpc, waitForBlock, from = null,
}) {
  if (!versionId || !shadowStrategy) return null;
  // The row of this trial, seeded on its first tick: a trial is its version and its start.
  const stored = strip(await getPortfolio(db, SHADOW));
  const newTrial = !stored || stored.versionId !== versionId
    || (startedAt !== null && startedAt !== undefined && timeOf(stored.startedAt) !== timeOf(startedAt));
  let row = stored;
  if (newTrial) {
    const startQuoteRaw = Number.isFinite(seedCapitalQuote) && seedCapitalQuote > 0 ? toRaw(seedCapitalQuote, poolInfo.quoteDecimals) : null;
    row = await seedShadow({ db, config, poolInfo, versionId, startedAt, targetTokenPct: shadowStrategy.targetTokenPct, mid: read.mid, nowMs, startQuoteRaw });
  }

  // Its own reference price: an EMA with the shadow version's half-life, seeded from the first mid it sees.
  const ref = updateRef(row.ref || null, read.mid, read.blockTime, shadowStrategy.refHalflifeMin);

  // Valued as the tick values the paper row (step 9): at liquidation, never at mid. Then the UTC
  // day, the trial's measures, and its own loss limits.
  const tokenRaw = BigInt(row.tokenRaw);
  const liquidationQuoteRaw = tokenRaw > 0n ? await quoteExactInAt(readRpc, poolInfo, { side: 'sell', amountInRaw: tokenRaw, blockTag: read.blockNumber }) : 0n;
  const val = valuation(row, { liquidationQuoteRaw, poolInfo });
  const rolled = rollDay(row, { day: utcDay(nowMs), capitalQuote: val.capitalQuote });
  if (rolled.closedDay) await upsertDaily(db, SHADOW, rolled.closedDay);
  row = {
    ...rolled.portfolio,
    ref,
    trial: trialAfter(row.trial, { capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, targetTokenPct: shadowStrategy.targetTokenPct, nowMs }),
  };
  row = keepEffects(row, lossEffects(row, { capitalQuote: val.capitalQuote, limits, nowMs }), nowMs);

  let decision = null;
  if (!paused && !activePauses(shadowStateOf(row), nowMs).length) {
    ({ row, decision } = await decide({
      db, config, poolInfo, read, readAt, effective, strategy: shadowStrategy, versionId, limits, row, val, ref, nowMs, now, readRpc, waitForBlock, from,
    }));
  }
  await savePortfolio(db, SHADOW, row);
  return decision;
}

module.exports = { SHADOW, seedShadow, runShadow, strategyForVersion, shadowStateOf };
