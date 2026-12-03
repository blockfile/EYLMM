'use strict';
// npm run bands:check (stage 3 spec §A13): the paper acceptance check. It only reads MongoDB (find,
// findOne and countDocuments): no RPC, no key, nothing sent. It checks every executed path against
// own bands, the cap when placed and held, the band book's reconciliation and removals, and reports
// the run. Part B's live rollout starts only after it passes over 72 h of paper swaps with paper
// bands (spec §B11.2 step 1).
const { connect } = require('../src/db/index');
const { loadConfig } = require('../src/config');
const { swapAtOrBefore } = require('../src/db/swaps');
const { URL_RE } = require('../src/redact');
const { redactText } = require('../src/log');
const { OURS_BY } = require('../src/market/metrics');
const { toNum } = require('../src/market/price');
const { crossedBands } = require('../src/bands/selfCross');
const { lpStageName } = require('../src/bands/settings');
const { bandsOf } = require('../src/exec/portfolio');

const HOUR = 3600;
const MIN_HOURS = 72;
const STUCK_SEC = 60; // a removal post still pending this long past its landing time is stuck
const ALERT_SEC = 300; // a removal due this long has had its alert (spec §A9: at once, then every 5 min)
const SHOWN = 5; // details printed per failure
const NO_ID = { projection: { _id: 0 } };
const big = (x) => BigInt(x ?? 0);
const abs = (x) => (x < 0n ? -x : x);
const sec = (d) => (d ? new Date(d).getTime() / 1000 : null);
const iso = (s) => (Number.isFinite(s) ? new Date(s * 1000).toISOString() : String(s));
const liveAt = (b, t) => Boolean(b.liveAt) && sec(b.liveAt) <= t && (!b.removedAt || sec(b.removedAt) > t);
const removedAfter = (b, t) => Boolean(b && b.removedAt) && sec(b.removedAt) >= t;
const ids = (bandIds) => `#${bandIds.join(', #')}`;

// Free text from storage or an error, as it may be printed: a URL of any scheme is dropped whole (a
// MongoDB URI carries its password), the host a network error names, a dotted IPv4 and any
// host:port become [host], and key-like hex is redacted (src/log.js).
const NET_HOST = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)\s+[^\s"'`<>,;()]+/g;
const HOST = /\b(?:\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d{1,5}|[a-z][a-z0-9-]*:\d{2,5})\b/gi;
const scrubText = (v) => redactText(String(v).replace(URL_RE, '[url]').replace(NET_HOST, '$1 [host]').replace(HOST, '[host]'));

// `minRecentreSec` is BAND_MIN_RECENTER_SEC: how long the book may stay above 1.1 × its cap.
async function runBandsCheck({ db, nowMs, print = (line) => process.stdout.write(`${line}\n`), minRecentreSec = 300 }) {
  const paperDecisions = (filter) => db.collection('decisions').countDocuments({ mode: 'paper', ...filter });
  const [state, bands, posts, trades, fills, moves, snapshots, oursSwaps, paper, shrunk, skipped, blocked] = await Promise.all([
    db.collection('state').findOne({ _id: 'agent' }),
    db.collection('bands').find({}, NO_ID).sort({ id: 1 }).toArray(),
    db.collection('band_posts').find({ mode: 'paper' }, NO_ID).sort({ id: 1 }).toArray(),
    db.collection('trades').find({ status: 'filled', mode: { $in: ['paper', 'shadow'] } }, NO_ID).sort({ blockTime: 1, id: 1 }).toArray(),
    db.collection('band_fills').find({ mode: 'paper' }, { projection: { _id: 0, lpStage: 1, oursMoved: 1 } }).toArray(),
    db.collection('band_moves').find({ mode: 'paper' }, NO_ID).toArray(),
    db.collection('snapshots').find({ valuation: { $ne: null } }, { projection: { _id: 0, at: 1, blockTime: 1, 'valuation.capitalQuote': 1, 'valuation.bands': 1 } }).sort({ at: 1 }).toArray(),
    db.collection('swaps').find({ ours: true }, NO_ID).sort({ blockNumber: 1, logIndex: 1 }).toArray(),
    db.collection('portfolio').findOne({ _id: 'paper' }),
    paperDecisions({ outcome: 'paper_filled', 'proposal.reason': /; fit to own bands$/ }),
    paperDecisions({ outcome: 'wait', 'proposal.reason': 'band_room' }),
    paperDecisions({ outcome: 'blocked', checks: { $elemMatch: { code: 'band_in_range', ok: false } } }),
  ]);
  const failures = [];
  const details = {};
  const fail = (code, detail) => {
    if (!failures.includes(code)) failures.push(code);
    (details[code] = details[code] || []).push(scrubText(detail));
  };
  const paperBands = bands.filter((b) => b.mode === 'paper');
  const liveBands = bands.filter((b) => b.mode === 'live');
  const byId = new Map(bands.map((b) => [b.id, b]));
  const liveAtTime = (list, t) => list.filter((b) => liveAt(b, t));

  // 1. Executed paths, not estimates (spec §A5.8, Plan ruling 17). Each paper fill's stored path is
  // checked against the paper bands live at its time, on their final intervals, which 12b could not
  // see for bands decided on its own tick. A cross is handled when the agent marked the trade
  // (selfCross) and every band it crossed was removed after it. A fill with no stored path cannot be
  // checked, and is counted with its reason. Shadow fills and swaps marked ours through OURS_ADDRESS
  // are checked the same way and reported apart, never failing (re-review N8, N10). A swap of the
  // trading key is checked against live bands (none in Part A): handled once each band it crossed
  // was removed after it.
  const crosses = { paper: [], shadow: [], live: [], oursAddress: [], unchecked: 0, shadowUnchecked: 0, pathErrors: {} };
  for (const t of trades) {
    if (!t.startSqrtPriceX96 || !t.endSqrtPriceX96) {
      if (t.mode === 'shadow') {
        crosses.shadowUnchecked += 1;
      } else {
        crosses.unchecked += 1;
        const why = scrubText(t.pathError || 'no reason recorded');
        crosses.pathErrors[why] = (crosses.pathErrors[why] || 0) + 1;
      }
      continue;
    }
    const bandIds = crossedBands({ startSqrtX96: t.startSqrtPriceX96, endSqrtX96: t.endSqrtPriceX96, bands: liveAtTime(paperBands, t.blockTime) });
    if (!bandIds.length) continue;
    if (t.mode === 'shadow') {
      crosses.shadow.push({ tradeId: t.id, bandIds });
      continue;
    }
    const handled = Boolean(t.selfCross) && bandIds.every((id) => removedAfter(byId.get(id), t.blockTime));
    crosses.paper.push({ tradeId: t.id, bandIds, handled });
    if (!handled) fail('unhandled_cross', `paper trade #${t.id} crossed band(s) ${ids(bandIds)} at ${iso(t.blockTime)}; ${t.selfCross ? 'a band it crossed was not removed' : 'the agent never marked it a self-cross'}`);
  }
  for (const sw of oursSwaps) {
    const prev = await swapAtOrBefore(db, { blockNumber: sw.blockNumber, logIndex: sw.logIndex - 1 });
    if (!prev) continue;
    const byAddress = sw.oursBy === OURS_BY.oursAddress;
    const bandIds = crossedBands({ startSqrtX96: prev.sqrtPriceX96, endSqrtX96: sw.sqrtPriceX96, bands: liveAtTime(byAddress ? paperBands : liveBands, sw.blockTime) });
    if (!bandIds.length) continue;
    if (byAddress) {
      crosses.oursAddress.push({ txHash: sw.txHash, bandIds });
      continue;
    }
    const handled = bandIds.every((id) => removedAfter(byId.get(id), sw.blockTime));
    crosses.live.push({ txHash: sw.txHash, bandIds, handled });
    if (!handled) fail('unhandled_cross', `live swap ${sw.txHash} crossed live band(s) ${ids(bandIds)} at ${iso(sw.blockTime)}, and a band it crossed was not removed`);
  }

  // 2. The cap: each landed place or re-centre placed at most B = C × bandsMaxPct / 100 (spec §A4.1),
  // and the book never stayed above 1.1 × its cap for longer than one re-centre interval. A snapshot
  // with no book ends a run above it; an unvalued one (valuation null) proves nothing and is skipped.
  for (const p of posts) {
    if (p.status !== 'landed' || !['place', 'recentre'].includes(p.purpose) || !p.budget) continue;
    const cap = (p.budget.capitalQuote * p.budget.bandsMaxPct) / 100;
    if (!(p.budget.placedQuote <= cap + 1e-9)) fail('over_cap_placed', `${p.purpose} post #${p.id} placed ${p.budget.placedQuote} against a cap of ${cap} (${p.budget.bandsMaxPct}% of ${p.budget.capitalQuote})`);
  }
  let overSince = null;
  let flagged = false;
  for (const snap of snapshots) {
    const v = snap.valuation;
    const vb = v.bands;
    const over = Boolean(vb) && Number.isFinite(vb.capPct) && vb.valueQuote > (1.1 * v.capitalQuote * vb.capPct) / 100;
    if (!over) {
      overSince = null;
      flagged = false;
      continue;
    }
    if (overSince === null) overSince = snap.blockTime;
    if (!flagged && snap.blockTime - overSince > minRecentreSec) {
      flagged = true;
      fail('over_cap_held', `the book was above 1.1 × its cap from ${iso(overSince)} for more than ${minRecentreSec} s (worth ${vb.valueQuote} at ${iso(snap.blockTime)}, its cap ${(v.capitalQuote * vb.capPct) / 100})`);
    }
  }

  // 3. The book reconciles (Plan ruling 5): per currency, moved in − moved out + the fills' net +
  // collected fees = idle + the marks' holdings, within 2 raw units per landed mint (a mint's
  // amount is its maximum, its mark is rounded down). The row is the ledger of record, saved before
  // its band_moves rows: a crash between them leaves a move with no row (Tasks 10, 11), which is
  // reported; a band_moves row the row never booked is a failure.
  const landed = posts.filter((p) => p.status === 'landed');
  const landedMints = landed.reduce((n, p) => n + (p.bandsIn || []).length, 0);
  const b = bandsOf(paper || {});
  let movesUndocumented = null;
  if (paper) {
    movesUndocumented = {};
    const tolerance = 2n * BigInt(Math.max(1, landedMints));
    const marks = Object.values(b.marks);
    for (const [cur, In, Out, net, fee, idle, held] of [
      ['quote', b.movedInQuoteRaw, b.movedOutQuoteRaw, b.fillNetQuoteRaw, b.feesQuoteRaw, b.quoteRaw, 'quoteRaw'],
      ['token', b.movedInTokenRaw, b.movedOutTokenRaw, b.fillNetTokenRaw, b.feesTokenRaw, b.tokenRaw, 'tokenRaw'],
    ]) {
      const holdings = marks.reduce((sum, m) => sum + big(m[held]), 0n);
      const diff = big(In) - big(Out) + big(net) + big(fee) - big(idle) - holdings;
      if (abs(diff) > tolerance) fail('reconcile', `${cur}: moved in − moved out + fills + collected fees − idle − the marks' holdings is ${diff} raw, beyond ±${tolerance}`);
      movesUndocumented[cur] = {};
      for (const [direction, booked] of [['in', big(In)], ['out', big(Out)]]) {
        const documented = moves.filter((m) => m.currency === cur && m.direction === direction).reduce((sum, m) => sum + big(m.amountRaw), 0n);
        if (documented > booked) fail('moves_ledger', `${cur} moved ${direction}: the band_moves rows hold ${documented} raw, the row booked ${booked}`);
        movesUndocumented[cur][direction] = (booked > documented ? booked - documented : 0n).toString();
      }
    }
  }

  // 4. Removals: none stuck, and a removal due has its alert (spec §A9).
  const nowSec = nowMs / 1000;
  for (const p of posts) {
    if (p.purpose === 'remove' && p.status === 'pending' && nowSec > p.landsAt + STUCK_SEC) fail('removal_stuck', `removal post #${p.id} is still pending ${Math.round(nowSec - p.landsAt)} s after its landing time`);
  }
  const due = state && state.bands ? state.bands.removeDue : null;
  if (due && nowSec - sec(due.at) > ALERT_SEC && !due.alertedAt) fail('removal_unalerted', `a removal (${due.reason}) has been due since ${iso(sec(due.at))} with no alert`);

  // The run: 72 h of paper swaps with paper bands, from the first landed post to the last paper
  // trade, with a placement, a re-centre, a full conversion and a removal.
  const first = landed.reduce((m, p) => (m === null || p.landsAt < m ? p.landsAt : m), null);
  const paperTrades = trades.filter((t) => t.mode === 'paper');
  const last = paperTrades.length ? paperTrades[paperTrades.length - 1].blockTime : null;
  const hours = first !== null && last !== null ? Math.max(0, (last - first) / HOUR) : 0;
  if (hours < MIN_HOURS) fail('too_short', `${hours.toFixed(1)} h from the first landed post to the last paper trade; at least ${MIN_HOURS} h are needed`);
  for (const [code, purpose, what] of [['no_place', 'place', 'placement'], ['no_recentre', 'recentre', 're-centre'], ['no_removal', 'remove', 'removal']]) {
    if (!landed.some((p) => p.purpose === purpose)) fail(code, `no ${what} post landed`);
  }
  if (!paperBands.some((band) => band.convertedAt)) fail('no_conversion', 'no paper band was ever fully converted');

  // 5. The report.
  const outcome = (st) => posts.filter((p) => p.status === st).length;
  const mints = posts.filter((p) => ['place', 'recentre'].includes(p.purpose) && ['landed', 'reverted'].includes(p.status));
  const fillsByLpStage = {};
  for (const f of fills) fillsByLpStage[f.lpStage ?? 'unknown'] = (fillsByLpStage[f.lpStage ?? 'unknown'] || 0) + 1;
  const stageNow = state && state.bands && state.bands.summary ? state.bands.summary.lpStage : null;
  const report = {
    hours,
    posts: { landed: outcome('landed'), reverted: outcome('reverted'), dropped: outcome('dropped'), pending: outcome('pending') },
    mintRevertShare: mints.length ? mints.filter((p) => p.status === 'reverted').length / mints.length : 0,
    fills: fills.length,
    rowFills: Number(b.fills) || 0,
    fillsByLpStage,
    fees: { quoteRaw: String(b.feesQuoteRaw), tokenRaw: String(b.feesTokenRaw), note: 'fees are booked only while the pool is LpActive (LP stage 4, lpFeePips > 0)' },
    lpStageNow: Number.isInteger(stageNow) ? stageNow : null,
    recentresPerHour: hours > 0 ? landed.filter((p) => p.purpose === 'recentre').length / hours : 0,
    swaps: { shrunk, skipped, blocked },
    fillsWithOursMoved: fills.filter((f) => f.oursMoved).length,
    notCrossChecked: paperTrades.filter((t) => t.crossChecked === false).length,
    movesUndocumented,
    crosses,
  };

  const pool = state && state.info ? state.info.pool : null;
  const amount = (raw, which) => (pool && Number.isInteger(pool[`${which}Decimals`]) ? `${toNum(big(raw), pool[`${which}Decimals`])} ${pool[`${which}Symbol`]}` : `${raw} raw ${which}`);
  const out = (line) => print(scrubText(line));
  const paperUnhandled = crosses.paper.filter((c) => !c.handled).length;
  out(`bands:check ${failures.length ? 'FAIL' : 'PASS'} over ${hours.toFixed(1)} h of paper swaps with paper bands (from the first landed post to the last paper trade; at least ${MIN_HOURS} h)`);
  out(`posts      landed ${report.posts.landed}, reverted ${report.posts.reverted}, dropped ${report.posts.dropped}, pending ${report.posts.pending}; mint revert share ${(report.mintRevertShare * 100).toFixed(1)}%`);
  out(`fills      ${report.fills} stored (the row counts ${report.rowFills}), by LP stage ${JSON.stringify(fillsByLpStage)}; ${report.fillsWithOursMoved} while an ours swap moved the price`);
  out(`fees       collected ${amount(report.fees.quoteRaw, 'quote')} and ${amount(report.fees.tokenRaw, 'token')}; booked only while the pool is LpActive (LP stage 4), now ${lpStageName(report.lpStageNow) || 'unknown'}`);
  out(`swaps      shrunk to fit ${shrunk}, skipped (band_room) ${skipped}, blocked by band_in_range ${blocked}`);
  out(`crosses    paper ${crosses.paper.length} (unhandled ${paperUnhandled}), unchecked ${crosses.unchecked} (no stored path), not yet checked by the agent ${report.notCrossChecked}; live ours swaps ${crosses.live.length} (unhandled ${crosses.live.filter((c) => !c.handled).length})`);
  out(`reported   shadow fills crossing ${crosses.shadow.length} (unchecked ${crosses.shadowUnchecked}), OURS_ADDRESS swaps crossing ${crosses.oursAddress.length}: never acted on`);
  out(`re-centres ${report.recentresPerHour.toFixed(2)} an hour`);
  for (const [why, n] of Object.entries(crosses.pathErrors)) out(`unchecked  ${n} × ${why}`);
  const gaps = movesUndocumented ? Object.entries(movesUndocumented).flatMap(([cur, d]) => Object.entries(d).filter(([, raw]) => raw !== '0').map(([dir, raw]) => `${cur} ${dir} ${raw} raw`)) : [];
  if (gaps.length) out(`moves      booked on the row with no band_moves row (a crash window; the row is the ledger of record): ${gaps.join(', ')}`);
  for (const code of failures) {
    const list = details[code];
    for (const d of list.slice(0, SHOWN)) out(`FAIL ${code}: ${d}`);
    if (list.length > SHOWN) out(`FAIL ${code}: … and ${list.length - SHOWN} more`);
  }
  return { ok: failures.length === 0, failures, report };
}

// Required settings the check does not use: it needs only MONGODB_URI and MONGODB_DB (and reads
// BAND_MIN_RECENTER_SEC). No key, no token and no RPC.
const PLACEHOLDERS = { TOKEN: '0x0000000000000000000000000000000000000001', PAPER_START_QUOTE: '1', MIN_TRADE_QUOTE: '1' };

// → the exit code: 0 when the check passes, 1 when it fails.
async function main({ env = process.env, print } = {}) {
  const e = { ...env };
  for (const [k, v] of Object.entries(PLACEHOLDERS)) if (!e[k] || !String(e[k]).trim()) e[k] = v;
  const config = loadConfig(e);
  const { client, db } = await connect(config.mongoUri, config.mongoDb);
  try {
    const out = await runBandsCheck({ db, nowMs: Date.now(), minRecentreSec: config.bands.minRecentreSec, ...(print ? { print } : {}) });
    return out.ok ? 0 : 1;
  } finally {
    await client.close();
  }
}

// A MongoDB error can carry its URI (with the password) or a host: the failure line is scrubbed.
const failureLine = (err) => `bands:check failed: ${scrubText((err && err.message) || String(err))}`;

function handleFailure(err, { stderr = process.stderr, exit = process.exit } = {}) {
  stderr.write(`${failureLine(err)}\n`);
  exit(1);
}

if (require.main === module) {
  require('dotenv').config();
  main().then((code) => { process.exitCode = code; }, (err) => handleFailure(err));
}

module.exports = { runBandsCheck, main, failureLine, handleFailure, PLACEHOLDERS };
