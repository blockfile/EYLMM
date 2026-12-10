'use strict';
// The backtest's report (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 6): in
// scripts/backtest/out/<symbol>-<window start>/, backtest.json (settings, window, result), swaps.csv
// (every real swap in the window and the bot's buys, PHT and UTC) and backtest-PHT.pdf, printed by
// headless Chrome (or Edge) from backtest-PHT.html as the support sim's run report was. A missing browser
// is reported, and the JSON and CSV are still written. The builders (csvOf, chartSvg, buildReport,
// htmlOf) are pure; writeReport writes the files and printPdf runs the browser.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { minuteCloses, MINUTE } = require('../fork-sim/supportLogic');
const { settingsTable } = require('./settings');
const { phtTime, phtDate, phtDateTime, phtHour, phtStamp, utcIso } = require('./pht');

// Stated in every report (spec "Limits stated in every report").
const LIMITS = Object.freeze([
  'The replay can\'t know how real traders would have reacted to the bot\'s buys.',
  'The bot\'s own price push is not carried into later trades (it is shown per buy).',
  'Market cap is in HYPE (no USD price source is read).',
]);
const DETAIL_LEAD_SEC = 3600; // each ladder run's swaps are listed from 1 h before it opened
const HOUR = 3600;
// The chart's colours: the price, the trigger level (dashed too) and the bot's buys (ringed markers),
// with text in ink. Checked for colour-blind separation; the buys are also listed in a table.
const COLORS = Object.freeze({ price: '#257de0', trigger: '#f47230', buy: '#00b894', ink: '#191919', muted: '#666666', grid: '#e3e6eb' });

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sig = (x) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : Number(x).toPrecision(5));
const hype = (x) => Number(x).toFixed(4);
const tokens = (x) => (Number(x) >= 1000 ? Math.round(Number(x)).toLocaleString('en-US') : Number(x).toPrecision(4));
const pct = (x) => `${Number(x).toFixed(1)}%`;
const csvField = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// Why a ladder run ended, in words that follow "it ended because".
function endText(reason, table) {
  return {
    followed: 'an outside buyer followed',
    recovered: 'the price recovered above the trigger level',
    stop_below: 'the price fell past the deepest-drop stop',
    max_buys: `the ${table.BT_LADDER_MAX_BUYS}-buy cap was reached`,
    budget: `the ${table.BT_LADDER_MAX_HYPE} HYPE budget was reached`,
    run_end: 'the window ended',
  }[reason] || reason;
}

// swaps.csv: every real swap of the window and the bot's buys, by time (a block's real swaps before the
// bot's buy decided after it). rows: the report's swaps ({ time, block, logIndex, tx, side, hype, tokens,
// price }); buys: replay's.
function csvOf({ swaps, buys }) {
  const head = ['time_pht', 'time_utc', 'block', 'log_index', 'who', 'side', 'hype', 'tokens', 'price_after', 'run', 'buy', 'impact_bps', 'push_pct', 'tx'];
  const rows = [
    ...swaps.map((s) => ({ key: [s.time, 0, s.block, s.logIndex], cells: [phtDateTime(s.time), utcIso(s.time), s.block, s.logIndex, 'outside', s.side, s.hype, s.tokens, s.price, '', '', '', '', s.tx] })),
    ...buys.map((b) => ({ key: [b.time, 1, b.block, b.n], cells: [phtDateTime(b.time), utcIso(b.time), b.block, '', 'bot (replayed)', 'buy', b.hypeIn, b.tokensOut, b.priceAfter, b.episode, b.buyN, b.impactBps, b.pushPct, ''] })),
  ].sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2] || a.key[3] - b.key[3]);
  return `${[head, ...rows.map((r) => r.cells)].map((r) => r.map(csvField).join(',')).join('\n')}\n`;
}

// The trigger level at each minute of [fromMinute, toMinute]: the highest 1-minute close of the minutes
// that began less than windowMin minutes before the minute's end, times (1 - triggerPct / 100), as the
// ladder's view reads it at that minute's last second. closes: minuteCloses' output, warm-up included.
function minuteTriggers(closes, { fromMinute, toMinute, windowMin, triggerPct }) {
  const byMinute = new Map(closes.map((c) => [c.minute, c.close]));
  const out = [];
  const dq = [];
  let head = 0;
  let pushed = fromMinute - windowMin;
  for (let m = fromMinute; m <= toMinute; m += 1) {
    while (pushed < m) {
      pushed += 1;
      if (!byMinute.has(pushed)) continue;
      const c = byMinute.get(pushed);
      while (dq.length > head && byMinute.get(dq[dq.length - 1]) <= c) dq.pop();
      dq.push(pushed);
    }
    while (dq.length > head && dq[head] <= m - windowMin) head += 1;
    if (dq.length > head) out.push({ minute: m, level: byMinute.get(dq[head]) * (1 - triggerPct / 100) });
  }
  return out;
}

// The price chart, an inline SVG: the 1-minute closes, the trigger level (dashed) and the bot's buys
// (ringed dots at the price each was made at), over [from, to], with price and PHT hour labels.
function chartSvg({ closes, triggers, buys, from, to, width = 720, height = 260 }) {
  const pad = { l: 64, r: 12, t: 10, b: 28 };
  const values = [...closes.map((c) => c.close), ...triggers.map((t) => t.level), ...buys.map((b) => b.priceBefore)].filter((v) => Number.isFinite(v));
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (!(hi > lo)) { lo *= 0.9; hi = hi * 1.1 || 1; }
  const span = hi - lo;
  lo -= span * 0.05;
  hi += span * 0.05;
  const x = (t) => pad.l + ((t - from) / (to - from)) * (width - pad.l - pad.r);
  const y = (v) => pad.t + ((hi - v) / (hi - lo)) * (height - pad.t - pad.b);
  const f = (n) => n.toFixed(1);
  const line = (pts) => pts.map(([t, v]) => `${f(x(t))},${f(y(v))}`).join(' ');
  const grid = [];
  for (let k = 0; k <= 4; k += 1) {
    const v = lo + ((hi - lo) * k) / 4;
    grid.push(`<line x1="${pad.l}" x2="${width - pad.r}" y1="${f(y(v))}" y2="${f(y(v))}" stroke="${COLORS.grid}" stroke-width="0.75"/>`
      + `<text x="${pad.l - 6}" y="${f(y(v) + 3)}" text-anchor="end" font-size="8" fill="${COLORS.muted}">${esc(v.toPrecision(3))}</text>`);
  }
  for (let t = Math.ceil(from / (6 * HOUR)) * 6 * HOUR; t <= to - (to - from) * 0.04; t += 6 * HOUR) {
    grid.push(`<line x1="${f(x(t))}" x2="${f(x(t))}" y1="${pad.t}" y2="${height - pad.b}" stroke="${COLORS.grid}" stroke-width="0.75"/>`
      + `<text x="${f(x(t))}" y="${height - pad.b + 12}" text-anchor="middle" font-size="8" fill="${COLORS.muted}">${esc(phtHour(t))}</text>`);
  }
  const priceLine = `<polyline class="price" fill="none" stroke="${COLORS.price}" stroke-width="2" stroke-linejoin="round" points="${line(closes.map((c) => [c.minute * MINUTE, c.close]))}"/>`;
  const triggerLine = `<polyline class="trigger" fill="none" stroke="${COLORS.trigger}" stroke-width="1.5" stroke-dasharray="5 4" points="${line(triggers.map((t) => [t.minute * MINUTE, t.level]))}"/>`;
  const dots = buys.map((b) => `<circle class="buy" cx="${f(x(b.time))}" cy="${f(y(b.priceBefore))}" r="4" fill="${COLORS.buy}" stroke="#ffffff" stroke-width="2"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Price, trigger level and the bot's buys over the window">`
    + `${grid.join('')}<line x1="${pad.l}" x2="${width - pad.r}" y1="${height - pad.b}" y2="${height - pad.b}" stroke="${COLORS.muted}" stroke-width="0.75"/>`
    + `${triggerLine}${priceLine}${dots}</svg>`;
}

// Everything the report shows, from run.js's pieces. target: launches.js targetOf's shape. settings:
// readBacktestSettings'. window: findWindow's. result: replay's. swaps: the history replay ran on. head:
// { number, time }. → a plain object (bigints kept; toJson writes them as strings).
function buildReport({ target, settings, window: w, result, swaps, host, head, calls }) {
  const table = settingsTable(settings);
  const inWindow = swaps.filter((s) => s.time >= w.from && s.time <= w.to)
    .map((s) => ({ time: s.time, block: s.block, logIndex: s.logIndex, tx: s.tx, side: s.side, hype: s.poolQuoteHype, tokens: s.tokens, price: s.price }));
  const points = swaps.filter((s) => s.time <= w.to);
  const closesAll = minuteCloses(points, Math.floor(w.warmFrom / MINUTE), Math.floor(w.to / MINUTE));
  const fromMinute = Math.floor(w.from / MINUTE);
  const toMinute = Math.floor(w.to / MINUTE);
  return {
    token: target.token, symbol: target.symbol, poolId: target.poolId, hook: target.hook, launchBlock: target.launchBlock, launchTime: target.launchTime,
    chainId: 99901, host, head, calls, settings: table,
    window: { warmFrom: w.warmFrom, from: w.from, to: w.to, anchor: w.anchor, deepest: w.deepest, reachedTrigger: w.reachedTrigger, shift: w.shift },
    result: {
      buys: result.buys, episodes: result.episodes, spentHype: result.spentHype, tokensHeld: result.tokensHeld, startPrice: result.startPrice,
      lastPrice: result.lastPrice, lowPrice: result.lowPrice, lowTime: result.lowTime, valueAtLast: result.valueAtLast, valueAtLow: result.valueAtLow,
      resultHype: result.resultHype, exitHype: result.exitHype, exitResultHype: result.exitResultHype, exitImpactBps: result.exitImpactBps, exitFeePips: result.exitFeePips, exitWhy: result.exitWhy, pushTotalPct: result.pushTotalPct, windowSwaps: result.windowSwaps,
    },
    swaps: inWindow,
    chart: {
      closes: closesAll.filter((c) => c.minute >= fromMinute),
      triggers: minuteTriggers(closesAll, { fromMinute, toMinute, windowMin: Math.round(settings.ladder.dumpWindowH * 60), triggerPct: settings.ladder.dumpTriggerPct }),
    },
    limits: LIMITS,
  };
}

// The part of [from, to) not covered by a ladder run's detail (from 1 h before it opened to its end, both
// ends in), as rows by hour: a whole hour with no run in it, or the spans of an hour the detail only
// partly covers, so every real swap shows once, in a run's detail or here:
// [{ start, end, swaps, buys, sells, hypeBought, hypeSold, open, low, high, close }], [start, end) in
// seconds, a whole hour when end - start is 3600. Prices carry over a span with no swap.
function hourlyRows(report) {
  const { from, to } = report.window;
  const covered = report.result.episodes.map((e) => [e.openedAt - DETAIL_LEAD_SEC, e.endedAt + 1]).sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const r of covered) {
    if (merged.length && r[0] <= merged[merged.length - 1][1]) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], r[1]);
    else merged.push([...r]);
  }
  const rows = [];
  let price = report.result.startPrice;
  let i = 0;
  for (let hourStart = Math.floor(from / HOUR) * HOUR; hourStart < to; hourStart += HOUR) {
    let pieces = [[hourStart, hourStart + HOUR]];
    for (const [ra, rb] of merged) {
      pieces = pieces.flatMap(([lo, hi]) => (rb <= lo || ra >= hi ? [[lo, hi]] : [[lo, Math.min(hi, ra)], [Math.max(lo, rb), hi]].filter(([x, y]) => x < y)));
    }
    for (const [start, end] of pieces) {
      while (i < report.swaps.length && report.swaps[i].time < start) { price = report.swaps[i].price; i += 1; }
      const open = price;
      let low = open;
      let high = open;
      const inSpan = [];
      // A piece that reaches the window's end takes the swap at that very second too (an hour-aligned end).
      while (i < report.swaps.length && (report.swaps[i].time < end || (end >= to && report.swaps[i].time <= to))) {
        const s = report.swaps[i];
        inSpan.push(s);
        low = Math.min(low, s.price);
        high = Math.max(high, s.price);
        price = s.price;
        i += 1;
      }
      const buys = inSpan.filter((s) => s.side === 'buy');
      const sells = inSpan.filter((s) => s.side === 'sell');
      rows.push({ start, end, swaps: inSpan.length, buys: buys.length, sells: sells.length, hypeBought: buys.reduce((a, s) => a + s.hype, 0), hypeSold: sells.reduce((a, s) => a + s.hype, 0), open, low, high, close: price });
    }
  }
  return rows;
}

function htmlOf(report) {
  const r = report.result;
  const w = report.window;
  const t = report.settings;
  const runRows = r.episodes.map((e) => `<tr><td><b>${esc(e.id)}</b></td><td class="time">${phtDateTime(e.openedAt)}${e.openedAtWindowStart ? ' <span class="dim">(opened as the window began)</span>' : ''}</td><td class="time">${phtDateTime(e.endedAt)}</td><td class="num">${e.buys}</td><td class="num">${hype(e.spentHype)}</td><td class="num">${pct(e.drawdownPctAtOpen)}</td><td>${esc(endText(e.endReason, t))}${e.followerTx ? ` <span class="mono">(${esc(e.followerTx.slice(0, 10))}…)</span>` : ''}</td></tr>`).join('\n');
  const buyRows = r.buys.map((b) => `<tr class="bot"><td class="num">${b.n}</td><td class="time">${phtDateTime(b.time)}</td><td>${esc(b.episode)} #${b.buyN}</td><td class="num">${hype(b.hypeIn)}</td><td class="num">${tokens(b.tokensOut)}</td><td class="num">${sig(b.priceBefore)}</td><td class="num">${sig(b.priceAfter)}</td><td class="num">${b.impactBps.toFixed(1)}</td><td class="num">${b.pushPct.toFixed(3)}%</td><td class="num">${b.pushTotalPct.toFixed(3)}%</td></tr>`).join('\n');
  const detail = r.episodes.map((e) => {
    const from = e.openedAt - DETAIL_LEAD_SEC;
    const rows = [
      ...report.swaps.filter((s) => s.time >= from && s.time <= e.endedAt).map((s) => ({ time: s.time, k: 0, html: `<tr><td class="time">${phtDateTime(s.time)}</td><td>outside</td><td class="side ${s.side}">${s.side.toUpperCase()}</td><td class="num">${hype(s.hype)}</td><td class="num">${tokens(s.tokens)}</td><td class="num">${sig(s.price)}</td><td class="mono">${esc(s.tx.slice(0, 12))}…</td></tr>` })),
      ...r.buys.filter((b) => b.episode === e.id).map((b) => ({ time: b.time, k: 1, html: `<tr class="bot"><td class="time">${phtDateTime(b.time)}</td><td>bot (replayed) ${esc(b.episode)} #${b.buyN}</td><td class="side buy">BUY</td><td class="num">${hype(b.hypeIn)}</td><td class="num">${tokens(b.tokensOut)}</td><td class="num">${sig(b.priceAfter)}</td><td class="dim">no transaction</td></tr>` })),
    ].sort((a, b) => a.time - b.time || a.k - b.k);
    return `<h3>Every real swap during run ${esc(e.id)} <span class="dim">(${phtDateTime(from)} to ${phtDate(from) === phtDate(e.endedAt) ? phtTime(e.endedAt) : phtDateTime(e.endedAt)} PHT; it ended because ${esc(endText(e.endReason, t))})</span></h3>
<table><thead><tr><th>Time (PHT)</th><th>Who</th><th>Side</th><th class="num">HYPE</th><th class="num">Tokens</th><th class="num">Price after</th><th>Tx</th></tr></thead><tbody>
${rows.map((x) => x.html).join('\n') || '<tr><td colspan="7" class="dim">no swap</td></tr>'}
</tbody></table>`;
  }).join('\n');
  const hours = hourlyRows(report).map((h) => `<tr><td class="time">${esc(h.end - h.start === HOUR ? phtHour(h.start) : `${phtDateTime(h.start)} to ${phtTime(h.end)}`)}</td><td class="num">${h.swaps}</td><td class="num">${h.buys}</td><td class="num">${h.sells}</td><td class="num">${hype(h.hypeBought)}</td><td class="num">${hype(h.hypeSold)}</td><td class="num">${sig(h.open)}</td><td class="num">${sig(h.low)}</td><td class="num">${sig(h.high)}</td><td class="num">${sig(h.close)}</td></tr>`).join('\n');
  const settingsRows = Object.entries(t).map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="num">${esc(v)}${k === 'BT_LADDER_STOP_BELOW_PCT' && v === 0 ? ' (off)' : ''}</td></tr>`).join('\n');
  const result = r.resultHype;
  const early = r.episodes.find((e) => e.openedAtWindowStart);
  const earlyNote = early ? ` <b>${esc(early.id)}</b> opened as the window began: the price was already ${pct(early.drawdownPctAtOpen)} below its ${t.BT_DUMP_WINDOW_H} h high, often the launch dump; a bot that had run through the warm-up might not have bought here.` : '';
  const exitText = r.exitHype === null || r.exitHype === undefined
    ? `Their value if sold at the window's end (fees and price impact included) could not be priced: ${esc(r.exitWhy)}.`
    : `Their value if sold at the window's end (fees and price impact included): <b>${hype(r.exitHype)} HYPE</b>, a result of <b class="${r.exitResultHype >= 0 ? 'pos' : 'neg'}">${r.exitResultHype >= 0 ? '+' : '−'}${hype(Math.abs(r.exitResultHype))} HYPE</b> against ${result >= 0 ? '+' : '−'}${hype(Math.abs(result))} at the last price${r.tokensHeld > 0 && r.exitFeePips !== null && r.exitFeePips !== undefined ? ` (the sale fills ${(r.exitImpactBps / 100).toFixed(2)}% below the mid price (price impact), after the hook's ${(r.exitFeePips / 10000).toFixed(2)}% fee and the pool's LP fee)` : ''}.`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Dip-buy ladder backtest: ${esc(report.symbol)} (PHT)</title>
<style>
@page { size: A4; margin: 14mm 12mm; }
* { box-sizing: border-box; }
body { font-family: "Segoe UI", Arial, sans-serif; font-size: 9pt; color: ${COLORS.ink}; margin: 0; }
h1 { font-size: 17pt; margin: 0 0 2pt; }
h2 { font-size: 11.5pt; margin: 14pt 0 5pt; padding-bottom: 3pt; border-bottom: 1.5pt solid ${COLORS.ink}; break-after: avoid; }
h3 { font-size: 9.5pt; margin: 10pt 0 4pt; break-after: avoid; }
p { margin: 3pt 0 5pt; line-height: 1.4; }
.sub { color: ${COLORS.muted}; margin: 0 0 10pt; }
.cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6pt; margin: 8pt 0 6pt; }
.card { border: 0.75pt solid #d5d9e0; border-radius: 4pt; padding: 6pt 8pt; }
.card .k { font-size: 7.5pt; color: ${COLORS.muted}; text-transform: uppercase; letter-spacing: 0.4pt; }
.card .v { font-size: 13pt; font-weight: 600; margin-top: 2pt; font-variant-numeric: tabular-nums; }
.card .v small { font-size: 8pt; font-weight: 400; color: ${COLORS.muted}; }
.note-box { background: #f4f6f9; border-left: 3pt solid #8a94a6; padding: 6pt 9pt; margin: 6pt 0; }
.note-box ul { margin: 2pt 0 0 14pt; padding: 0; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
thead { display: table-header-group; }
th { text-align: left; font-weight: 600; font-size: 7.5pt; text-transform: uppercase; letter-spacing: 0.3pt; color: ${COLORS.muted}; border-bottom: 1pt solid ${COLORS.ink}; padding: 3pt 4pt; }
td { padding: 2.4pt 4pt; border-bottom: 0.5pt solid ${COLORS.grid}; vertical-align: top; }
tr { break-inside: avoid; }
td.num, th.num { text-align: right; white-space: nowrap; }
td.time { white-space: nowrap; }
td.side { font-weight: 700; font-size: 8pt; }
td.side.buy { color: #11734b; } td.side.sell { color: #b3261e; }
tr.bot td { background: #e6f7f2; }
.pos { color: #11734b; font-weight: 600; } .neg { color: #b3261e; font-weight: 600; }
.dim { color: #7a8290; font-weight: 400; } .mono { font-family: Consolas, monospace; font-size: 8.3pt; }
.legend { font-size: 8pt; color: ${COLORS.muted}; margin: 2pt 0 4pt; }
.legend span { display: inline-block; width: 14pt; height: 0; vertical-align: 3pt; margin: 0 4pt 0 10pt; }
.legend .dot { width: 8pt; height: 8pt; border-radius: 50%; vertical-align: 0; background: ${COLORS.buy}; }
.foot { margin-top: 12pt; font-size: 7.5pt; color: #7a8290; border-top: 0.5pt solid #d5d9e0; padding-top: 5pt; }
</style></head><body>
<h1>Dip-buy ladder backtest: ${esc(report.symbol)}</h1>
<div class="sub">Montra token <span class="mono">${esc(report.token)}</span> on Elysium (chain ${report.chainId}) · window ${phtDateTime(w.from)} to ${phtDateTime(w.to)} · all times Philippine time (PHT)</div>

<div class="cards">
  <div class="card"><div class="k">Bot buys</div><div class="v">${r.buys.length} <small>in ${r.episodes.length} ladder run${r.episodes.length === 1 ? '' : 's'}</small></div></div>
  <div class="card"><div class="k">HYPE spent</div><div class="v">${hype(r.spentHype)}</div></div>
  <div class="card"><div class="k">Tokens held</div><div class="v">${tokens(r.tokensHeld)}</div></div>
  <div class="card"><div class="k">Result at the last price</div><div class="v ${result >= 0 ? 'pos' : 'neg'}">${result >= 0 ? '+' : '−'}${hype(Math.abs(result))} <small>HYPE</small></div></div>
</div>

<h2>1. Summary</h2>
<p>The window is the ${Math.round((w.to - w.from) / HOUR)} hours around ${esc(report.symbol)}'s deepest fall from its rolling ${t.BT_DUMP_WINDOW_H} h high in the history read: <b>${pct(w.deepest.drawdownPct)}</b> below ${sig(w.deepest.high)} HYPE, at ${phtDateTime(w.deepest.time)} PHT. ${w.reachedTrigger ? `The price first reached the trigger level (${t.BT_DUMP_TRIGGER_PCT}% below the high) on the way down at ${phtDateTime(w.anchor.time)} PHT, and the window starts 12 hours before that` : `The price never reached the trigger level (${t.BT_DUMP_TRIGGER_PCT}% below the high), so the window starts 12 hours before the deepest point`}${w.shift === 'none' ? '' : `, shifted ${w.shift} to stay inside the history`}. The ${t.BT_DUMP_WINDOW_H} hours before it were replayed too, unscored, so the rolling high is right from its first second.</p>
<p>The bot spent <b>${hype(r.spentHype)} HYPE</b> on ${r.buys.length} buys and holds <b>${tokens(r.tokensHeld)}</b> tokens. At the window's last price (${sig(r.lastPrice)} HYPE) they are worth <b>${hype(r.valueAtLast)} HYPE</b>; at its lowest (${sig(r.lowPrice)} HYPE, ${phtDateTime(r.lowTime)} PHT) ${hype(r.valueAtLow)} HYPE. Its buys would have pushed the price up ${r.pushTotalPct.toFixed(3)}% in all. ${r.windowSwaps} real swaps traded in the window.</p>
<p>${exitText}${earlyNote}</p>
<div class="note-box"><b>Limits.</b><ul>${LIMITS.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>

<h2>2. Price</h2>
<div class="legend"><span style="border-top: 2pt solid ${COLORS.price}"></span>Price (1-minute closes, HYPE a token)<span style="border-top: 2pt dashed ${COLORS.trigger}"></span>Trigger level (${t.BT_DUMP_TRIGGER_PCT}% below the rolling ${t.BT_DUMP_WINDOW_H} h high)<span class="dot"></span>Bot buy (replayed, at the price it was made at)</div>
${chartSvg({ closes: report.chart.closes, triggers: report.chart.triggers, buys: r.buys, from: w.from, to: w.to })}

<h2>3. The bot's buys</h2>
<table><thead><tr><th class="num">#</th><th>Time (PHT)</th><th>Run</th><th class="num">HYPE in</th><th class="num">Tokens out</th><th class="num">Price before</th><th class="num">Price after</th><th class="num">Impact (bps)</th><th class="num">Push</th><th class="num">Push, all</th></tr></thead><tbody>
${buyRows || '<tr><td colspan="10" class="dim">The ladder made no buy in this window.</td></tr>'}
</tbody></table>
<p>Each buy is priced on the pool as the last real swap left it, with Montra's two fees. "Push" is how far the buy alone would have lifted the price; it is not carried into the real swaps after it.</p>

<h2>4. Ladder runs</h2>
<table><thead><tr><th>Run</th><th>Opened</th><th>Ended</th><th class="num">Buys</th><th class="num">HYPE</th><th class="num">Drop at open</th><th>How it ended</th></tr></thead><tbody>
${runRows || '<tr><td colspan="7" class="dim">No ladder run opened in this window.</td></tr>'}
</tbody></table>

<h2>5. The real swaps during each run</h2>
${detail || '<p class="dim">No ladder run, so no detail.</p>'}

<h2>6. Hourly summary of the rest of the window</h2>
<table><thead><tr><th>Hour (PHT)</th><th class="num">Swaps</th><th class="num">Buys</th><th class="num">Sells</th><th class="num">HYPE bought</th><th class="num">HYPE sold</th><th class="num">Open</th><th class="num">Low</th><th class="num">High</th><th class="num">Close</th></tr></thead><tbody>
${hours || '<tr><td colspan="10" class="dim">Every hour is in a run\'s detail above.</td></tr>'}
</tbody></table>

<h2>7. Settings</h2>
<table><thead><tr><th>Setting</th><th class="num">Value</th></tr></thead><tbody>
${settingsRows}
</tbody></table>

<div class="foot">Pool <span class="mono">${esc(report.poolId)}</span> · read from ${esc(report.host)} (read-only) up to block ${report.head.number} (${phtDateTime(report.head.time)} PHT) in ${report.calls} calls · ${esc(phtDate(w.from))}. Every swap with PHT and UTC times and its transaction is in swaps.csv; the settings, window and result in backtest.json.</div>
</body></html>`;
}

// The browser to print with: CHROME_BIN when set, else Chrome's or Edge's usual place. → { bin, why }:
// bin null when there is none, why saying so.
const BROWSERS = Object.freeze({
  win32: ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'],
});
function findChrome(env = process.env, { exists = fs.existsSync, platform = process.platform } = {}) {
  const set = env.CHROME_BIN === undefined || env.CHROME_BIN === null ? '' : String(env.CHROME_BIN).trim();
  if (set) return exists(set) ? { bin: set, why: null } : { bin: null, why: `CHROME_BIN (${set}) does not exist` };
  const bin = (BROWSERS[platform] || []).find((p) => exists(p)) || null;
  return bin ? { bin, why: null } : { bin: null, why: 'no Chrome or Edge found (set CHROME_BIN to one)' };
}

// Prints htmlFile to pdfFile with headless Chrome or Edge, on a throwaway profile. → { ok, why }.
function printPdf({ bin, htmlFile, pdfFile, spawn = spawnSync }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-chrome-'));
  try {
    const r = spawn(bin, ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', `--user-data-dir=${profile}`, `--print-to-pdf=${pdfFile}`, pathToFileURL(htmlFile).href], { stdio: 'ignore', timeout: 120_000 });
    if (r.error) return { ok: false, why: `the browser did not run: ${r.error.message}` };
    if (r.status !== 0) return { ok: false, why: `the browser exited with ${r.status}` };
    if (!fs.existsSync(pdfFile)) return { ok: false, why: 'the browser wrote no PDF' };
    return { ok: true, why: null };
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

// JSON with bigints as decimal strings.
const toJson = (value) => JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

// Writes the report's folder: out/<symbol>-<window start, PHT>/ with backtest.json, swaps.csv,
// backtest-PHT.html and, when a browser is found, backtest-PHT.pdf. chrome: findChrome's answer.
// → { dir, json, csv, html, pdf (null when skipped), pdfSkipped (why, or null) }.
function writeReport({ report, outRoot, chrome, spawn = spawnSync }) {
  const dir = path.join(outRoot, `${String(report.symbol).replace(/[^A-Za-z0-9_-]/g, '_')}-${phtStamp(report.window.from)}`);
  fs.mkdirSync(dir, { recursive: true });
  const files = { dir, json: path.join(dir, 'backtest.json'), csv: path.join(dir, 'swaps.csv'), html: path.join(dir, 'backtest-PHT.html'), pdf: null, pdfSkipped: null };
  const { chart, ...kept } = report;
  fs.writeFileSync(files.json, `${toJson(kept)}\n`);
  fs.writeFileSync(files.csv, csvOf({ swaps: report.swaps, buys: report.result.buys }));
  fs.writeFileSync(files.html, htmlOf(report));
  if (!chrome.bin) {
    files.pdfSkipped = chrome.why;
    return files;
  }
  const pdf = path.join(dir, 'backtest-PHT.pdf');
  const printed = printPdf({ bin: chrome.bin, htmlFile: files.html, pdfFile: pdf, spawn });
  if (printed.ok) files.pdf = pdf; else files.pdfSkipped = printed.why;
  return files;
}

module.exports = { LIMITS, COLORS, DETAIL_LEAD_SEC, endText, csvOf, minuteTriggers, chartSvg, buildReport, hourlyRows, htmlOf, findChrome, printPdf, writeReport };
