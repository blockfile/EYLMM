'use strict';
// The support sim's run loop (README.md, "supportSim.js"): the scenario's phases on chain time, the
// bot's decisions (supportLogic.js) at each of its event times, and every swap written to the answer
// key (supportKey.js) as it happens. It reaches a chain only through the `chain` it is handed:
// supportSim.js hands it the local fork (supportChain.js, behind safety.js); the tests hand it an
// in-memory pool. Nothing here opens a connection.
//
// chain: {
//   head() → { block, time }                         the latest block
//   poolAt(block?) → { block, time, price, sqrtPriceX96, liquidity, buyFee, totalFee }   latest if no block
//   warpTo(time) → { warpedSec }                     the clock forward to `time`; returns once a block is there
//   swap({ who, side, amountInRaw, label }) → fill   { tx, block, time, side, address, hypeRaw, tokensRaw,
//                                                      poolQuoteRaw, feeRaw, approveTx: { tx, block, time } | null }
//                                                    a reverted transaction throws; err.sent = { approveTx,
//                                                      failedTx: { what: 'approve'|'swap', tx, block, time } | null,
//                                                      minedSwap?: { tx, block, time | null, fill | null } }
//                                                    every failure after anything was mined names it in err.sent:
//                                                    an approval that went through, a transaction the chain
//                                                    reverted, and a swap that mined and succeeded but whose
//                                                    later reads failed (minedSwap: time and fill null when
//                                                    they could not be read). A time may be null.
//   tokenBalance(address) → bigint
//   antiSnipeEndsAt() → unix time
// }
// wallets: { bot: { name: 'bot', address }, byName(name) → { name, address } }
const { parseEther } = require('ethers');
const L = require('./supportLogic');
const K = require('./supportKey');

const MAX_DECISIONS = 50; // at one chain time
const MAX_EVENTS = 2000; // in one wait
const TARGET_ROUNDS = 4; // swaps a dump or a recovery may take to reach its target

const short = (n) => Number(n).toPrecision(6);

function describe(r) {
  const hype = r.side === 'buy' ? r.hypeIn : r.hypeOut;
  const tokens = r.side === 'buy' ? r.tokensOut : r.tokensIn;
  return `support: #${r.seq} ${r.label}${r.id ? ` ${r.id}` : ''} ${r.step} ${r.wallet} ${r.side} ${short(hype)} HYPE / ${short(tokens)} tokens, price ${r.priceBefore === null ? '-' : short(r.priceBefore)} -> ${r.priceAfter === null ? '-' : short(r.priceAfter)}, block ${r.block} ${r.timeIso}`;
}

function describeEvent(r) {
  const head = `support: #${r.seq} ${r.id} ${r.event}${r.reason ? ` (${r.reason})` : ''} at ${r.timeIso}`;
  if (r.event === 'quiet_activate') return `${head}: ${r.quietForMin.toFixed(2)} min since the last outside swap, ${short(r.outsideVolumeHype)} HYPE of outside swaps in the last ${r.lowVolumeWindowMin} min`;
  if (r.event === 'quiet_stop') return `${head}: stopped by ${r.stoppedBy.wallet} ${r.stoppedBy.side} ${short(r.stoppedBy.hype)} HYPE (${r.stoppedBy.tx})${r.holding ? `, ${r.holding} holding` : ''}`;
  return `${head}: price ${short(r.price)}, high ${short(r.h24)}, ${Number(r.drawdownPct).toFixed(2)}% below it`;
}

// What is on chain goes into the key before any further read: the approval, then the swap. If the read
// of the price after the swap fails, the swap is keyed anyway (priceAfter null, priceAfterError the
// error's message: no RPC URL) and the error goes on, so the run stops. The swap is not pushed to
// run.swaps then: the run ends at once, and a point without a price would mislead the logic.
async function record(run, { label, id = null, step, role, wallet, fill, priceBefore, trigger = null }) {
  if (fill.approveTx) run.writer.append(K.approveRecord({ label, id, role, wallet, address: fill.address, ...fill.approveTx }));
  let after = null;
  let readError = null;
  try {
    after = await run.chain.poolAt(fill.block);
  } catch (err) {
    readError = err;
  }
  const base = K.swapRecord({ label, id, step, role, wallet, fill, priceBefore, priceAfter: after ? after.price : null, outsideMinHype: run.settings.outsideMinHype, bots: run.bots, trigger });
  const rec = run.writer.append(readError ? { ...base, priceAfterError: readError.message } : base);
  if (readError) {
    run.log(describe(rec));
    throw readError;
  }
  run.swaps.push({ block: fill.block, time: fill.time, price: after.price, trader: rec.address, wallet: rec.wallet, side: fill.side, poolQuoteHype: Number(rec.poolQuoteHype), tx: fill.tx });
  run.log(describe(rec));
  return rec;
}

// A swap sent. When the chain reverts it, what it did mine goes into the key before the run stops: the
// approval that went through, the failed transaction, and a swap that mined and succeeded (minedSwap,
// keyed like a swap whose price read failed: priceAfter null, priceAfterError the error's message; its
// fill is zeros with fillUnreadable when even the receipt could not be read). A null time is kept null
// (timeIso null). err.sent is set by supportChain.js and the in-memory pool.
async function sendSwap(run, args, meta) {
  try {
    return await run.chain.swap(args);
  } catch (err) {
    const sent = err.sent || {};
    const address = args.who.address;
    const noIso = (rec, time) => (time === null || time === undefined ? { ...rec, timeIso: null } : rec);
    if (sent.approveTx) run.writer.append(noIso(K.approveRecord({ label: meta.label, id: meta.id, role: meta.role, wallet: meta.wallet, address, ...sent.approveTx }), sent.approveTx.time));
    if (sent.failedTx) {
      const rec = run.writer.append(noIso(K.failedRecord({ ...meta, address, ...sent.failedTx, error: err.message }), sent.failedTx.time));
      run.log(`support: #${rec.seq} FAILED ${rec.wallet} ${rec.what} ${rec.tx}, block ${rec.block}: ${rec.error}`);
    }
    if (sent.minedSwap) {
      const m = sent.minedSwap;
      const fill = m.fill || { tx: m.tx, block: m.block, time: m.time, side: args.side, address, hypeRaw: 0n, tokensRaw: 0n, poolQuoteRaw: 0n, feeRaw: null };
      const base = K.swapRecord({ label: meta.label, id: meta.id, step: meta.step, role: meta.role, wallet: meta.wallet, fill: { ...fill, tx: m.tx, block: m.block, time: m.time, address },
        priceBefore: meta.priceBefore === undefined ? null : meta.priceBefore, priceAfter: null, outsideMinHype: run.settings.outsideMinHype, bots: run.bots, trigger: meta.trigger || null });
      const rec = run.writer.append({ ...noIso(base, m.time), priceAfterError: err.message, ...(m.fill ? {} : { fillUnreadable: true }) });
      run.log(describe(rec));
    }
    throw err;
  }
}

async function botAct(run, a, before) {
  if (a.side === 'buy' && before.buyFee > before.totalFee) throw new Error(`the anti-snipe fee is on (${before.buyFee} pips): the bot never buys inside the window`);
  const fill = await sendSwap(run, { who: run.wallets.bot, side: a.side, amountInRaw: a.side === 'buy' ? a.hypeWei : a.tokensRaw, label: `bot ${a.id} ${a.step}` },
    { label: a.label, id: a.id, step: a.step, role: 'bot', wallet: 'bot', priceBefore: before.price, trigger: a.trigger });
  await record(run, { label: a.label, id: a.id, step: a.step, role: 'bot', wallet: 'bot', fill, priceBefore: before.price, trigger: a.trigger });
  run.state = L.recordFill(run.state, a, fill);
}

// The bot decides at the head, acts, and decides again until it has nothing to do there. → the chain
// time of its last decision (on the fork the clock moves on by itself, so a later read may be later).
async function evaluate(run) {
  for (let i = 0; i < MAX_DECISIONS; i += 1) {
    const p = await run.chain.poolAt();
    const r = L.decide(run.state, { now: p.time, block: p.block, price: p.price, swaps: run.swaps, settings: run.settings });
    run.state = r.state;
    for (const e of r.events) run.log(describeEvent(run.writer.append(K.eventRecord(e))));
    if (!r.action) return p.time;
    await botAct(run, r.action, p);
  }
  throw new Error(`the bot made ${MAX_DECISIONS} decisions at one chain time without settling`);
}

async function warp(run, time) {
  const { warpedSec } = await run.chain.warpTo(time);
  run.warpedSec += warpedSec;
}

// The bot's next event time after it decided at `decidedAt`: never due by then. It may be due by the
// time the caller warps (the fork's clock moves on), and a warp to a past time changes nothing.
function nextEvent(run, decidedAt) {
  const next = L.nextEventAt(run.state, { swaps: run.swaps, settings: run.settings });
  if (next !== null && next <= decidedAt) throw new Error(`the bot's next event (${next}) was due at ${decidedAt}, yet it did nothing`);
  return next;
}

// Chain time forward to `target`; the bot acts at each of its event times on the way. A scenario step
// at the same second as a bot event goes first.
async function advanceTo(run, target) {
  for (let i = 0; i < MAX_EVENTS; i += 1) {
    const next = nextEvent(run, await evaluate(run));
    if (next === null || next >= target) return warp(run, target);
    await warp(run, next);
  }
  throw new Error(`more than ${MAX_EVENTS} bot events before ${target}`);
}

// Bot events until done(); `what` names the wait in an error.
async function advanceUntil(run, done, what) {
  for (let i = 0; i < MAX_EVENTS; i += 1) {
    const decidedAt = await evaluate(run);
    if (done()) return;
    const next = nextEvent(run, decidedAt);
    if (next === null) throw new Error(`waiting for ${what}, but the bot has nothing more to do`);
    await warp(run, next);
  }
  throw new Error(`waiting for ${what}: more than ${MAX_EVENTS} bot events`);
}

async function organicSwap(run, who, side, amountInRaw, role, trigger) {
  const before = await run.chain.poolAt();
  const fill = await sendSwap(run, { who, side, amountInRaw, label: `${who.name} ${role} ${side}` },
    { label: L.LABELS.organic, id: null, step: role, role, wallet: who.name, priceBefore: before.price, trigger });
  return record(run, { label: L.LABELS.organic, step: role, role, wallet: who.name, fill, priceBefore: before.price, trigger });
}

// A dump starts in a later chain minute than the last swap, so the high it falls from has closed: the
// rolling high is made of 1-minute closes, and a pump and a dump in one minute leave none.
async function newMinute(run) {
  for (let i = 0; i < 10; i += 1) {
    const last = run.swaps[run.swaps.length - 1];
    const next = (Math.floor(last.time / 60) + 1) * 60;
    if ((await run.chain.head()).time + 1 >= next) return;
    await advanceTo(run, next);
  }
  throw new Error('could not reach a chain minute after the last swap');
}

// A dump or a recovery to `toDrawdownPct` below the rolling high: sells (the wallets in turn, as their
// tokens allow) until the price is at least that far below it, or buys until it is at most that far.
// Sized from the pool's liquidity (supportLogic tokensToSell / hypeToBuy), aimed 0.1% past the target;
// a range edge crossed is caught by reading the pool again, at most TARGET_ROUNDS times.
async function toDrawdown(run, t, who, phase) {
  if (t.side === 'sell') await newMinute(run);
  const start = await run.chain.poolAt();
  const hi = L.rollingHigh(run.swaps, start.time, run.settings.dumpWindowH * 3600);
  const target = hi.high * (1 - Number(t.toDrawdownPct) / 100);
  const trigger = { phase, h24: hi.high, h24MinuteTime: hi.minuteTime, targetDrawdownPct: Number(t.toDrawdownPct), targetPrice: target };
  for (let round = 0; ; round += 1) {
    const p = await run.chain.poolAt();
    if (t.side === 'sell' ? p.price <= target : p.price >= target) return;
    if (round === TARGET_ROUNDS) throw new Error(`${phase}: the ${t.role} did not reach ${t.toDrawdownPct}% below the high in ${TARGET_ROUNDS} rounds (price ${p.price}, target ${target})`);
    if (t.side === 'buy') {
      const hype = L.hypeToBuy({ sqrtPriceX96: p.sqrtPriceX96, liquidity: p.liquidity, mid: p.price, targetMid: target * 1.001, feePips: p.buyFee });
      await organicSwap(run, who[0], 'buy', hype, t.role, trigger);
      continue;
    }
    let need = L.tokensToSell({ sqrtPriceX96: p.sqrtPriceX96, liquidity: p.liquidity, mid: p.price, targetMid: target * 0.999 });
    let sold = 0n;
    for (const w of who) {
      if (need === 0n) break;
      const balance = await run.chain.tokenBalance(w.address);
      if (balance === 0n) continue;
      const amount = balance < need ? balance : need;
      await organicSwap(run, w, 'sell', amount, t.role, trigger);
      need -= amount;
      sold += amount;
    }
    if (sold === 0n) throw new Error(`${phase}: no tokens left in ${who.map((w) => w.name).join(', ')} to take the price ${t.toDrawdownPct}% below the high`);
  }
}

async function organicTrade(run, t, phase) {
  const who = (Array.isArray(t.wallet) ? t.wallet : [t.wallet]).map((name) => run.wallets.byName(name));
  if (t.toDrawdownPct !== undefined) return toDrawdown(run, t, who, phase);
  let amount;
  if (t.side === 'buy') {
    amount = parseEther(String(t.hype));
  } else {
    const balance = await run.chain.tokenBalance(who[0].address);
    amount = Number(t.pct) >= 100 ? balance : (balance * BigInt(Math.round(Number(t.pct) * 100))) / 10000n;
    if (amount === 0n) throw new Error(`${phase}: ${who[0].name} has no tokens to sell`);
  }
  return organicSwap(run, who[0], t.side, amount, t.role, { phase });
}

async function runPhase(run, p) {
  run.log(`support: --- ${p.name}${p.note ? `: ${p.note}` : ''}`);
  if (p.waitFor === 'window-end') {
    await advanceTo(run, (await run.chain.antiSnipeEndsAt()) + 1);
    return evaluate(run);
  }
  if (p.waitFor === 'ladder-buys') {
    if (!run.state.episode) throw new Error(`${p.name}: no ladder episode is open`);
    const { id } = run.state.episode;
    return advanceUntil(run, () => {
      if (!run.state.episode || run.state.episode.id !== id) throw new Error(`${p.name}: ladder episode ${id} ended before ${p.count} buys`);
      return run.state.episode.buys >= p.count;
    }, `${p.count} ladder buys`);
  }
  if (p.waitFor === 'episode-end') {
    if (!run.state.episode) throw new Error(`${p.name}: no ladder episode is open`);
    return advanceUntil(run, () => !run.state.episode, 'the ladder episode\'s end');
  }
  if (p.waitFor === 'round-trip-holding') {
    // This returns as soon as any round trip is holding, however long ago it bought. The next step lands
    // during that hold only if the hold has time left: a hold is at least SIM_QUIET_HOLD_MIN_SEC (60),
    // and a dump waits at most for the next chain minute (newMinute), which goes first at an equal
    // second. The scenario author must meet that; the default scenario's expect.stopWhileHolding proves it.
    return advanceUntil(run, () => run.state.roundTrip !== null, 'a quiet round trip holding its tokens');
  }
  if (p.quietMin !== undefined) {
    await advanceTo(run, (await run.chain.head()).time + Math.round(Number(p.quietMin) * 60));
    return evaluate(run);
  }
  if (p.set !== undefined) {
    if (run.state.episode) throw new Error(`${p.name}: settings change only between ladder episodes (${run.state.episode.id} is open)`);
    run.base = { ...run.base, ...p.set };
    run.settings = L.readSettings(run.base);
    const head = await run.chain.head();
    run.changes.push({ time: head.time, block: head.block, changes: p.set });
    run.writer.append(K.settingsRecord({ time: head.time, block: head.block, changes: p.set }));
    return undefined;
  }
  for (const t of p.trades) {
    const gap = Number(p.gapSec || 0);
    if (gap > 0) await advanceTo(run, (await run.chain.head()).time + gap);
    await organicTrade(run, t, p.name);
    await evaluate(run);
  }
  return undefined;
}

// The run's end: an open episode ends ('run_end') and an open round trip sells at its time.
async function finish(run) {
  const p = await run.chain.poolAt();
  const r = L.closeRun(run.state, { now: p.time, block: p.block, price: p.price, swaps: run.swaps, settings: run.settings });
  run.state = r.state;
  for (const e of r.events) run.log(describeEvent(run.writer.append(K.eventRecord(e))));
  if (run.state.roundTrip) await advanceUntil(run, () => !run.state.roundTrip, 'the last round trip\'s sell');
}

// Runs `scenario` on `chain`. launchFill: the launch's first buy (the owner's), recorded first; null when
// the launch made none. Settings:
// the defaults, then the environment's SIM_* values, then the scenario's `settings`, then each `set`.
// Never throws for a failed step: → { error (null when complete), settings (at the start),
// settingsChanges, warpedSec, swaps, state, startAt (when the bot may first act) }, so the caller still
// writes the summary.
async function runSupport({ chain, wallets, scenario, env = {}, writer, launchFill, log = () => {} }) {
  const base = { ...L.simEnvOf(env), ...(scenario.settings || {}) };
  const run = {
    chain, wallets, writer, log, base, settings: L.readSettings(base), bots: [String(wallets.bot.address).toLowerCase()],
    swaps: [], warpedSec: 0, changes: [], state: null,
  };
  const startSettings = run.settings;
  let error = null;
  try {
    if (launchFill) await record(run, { label: L.LABELS.organic, step: 'launch', role: 'launch', wallet: 'owner', fill: launchFill, priceBefore: null, trigger: null });
    const head = await chain.head();
    run.state = L.newState({ startAt: Math.max(head.time, await chain.antiSnipeEndsAt()), bots: run.bots });
    for (const p of scenario.phases) await runPhase(run, p);
    await finish(run);
  } catch (err) {
    error = err;
    log(`support: STOPPED: ${err.message}`);
  }
  return { error, settings: startSettings, settingsChanges: run.changes, warpedSec: run.warpedSec, swaps: run.swaps, state: run.state, startAt: run.state ? run.state.startAt : null };
}

module.exports = { runSupport, TARGET_ROUNDS };
