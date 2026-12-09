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
const { SETTINGS, LABELS, readSettings, toWei, isOutsideSwap, isOutsideBuy } = require('./supportLogic');
const { ROLES } = require('./supportScenario');

// The roles an organic record may carry: the launch's first buy, and the scenario's trade roles.
const ORGANIC_ROLES = Object.freeze(['launch', ...ROLES]);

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

// ---- The key against the chain (Task 9) ----

// Every check of supportCheck.js, as { name, ok, detail }. chainSwaps: readback.js readSwapLogs' swaps
// for the summary's blocks ({ block, tx, trader (tx.from), side, quoteRaw }), each with its block's time.
// The integrity checks run on every run, and pass when there is nothing of their kind (a scenario of
// organic trades only checks out). The coverage checks run only for what summary.expect (the
// scenario's `expect`) names.
function checkKey({ records, summary, chainSwaps }) {
  const results = [];
  const check = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail });
  const swaps = records.filter((r) => r.kind === 'swap');
  const lower = (h) => String(h).toLowerCase();
  const keyed = new Map();
  for (const w of swaps) keyed.set(lower(w.tx), [...(keyed.get(lower(w.tx)) || []), w]);
  const onChain = new Set(chainSwaps.map((c) => lower(c.tx)));
  const few = (list) => list.slice(0, 5).join(', ');

  check('the run completed', summary.complete === true, summary.error || 'complete');
  const notOnce = chainSwaps.filter((c) => (keyed.get(lower(c.tx)) || []).length !== 1).map((c) => c.tx);
  check('every swap on chain in the run\'s blocks has exactly one key record', notOnce.length === 0, notOnce.length ? `${notOnce.length}: ${few(notOnce)}` : `${chainSwaps.length} swaps`);
  const missing = swaps.filter((w) => !onChain.has(lower(w.tx))).map((w) => w.tx);
  check('every swap in the key is on chain', missing.length === 0, missing.length ? `${missing.length}: ${few(missing)}` : `${swaps.length} swaps`);
  const differ = chainSwaps.filter((c) => {
    const [w] = keyed.get(lower(c.tx)) || [];
    return w && (w.address !== lower(c.trader) || w.side !== c.side || w.block !== c.block || w.time !== c.time || w.poolQuoteHype !== formatEther(c.quoteRaw));
  }).map((c) => c.tx);
  check('trader (tx.from), side, block, time and pool-side HYPE match the chain', differ.length === 0, differ.length ? few(differ) : 'all match');

  const badOpen = summary.episodes.filter((e) => !(e.priceAtOpen <= e.triggerLevel) || e.endReason === null).map((e) => e.id);
  check('every episode opened at or below its trigger level, and ended', badOpen.length === 0, badOpen.length ? badOpen : `${summary.episodes.length} episodes`);

  const byTx = new Map(swaps.map((w) => [lower(w.tx), w]));
  const bots = (summary.bots || []).map(lower);
  const badTrips = summary.roundTrips.filter((rt) => {
    const buy = byTx.get(lower(rt.buyTx));
    const sell = rt.sellTx ? byTx.get(lower(rt.sellTx)) : null;
    return !sell || sell.tokensIn !== buy.tokensOut || sell.time - buy.time < buy.trigger.holdSec || sell.address !== buy.address || !bots.includes(buy.address);
  }).map((rt) => rt.id);
  check('each quiet round trip sold exactly the tokens its buy got, after its hold, from the bot wallet', badTrips.length === 0,
    badTrips.length ? badTrips : `${summary.roundTrips.length} round trips`);

  const spans = summary.episodes.map((e) => ({ id: e.id, from: e.openedAt, to: e.endedAt === null ? Infinity : e.endedAt }));
  const inside = swaps.filter((w) => w.label === LABELS.quiet && spans.some((sp) => w.time > sp.from && w.time < sp.to)).map((w) => `${w.id} ${w.step}`);
  check('no quiet round-trip swap lands inside an open ladder episode', inside.length === 0, inside.length ? inside : 'none');

  const badLadders = [];
  for (const e of summary.episodes) {
    const buys = swaps.filter((w) => w.label === LABELS.ladder && w.id === e.id);
    for (let i = 1; i < buys.length; i += 1) {
      if (buys[i].time < buys[i - 1].time + buys[i].trigger.followWaitMin * 60) badLadders.push(`${e.id}: ${buys[i].step} came early`);
    }
    const outside = swaps.filter((w) => w.outsideBuy && w.time > e.openedAt && w.time <= (e.endedAt === null ? Infinity : e.endedAt)).map((w) => w.tx);
    const want = e.endReason === 'followed' ? [e.followerTx] : [];
    if (JSON.stringify(outside) !== JSON.stringify(want)) badLadders.push(`${e.id}: outside buys inside ${JSON.stringify(outside)}, expected ${JSON.stringify(want)}`);
  }
  check('ladder buys are SIM_FOLLOW_WAIT_MIN apart, and the only outside buy inside an episode is the follower that ended it', badLadders.length === 0, badLadders.length ? badLadders : 'all episodes');

  const pastStop = swaps.filter((w) => w.label === LABELS.ladder && w.trigger && w.trigger.stopBelowPct > 0 && w.trigger.drawdownPct >= w.trigger.stopBelowPct).map((w) => `${w.id} ${w.step}`);
  check('no ladder buy at or past the deepest-drop stop (SIM_LADDER_STOP_BELOW_PCT, when it is on)', pastStop.length === 0, pastStop.length ? pastStop : 'none');

  // Behaviour 1's switch, from its records in the order things happened (seq). The owner's stop is the
  // first outside swap after the activation: the span, afterStop and holding are read from that swap,
  // and the stop record must name it.
  const acts = records.filter((r) => r.kind === 'event' && r.event === 'quiet_activate');
  const stops = records.filter((r) => r.kind === 'event' && r.event === 'quiet_stop');
  const stopOf = (id) => stops.find((e) => e.id === id) || null;
  const quietSwaps = swaps.filter((w) => w.label === LABELS.quiet);
  const near = (x, y) => Math.abs(Number(x) - Number(y)) <= 1e-9;
  // An outside swap for an activation: not the bot's, and at least its SIM_OUTSIDE_MIN_HYPE pool-side.
  const outsideFor = (a) => (w) => !bots.includes(w.address) && Number(w.poolQuoteHype) >= a.outsideMinHype;
  const stopSwapOf = (a) => swaps.find((w) => w.block > a.block && outsideFor(a)(w)) || null;
  const badSpans = [];
  for (const buy of quietSwaps.filter((w) => w.step === 'quiet_buy')) {
    const id = buy.trigger ? buy.trigger.activationId : null;
    const a = acts.find((e) => e.id === id) || null;
    const st = stopOf(id);
    // The span ends at the first outside swap after the activation, whatever the stop record says.
    const end = a ? stopSwapOf(a) : null;
    if (!a || !(a.seq < buy.seq) || (st && !(buy.seq < st.seq)) || (end && !(buy.seq < end.seq))) badSpans.push(`${buy.id} buy, ${id}`);
    const sell = quietSwaps.find((w) => w.id === buy.id && w.step === 'quiet_sell');
    if (sell && (!sell.trigger || sell.trigger.activationId !== id || sell.trigger.afterStop !== Boolean(end && end.seq < sell.seq))) badSpans.push(`${buy.id} sell, ${id}`);
  }
  check('every quiet round trip\'s buy lies inside an active span of its own activation, which ends at the first outside swap after it (its sell may come after the stop, and says so)', badSpans.length === 0,
    badSpans.length ? badSpans : `${acts.length} activations`);

  const badStops = stops.filter((e) => !acts.some((a) => a.id === e.id)).map((e) => `${e.id}: a stop with no activation`);
  for (const a of acts) {
    const first = stopSwapOf(a);
    const st = stopOf(a.id);
    if (!first) {
      if (st) badStops.push(`${a.id}: stopped, with no outside swap after it`);
    } else if (!st) {
      badStops.push(`${a.id}: ${first.tx} did not stop it`);
    } else {
      const by = st.stoppedBy || {};
      if (lower(by.tx) !== lower(first.tx) || by.side !== first.side || lower(by.address) !== first.address || !(st.seq > first.seq)) badStops.push(`${a.id}: stopped by ${by.tx}, the first outside swap after it is ${first.tx}`);
      else if (by.wallet !== first.wallet || !near(by.hype, first.poolQuoteHype) || by.block !== first.block || by.time !== first.time) badStops.push(`${a.id}: stoppedBy does not describe ${first.tx} as the key has it`);
      // The round trip holding then: bought before the stopping swap, and not sold before it.
      const held = quietSwaps.filter((w) => w.step === 'quiet_buy' && w.seq < first.seq).map((b) => b.id)
        .find((rt) => !quietSwaps.some((w) => w.id === rt && w.step === 'quiet_sell' && w.seq < first.seq)) || null;
      if ((st.holding || null) !== held) badStops.push(`${a.id}: holding ${st.holding}, the key says ${held}`);
    }
  }
  check('every stop names the first outside swap after its activation, as the key has it, and the round trip holding then, and every activation met by an outside swap stopped', badStops.length === 0,
    badStops.length ? badStops : `${stops.length} stops`);

  // The settings in force at a record: the run's at its start (summary.settings, readSettings' keys), then
  // each settings_changed record before it, read as the run read them.
  const nameOf = Object.fromEntries(SETTINGS.map(([name, key]) => [key, name]));
  const settingsAt = (seq) => {
    const env = {};
    for (const [key, v] of Object.entries(summary.settings || {})) if (nameOf[key]) env[nameOf[key]] = v;
    for (const r of records) if (r.kind === 'event' && r.event === 'settings_changed' && r.seq < seq) Object.assign(env, r.changes);
    return readSettings(env);
  };
  // Each activation's values again, from the swaps before it (supportLogic's activationCheck): the quiet
  // clock from the last outside swap (the sim's start when none came yet), the volume of the window up
  // to it, and the reason they give, under the settings it records, which must be the run's then.
  const badActs = [];
  acts.forEach((a, i) => {
    const prev = i > 0 ? stopOf(acts[i - 1].id) : null;
    if (i > 0 && !(prev && prev.seq < a.seq)) badActs.push(`${a.id}: came while ${acts[i - 1].id} was active`);
    const run = settingsAt(a.seq);
    const used = [a.quietMinSetting, a.lowVolumeWindowMin, a.lowVolumeHype, a.lowVolumeGapMin, a.outsideMinHype];
    const want = [run.quietMin, run.lowVolumeWindowMin, run.lowVolumeHype, run.lowVolumeGapMin, run.outsideMinHype];
    if (!used.every((v, k) => near(v, want[k]))) badActs.push(`${a.id}: decided under ${JSON.stringify(used)}; the run's settings then were ${JSON.stringify(want)}`);
    const outside = outsideFor(a);
    const before = swaps.filter((w) => w.seq < a.seq && outside(w));
    let last = null;
    for (const w of before) if (last === null || w.block > last.block) last = w;
    const since = last ? last.time : summary.startAt;
    const quietSec = a.time - since;
    const volume = before.filter((w) => w.time + a.lowVolumeWindowMin * 60 > a.time && w.time <= a.time).reduce((x, w) => x + Number(w.poolQuoteHype), 0);
    let reason = null;
    if (a.time >= since + a.quietMinSetting * 60) reason = 'quiet';
    else if (a.time >= since + a.lowVolumeGapMin * 60 && volume < a.lowVolumeHype) reason = 'low_volume';
    if (a.reason !== reason || a.quietSince !== since || !near(a.quietForMin, quietSec / 60) || !near(a.outsideVolumeHype, volume) || lower(a.lastOutsideSwapTx) !== lower(last ? last.tx : null)) {
      badActs.push(`${a.id}: the key says ${a.reason}, ${a.quietForMin} min quiet, ${a.outsideVolumeHype} HYPE; the swaps say ${reason}, ${quietSec / 60} min, ${volume} HYPE`);
    }
  });
  check('every activation came while the bot was stopped, under the run\'s settings, and its reason and values agree with the key\'s swaps', badActs.length === 0,
    badActs.length ? badActs : `${acts.length} activations`);

  // The owner's rules on each record, read from its label, wallet, side and size under the settings in
  // force at it. A swap whose fill could not be read (fillUnreadable: its amounts are zeros) has no size
  // to check; the run that keyed it did not complete.
  // Labels: a pattern's records come from a bot wallet with role bot; an organic one from any other
  // wallet, with a scenario role (the launch's first buy is 'launch'), which is a swap's step too.
  const sent = records.filter((r) => r.kind === 'swap' || r.kind === 'approve' || r.kind === 'failed');
  const badLabels = sent.filter((r) => {
    const fromBot = bots.includes(lower(r.address));
    if (r.label === LABELS.organic) return fromBot || !ORGANIC_ROLES.includes(r.role) || (r.kind !== 'approve' && r.step !== r.role);
    return (r.label !== LABELS.quiet && r.label !== LABELS.ladder) || !fromBot || r.role !== 'bot';
  }).map((r) => `#${r.seq} ${r.kind} ${r.label} ${r.kind === 'approve' ? r.role : r.step} (role ${r.role}) from ${r.wallet} ${r.address}`);
  check('every swap, approval and failed transaction is labelled for the wallet that sent it: organic from a wallet that is not a bot, its step its scenario role; quiet_round_trip and dump_support_ladder from a bot wallet, role bot',
    badLabels.length === 0, badLabels.length ? badLabels : `${sent.length} records`);

  // The ladder: no sells; ladder_buy_1, 2, ... in order; the first SIM_LADDER_FIRST_HYPE, then
  // SIM_LADDER_STEP_HYPE; never past SIM_LADDER_MAX_BUYS or SIM_LADDER_MAX_HYPE; and a cap end only at
  // that cap (the buys cap comes before the budget, and a budget end leaves too little for the next buy).
  const ladderSwaps = swaps.filter((w) => w.label === LABELS.ladder);
  const badCaps = ladderSwaps.filter((w) => !summary.episodes.some((e) => e.id === w.id)).map((w) => `#${w.seq} ${w.step}: ${w.id} is no episode`);
  for (const e of summary.episodes) {
    let n = 0;
    let spent = 0n;
    for (const w of ladderSwaps.filter((x) => x.id === e.id)) {
      n += 1;
      const run = settingsAt(w.seq);
      if (w.step !== `ladder_buy_${n}`) badCaps.push(`${e.id}: its buy ${n} is keyed ${w.step}`);
      if (w.side !== 'buy') {
        badCaps.push(`${e.id} ${w.step}: a ${w.side}, and the ladder never sells`);
        continue;
      }
      const wei = parseEther(w.hypeIn);
      const size = toWei(n === 1 ? run.ladderFirstHype : run.ladderStepHype);
      if (!w.fillUnreadable && wei !== size) badCaps.push(`${e.id} ${w.step}: ${w.hypeIn} HYPE; ${n === 1 ? 'SIM_LADDER_FIRST_HYPE' : 'SIM_LADDER_STEP_HYPE'} is ${formatEther(size)}`);
      spent += wei;
      if (n > run.ladderMaxBuys) badCaps.push(`${e.id} ${w.step}: buy ${n}, past SIM_LADDER_MAX_BUYS ${run.ladderMaxBuys}`);
      if (spent > toWei(run.ladderMaxHype)) badCaps.push(`${e.id} ${w.step}: ${formatEther(spent)} HYPE spent, past SIM_LADDER_MAX_HYPE ${run.ladderMaxHype}`);
    }
    if (e.endReason === 'max_buys' || e.endReason === 'budget') {
      const end = records.find((r) => r.kind === 'event' && r.event === 'episode_end' && r.id === e.id);
      const run = settingsAt(end.seq);
      const next = toWei(n === 0 ? run.ladderFirstHype : run.ladderStepHype);
      if (e.endReason === 'max_buys' && n !== run.ladderMaxBuys) badCaps.push(`${e.id}: ended max_buys after ${n} buys; SIM_LADDER_MAX_BUYS is ${run.ladderMaxBuys}`);
      if (e.endReason === 'budget' && !(n < run.ladderMaxBuys && spent + next > toWei(run.ladderMaxHype))) {
        badCaps.push(`${e.id}: ended budget after ${n} buys and ${formatEther(spent)} HYPE; SIM_LADDER_MAX_BUYS is ${run.ladderMaxBuys}, SIM_LADDER_MAX_HYPE ${run.ladderMaxHype}, the next buy ${formatEther(next)}`);
      }
    }
  }
  check('every ladder swap is a buy, ladder_buy_1, 2, ... in order, of SIM_LADDER_FIRST_HYPE then SIM_LADDER_STEP_HYPE, within SIM_LADDER_MAX_BUYS and SIM_LADDER_MAX_HYPE, and an episode that ended max_buys or budget had reached that cap, under the run\'s settings',
    badCaps.length === 0, badCaps.length ? badCaps : `${ladderSwaps.length} ladder buys`);

  // The round trips: one quiet_buy, then no more than one quiet_sell (a missing sell is the round-trip
  // check's); the buy SIM_QUIET_BUY_MIN_HYPE to SIM_QUIET_BUY_MAX_HYPE and its hold SIM_QUIET_HOLD_MIN_SEC to
  // SIM_QUIET_HOLD_MAX_SEC, both ends included; and each buy SIM_QUIET_EVERY_MIN or more after the buy
  // before it in the same activation, in the sum form supportLogic uses.
  const badQuiet = [];
  for (const id of [...new Set(quietSwaps.map((w) => w.id))]) {
    const own = quietSwaps.filter((w) => w.id === id);
    const buys = own.filter((w) => w.step === 'quiet_buy');
    const sells = own.filter((w) => w.step === 'quiet_sell');
    const others = own.filter((w) => w.step !== 'quiet_buy' && w.step !== 'quiet_sell').map((w) => w.step);
    if (buys.length !== 1 || sells.length > 1 || others.length) badQuiet.push(`${id}: ${buys.length} buys, ${sells.length} sells${others.length ? `, and ${others.join(', ')}` : ''}`);
    const [buy] = buys;
    if (!buy) continue;
    if (buy.side !== 'buy') badQuiet.push(`${id}: its quiet_buy is a ${buy.side}`);
    for (const s of sells) {
      if (s.side !== 'sell') badQuiet.push(`${id}: its quiet_sell is a ${s.side}`);
      if (s.seq < buy.seq) badQuiet.push(`${id}: sold (#${s.seq}) before it bought (#${buy.seq})`);
    }
    const run = settingsAt(buy.seq);
    const wei = parseEther(buy.hypeIn);
    if (!buy.fillUnreadable && (wei < toWei(run.quietBuyMinHype) || wei > toWei(run.quietBuyMaxHype))) {
      badQuiet.push(`${id}: bought ${buy.hypeIn} HYPE; SIM_QUIET_BUY_MIN_HYPE-SIM_QUIET_BUY_MAX_HYPE is ${run.quietBuyMinHype}-${run.quietBuyMaxHype}`);
    }
    const hold = buy.trigger ? buy.trigger.holdSec : null;
    if (!(Number.isInteger(hold) && hold >= run.quietHoldMinSec && hold <= run.quietHoldMaxSec)) {
      badQuiet.push(`${id}: a hold of ${hold} s; SIM_QUIET_HOLD_MIN_SEC-SIM_QUIET_HOLD_MAX_SEC is ${run.quietHoldMinSec}-${run.quietHoldMaxSec}`);
    }
  }
  const lastBuyIn = new Map();
  for (const buy of quietSwaps.filter((w) => w.step === 'quiet_buy')) {
    const activationId = buy.trigger ? buy.trigger.activationId : null;
    const prev = lastBuyIn.get(activationId);
    if (prev && buy.time !== null && prev.time !== null) {
      const every = settingsAt(buy.seq).quietEveryMin;
      if (buy.time < prev.time + every * 60) badQuiet.push(`${buy.id}: bought ${buy.time - prev.time} s after ${prev.id} in ${activationId}; SIM_QUIET_EVERY_MIN is ${every}`);
    }
    lastBuyIn.set(activationId, buy);
  }
  check('every quiet round trip is one buy, then no more than one sell; its buy is SIM_QUIET_BUY_MIN_HYPE to SIM_QUIET_BUY_MAX_HYPE, its hold SIM_QUIET_HOLD_MIN_SEC to SIM_QUIET_HOLD_MAX_SEC, and it bought SIM_QUIET_EVERY_MIN or more after the round trip before it in its activation, under the run\'s settings',
    badQuiet.length === 0, badQuiet.length ? badQuiet : `${summary.roundTrips.length} round trips`);

  const expect = summary.expect || null;
  if (expect && expect.labels) {
    const absent = expect.labels.filter((l) => !(summary.counts.byLabel[l] > 0));
    check('the run has swaps of every label the scenario expects', absent.length === 0, absent.length ? `none of ${absent.join(', ')}` : summary.counts.byLabel);
  }
  if (expect && expect.endReasons) {
    const reasons = summary.episodes.map((e) => e.endReason);
    const absent = expect.endReasons.filter((r) => !reasons.includes(r));
    check('the ladder episodes ended with every reason the scenario expects', absent.length === 0, absent.length ? `no episode ended ${absent.join(', ')}; ended: ${JSON.stringify(reasons)}` : reasons);
  }
  if (expect && expect.episodes !== undefined) {
    check('the run opened as many ladder episodes as the scenario expects', summary.episodes.length === expect.episodes, `${summary.episodes.length} opened, ${expect.episodes} expected`);
  }
  if (expect && expect.activateReasons) {
    const reasons = acts.map((a) => a.reason);
    const absent = expect.activateReasons.filter((r) => !reasons.includes(r));
    check('the bot activated for every reason the scenario expects', absent.length === 0, absent.length ? `no activation for ${absent.join(', ')}; activations: ${JSON.stringify(reasons)}` : reasons);
  }
  if (expect && expect.stopSides) {
    const sides = stops.map((e) => (e.stoppedBy ? e.stoppedBy.side : null));
    const absent = expect.stopSides.filter((x) => !sides.includes(x));
    check('an outside swap of every side the scenario expects stopped the bot', absent.length === 0, absent.length ? `no stop by an outside ${absent.join(', ')}; stops: ${JSON.stringify(sides)}` : sides);
  }
  if (expect && expect.stopWhileHolding === true) {
    const held = stops.filter((e) => e.holding && quietSwaps.some((w) => w.id === e.holding && w.step === 'quiet_sell' && w.seq > e.seq)).map((e) => `${e.id} stopped while ${e.holding} held`);
    check('a stop landed while a quiet round trip held its tokens, and that round trip sold after it', held.length > 0, held.length ? held : 'no stop during a hold');
  }
  return results;
}

module.exports = { KEY_FILES, CSV_COLUMNS, swapRecord, approveRecord, failedRecord, eventRecord, settingsRecord, csvOf, summarize, createKeyWriter, readKey, checkKey };
