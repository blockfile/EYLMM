'use strict';
// The report (spec part 6): swaps.csv, the chart, backtest-PHT.html with the limits and the sections in
// the spec's order, the browser lookup and the PDF print (with a stub in place of the browser), and the
// output folder in a temporary directory. No network, no browser.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');
const RP = require('../scripts/backtest/report');
const R = require('../scripts/backtest/replay');
const { readBacktestSettings } = require('../scripts/backtest/settings');
const { midFromSqrt } = require('../src/market/price');
const { sqrtForMid } = require('./helpers/backtestChain');

const H = 3600;
const T0 = 20428 * 86400; // 2025-12-06T00:00:00Z, 8:00 AM PHT
const META = { quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 };
const SETTINGS = readBacktestSettings({});
const D = T0 + 25 * H + 120; // the dump, an hour into the window
const WINDOW = {
  warmFrom: T0, from: T0 + 24 * H, to: T0 + 72 * H, anchor: { time: D, block: D - T0 + 1, price: 0.6, drawdownPct: 40 },
  deepest: { time: D, block: D - T0 + 1, price: 0.6, high: 1, highTime: D - 60, drawdownPct: 40 }, reachedTrigger: true, shift: 'none', historyFrom: T0, historyTo: T0 + 72 * H,
};
const TARGET = { token: '0x00000000000000000000000000000000000000a1', symbol: 'DIP', poolId: `0x${'07'.repeat(32)}`, hook: '0x00000000000000000000000000000000000000b2', tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 1, launchTime: T0, launchTx: `0x${'ab'.repeat(32)}` };

let n = 0;
// A real swap at `time` leaving the mid at `price`, one block a second (chain order is time order).
function sw(time, price, { side = 'sell', hype = 1 } = {}) {
  n += 1;
  const sqrtPriceX96 = sqrtForMid(price);
  return { block: time - T0 + 1, logIndex: 0, time, timeExact: true, tx: `0x${n.toString(16).padStart(64, '0')}`, side, poolQuoteHype: hype, tokens: hype / price, price: midFromSqrt(sqrtPriceX96, META), sqrtPriceX96, liquidity: 10n ** 21n, lpFeePips: 0, feePips: 30000, feeRaw: null };
}
const flat = (from, to, price, every) => { const out = []; for (let t = from; t <= to; t += every) out.push(sw(t, price)); return out; };
// Flat at 1, a dump to 0.6, flat at 0.6 an hour apart: ten buys five minutes apart, then max_buys.
const SWAPS = [...flat(T0, T0 + 25 * H, 1, 600), sw(D, 0.6, { hype: 5 }), ...flat(D + H, T0 + 72 * H, 0.6, H)];
const RESULT = R.replay({ swaps: SWAPS, window: WINDOW, settings: SETTINGS.ladder, meta: META });
const report = (over = {}) => RP.buildReport({ target: { ...TARGET, ...over }, settings: SETTINGS, window: WINDOW, result: RESULT, swaps: SWAPS, host: 'https://rpc.example.com', head: { number: 999, time: T0 + 80 * H }, calls: 42 });

test('swaps.csv: every real swap and the bot\'s buys by time, PHT and UTC, a block\'s real swaps before the bot\'s buy, quoted as needed', () => {
  const s = { time: T0 + 60, block: 61, logIndex: 2, tx: '0xaa', side: 'sell', hype: 1.5, tokens: 3, price: 0.5 };
  const b = { time: T0 + 60, block: 61, n: 1, hypeIn: 0.1, tokensOut: 0.19, priceAfter: 0.51, episode: 'E1', buyN: 1, impactBps: 12.5, pushPct: 2 };
  const later = { ...s, time: T0 + 120, block: 121, logIndex: 0, tx: '0xbb', side: 'buy' };
  const csv = RP.csvOf({ swaps: [later, s], buys: [b] });
  assert.deepEqual(csv.split('\n'), [
    'time_pht,time_utc,block,log_index,who,side,hype,tokens,price_after,run,buy,impact_bps,push_pct,tx',
    '"Dec 6, 2025, 8:01:00 AM",2025-12-06T00:01:00Z,61,2,outside,sell,1.5,3,0.5,,,,,0xaa',
    '"Dec 6, 2025, 8:01:00 AM",2025-12-06T00:01:00Z,61,,bot (replayed),buy,0.1,0.19,0.51,E1,1,12.5,2,',
    '"Dec 6, 2025, 8:02:00 AM",2025-12-06T00:02:00Z,121,0,outside,buy,1.5,3,0.5,,,,,0xbb',
    '',
  ]);
});

test('the chart: the trigger level is the rolling high\'s at each minute\'s last second; price, trigger and buys drawn, no NaN', () => {
  const pts = [sw(T0 + 30, 1), sw(T0 + 200, 1.4), sw(T0 + 205, 0.9), sw(T0 + 900, 0.5), sw(T0 + 1300, 0.7)];
  const closes = L.minuteCloses(pts, Math.floor(T0 / 60) - 20, Math.floor((T0 + 1500) / 60));
  const fromMinute = Math.floor(T0 / 60);
  const toMinute = fromMinute + 25;
  const t = RP.minuteTriggers(closes, { fromMinute, toMinute, windowMin: 10, triggerPct: 35 });
  assert.equal(t.length, toMinute - fromMinute + 1);
  for (const { minute, level } of t) assert.equal(level, L.rollingHigh(pts, minute * 60 + 59, 600).high * (1 - 35 / 100), `minute ${minute - fromMinute}`);
  const r = report();
  const svg = RP.chartSvg({ closes: r.chart.closes, triggers: r.chart.triggers, buys: r.result.buys, from: WINDOW.from, to: WINDOW.to });
  assert.ok(!/NaN|Infinity|undefined/.test(svg));
  assert.match(svg, /<polyline class="price" fill="none" stroke="#257de0" stroke-width="2"/);
  assert.match(svg, /<polyline class="trigger" fill="none" stroke="#f47230" stroke-width="1.5" stroke-dasharray="5 4"/);
  assert.equal(svg.match(/<circle class="buy" [^>]*fill="#00b894" stroke="#ffffff"/g).length, 10);
  assert.match(svg, />Dec 8, 2 AM</, 'a PHT hour label every 6 hours');
  const one = RP.chartSvg({ closes: [{ minute: fromMinute, close: 2 }], triggers: [], buys: [], from: T0, to: T0 + H });
  assert.ok(!/NaN|Infinity/.test(one), 'a flat price draws too');
});

test('buildReport: the window\'s real swaps, the settings by their BT_* names, the chart from the window\'s start, the limits; no clock', () => {
  const r = report();
  assert.deepEqual([r.symbol, r.token, r.chainId, r.host, r.calls], ['DIP', TARGET.token, 99901, 'https://rpc.example.com', 42]);
  assert.equal(r.settings.BT_DUMP_TRIGGER_PCT, 35);
  assert.equal(r.settings.BT_WINDOW_H, 48);
  assert.equal(r.swaps.length, SWAPS.filter((s) => s.time >= WINDOW.from && s.time <= WINDOW.to).length);
  assert.deepEqual(Object.keys(r.swaps[0]), ['time', 'block', 'logIndex', 'tx', 'side', 'hype', 'tokens', 'price']);
  assert.equal(r.chart.closes[0].minute, WINDOW.from / 60);
  assert.equal(r.chart.triggers[0].minute, WINDOW.from / 60);
  assert.equal(r.chart.triggers[0].level, SWAPS[0].price * (1 - 35 / 100));
  assert.equal(r.result.buys.length, 10);
  assert.deepEqual(r.result.episodes.map((e) => e.endReason), ['max_buys']);
  assert.deepEqual(r.limits, [
    'The replay can\'t know how real traders would have reacted to the bot\'s buys.',
    'The bot\'s own price push is not carried into later trades (it is shown per buy).',
    'Market cap is in HYPE (no USD price source is read).',
  ]);
  assert.deepEqual(report(), r, 'the same inputs build the same report');
});

test('the HTML: the limits, the sections in order, every bot buy and run, the run\'s swaps from an hour before it, the other hours summarised, all escaped', () => {
  const html = RP.htmlOf(report({ symbol: '<b>&"x' }));
  for (const l of RP.LIMITS) assert.ok(html.includes(l), l);
  const order = ['1. Summary', '2. Price', '3. The bot\'s buys', '4. Ladder runs', '5. The real swaps during each run', '6. Hourly summary of the rest of the window', '7. Settings'];
  const at = order.map((h) => html.indexOf(`<h2>${h}</h2>`));
  assert.ok(at.every((i) => i > 0), 'every section is there');
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in order');
  assert.ok(!html.includes('<b>&"x'), 'the symbol is escaped');
  assert.ok(html.includes('&lt;b&gt;&amp;&quot;x'));
  assert.equal((html.match(/<tr class="bot">/g) || []).length, 20, 'ten buys in their table, ten in the run\'s swaps');
  assert.match(html, /it ended because the 10-buy cap was reached/);
  const detail = html.slice(html.indexOf('<h2>5.'), html.indexOf('<h2>6.'));
  assert.match(detail, /Dec 7, 2025, 8:02:00 AM to 9:47:00 AM PHT/, 'from an hour before the opening (9:02 AM) to the run\'s end');
  assert.equal((detail.match(/>outside</g) || []).length, 7, 'the six flat swaps of the hour before, and the dump');
  const hourly = html.slice(html.indexOf('<h2>6.'), html.indexOf('<h2>7.'));
  assert.equal((hourly.match(/<tr><td class="time">/g) || []).length, 48, '46 whole hours, and the two the run\'s detail only partly covers keep their uncovered spans');
  assert.match(hourly, /Dec 7, 2025, 8:00:00 AM to 8:02:00 AM/, 'the clipped span before the detail starts at 8:02');
  const rep = report();
  const rows = RP.hourlyRows(rep);
  const first = rows.find((h) => h.start === WINDOW.from);
  assert.deepEqual([first.end, first.swaps], [D - H, 1], 'the 8:00 swap is in the clipped row');
  const inDetail = rep.swaps.filter((s) => rep.result.episodes.some((e) => s.time >= e.openedAt - RP.DETAIL_LEAD_SEC && s.time <= e.endedAt)).length;
  assert.equal(rows.reduce((a, h) => a + h.swaps, 0) + inDetail, rep.swaps.length, 'every real swap is in the PDF exactly once');
  assert.match(html, /BT_LADDER_STOP_BELOW_PCT<\/td><td class="num">0 \(off\)/);
  assert.match(html, /all times Philippine time \(PHT\)/);
  // A swap at exactly an hour-aligned window end is in the last hourly row, not in neither section.
  const atEnd = sw(WINDOW.to, 0.6);
  const rep2 = RP.buildReport({ target: TARGET, settings: SETTINGS, window: WINDOW, result: RESULT, swaps: [...SWAPS, atEnd], host: 'h', head: { number: 999, time: T0 + 80 * H }, calls: 1 });
  const rows2 = RP.hourlyRows(rep2);
  const inDetail2 = rep2.swaps.filter((s) => rep2.result.episodes.some((e) => s.time >= e.openedAt - RP.DETAIL_LEAD_SEC && s.time <= e.endedAt)).length;
  assert.equal(rows2.reduce((a, h) => a + h.swaps, 0) + inDetail2, rep2.swaps.length, 'the swap at the window\'s end is counted too');
  assert.equal(rows2[rows2.length - 1].swaps, 2, 'the hour before the end holds its own swap and the one at the end');
});

test('the tables carry dates: a buy and a run show the PHT day, not only the time of day', () => {
  const html = RP.htmlOf(report());
  const section = (a, b) => html.slice(html.indexOf(`<h2>${a}`), html.indexOf(`<h2>${b}`));
  assert.match(section('3.', '4.'), /<tr class="bot"><td class="num">1<\/td><td class="time">Dec 7, 2025, 9:02:00 AM<\/td>/);
  assert.match(section('4.', '5.'), /<td class="time">Dec 7, 2025, 9:02:00 AM<\/td><td class="time">Dec 7, 2025, 9:47:00 AM<\/td>/);
  assert.match(section('5.', '6.'), /<tr class="bot"><td class="time">Dec 7, 2025, 9:02:00 AM<\/td>/);
});

// The ladder opening at the window's first second: the price already past the trigger when it began.
const EARLY = [...flat(T0, T0 + 22 * H, 1, 600), sw(T0 + 22 * H + 60, 0.6), ...flat(WINDOW.from + H, T0 + 72 * H, 0.6, H)];
const EARLY_RESULT = R.replay({ swaps: EARLY, window: WINDOW, settings: readBacktestSettings({ BT_LADDER_MAX_BUYS: '2' }).ladder, meta: META });
const reportOf = (result, swaps) => RP.buildReport({ target: TARGET, settings: SETTINGS, window: WINDOW, result, swaps, host: 'https://rpc.example.com', head: { number: 999, time: T0 + 80 * H }, calls: 1 });

test('a run that opened as the window began is marked in the JSON, the runs table and the summary, and a later one is not', () => {
  const r = reportOf(EARLY_RESULT, EARLY);
  assert.equal(r.result.episodes[0].openedAtWindowStart, true);
  const html = RP.htmlOf(r);
  const runs = html.slice(html.indexOf('<h2>4.'), html.indexOf('<h2>5.'));
  assert.match(runs, /opened as the window began/);
  const note = /opened as the window began: the price was already ([\d.]+)% below its 24 h high, often the launch dump; a bot that had run through the warm-up might not have bought here\./;
  const summary = html.slice(html.indexOf('<h2>1.'), html.indexOf('<h2>2.'));
  const m = note.exec(summary);
  assert.ok(m, 'the summary says so in plain words');
  assert.equal(m[1], EARLY_RESULT.episodes[0].drawdownPctAtOpen.toFixed(1));
  const plain = reportOf(RESULT, SWAPS);
  assert.equal(plain.result.episodes[0].openedAtWindowStart, false);
  assert.doesNotMatch(RP.htmlOf(plain), /opened as the window began/);
});

test('the exit value: in the JSON and the summary next to the mid result, labelled; a refused quote says it could not be priced and why', () => {
  const r = reportOf(RESULT, SWAPS);
  for (const k of ['exitHype', 'exitResultHype', 'exitImpactBps', 'exitFeePips', 'exitWhy']) assert.equal(r.result[k], RESULT[k], k);
  const html = RP.htmlOf(r);
  const summary = html.slice(html.indexOf('<h2>1.'), html.indexOf('<h2>2.'));
  assert.match(summary, /if sold at the window's end \(fees and price impact included\)/);
  assert.match(html, /Result at the last price/, 'the mid result stays');
  assert.match(summary, new RegExp(`<b>${RESULT.exitHype.toFixed(4)} HYPE</b>`));
  // impactBps is the fill's shortfall against the mid (src/market/price.js), not how far the mid moves.
  assert.match(summary, new RegExp(`the sale fills ${(RESULT.exitImpactBps / 100).toFixed(2)}% below the mid price \\(price impact\\), after the hook's ${(RESULT.exitFeePips / 10000).toFixed(2)}% fee and the pool's LP fee`));
  assert.doesNotMatch(summary, /move the price/);
  const empty = RP.htmlOf(reportOf({ ...RESULT, tokensHeld: 0, exitHype: 0, exitResultHype: 0, exitImpactBps: 0, exitFeePips: null }, SWAPS));
  assert.doesNotMatch(empty, /fills|hook's (NaN|0\.00)% fee/, 'nothing to sell: no fill or fee clause');
  const refused = reportOf({ ...RESULT, exitHype: null, exitResultHype: null, exitImpactBps: null, exitWhy: 'quoteOut: liquidity must be above 0, got 0' }, SWAPS);
  const text = RP.htmlOf(refused);
  assert.match(text, /could not be priced: quoteOut: liquidity must be above 0, got 0/);
  assert.doesNotMatch(text, /NaN|null|undefined/);
});

test('the browser: CHROME_BIN when set (refused when missing), else Chrome before Edge in their usual places, else none with the reason', () => {
  const has = (...paths) => (p) => paths.includes(p);
  assert.deepEqual(RP.findChrome({ CHROME_BIN: 'D:/c/chrome.exe' }, { exists: has('D:/c/chrome.exe'), platform: 'win32' }), { bin: 'D:/c/chrome.exe', why: null });
  assert.deepEqual(RP.findChrome({ CHROME_BIN: 'D:/none.exe' }, { exists: has('C:/Program Files/Google/Chrome/Application/chrome.exe'), platform: 'win32' }), { bin: null, why: 'CHROME_BIN (D:/none.exe) does not exist' });
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  assert.deepEqual(RP.findChrome({}, { exists: has(edge, chrome), platform: 'win32' }), { bin: chrome, why: null });
  assert.deepEqual(RP.findChrome({ CHROME_BIN: ' ' }, { exists: has(edge), platform: 'win32' }), { bin: edge, why: null });
  assert.deepEqual(RP.findChrome({}, { exists: has('/usr/bin/chromium'), platform: 'linux' }), { bin: '/usr/bin/chromium', why: null });
  assert.deepEqual(RP.findChrome({}, { exists: () => false, platform: 'darwin' }), { bin: null, why: 'no Chrome or Edge found (set CHROME_BIN to one)' });
});

test('printPdf: headless, no header or footer, a throwaway profile removed afterwards; a failed print says why', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-print-'));
  try {
    const htmlFile = path.join(tmp, 'r.html');
    const pdfFile = path.join(tmp, 'r.pdf');
    fs.writeFileSync(htmlFile, '<p>x</p>');
    const seen = [];
    const ok = RP.printPdf({ bin: 'chrome', htmlFile, pdfFile, spawn: (bin, args) => { seen.push({ bin, args, profile: fs.existsSync(args[3].slice('--user-data-dir='.length)) }); fs.writeFileSync(pdfFile, '%PDF'); return { status: 0 }; } });
    assert.deepEqual(ok, { ok: true, why: null });
    const { bin, args, profile } = seen[0];
    assert.equal(bin, 'chrome');
    assert.deepEqual(args.slice(0, 3), ['--headless=new', '--disable-gpu', '--no-pdf-header-footer']);
    assert.match(args[3], /^--user-data-dir=.*bt-chrome-/);
    assert.equal(profile, true, 'the profile existed while the browser ran');
    assert.equal(fs.existsSync(args[3].slice('--user-data-dir='.length)), false, 'and is gone after');
    assert.deepEqual(args.slice(4), [`--print-to-pdf=${pdfFile}`, pathToFileURL(htmlFile).href]);
    fs.rmSync(pdfFile);
    assert.deepEqual(RP.printPdf({ bin: 'c', htmlFile, pdfFile, spawn: () => ({ status: 3 }) }), { ok: false, why: 'the browser exited with 3' });
    assert.deepEqual(RP.printPdf({ bin: 'c', htmlFile, pdfFile, spawn: () => ({ error: new Error('ENOENT') }) }), { ok: false, why: 'the browser did not run: ENOENT' });
    assert.deepEqual(RP.printPdf({ bin: 'c', htmlFile, pdfFile, spawn: () => ({ status: 0 }) }), { ok: false, why: 'the browser wrote no PDF' });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('writeReport: out/<symbol>-<window start, PHT>/ with the JSON (bigints as strings), the CSV, the HTML, and the PDF or why it was skipped', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-report-'));
  try {
    const r = report({ symbol: 'DI/P' });
    const skipped = RP.writeReport({ report: r, outRoot: tmp, chrome: { bin: null, why: 'no Chrome or Edge found (set CHROME_BIN to one)' } });
    assert.equal(skipped.dir, path.join(tmp, 'DI_P-20251207-0800PHT'));
    assert.deepEqual(fs.readdirSync(skipped.dir).sort(), ['backtest-PHT.html', 'backtest.json', 'swaps.csv']);
    assert.deepEqual([skipped.pdf, skipped.pdfSkipped], [null, 'no Chrome or Edge found (set CHROME_BIN to one)']);
    const json = JSON.parse(fs.readFileSync(skipped.json, 'utf8'));
    assert.equal(json.result.buys[0].hypeWei, '100000000000000000');
    assert.equal(json.chart, undefined, 'the chart\'s points are not kept');
    assert.deepEqual(json.limits, RP.LIMITS);
    assert.equal(fs.readFileSync(skipped.csv, 'utf8').trim().split('\n').length, 1 + r.swaps.length + 10);
    const printed = RP.writeReport({ report: r, outRoot: tmp, chrome: { bin: 'chrome', why: null }, spawn: (bin, args) => { fs.writeFileSync(args[4].slice('--print-to-pdf='.length), '%PDF'); return { status: 0 }; } });
    assert.deepEqual([printed.pdf, printed.pdfSkipped], [path.join(skipped.dir, 'backtest-PHT.pdf'), null]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
