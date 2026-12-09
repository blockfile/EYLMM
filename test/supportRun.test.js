'use strict';
// The support sim's run loop on an in-memory pool (testnet-patterns plan, Task 10): the default and
// the window scenarios end to end with no fork and no socket; files only in a temporary directory.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { runSupport } = require('../scripts/fork-sim/supportRun');
const { loadSupportScenario, WINDOW_SUPPORT_SCENARIO } = require('../scripts/fork-sim/supportScenario');
const K = require('../scripts/fork-sim/supportKey');
const { fakeSupportChain } = require('./helpers/fakeSupportChain');

const addr = (n) => `0x${n.toString(16).padStart(40, '0')}`;
function walletsOf() {
  const list = [
    { name: 'owner', address: addr(0xc0) }, { name: 'fee', address: addr(0xc1) }, { name: 'bot', address: addr(0xb0) },
    ...Array.from({ length: 6 }, (_, i) => ({ name: `trader${i + 1}`, address: addr(0xa1 + i) })),
  ];
  const by = new Map(list.map((w) => [w.name, w]));
  return { list, bot: by.get('bot'), byName: (n) => { if (!by.has(n)) throw new Error(`no wallet ${n}`); return by.get(n); } };
}
// accounts.js BALANCES.
const START_HYPE = { owner: 25, fee: 2, bot: 20, trader: 100 };

async function runOn(scenario, { env = {}, tickSec = 0, firstBuy = true, revertSell = 0, failPriceAfterSell = false, minedSwapThenFail = false } = {}) {
  const wallets = walletsOf();
  const fake = fakeSupportChain({ tickSec, revertSell, hype: Object.fromEntries(wallets.list.map((w) => [w.address, START_HYPE[w.name.startsWith('trader') ? 'trader' : w.name]])) });
  const launchFill = firstBuy ? fake.launch(wallets.byName('owner')) : null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-run-'));
  try {
    const writer = K.createKeyWriter({ dir });
    let chain = fake.chain;
    if (failPriceAfterSell) {
      // The read of the price at a swap's block fails once, right after a sell is mined.
      let failBlock = null;
      chain = { ...fake.chain,
        async swap(args) { const f = await fake.chain.swap(args); if (args.side === 'sell' && failBlock === null) failBlock = f.block; return f; },
        async poolAt(at) { if (at !== undefined && at === failBlock) { failBlock = -1; throw new Error('upstream read failed'); } return fake.chain.poolAt(at); } };
    }
    if (minedSwapThenFail) {
      // The chain mined the swap and it succeeded, then a later read failed: err.sent.minedSwap names it.
      let done = false;
      chain = { ...chain, async swap(args) {
        const f = await fake.chain.swap(args);
        if (args.side !== 'sell' || done) return f;
        done = true;
        const err = new Error('block time read failed');
        err.sent = { approveTx: f.approveTx, failedTx: null, minedSwap: { tx: f.tx, block: f.block, time: null, fill: f } };
        throw err;
      } };
    }
    const out = await runSupport({ chain, wallets, scenario, env, writer, launchFill });
    const head = await fake.chain.head();
    const summary = writer.finish({
      scenario: scenario.name, expect: scenario.expect || null, complete: !out.error, error: out.error ? out.error.message : null, bots: [wallets.bot.address],
      fromBlock: launchFill ? launchFill.block : 101, toBlock: head.block, settings: out.settings, settingsChanges: out.settingsChanges, warpedSec: out.warpedSec, startAt: out.startAt,
    });
    return { out, summary, records: writer.records, fake, wallets };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the default scenario on an in-memory pool: the bot activates on a quiet pool and on low volume, an outside sell and an outside buy stop it, once during a hold; E1 \'followed\', E2 \'max_buys\', E3 \'budget\'; noise; the key checks out', async () => {
  const { out, summary, records, fake, wallets } = await runOn(loadSupportScenario());
  assert.equal(out.error, null);
  assert.deepEqual(summary.episodes.map((e) => [e.id, e.endReason, e.buys, e.spentHype]), [['E1', 'followed', 3, '0.3'], ['E2', 'max_buys', 10, '1.0'], ['E3', 'budget', 5, '0.5']]);
  for (const e of summary.episodes) assert.ok(e.drawdownPctAtOpen >= 35 && e.drawdownPctAtOpen <= 50.5, `${e.id} opened ${e.drawdownPctAtOpen}% below the high`);
  // Behaviour 1's switch. Before the first dump: A1 on a quiet pool, stopped by an outside sell (the
  // dust buy before it stopped nothing); A2 on a quiet pool, stopped by an outside buy while RT2 held;
  // A3 on low volume, stopped by the dump while RT3 held. Then the bot activates on a quiet pool during
  // each episode, starts no round trip until it ends, and the follower, the second recovery and the
  // tail stop it.
  const phaseOf = (tx) => records.find((r) => r.kind === 'swap' && r.tx === tx).trigger.phase;
  assert.deepEqual(summary.activations.map((a) => [a.id, a.reason, a.roundTrips, phaseOf(a.stoppedBy.tx), a.stoppedBy.side, a.holdingAtStop]), [
    ['A1', 'quiet', ['RT1'], 'stop-on-sell', 'sell', null],
    ['A2', 'quiet', ['RT2'], 'stop-on-buy', 'buy', 'RT2'],
    ['A3', 'low_volume', ['RT3'], 'dump-1', 'sell', 'RT3'],
    ['A4', 'quiet', [], 'follower', 'buy', 'RT3'],
    ['A5', 'quiet', ['RT4'], 'recovery-2', 'buy', 'RT4'],
    ['A6', 'quiet', ['RT5', 'RT6'], 'tail', 'buy', null],
  ]);
  assert.deepEqual([summary.counts.activateReasons, summary.counts.stopSides], [{ quiet: 5, low_volume: 1 }, { sell: 2, buy: 4 }]);
  // On chain time, to the second: A1 SIM_QUIET_MIN after the pump's last buy, A2 SIM_QUIET_MIN after
  // the sell that stopped A1, and A3 the moment that last pump buy left the 30-minute window, 5 to 10
  // minutes after the buy that stopped A2, with less than 0.5 HYPE of outside swaps in the window.
  const [a1, a2, a3] = summary.activations;
  const lastPump = records.filter((r) => r.kind === 'swap' && r.step === 'pump').pop();
  assert.deepEqual([a1.activatedAt - lastPump.time, a2.activatedAt - a1.stoppedBy.time, a3.activatedAt - lastPump.time], [600, 600, 1800]);
  assert.ok(a3.quietForMin >= 5 && a3.quietForMin < 10 && a3.outsideVolumeHype < 0.5, `A3: ${a3.quietForMin} min, ${a3.outsideVolumeHype} HYPE`);
  // Round trips: RT2 and RT4 sold after their stop, RT3 held through E1 too (its sell waited for E1's
  // end); every one sold.
  assert.deepEqual(summary.roundTrips.map((rt) => [rt.id, rt.activationId, rt.afterStop, rt.deferredBy]), [
    ['RT1', 'A1', false, null], ['RT2', 'A2', true, null], ['RT3', 'A3', true, 'E1'], ['RT4', 'A5', true, null], ['RT5', 'A6', false, null], ['RT6', 'A6', false, null],
  ]);
  assert.ok(summary.roundTrips.every((rt) => rt.sellTx !== null), 'every round trip sold');
  // The noise: 14 organic trades, both sides, some outside buys and some not (dust, sells).
  const noise = records.filter((r) => r.kind === 'swap' && r.step === 'noise');
  assert.equal(noise.length, 14);
  assert.deepEqual([noise.filter((r) => r.outsideBuy).length, noise.filter((r) => r.side === 'sell').length], [7, 5]);
  // The rolling high counts the bot's own swaps: every episode's high is the close of RT1's quiet buy,
  // a little above the pump's top.
  const highs = summary.episodes.map((e) => records.find((r) => r.kind === 'swap' && r.tx === e.h24Tx));
  assert.deepEqual(highs.map((r) => [r.label, r.id, r.step]), Array(3).fill(['quiet_round_trip', 'RT1', 'quiet_buy']));
  // The default scenario's expect adds five coverage checks to the fifteen; all pass.
  const checks = K.checkKey({ records, summary, chainSwaps: fake.swaps });
  assert.equal(checks.length, 20);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
  // The settings change is in the key, and the bot never traded inside the anti-snipe window.
  assert.deepEqual(out.settingsChanges.map((c) => c.changes), [{ SIM_LADDER_MAX_HYPE: '0.5' }]);
  const windowEnd = await fake.chain.antiSnipeEndsAt();
  assert.ok(records.filter((r) => r.kind === 'swap' && r.role === 'bot').every((r) => r.time >= windowEnd));
  // The bot spent the ladders' 1.8 HYPE and the round trips' costs (fees both ways) out of its 20.
  const left = Number(fake.hypeOf(wallets.bot.address)) / 1e18;
  assert.ok(left > 18.1 && left < 18.2, `the bot has ${left} HYPE left`);
  // Task 5's ruling: a round trip holding when a dump opens an episode that ends (max_buys) before any
  // idle-ladder decision after the sell is due still has its sell keyed with deferredBy = that episode.
  const variant = { name: 'held-through-episode', settings: { SIM_LADDER_MAX_BUYS: '2' }, phases: [
    { name: 'window-end', waitFor: 'window-end' },
    { name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 16, role: 'pump' }] },
    { name: 'quiet', quietMin: 11 },
    { name: 'holding', waitFor: 'round-trip-holding' },
    { name: 'dump', trades: [{ wallet: 'trader1', side: 'sell', toDrawdownPct: 40, role: 'dump' }] },
    { name: 'end', waitFor: 'episode-end' },
  ] };
  const v = await runOn(variant);
  assert.equal(v.out.error, null);
  assert.deepEqual(v.summary.episodes.map((e) => [e.id, e.endReason, e.buys]), [['E1', 'max_buys', 2]]);
  const held = v.summary.roundTrips[0];
  assert.deepEqual([held.id, held.deferredBy], ['RT1', 'E1']);
  // The path this pins: the sell was not yet due when E1's first ladder buy was made, so the mark comes
  // from the ladder action (markDeferred), not from an idle-ladder decision after the sell was due.
  const rt1Buy = v.records.find((r) => r.kind === 'swap' && r.id === 'RT1' && r.side === 'buy');
  const ladder1 = v.records.find((r) => r.kind === 'swap' && r.id === 'E1' && r.step === 'ladder_buy_1');
  const rt1Trigger = v.records.find((r) => r.kind === 'swap' && r.id === 'RT1' && r.side === 'sell').trigger;
  assert.ok(rt1Buy.time + rt1Trigger.holdSec > ladder1.time, "RT1 due at " + (rt1Buy.time + rt1Trigger.holdSec) + ", E1 first buy at " + ladder1.time);
  assert.equal(v.records.find((r) => r.kind === 'swap' && r.id === 'RT1' && r.side === 'sell').trigger.deferredBy, 'E1');
  assert.deepEqual(K.checkKey({ records: v.records, summary: v.summary, chainSwaps: v.fake.swaps }).filter((c) => !c.ok), []);
});

// The default run's key, changed against the owner's rules with the chain kept consistent, fails the
// check that rule belongs to, and only that one.
test('checkKey catches the default run\'s key changed against the owner\'s rules: a ladder sell, a bot swap keyed organic, the ladder\'s caps, the round trips\' spacing, sizes and holds', async () => {
  const { records, summary, fake } = await runOn(loadSupportScenario());
  const failedOf = (recs, chain = fake.swaps, settings = summary.settings) => K.checkKey({ records: recs, summary: K.summarize({ records: recs, run: { ...summary, settings } }), chainSwaps: chain })
    .filter((c) => !c.ok).map((c) => c.name);
  const names = K.checkKey({ records, summary, chainSwaps: fake.swaps }).map((c) => c.name);
  const named = (start) => { const n = names.find((x) => x.startsWith(start)); assert.ok(n, start); return n; };
  const LABEL = named('every swap, approval and failed transaction is labelled for the wallet that sent it');
  const CAPS = named('every ladder swap is a buy');
  const QUIET = named('every quiet round trip is one buy');
  assert.deepEqual(failedOf(records), []);
  const swapOf = (id, step) => records.find((r) => r.kind === 'swap' && r.id === id && r.step === step);
  // A ladder buy turned into a sell, on the key and on the chain: no sells in the ladder.
  const b = swapOf('E2', 'ladder_buy_4');
  const sold = records.map((r) => (r === b ? { ...r, side: 'sell', hypeIn: '0.0', hypeOut: b.hypeIn, tokensIn: b.tokensOut, tokensOut: '0.0' } : r));
  assert.deepEqual(failedOf(sold, fake.swaps.map((c) => (c.tx === b.tx ? { ...c, side: 'sell' } : c))), [CAPS]);
  // The bot wallet's ladder buy keyed organic noise (E1's last, so the ladder's order still holds).
  const l = swapOf('E1', 'ladder_buy_3');
  assert.deepEqual(failedOf(records.map((r) => (r === l ? { ...r, label: 'organic', id: null, step: 'noise', role: 'noise' } : r))), [LABEL]);
  // SIM_LADDER_MAX_HYPE 0.5 from the start (E2 spent 1.0 HYPE), SIM_LADDER_MAX_BUYS 9 (E2 made 10 buys).
  assert.deepEqual(failedOf(records, undefined, { ...summary.settings, ladderMaxHype: 0.5 }), [CAPS]);
  assert.deepEqual(failedOf(records, undefined, { ...summary.settings, ladderMaxBuys: 9 }), [CAPS]);
  // SIM_QUIET_EVERY_MIN 10 (A6's round trips are 5 minutes apart), SIM_QUIET_BUY_MAX_HYPE 0.06 and
  // SIM_QUIET_HOLD_MAX_SEC 60 (the round trips are bigger, and held longer).
  for (const s of [{ quietEveryMin: 10 }, { quietBuyMaxHype: 0.06 }, { quietHoldMaxSec: 60 }]) {
    assert.deepEqual(failedOf(records, undefined, { ...summary.settings, ...s }), [QUIET], JSON.stringify(s));
  }
});

test('a run repeats exactly on the in-memory pool: the same scenario gives the same key', async () => {
  const pick = (r) => [r.kind, r.label, r.id, r.step, r.hypeIn, r.hypeOut, r.tokensIn, r.tokensOut, r.time, r.reason];
  const a = await runOn(loadSupportScenario());
  const b = await runOn(loadSupportScenario());
  assert.deepEqual(a.records.map(pick), b.records.map(pick));
});

test('a step that cannot run stops the run, and what happened before it stays in the key', async () => {
  const s = (phases) => ({ name: 't', phases: [{ name: 'window-end', waitFor: 'window-end' }, ...phases] });
  const pump = { name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 16, role: 'pump' }] };
  let r = await runOn(s([pump, { name: 'ladder', waitFor: 'ladder-buys', count: 2 }]));
  assert.match(r.out.error.message, /^ladder: no ladder episode is open$/);
  assert.equal(r.summary.complete, false);
  assert.deepEqual(r.records.filter((x) => x.kind === 'swap').map((x) => x.step), ['launch', 'pump']);
  r = await runOn(s([pump, { name: 'dump', trades: [{ wallet: 'trader1', side: 'sell', toDrawdownPct: 40, role: 'dump' }] }, { name: 'set', set: { SIM_LADDER_STEP_HYPE: '0.2' } }]));
  assert.match(r.out.error.message, /^set: settings change only between ladder episodes \(E1 is open\)$/);
  // A 1 HYPE pump sold back whole is not a 40% fall from the high: trader1 runs out of tokens.
  r = await runOn(s([{ name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 1, role: 'pump' }] }, { name: 'dump', trades: [{ wallet: 'trader1', side: 'sell', toDrawdownPct: 40, role: 'dump' }] }]));
  assert.match(r.out.error.message, /^dump: no tokens left in trader1 to take the price 40% below the high$/);
  assert.deepEqual(r.records.filter((x) => x.kind === 'swap').map((x) => [x.step, x.side]), [['launch', 'buy'], ['pump', 'buy'], ['dump', 'sell']]);
});

// On the fork the block producer goes on mining while the sim reads and sends: a bot event may fall
// due between the bot's decision and the next read of the head. That is no error, and a warp to a
// time already passed changes nothing.
test('on a clock that moves by itself the episodes end the same way, and the key checks out', async () => {
  const { out, summary, records, fake } = await runOn(loadSupportScenario(), { tickSec: 7 });
  assert.equal(out.error, null);
  assert.deepEqual(summary.episodes.map((e) => [e.id, e.endReason, e.buys]), [['E1', 'followed', 3], ['E2', 'max_buys', 10], ['E3', 'budget', 5]]);
  assert.deepEqual(summary.roundTrips.filter((rt) => rt.deferredBy !== null).map((rt) => rt.id), ['RT3']);
  assert.deepEqual(summary.activations.map((a) => [a.id, a.reason, a.stoppedBy.side, a.holdingAtStop]), [
    ['A1', 'quiet', 'sell', null], ['A2', 'quiet', 'buy', 'RT2'], ['A3', 'low_volume', 'sell', 'RT3'], ['A4', 'quiet', 'buy', 'RT3'], ['A5', 'quiet', 'buy', 'RT4'], ['A6', 'quiet', 'buy', null],
  ]);
  assert.deepEqual(K.checkKey({ records, summary, chainSwaps: fake.swaps }).filter((c) => !c.ok), []);
});

test('a launch with no first buy: the key starts with the scenario\'s first trade', async () => {
  const s = { name: 't', phases: [{ name: 'window-end', waitFor: 'window-end' }, { name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 2, role: 'pump' }] }, { name: 'quiet', quietMin: 11 }] };
  const { out, records } = await runOn(s, { firstBuy: false });
  assert.equal(out.error, null);
  assert.deepEqual(records.filter((r) => r.kind === 'swap').map((r) => r.step), ['pump', 'quiet_buy', 'quiet_sell']);
});

test('the window scenario: a fall from a high that left the 24 h window opens nothing; a fall from the 24 h high opens E1; the bot never activates', async () => {
  const { out, summary, records, fake } = await runOn(loadSupportScenario(WINDOW_SUPPORT_SCENARIO));
  assert.equal(out.error, null);
  assert.deepEqual(summary.episodes.map((e) => [e.id, e.endReason, e.buys, e.spentHype]), [['E1', 'followed', 2, '0.2']]);
  assert.deepEqual([summary.activations.length, summary.roundTrips.length], [0, 0]);
  const top = Math.max(...records.filter((r) => r.step === 'pump').map((r) => r.priceAfter));
  const of = (phase) => records.filter((r) => r.kind === 'swap' && r.trigger && r.trigger.phase === phase);
  // old-high-dump took the price 40% below the pump's top, yet opened nothing: that top had left the window.
  const old = of('old-high-dump');
  const oldLow = old[old.length - 1].priceAfter / top;
  assert.ok(oldLow > 0.59 && oldLow < 0.6, `old-high-dump ended at ${oldLow} of the pump's top`);
  const open = records.find((r) => r.event === 'episode_open');
  assert.ok(open.seq > of('in-window-dump')[0].seq, 'E1 opened in the in-window dump');
  // E1's high is the dip's close, carried for 25 hours: about 0.8 of the pump's top.
  assert.ok(open.h24 / top > 0.79 && open.h24 / top < 0.8, `E1's high is ${open.h24 / top} of the pump's top`);
  assert.equal(records.find((r) => r.tx === open.h24Tx).trigger.phase, 'dip');
  const checks = K.checkKey({ records, summary, chainSwaps: fake.swaps });
  assert.equal(checks.length, 18);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
});

test('a swap the chain reverts stops the run, and goes into the key with the approval mined before it', async () => {
  const s = { name: 't', phases: [{ name: 'window-end', waitFor: 'window-end' }, { name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 2, role: 'pump' }] }, { name: 'sell', trades: [{ wallet: 'trader1', side: 'sell', pct: 50, role: 'noise' }] }] };
  const { out, summary, records } = await runOn(s, { revertSell: 1 });
  assert.match(out.error.message, /^trader1 noise sell \(0x[0-9a-f]{64}\) failed: reverted$/);
  assert.equal(summary.complete, false);
  const [approve, failed] = records.slice(-2);
  assert.deepEqual([approve.kind, approve.wallet, failed.kind, failed.what, failed.wallet, failed.step], ['approve', 'trader1', 'failed', 'swap', 'trader1', 'noise']);
  assert.ok(failed.block > approve.block && failed.error === out.error.message);
  assert.deepEqual([summary.counts.swaps, summary.counts.failed], [2, 1]);
  // The price read after a mined swap fails: the swap is keyed anyway (priceAfter null, the error), the
  // approval before it too, the run stops, and the key says so without a swap missing from it.
  const f = await runOn(s, { failPriceAfterSell: true });
  assert.equal(f.out.error.message, 'upstream read failed');
  const lastSwap = f.records.filter((x) => x.kind === 'swap').pop();
  assert.deepEqual([lastSwap.step, lastSwap.side, lastSwap.priceAfter, lastSwap.priceAfterError], ['noise', 'sell', null, 'upstream read failed']);
  const lastApprove = f.records.filter((x) => x.kind === 'approve').pop();
  assert.ok(lastApprove && lastApprove.block < lastSwap.block);
  const fc = K.checkKey({ records: f.records, summary: f.summary, chainSwaps: f.fake.swaps }).filter((c) => !c.ok);
  assert.deepEqual(fc.map((c) => c.name), ['the run completed']);
  // A swap that mined and succeeded, whose later read failed (err.sent.minedSwap, time null): keyed once, with its approval; the key
  // reports the run as not completed and no swap as missing.
  const m = await runOn(s, { minedSwapThenFail: true });
  assert.equal(m.out.error.message, 'block time read failed');
  const mined = m.records.filter((x) => x.kind === 'swap' && x.step === 'noise' && x.side === 'sell');
  assert.equal(mined.length, 1);
  assert.deepEqual([mined[0].priceAfter, mined[0].priceAfterError, mined[0].time === m.fake.swaps.at(-1).time, mined[0].tx === m.fake.swaps.at(-1).tx], [null, 'block time read failed', false, true]);
  assert.equal(mined[0].time, null);
  assert.equal(mined[0].timeIso, null);
  assert.ok(m.records.filter((x) => x.kind === 'approve').length >= 1);
  const mc = K.checkKey({ records: m.records, summary: m.summary, chainSwaps: m.fake.swaps }).filter((c) => !c.ok);
  // The unread time differs from the chain's (the key says null), and nothing else is wrong: the swap is neither missing nor doubled.
  assert.deepEqual(mc.map((c) => c.name), ['the run completed', 'trader (tx.from), side, block, time and pool-side HYPE match the chain']);
});
