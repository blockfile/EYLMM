'use strict';
// The support sim's answer key (README.md, "supportSim.js"): one record for every transaction the sim
// sends and every bot decision, labelled with the pattern behind it, so the owner's detector can score
// itself against the chain. The builders are pure; the writer only writes files (out/ by default).
//
//   out/support-key.jsonl    one JSON record a line, in the order things happened
//   out/support-key.csv      the swap records only, one a row
//   out/support-summary.json the run: fork, token, block range, settings, counts, episodes, round trips,
//                            and the bot's activations
//   out/support-runs/<fromBlock>-<token>/  a copy of the three, kept when the next run starts a new key
const fs = require('node:fs');
const path = require('node:path');
const { formatEther, parseEther } = require('ethers');
const { OUT_DIR } = require('./config');
const { LABELS, isOutsideSwap, isOutsideBuy } = require('./supportLogic');

const KEY_FILES = Object.freeze({ key: 'support-key.jsonl', csv: 'support-key.csv', summary: 'support-summary.json', check: 'support-check.json' });

const big = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
const iso = (time) => new Date(time * 1000).toISOString();

// One swap. fill: { tx, block, time, side, address, hypeRaw, tokensRaw, poolQuoteRaw, feeRaw }; prices
// in HYPE per token; bots and outsideMinHype say whether the swap counts as an outside swap (it stops
// the bot) and an outside buy (it follows a ladder buy).
function swapRecord({ label, id = null, step, role, wallet, fill, priceBefore, priceAfter, outsideMinHype, bots, trigger = null }) {
  const buy = fill.side === 'buy';
  const address = String(fill.address).toLowerCase();
  const poolQuoteHype = formatEther(fill.poolQuoteRaw);
  return {
    kind: 'swap', label, id, step, role, wallet, address, side: fill.side,
    tx: fill.tx, block: fill.block, time: fill.time, timeIso: iso(fill.time),
    hypeIn: buy ? formatEther(fill.hypeRaw) : '0.0',
    hypeOut: buy ? '0.0' : formatEther(fill.hypeRaw),
    tokensIn: buy ? '0.0' : formatEther(fill.tokensRaw),
    tokensOut: buy ? formatEther(fill.tokensRaw) : '0.0',
    poolQuoteHype,
    hookFeeHype: fill.feeRaw === null || fill.feeRaw === undefined ? null : formatEther(fill.feeRaw),
    priceBefore, priceAfter,
    dust: Number(poolQuoteHype) < outsideMinHype,
    outsideSwap: isOutsideSwap({ side: fill.side, trader: address, poolQuoteHype: Number(poolQuoteHype) }, { bots, outsideMinHype }),
    outsideBuy: isOutsideBuy({ side: fill.side, trader: address, poolQuoteHype: Number(poolQuoteHype) }, { bots, outsideMinHype }),
    trigger,
  };
}

// An approval the sim sent before a sell (the router may then spend the wallet's tokens).
function approveRecord({ label, id = null, role, wallet, address, tx, block, time }) {
  return { kind: 'approve', label, id, role, wallet, address: String(address).toLowerCase(), tx, block, time, timeIso: iso(time) };
}

// A transaction the sim sent that the chain reverted (what: 'approve' or 'swap'). It moved nothing,
// and the run stopped right after it.
function failedRecord({ label, id = null, step, role, wallet, address, what, tx, block, time, error }) {
  return { kind: 'failed', label, id, step, role, wallet, address: String(address).toLowerCase(), what, tx, block, time, timeIso: iso(time), error };
}

// A bot decision that is not a transaction: an episode's opening or end, the bot's activation or stop
// (supportLogic's events).
function eventRecord(e) {
  const { now, spentWei, ...rest } = e;
  return { kind: 'event', ...rest, time: now, timeIso: iso(now), ...(spentWei === undefined ? {} : { spentHype: formatEther(spentWei) }) };
}

// A scenario's `set`: the settings from here on.
function settingsRecord({ time, block, changes }) {
  return { kind: 'event', label: 'settings', event: 'settings_changed', time, timeIso: iso(time), block, changes };
}

const CSV_COLUMNS = Object.freeze([
  'seq', 'label', 'id', 'step', 'role', 'wallet', 'address', 'side', 'tx', 'block', 'time', 'timeIso', 'hypeIn', 'hypeOut',
  'tokensIn', 'tokensOut', 'poolQuoteHype', 'hookFeeHype', 'priceBefore', 'priceAfter', 'dust', 'outsideSwap', 'outsideBuy', 'trigger',
]);

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v, big) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// The swap records as CSV (the trigger as JSON in its cell).
function csvOf(records) {
  const rows = records.filter((r) => r.kind === 'swap').map((r) => CSV_COLUMNS.map((c) => csvCell(r[c])).join(','));
  return `${[CSV_COLUMNS.join(','), ...rows].join('\n')}\n`;
}

const sumHype = (list) => formatEther(list.reduce((a, x) => a + parseEther(x), 0n));
const countBy = (list, f) => list.reduce((m, r) => ({ ...m, [f(r)]: (m[f(r)] || 0) + 1 }), {});

// The run's summary: `run` (fork, token, blocks, settings, startAt; the runner's) plus counts, episodes,
// round trips and the bot's activations, all read from the records.
function summarize({ records, run }) {
  const swaps = records.filter((r) => r.kind === 'swap');
  const events = records.filter((r) => r.kind === 'event');
  const episodes = events.filter((e) => e.event === 'episode_open').map((o) => {
    const end = events.find((e) => e.event === 'episode_end' && e.id === o.id) || null;
    const buys = swaps.filter((w) => w.label === LABELS.ladder && w.id === o.id);
    return {
      id: o.id, openedAt: o.time, openBlock: o.block, h24: o.h24, h24MinuteTime: o.h24MinuteTime, h24Tx: o.h24Tx === undefined ? null : o.h24Tx,
      triggerLevel: o.triggerLevel, priceAtOpen: o.price, drawdownPctAtOpen: o.drawdownPct,
      buys: buys.length, buyTxs: buys.map((w) => w.tx), spentHype: sumHype(buys.map((w) => w.hypeIn)),
      endReason: end ? end.reason : null, endedAt: end ? end.time : null, followerTx: end ? end.followerTx : null,
    };
  });
  const roundTrips = [...new Set(swaps.filter((w) => w.label === LABELS.quiet).map((w) => w.id))].map((id) => {
    const buy = swaps.find((w) => w.id === id && w.step === 'quiet_buy');
    const sell = swaps.find((w) => w.id === id && w.step === 'quiet_sell') || null;
    return {
      id, activationId: buy.trigger.activationId, buyTx: buy.tx, sellTx: sell ? sell.tx : null, hypeIn: buy.hypeIn, hypeOut: sell ? sell.hypeOut : null, tokens: buy.tokensOut,
      holdSec: buy.trigger.holdSec, heldSec: sell ? sell.time - buy.time : null, deferredBy: sell ? sell.trigger.deferredBy : null,
      afterStop: sell ? sell.trigger.afterStop : null,
    };
  });
  // Behaviour 1's switch: each activation, the round trips it started, and the outside swap that stopped it.
  const activations = events.filter((e) => e.event === 'quiet_activate').map((a) => {
    const stop = events.find((e) => e.event === 'quiet_stop' && e.id === a.id) || null;
    return {
      id: a.id, reason: a.reason, activatedAt: a.time, activateBlock: a.block, quietForMin: a.quietForMin, outsideVolumeHype: a.outsideVolumeHype,
      lastOutsideSwapTx: a.lastOutsideSwapTx, roundTrips: roundTrips.filter((rt) => rt.activationId === a.id).map((rt) => rt.id),
      stoppedAt: stop ? stop.time : null, stoppedBy: stop ? stop.stoppedBy : null, holdingAtStop: stop ? stop.holding : null,
    };
  });
  return {
    ...run,
    counts: {
      records: records.length, swaps: swaps.length, approvals: records.filter((r) => r.kind === 'approve').length, events: events.length,
      failed: records.filter((r) => r.kind === 'failed').length,
      byLabel: countBy(swaps, (w) => w.label), byStep: countBy(swaps, (w) => w.step),
      endReasons: countBy(episodes.filter((e) => e.endReason), (e) => e.endReason),
      activateReasons: countBy(activations, (a) => a.reason),
      stopSides: countBy(activations.filter((a) => a.stoppedBy), (a) => a.stoppedBy.side),
    },
    episodes, roundTrips, activations,
  };
}

// Writes the key as the run goes: append() numbers each record (seq) and adds its line to the JSONL at
// once, so a run that stops halfway still leaves what it did; finish(run) writes the CSV and the
// summary, and keeps a copy of all three in support-runs/<fromBlock>-<token>/ (the summary's
// `archive`): the next run's writer empties the JSONL, and its chain may still be read.
function createKeyWriter({ dir = OUT_DIR } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, KEY_FILES.key);
  fs.writeFileSync(file, '');
  const records = [];
  return {
    file, records,
    append(record) {
      const r = { seq: records.length + 1, ...record };
      records.push(r);
      fs.appendFileSync(file, `${JSON.stringify(r, big)}\n`);
      return r;
    },
    finish(run) {
      const archive = `support-runs/${run.fromBlock}-${run.token ? String(run.token).toLowerCase().slice(2, 10) : 'memory'}`;
      const summary = summarize({ records, run: { ...run, archive } });
      const kept = path.join(dir, ...archive.split('/'));
      fs.mkdirSync(kept, { recursive: true });
      for (const d of [dir, kept]) {
        fs.writeFileSync(path.join(d, KEY_FILES.csv), csvOf(records));
        fs.writeFileSync(path.join(d, KEY_FILES.summary), `${JSON.stringify(summary, big, 2)}\n`);
      }
      fs.copyFileSync(file, path.join(kept, KEY_FILES.key));
      return summary;
    },
  };
}

// The key and summary a run left in `dir`.
function readKey({ dir = OUT_DIR } = {}) {
  const at = (name) => path.join(dir, name);
  for (const name of [KEY_FILES.key, KEY_FILES.summary]) {
    if (!fs.existsSync(at(name))) throw new Error(`${path.relative(process.cwd(), at(name))} does not exist yet: run scripts/fork-sim/supportSim.js first`);
  }
  const records = fs.readFileSync(at(KEY_FILES.key), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  return { records, summary: JSON.parse(fs.readFileSync(at(KEY_FILES.summary), 'utf8')) };
}

module.exports = { KEY_FILES, CSV_COLUMNS, swapRecord, approveRecord, failedRecord, eventRecord, settingsRecord, csvOf, summarize, createKeyWriter, readKey };
