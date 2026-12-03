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
const STUCK_SEC = 60; // a removal post that lands, or is still pending, this long past its landing time is stuck
const ALERT_SEC = 300; // a removal due this long has had its alert (spec §A9: at once, then every 5 min)
const TICK_SLACK_SEC = 60; // the tick that books a landing after its time, with room to spare
const UNCHECKED_FLOOR = 3; // unchecked paper fills always allowed; above it, 1% of the window's fills
const SHOWN = 5; // details printed per failure
const NO_ID = { projection: { _id: 0 } };
const FAILURE_CODES = Object.freeze([
  'unhandled_cross', 'unchecked_fills', 'over_cap_placed', 'over_cap_held', 'cap_unchecked', 'reconcile', 'moves_ledger',
  'removal_stuck', 'removal_unalerted', 'removal_late', 'too_short', 'no_place', 'no_recentre', 'no_conversion', 'no_removal',
]);
const big = (x) => BigInt(x ?? 0);
const abs = (x) => (x < 0n ? -x : x);
const num = (x) => (typeof x === 'number' ? x : NaN); // a stored time that is not a number fails what it decides
const sec = (d) => (d ? new Date(d).getTime() / 1000 : null);
const iso = (s) => (Number.isFinite(s) ? new Date(s * 1000).toISOString() : String(s));
const liveAt = (b, t) => Boolean(b.liveAt) && sec(b.liveAt) <= t && (!b.removedAt || sec(b.removedAt) > t);
const removedAfter = (b, t) => Boolean(b && b.removedAt) && sec(b.removedAt) >= t;
const ids = (bandIds) => `#${bandIds.join(', #')}`;
const least = (xs) => xs.reduce((m, x) => Math.min(m, x), Infinity);

// Free text from storage or an error, as it may be printed: a URL of any scheme is dropped whole (a
// MongoDB URI carries its password); the host after an errno-like code (ENOTFOUND, ETIMEOUT,
// ESERVFAIL, EAI_FAIL, …), a host or hosts field, a dotted IPv4 and any host:port become [host]; a
// user field is redacted; and so is key-like hex (src/log.js).
const NET_HOST = /\b(E[A-Z][A-Z_]{2,})\s+[^\s"'`<>,;()]+/g;
const USER_FIELD = /\b(user(?:name)?)\s*[=:]\s*[^\s"'`<>,;()]+/gi;
const HOST_FIELD = /\b(hosts?|hostname)(\s*[=:]\s*|\s+)(?=[^\s"'`<>,;()]*[.:])[^\s"'`<>,;()]+/gi;
const HOST = /\b(?:\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d{1,5}|[a-z][a-z0-9-]*:\d{2,5})\b/gi;
const scrubText = (v) => redactText(String(v)
  .replace(URL_RE, '[url]').replace(NET_HOST, '$1 [host]').replace(USER_FIELD, '$1=[redacted]').replace(HOST_FIELD, '$1$2[host]').replace(HOST, '[host]'));

// The seconds of [from, to] that a set of [start, end] intervals covers, each moment once. NaN when
// either bound is not a number.
function coveredSec(intervals, from, to) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return NaN;
  const clipped = intervals.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of clipped) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

// `minRecentreSec` and `paperLatencySec` are BAND_MIN_RECENTER_SEC and BAND_PAPER_LATENCY_SEC.
async function runBandsCheck({ db, nowMs, print = (line) => process.stdout.write(`${line}\n`), minRecentreSec = 300, paperLatencySec = 3 }) {
  // The band_moves rows first, then the row: the agent saves the row before it writes its band_moves
  // rows, so a move booked while this runs can only show as one the row has and the rows lack
  // (reported), never as rows the row lacks (a failure).
  const moves = await db.collection('band_moves').find({ mode: 'paper' }, NO_ID).toArray();
  const paperDecisions = (filter) => db.collection('decisions').countDocuments({ mode: 'paper', ...filter });
  const [state, bands, posts, trades, fills, snapshots, oursSwaps, paper, shrunk, skipped, blocked] = await Promise.all([
    db.collection('state').findOne({ _id: 'agent' }),
    db.collection('bands').find({}, NO_ID).sort({ id: 1 }).toArray(),
    db.collection('band_posts').find({ mode: 'paper' }, NO_ID).sort({ id: 1 }).toArray(),
    db.collection('trades').find({ status: 'filled', mode: { $in: ['paper', 'shadow'] } }, NO_ID).sort({ blockTime: 1, id: 1 }).toArray(),
    db.collection('band_fills').find({ mode: 'paper' }, { projection: { _id: 0, lpStage: 1, oursMoved: 1 } }).toArray(),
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
    if (!FAILURE_CODES.includes(code)) throw new Error(`bands:check: ${code} is not a failure code`);
    if (!failures.includes(code)) failures.push(code);
    (details[code] = details[code] || []).push(scrubText(detail));
  };
  const paperBands = bands.filter((b) => b.mode === 'paper');
  const liveBands = bands.filter((b) => b.mode === 'live');
  const byId = new Map(bands.map((b) => [b.id, b]));
  const liveAtTime = (list, t) => list.filter((b) => liveAt(b, t));

  // The run: from the first landed post to the last paper trade. Fills are checked from the first
  // moment a paper band could be crossed: the first landed post, or an earlier band's liveAt, so
  // stage 1 and 2 fills, which never stored a path, are neither checked nor counted.
  const landed = posts.filter((p) => p.status === 'landed');
  const first = landed.length ? least(landed.map((p) => num(p.landsAt))) : null;
  const paperTrades = trades.filter((t) => t.mode === 'paper');
  const last = paperTrades.length ? num(paperTrades[paperTrades.length - 1].blockTime) : null;
  const starts = [first, ...paperBands.filter((b) => b.liveAt).map((b) => sec(b.liveAt))].filter(Number.isFinite);
  const checkedFrom = starts.length ? least(starts) : null;
  const windowTrades = checkedFrom === null ? [] : trades.filter((t) => !(t.blockTime < checkedFrom));
  const windowPaper = windowTrades.filter((t) => t.mode === 'paper');

  // 1. Executed paths, not estimates (spec §A5.8, Plan ruling 17). Each paper fill's stored path is
  // checked against the paper bands live at its time, on their final intervals, which 12b could not
  // see for bands decided on its own tick. A cross is handled when the agent marked the trade
  // (selfCross) and every band it crossed was removed after it; and those bands went within 300 s
  // and the paper latency of the mark: the removal posts on the next tick (after a post in flight,
  // which lands within its latency) and lands its latency later, so a removal slower than that has
  // waited past its first repeat alert (spec §A9: at once, then every 5 min). A fill with no stored
  // path cannot be checked: more than max(3, 1%) of the window's paper fills fails. Shadow fills and
  // swaps marked ours through OURS_ADDRESS are checked the same way and reported apart, never failing
  // (re-review N8, N10). A swap of the trading key is checked against live bands (none in Part A):
  // handled once each band it crossed was removed after it.
  const lateSec = ALERT_SEC + paperLatencySec;
  const crosses = { paper: [], shadow: [], live: [], oursAddress: [], unchecked: 0, shadowUnchecked: 0, pathErrors: {} };
  for (const t of windowTrades) {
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
    if (!handled) {
      fail('unhandled_cross', `paper trade #${t.id} crossed band(s) ${ids(bandIds)} at ${iso(t.blockTime)}; ${t.selfCross ? 'a band it crossed was not removed' : 'the agent never marked it a self-cross'}`);
    } else if (t.selfCross.at) {
      const raised = sec(t.selfCross.at);
      const late = bandIds.filter((id) => !(sec(byId.get(id).removedAt) - raised <= lateSec));
      if (late.length) fail('removal_late', `paper trade #${t.id}'s self-cross at ${iso(raised)}: band(s) ${ids(late)} were removed more than ${lateSec} s after it`);
    }
  }
  const uncheckedAllowed = Math.max(UNCHECKED_FLOOR, windowPaper.length / 100);
  if (crosses.unchecked > uncheckedAllowed) {
    fail('unchecked_fills', `${crosses.unchecked} of ${windowPaper.length} paper fills since ${iso(checkedFrom)} have no stored path; at most ${uncheckedAllowed} may (max(${UNCHECKED_FLOOR}, 1%))`);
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
  // and the book never stayed above 1.1 × its cap for longer than an over-cap re-centre takes: it
  // waits BAND_MIN_RECENTER_SEC since the last post, then lands BAND_PAPER_LATENCY_SEC later, on a
  // tick (60 s of slack). A snapshot with no book ends a run above it; an unvalued one (valuation
  // null) proves nothing and is not read. Snapshots are kept 7 days, so the valued ones must cover
  // at least 72 h of the run.
  for (const p of posts) {
    if (p.status !== 'landed' || !['place', 'recentre'].includes(p.purpose) || !p.budget) continue;
    const cap = (p.budget.capitalQuote * p.budget.bandsMaxPct) / 100;
    if (!(p.budget.placedQuote <= cap + 1e-9)) fail('over_cap_placed', `${p.purpose} post #${p.id} placed ${p.budget.placedQuote} against a cap of ${cap} (${p.budget.bandsMaxPct}% of ${p.budget.capitalQuote})`);
  }
  const overAllowedSec = minRecentreSec + paperLatencySec + TICK_SLACK_SEC;
  let over = null; // the run above 1.1 × the cap: { from, to, value, cap }
  const endOver = () => {
    if (over && over.to - over.from > overAllowedSec) {
      fail('over_cap_held', `the book was above 1.1 × its cap for ${over.to - over.from} s, from ${iso(over.from)} to ${iso(over.to)}, worth up to ${over.value} against a cap of ${over.cap}; ${overAllowedSec} s are allowed`);
    }
    over = null;
  };
  for (const snap of snapshots) {
    const v = snap.valuation;
    const vb = v.bands;
    const cap = vb && Number.isFinite(vb.capPct) ? (v.capitalQuote * vb.capPct) / 100 : null;
    if (!(cap !== null && vb.valueQuote > 1.1 * cap)) {
      endOver();
      continue;
    }
    if (!over) over = { from: snap.blockTime, to: snap.blockTime, value: vb.valueQuote, cap };
    else over = { ...over, to: snap.blockTime, value: Math.max(over.value, vb.valueQuote) };
  }
  endOver();
  const capTimes = first === null || last === null ? [] : snapshots.map((s) => s.blockTime).filter((t) => t >= first && t <= last);
  const capFrom = capTimes.length ? least(capTimes) : null;
  const capTo = capTimes.length ? capTimes.reduce((m, t) => Math.max(m, t), -Infinity) : null;
  const capHours = capTimes.length ? (capTo - capFrom) / HOUR : 0;
  if (!(capHours >= MIN_HOURS)) fail('cap_unchecked', `the valued snapshots cover ${capHours.toFixed(1)} h of the run; at least ${MIN_HOURS} h are needed (snapshots are kept 7 days: run the check within 4 days of the run's end)`);

  // 3. The book reconciles (Plan ruling 5): per currency, moved in − moved out + the fills' net +
  // collected fees = idle + the marks' holdings, within 2 raw units per landed mint (a mint's
  // amount is its maximum, its mark is rounded down). The row is the ledger of record, saved before
  // its band_moves rows: a crash between them leaves a move with no row (Tasks 10, 11), which is
  // reported; band_moves rows adding up to more than the row booked are a failure.
  const landedMints = landed.reduce((n, p) => n + (p.bandsIn || []).length, 0);
  const b = bandsOf(paper || {});
  let movesUndocumented = null;
  if (!paper && landed.length) fail('reconcile', `${landed.length} band post(s) landed, but there is no paper row to reconcile them against`);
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
        if (documented > booked) fail('moves_ledger', `${cur} moved ${direction}: the band_moves rows add up to ${documented} raw, the row booked ${booked}`);
        movesUndocumented[cur][direction] = (booked > documented ? booked - documented : 0n).toString();
      }
    }
  }

  // 4. Removals: none stuck now or in the past, and a removal due has its alert (spec §A9).
  const nowSec = nowMs / 1000;
  for (const p of posts) {
    if (p.purpose !== 'remove') continue;
    const due = num(p.landsAt) + STUCK_SEC;
    if (p.status === 'pending' && !(nowSec <= due)) fail('removal_stuck', `removal post #${p.id} is still pending ${Math.round(nowSec - p.landsAt)} s after its landing time`);
    if (p.status === 'landed' && p.resolvedAt && !(sec(p.resolvedAt) <= due)) fail('removal_stuck', `removal post #${p.id} landed ${Math.round(sec(p.resolvedAt) - p.landsAt)} s after its landing time`);
  }
  const removeDue = state && state.bands ? state.bands.removeDue : null;
  if (removeDue && nowSec - sec(removeDue.at) > ALERT_SEC && !removeDue.alertedAt) fail('removal_unalerted', `a removal (${removeDue.reason}) has been due since ${iso(sec(removeDue.at))} with no alert`);

  // The run's length: at least 72 h with a paper band live (the union of the bands' live intervals
  // within the run), and a placement, a re-centre, a full conversion and a removal.
  const hours = first !== null && last !== null ? Math.max(0, (last - first) / HOUR) : 0;
  const lived = paperBands.filter((band) => band.liveAt).map((band) => [sec(band.liveAt), band.removedAt ? sec(band.removedAt) : last]);
  const bandHours = first !== null && last !== null ? coveredSec(lived, first, last) / HOUR : 0;
  if (!(bandHours >= MIN_HOURS)) fail('too_short', `${bandHours.toFixed(1)} h with a paper band live between the first landed post and the last paper trade (${hours.toFixed(1)} h elapsed); at least ${MIN_HOURS} h are needed`);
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
    bandHours,
    capHours,
    checkedFrom,
    paperFills: windowPaper.length,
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
    notCrossChecked: windowPaper.filter((t) => t.crossChecked === false).length,
    movesUndocumented,
    crosses,
  };

  const pool = state && state.info ? state.info.pool : null;
  const amount = (raw, which) => (pool && Number.isInteger(pool[`${which}Decimals`]) ? `${toNum(big(raw), pool[`${which}Decimals`])} ${pool[`${which}Symbol`]}` : `${raw} raw ${which}`);
  const out = (line) => print(scrubText(line));
  const paperUnhandled = crosses.paper.filter((c) => !c.handled).length;
  const since = checkedFrom === null ? 'no paper band was ever live' : `since ${iso(checkedFrom)}`;
  out(`bands:check ${failures.length ? 'FAIL' : 'PASS'} over ${bandHours.toFixed(1)} h of paper swaps with paper bands live (${hours.toFixed(1)} h elapsed from the first landed post to the last paper trade; at least ${MIN_HOURS} h)`);
  out(`posts      landed ${report.posts.landed}, reverted ${report.posts.reverted}, dropped ${report.posts.dropped}, pending ${report.posts.pending}; mint revert share ${(report.mintRevertShare * 100).toFixed(1)}%`);
  out(`fills      ${report.fills} stored (the row counts ${report.rowFills}), by LP stage ${JSON.stringify(fillsByLpStage)}; ${report.fillsWithOursMoved} while an ours swap moved the price`);
  out(`fees       collected ${amount(report.fees.quoteRaw, 'quote')} and ${amount(report.fees.tokenRaw, 'token')}; booked only while the pool is LpActive (LP stage 4), now ${lpStageName(report.lpStageNow) || 'unknown'}`);
  out(`swaps      shrunk to fit ${shrunk}, skipped (band_room) ${skipped}, blocked by band_in_range ${blocked}`);
  out(`crosses    ${windowPaper.length} paper fills ${since}: crossing ${crosses.paper.length} (unhandled ${paperUnhandled}), unchecked ${crosses.unchecked} (no stored path; at most ${uncheckedAllowed}), not yet checked by the agent ${report.notCrossChecked}; live ours swaps crossing ${crosses.live.length} (unhandled ${crosses.live.filter((c) => !c.handled).length})`);
  out(`reported   shadow fills crossing ${crosses.shadow.length} (unchecked ${crosses.shadowUnchecked}), OURS_ADDRESS swaps crossing ${crosses.oursAddress.length}: never acted on`);
  out(`re-centres ${report.recentresPerHour.toFixed(2)} an hour`);
  if (capTimes.length) out(`cap held   checked from ${iso(capFrom)} to ${iso(capTo)}: ${capHours.toFixed(1)} h of the run, ${overAllowedSec} s above 1.1 × the cap allowed (snapshots are kept 7 days)`);
  else out('cap held   not checked: no valued snapshot in the run (snapshots are kept 7 days)');
  if (capTimes.length && capFrom > first) out(`WARN       the cap is checked only from ${iso(capFrom)}, after the first landed post at ${iso(first)}: snapshots before it have expired or were not valued`);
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

// The only settings the check parses; the required ones it does not use are placeholders. So no key
// is read, and a malformed setting it does not use never blocks it.
const USED_ENV = Object.freeze(['MONGODB_URI', 'MONGODB_DB', 'BAND_MIN_RECENTER_SEC', 'BAND_PAPER_LATENCY_SEC']);
const PLACEHOLDERS = { TOKEN: '0x0000000000000000000000000000000000000001', PAPER_START_QUOTE: '1', MIN_TRADE_QUOTE: '1' };

// → the exit code: 0 when the check passes, 1 when it fails.
async function main({ env = process.env, print } = {}) {
  const used = { ...PLACEHOLDERS };
  for (const k of USED_ENV) if (env[k] !== undefined) used[k] = env[k];
  const config = loadConfig(used);
  const { client, db } = await connect(config.mongoUri, config.mongoDb);
  try {
    const { minRecentreSec, paperLatencySec } = config.bands;
    const out = await runBandsCheck({ db, nowMs: Date.now(), minRecentreSec, paperLatencySec, ...(print ? { print } : {}) });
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

module.exports = { runBandsCheck, main, failureLine, handleFailure, FAILURE_CODES, PLACEHOLDERS };
