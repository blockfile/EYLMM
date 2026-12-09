'use strict';
// The support sim's answer key (testnet-patterns plan, Tasks 8 and 9): its records, CSV, summary and
// writer, and its check against the chain's swaps. Writes only to a temporary directory.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseEther } = require('ethers');
const K = require('../scripts/fork-sim/supportKey');

const BOT = '0x00000000000000000000000000000000000000b0';
const TRADER = '0x00000000000000000000000000000000000000A1';
const OWNER = '0x00000000000000000000000000000000000000c0';
const MIN = 0.015;
const txOf = (n) => `0x${n.toString(16).padStart(64, '0')}`;
// A fill in block n at time 1000 + n.
const fillAt = (n, side, address, { hype = '1', tokens = '1000', pool = hype } = {}) => ({
  tx: txOf(n), block: n, time: 1000 + n, side, address, hypeRaw: parseEther(hype), tokensRaw: parseEther(tokens), poolQuoteRaw: parseEther(pool), feeRaw: parseEther('0.003'),
});
const organic = (n, side, address, role, amounts) => K.swapRecord({ label: 'organic', step: role, role, wallet: 'trader1', fill: fillAt(n, side, address, amounts), priceBefore: 1, priceAfter: 1, outsideMinHype: MIN, bots: [BOT], trigger: { phase: role } });
const bot = (n, side, label, id, step, amounts, trigger) => K.swapRecord({ label, id, step, role: 'bot', wallet: 'bot', fill: fillAt(n, side, BOT, amounts), priceBefore: 1, priceAfter: 1, outsideMinHype: MIN, bots: [BOT], trigger });
const ev = (n, e) => K.eventRecord({ now: 1000 + n, block: n, price: 1.8, h24: 3, h24MinuteTime: 1020, triggerLevel: 1.95, drawdownPct: 40, label: 'dump_support_ladder', ...e });
// The bot's switch (Task 4's events), under small settings: quiet after 6 s, low volume under 0.5 HYPE
// in the last minute and 3 s after the last outside swap.
const QS = { quietMinSetting: 0.1, lowVolumeWindowMin: 1, lowVolumeHype: 0.5, lowVolumeGapMin: 0.05, outsideMinHype: MIN };
const act = (n, id, reason, values) => ev(n, { event: 'quiet_activate', label: 'quiet_round_trip', id, reason, ...values, ...QS });
const stop = (n, a, by, holding = null) => ev(n, {
  event: 'quiet_stop', label: 'quiet_round_trip', id: a.id, activatedAt: a.time, activateReason: a.reason,
  stoppedBy: { tx: by.tx, wallet: by.wallet, address: by.address, side: by.side, hype: Number(by.poolQuoteHype), block: by.block, time: by.time }, holding,
});

// A small run: a launch and a pump; the bot activates on a quiet pool (A1), runs one round trip, and the
// first dump stops it; two episodes ('followed', and 'max_buys' at the run's SIM_LADDER_MAX_BUYS 2);
// between them the bot activates on low volume (A2), and the recovery stops it while its round trip
// holds, which still sells.
function fixtureRecords() {
  const dump = organic(150, 'sell', TRADER, 'dump', { hype: '6', tokens: '90000' });
  const recovery = organic(600, 'buy', TRADER, 'recovery', { hype: '4', pool: '3.88' });
  const a1 = act(9, 'A1', 'quiet', { quietSince: 1002, quietForMin: 7 / 60, lastOutsideSwapTx: txOf(2), outsideVolumeHype: 0.097 + 9.7 });
  const a2 = act(505, 'A2', 'low_volume', { quietSince: 1500, quietForMin: 5 / 60, lastOutsideSwapTx: txOf(500), outsideVolumeHype: 0.485 });
  const list = [
    organic(1, 'buy', OWNER, 'launch', { hype: '0.1', pool: '0.097' }),
    organic(2, 'buy', TRADER, 'pump', { hype: '10', pool: '9.7' }),
    a1,
    bot(10, 'buy', 'quiet_round_trip', 'RT1', 'quiet_buy', { hype: '0.137', tokens: '555.5', pool: '0.132' }, { activationId: 'A1', holdSec: 90, quietForMin: 10, deferredBy: null }),
    bot(100, 'sell', 'quiet_round_trip', 'RT1', 'quiet_sell', { hype: '0.128', tokens: '555.5', pool: '0.132' }, { activationId: 'A1', afterStop: false, holdSec: 90, heldSec: 90, deferredBy: null }),
    K.approveRecord({ label: 'organic', role: 'dump', wallet: 'trader1', address: TRADER, tx: txOf(149), block: 149, time: 1149 }),
    dump,
    stop(151, a1, dump),
    ev(151, { event: 'episode_open', id: 'E1' }),
    bot(152, 'buy', 'dump_support_ladder', 'E1', 'ladder_buy_1', { hype: '0.1', pool: '0.097' }, { buyN: 1, followWaitMin: 5 }),
    bot(452, 'buy', 'dump_support_ladder', 'E1', 'ladder_buy_2', { hype: '0.1', pool: '0.097' }, { buyN: 2, followWaitMin: 5 }),
    organic(500, 'buy', TRADER, 'follower', { hype: '0.5', pool: '0.485' }),
    ev(501, { event: 'episode_end', id: 'E1', reason: 'followed', buys: 2, spentWei: parseEther('0.2'), followerTx: txOf(500), openedAt: 1151 }),
    a2,
    bot(506, 'buy', 'quiet_round_trip', 'RT2', 'quiet_buy', { hype: '0.1', tokens: '300', pool: '0.097' }, { activationId: 'A2', holdSec: 120, quietForMin: 0.1, deferredBy: null }),
    recovery,
    stop(601, a2, recovery, 'RT2'),
    bot(626, 'sell', 'quiet_round_trip', 'RT2', 'quiet_sell', { hype: '0.09', tokens: '300', pool: '0.093' }, { activationId: 'A2', afterStop: true, holdSec: 120, heldSec: 120, deferredBy: null }),
    organic(700, 'sell', TRADER, 'dump', { hype: '4', tokens: '60000' }),
    ev(701, { event: 'episode_open', id: 'E2' }),
    bot(702, 'buy', 'dump_support_ladder', 'E2', 'ladder_buy_1', { hype: '0.1', pool: '0.097' }, { buyN: 1, followWaitMin: 5 }),
    organic(800, 'buy', TRADER, 'noise', { hype: '0.005', pool: '0.00485' }),
    bot(1002, 'buy', 'dump_support_ladder', 'E2', 'ladder_buy_2', { hype: '0.1', pool: '0.097' }, { buyN: 2, followWaitMin: 5 }),
    ev(1003, { event: 'episode_end', id: 'E2', reason: 'max_buys', buys: 2, spentWei: parseEther('0.2'), followerTx: null, openedAt: 1701 }),
  ];
  return list.map((r, i) => ({ seq: i + 1, ...r }));
}
// The run's settings (readSettings' keys): the switch's are QS's, which every activation records; E2's
// two buys are SIM_LADDER_MAX_BUYS.
const RUN = {
  scenario: 'fixture', complete: true, bots: [BOT], startAt: 1000, fromBlock: 1, toBlock: 1100,
  settings: { quietMin: 0.1, lowVolumeWindowMin: 1, lowVolumeHype: 0.5, lowVolumeGapMin: 0.05, outsideMinHype: MIN, followWaitMin: 5, dumpTriggerPct: 35, ladderMaxBuys: 2 },
};

// ---- Task 8: records, CSV, summary, writer ----

test('a swap record: who, what, where, both sides of the amounts exactly, and whether it counts as an outside swap and an outside buy', () => {
  const r = K.swapRecord({ label: 'organic', step: 'pump', role: 'pump', wallet: 'trader1', fill: fillAt(2, 'buy', TRADER, { hype: '10', tokens: '123.456', pool: '9.7' }), priceBefore: 1, priceAfter: 1.5, outsideMinHype: MIN, bots: [BOT], trigger: null });
  assert.deepEqual(r, {
    kind: 'swap', label: 'organic', id: null, step: 'pump', role: 'pump', wallet: 'trader1', address: TRADER.toLowerCase(), side: 'buy',
    tx: txOf(2), block: 2, time: 1002, timeIso: '1970-01-01T00:16:42.000Z', hypeIn: '10.0', hypeOut: '0.0', tokensIn: '0.0', tokensOut: '123.456',
    poolQuoteHype: '9.7', hookFeeHype: '0.003', priceBefore: 1, priceAfter: 1.5, dust: false, outsideSwap: true, outsideBuy: true, trigger: null,
  });
  const sell = K.swapRecord({ label: 'quiet_round_trip', id: 'RT1', step: 'quiet_sell', role: 'bot', wallet: 'bot', fill: fillAt(9, 'sell', BOT, { hype: '0.1', tokens: '5' }), priceBefore: 1, priceAfter: 0.9, outsideMinHype: MIN, bots: [BOT] });
  assert.deepEqual([sell.hypeIn, sell.hypeOut, sell.tokensIn, sell.tokensOut, sell.outsideSwap, sell.outsideBuy], ['0.0', '0.1', '5.0', '0.0', false, false]);
  const outsideSell = K.swapRecord({ label: 'organic', step: 'dump', role: 'dump', wallet: 'trader1', fill: fillAt(5, 'sell', TRADER, { hype: '6', tokens: '90000' }), priceBefore: 1, priceAfter: 0.6, outsideMinHype: MIN, bots: [BOT] });
  assert.deepEqual([outsideSell.outsideSwap, outsideSell.outsideBuy], [true, false]);
  const dust = K.swapRecord({ label: 'organic', step: 'noise', role: 'noise', wallet: 'trader5', fill: fillAt(3, 'buy', TRADER, { hype: '0.005', pool: '0.00485' }), priceBefore: 1, priceAfter: 1, outsideMinHype: MIN, bots: [BOT] });
  assert.deepEqual([dust.dust, dust.outsideSwap, dust.outsideBuy], [true, false, false]);
  assert.equal(K.swapRecord({ label: 'quiet_round_trip', id: 'RT1', step: 'quiet_buy', role: 'bot', wallet: 'bot', fill: fillAt(4, 'buy', BOT), priceBefore: 1, priceAfter: 1, outsideMinHype: MIN, bots: [BOT] }).outsideBuy, false);
});

test('an event record: the decision\'s chain time as time and timeIso, the ladder\'s spend in HYPE; a settings change; a reverted transaction', () => {
  const e = K.eventRecord({ event: 'episode_end', label: 'dump_support_ladder', id: 'E1', reason: 'budget', now: 1700000000, block: 9, price: 1.8, spentWei: parseEther('0.5') });
  assert.deepEqual(e, { kind: 'event', event: 'episode_end', label: 'dump_support_ladder', id: 'E1', reason: 'budget', block: 9, price: 1.8, time: 1700000000, timeIso: '2023-11-14T22:13:20.000Z', spentHype: '0.5' });
  assert.deepEqual(K.settingsRecord({ time: 1700000000, block: 9, changes: { SIM_LADDER_MAX_HYPE: '0.5' } }), {
    kind: 'event', label: 'settings', event: 'settings_changed', time: 1700000000, timeIso: '2023-11-14T22:13:20.000Z', block: 9, changes: { SIM_LADDER_MAX_HYPE: '0.5' },
  });
  assert.deepEqual(K.failedRecord({ label: 'organic', step: 'noise', role: 'noise', wallet: 'trader1', address: TRADER, what: 'swap', tx: txOf(12), block: 12, time: 1012, error: 'reverted' }), {
    kind: 'failed', label: 'organic', id: null, step: 'noise', role: 'noise', wallet: 'trader1', address: TRADER.toLowerCase(), what: 'swap', tx: txOf(12), block: 12, time: 1012, timeIso: '1970-01-01T00:16:52.000Z', error: 'reverted',
  });
});

test('the CSV: the swap records only, one a row, with the trigger as JSON in a quoted cell', () => {
  const records = fixtureRecords();
  const lines = K.csvOf(records).trimEnd().split('\n');
  assert.equal(lines[0], K.CSV_COLUMNS.join(','));
  assert.equal(lines.length - 1, records.filter((r) => r.kind === 'swap').length);
  const rt = lines.find((l) => l.includes(',RT1,quiet_buy,'));
  assert.ok(rt.endsWith(',false,false,false,"{""activationId"":""A1"",""holdSec"":90,""quietForMin"":10,""deferredBy"":null}"'), rt);
  assert.ok(lines[1].startsWith(`1,organic,,launch,launch,trader1,${OWNER},buy,${txOf(1)},1,1001,`), lines[1]);
});

test('the summary: counts by label and step, each episode with its buys and end, each round trip with its activation and sell, each activation with its round trips and stop', () => {
  const s = K.summarize({ records: fixtureRecords(), run: RUN });
  assert.deepEqual([s.scenario, s.startAt], ['fixture', 1000]);
  assert.deepEqual(s.counts, {
    records: 24, swaps: 15, approvals: 1, events: 8, failed: 0,
    byLabel: { organic: 7, quiet_round_trip: 4, dump_support_ladder: 4 },
    byStep: { launch: 1, pump: 1, quiet_buy: 2, quiet_sell: 2, dump: 2, ladder_buy_1: 2, ladder_buy_2: 2, follower: 1, recovery: 1, noise: 1 },
    endReasons: { followed: 1, max_buys: 1 },
    activateReasons: { quiet: 1, low_volume: 1 },
    stopSides: { sell: 1, buy: 1 },
  });
  assert.deepEqual(s.episodes.map((e) => [e.id, e.buys, e.spentHype, e.endReason, e.followerTx]), [['E1', 2, '0.2', 'followed', txOf(500)], ['E2', 2, '0.2', 'max_buys', null]]);
  assert.deepEqual(s.episodes[0].buyTxs, [txOf(152), txOf(452)]);
  assert.deepEqual(s.roundTrips, [
    { id: 'RT1', activationId: 'A1', buyTx: txOf(10), sellTx: txOf(100), hypeIn: '0.137', hypeOut: '0.128', tokens: '555.5', holdSec: 90, heldSec: 90, deferredBy: null, afterStop: false },
    { id: 'RT2', activationId: 'A2', buyTx: txOf(506), sellTx: txOf(626), hypeIn: '0.1', hypeOut: '0.09', tokens: '300.0', holdSec: 120, heldSec: 120, deferredBy: null, afterStop: true },
  ]);
  assert.deepEqual(s.activations[0], {
    id: 'A1', reason: 'quiet', activatedAt: 1009, activateBlock: 9, quietForMin: 7 / 60, outsideVolumeHype: 0.097 + 9.7, lastOutsideSwapTx: txOf(2),
    roundTrips: ['RT1'], stoppedAt: 1151,
    stoppedBy: { tx: txOf(150), wallet: 'trader1', address: TRADER.toLowerCase(), side: 'sell', hype: 6, block: 150, time: 1150 }, holdingAtStop: null,
  });
  assert.deepEqual(s.activations.map((a) => [a.id, a.reason, a.roundTrips, a.stoppedBy && a.stoppedBy.side, a.holdingAtStop]), [['A1', 'quiet', ['RT1'], 'sell', null], ['A2', 'low_volume', ['RT2'], 'buy', 'RT2']]);
  // An activation the run ended in, with no stop.
  const open = K.summarize({ records: fixtureRecords().filter((r) => !(r.event === 'quiet_stop' && r.id === 'A2')), run: RUN });
  assert.deepEqual([open.activations[1].stoppedAt, open.activations[1].stoppedBy, open.activations[1].holdingAtStop, open.counts.stopSides], [null, null, null, { sell: 1 }]);
});

test('the writer: each record on its own JSONL line at once, numbered; then the CSV and the summary, and a copy of the run that the next run keeps; readKey reads them back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-key-'));
  try {
    const w = K.createKeyWriter({ dir });
    const [a, b] = fixtureRecords().map(({ seq, ...r }) => r);
    assert.equal(w.append(a).seq, 1);
    assert.equal(fs.readFileSync(w.file, 'utf8').split('\n').filter(Boolean).length, 1);
    w.append({ ...b, trigger: { amountWei: 10n ** 18n } });
    const summary = w.finish({ ...RUN, token: '0xABCDEF0123456789abcdef0123456789abcdef01' });
    assert.deepEqual([summary.counts.swaps, summary.archive], [2, 'support-runs/1-abcdef01']);
    const back = K.readKey({ dir });
    assert.deepEqual(back.records.map((r) => [r.seq, r.step]), [[1, 'launch'], [2, 'pump']]);
    assert.equal(back.records[1].trigger.amountWei, '1000000000000000000');
    assert.equal(back.summary.counts.swaps, 2);
    assert.ok(fs.readFileSync(path.join(dir, K.KEY_FILES.csv), 'utf8').startsWith('seq,label,'));
    // A new writer starts a new key; the earlier run's copy stays, whole.
    K.createKeyWriter({ dir });
    assert.equal(fs.readFileSync(path.join(dir, K.KEY_FILES.key), 'utf8'), '');
    const kept = K.readKey({ dir: path.join(dir, 'support-runs', '1-abcdef01') });
    assert.deepEqual([kept.records.length, kept.summary.archive], [2, 'support-runs/1-abcdef01']);
    assert.ok(fs.existsSync(path.join(dir, 'support-runs', '1-abcdef01', K.KEY_FILES.csv)));
    // A run with no token (the in-memory pool) is kept as "memory".
    assert.equal(K.createKeyWriter({ dir }).finish(RUN).archive, 'support-runs/1-memory');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'support-key-'));
  try {
    assert.throws(() => K.readKey({ dir: empty }), /support-key\.jsonl does not exist yet: run scripts\/fork-sim\/supportSim\.js first$/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

// ---- Task 9: the key against the chain ----

// What readSwapLogs would read for the fixture's swaps, each with its block's time.
const chainOf = (records) => records.filter((r) => r.kind === 'swap').map((w) => ({ block: w.block, tx: w.tx, trader: w.address, side: w.side, quoteRaw: parseEther(w.poolQuoteHype), time: w.time }));
const failed = (records, chain = chainOf(records), run = RUN) => K.checkKey({ records, summary: K.summarize({ records, run }), chainSwaps: chain }).filter((c) => !c.ok).map((c) => c.name);

test('checkKey passes a key that matches its chain: 15 integrity checks, and no coverage check when the scenario expects nothing', () => {
  const records = fixtureRecords();
  const results = K.checkKey({ records, summary: K.summarize({ records, run: RUN }), chainSwaps: chainOf(records) });
  assert.equal(results.length, 15);
  assert.deepEqual(results.filter((c) => !c.ok), []);
});

test('checkKey catches a swap the key misses or holds twice, a swap the chain lacks, and a wrong trader, side, block, time or amount', () => {
  const records = fixtureRecords();
  const chain = chainOf(records);
  const ONCE = 'every swap on chain in the run\'s blocks has exactly one key record';
  const SAME = 'trader (tx.from), side, block, time and pool-side HYPE match the chain';
  assert.deepEqual(failed(records, [...chain, { ...chain[1], tx: txOf(9999) }]), [ONCE]);
  assert.deepEqual(failed(records.filter((r) => r.step !== 'noise'), chain), [ONCE]);
  assert.deepEqual(failed(records, chain.filter((c) => c.block !== 800)), ['every swap in the key is on chain']);
  assert.deepEqual(failed([...records, records.find((r) => r.step === 'noise')]), [ONCE]);
  for (const wrong of [{ trader: BOT }, { side: 'sell' }, { block: 801 }, { time: 1801 }, { quoteRaw: 1n }]) {
    assert.deepEqual(failed(records, chain.map((c) => (c.block === 800 ? { ...c, ...wrong } : c))), [SAME], JSON.stringify(wrong, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  }
});

test('checkKey catches a round trip that sold another amount, too early or not at all, and one inside an episode', () => {
  const TRIP = 'each quiet round trip sold exactly the tokens its buy got, after its hold, from the bot wallet';
  const STOPS = 'every stop names the first outside swap after its activation, as the key has it, and the round trip holding then, and every activation met by an outside swap stopped';
  const INSIDE = 'no quiet round-trip swap lands inside an open ladder episode';
  const isSell1 = (r) => r.id === 'RT1' && r.step === 'quiet_sell';
  const withSell = (change) => fixtureRecords().map((r) => (isSell1(r) ? { ...r, ...change } : r));
  assert.deepEqual(failed(withSell({ tokensIn: '555.4' })), [TRIP]);
  assert.deepEqual(failed(withSell({ time: 1099 })), [TRIP]);
  // RT1 never sold, so it still held at A1's stop, which says nothing held.
  const noSell = fixtureRecords().filter((r) => !isSell1(r));
  assert.deepEqual(failed(noSell), [TRIP, STOPS]);
  const late = withSell({ time: 1300 });
  assert.deepEqual(failed(late, chainOf(late)), [INSIDE]);
});

test('checkKey catches an episode left open or opened above its level, the ladder\'s rules broken, a buy past the stop, and a run that did not complete', () => {
  const OPEN = 'every episode opened at or below its trigger level, and ended';
  const LADDER = 'ladder buys are SIM_FOLLOW_WAIT_MIN apart, and the only outside buy inside an episode is the follower that ended it';
  const STOP = 'no ladder buy at or past the deepest-drop stop (SIM_LADDER_STOP_BELOW_PCT, when it is on)';
  assert.deepEqual(failed(fixtureRecords().filter((r) => !(r.event === 'episode_end' && r.id === 'E2'))), [OPEN]);
  assert.deepEqual(failed(fixtureRecords().map((r) => (r.event === 'episode_open' && r.id === 'E1' ? { ...r, price: 2 } : r))), [OPEN]);
  const e1Buy2 = (r) => r.id === 'E1' && r.step === 'ladder_buy_2';
  const early = fixtureRecords().map((r) => (e1Buy2(r) ? { ...r, time: 1300 } : r));
  assert.deepEqual(failed(early, chainOf(early)), [LADDER]);
  const crowd = fixtureRecords().map((r) => (r.step === 'noise' ? { ...r, outsideBuy: true } : r));
  assert.deepEqual(failed(crowd), [LADDER]);
  const atStop = (drawdownPct) => fixtureRecords().map((r) => (e1Buy2(r) ? { ...r, trigger: { ...r.trigger, drawdownPct, stopBelowPct: 50 } } : r));
  assert.deepEqual(failed(atStop(50)), [STOP]);
  assert.deepEqual(failed(atStop(49.9)), []);
  assert.deepEqual(failed(fixtureRecords(), chainOf(fixtureRecords()), { ...RUN, complete: false, error: 'boom' }), ['the run completed']);
});

test('the coverage checks run only for what the scenario expects: an organic-only key checks out, a missing label, end reason or episode does not', () => {
  const LABELS_X = 'the run has swaps of every label the scenario expects';
  const ENDS_X = 'the ladder episodes ended with every reason the scenario expects';
  const COUNT_X = 'the run opened as many ladder episodes as the scenario expects';
  // False-alarm data: organic trades only, no expect.
  const organicOnly = fixtureRecords().filter((r) => r.label === 'organic');
  assert.deepEqual(failed(organicOnly), []);
  const run = { ...RUN, expect: { labels: ['organic', 'quiet_round_trip', 'dump_support_ladder'], endReasons: ['followed', 'max_buys'], episodes: 2 } };
  const records = fixtureRecords();
  assert.equal(K.checkKey({ records, summary: K.summarize({ records, run }), chainSwaps: chainOf(records) }).length, 18);
  assert.deepEqual(failed(records, undefined, run), []);
  const swapEnd = (reason) => fixtureRecords().map((r) => (r.event === 'episode_end' && r.id === 'E2' ? { ...r, reason } : r));
  assert.deepEqual(failed(swapEnd('recovered'), undefined, run), [ENDS_X]);
  assert.deepEqual(failed(organicOnly, undefined, run), [LABELS_X, ENDS_X, COUNT_X]);
});

test('checkKey catches a round trip outside its activation\'s span, a stop that names another swap or none or describes it wrongly, and an activation the swaps or the run\'s settings do not bear out', () => {
  const SPAN = 'every quiet round trip\'s buy lies inside an active span of its own activation, which ends at the first outside swap after it (its sell may come after the stop, and says so)';
  const STOPS = 'every stop names the first outside swap after its activation, as the key has it, and the round trip holding then, and every activation met by an outside swap stopped';
  const ACTS = 'every activation came while the bot was stopped, under the run\'s settings, and its reason and values agree with the key\'s swaps';
  const change = (match, f) => fixtureRecords().map((r) => (match(r) ? f(r) : r));
  const trigger = (id, step, t) => change((r) => r.id === id && r.step === step, (r) => ({ ...r, trigger: { ...r.trigger, ...t } }));
  const reseq = (list) => list.map(({ seq, ...r }, i) => ({ seq: i + 1, ...r }));
  // RT2's buy came after A1's stop, and A2's before RT1's buy; RT2's sell, after the recovery that stopped A2, says it came before.
  assert.deepEqual(failed(trigger('RT2', 'quiet_buy', { activationId: 'A1' })), [SPAN]);
  assert.deepEqual(failed(trigger('RT1', 'quiet_buy', { activationId: 'A2' })), [SPAN]);
  assert.deepEqual(failed(trigger('RT2', 'quiet_sell', { afterStop: false })), [SPAN]);
  // RT2 bought after the recovery, the outside swap that stops A2, though A2's stop record comes later: the
  // span ends at the swap, not at the record.
  const lateBuy = fixtureRecords().map(({ seq, ...r }) => r);
  const buy2 = lateBuy.splice(lateBuy.findIndex((r) => r.id === 'RT2' && r.step === 'quiet_buy'), 1)[0];
  lateBuy.splice(lateBuy.findIndex((r) => r.step === 'recovery') + 1, 0, { ...buy2, block: 601, time: 1601, trigger: { ...buy2.trigger, holdSec: 60 } });
  Object.assign(lateBuy.find((r) => r.id === 'RT2' && r.step === 'quiet_sell'), { block: 690, time: 1690 });
  Object.assign(lateBuy.find((r) => r.event === 'quiet_stop' && r.id === 'A2'), { holding: null });
  const lateKey = reseq(lateBuy);
  assert.deepEqual(failed(lateKey, chainOf(lateKey)), [SPAN]);
  // A1's stop names the follower, not the dump; A2 met the recovery and has no stop (and RT2's sell, after
  // the recovery, says the bot had not stopped).
  assert.deepEqual(failed(change((r) => r.event === 'quiet_stop' && r.id === 'A1', (r) => ({ ...r, stoppedBy: { ...r.stoppedBy, tx: txOf(500) } }))), [STOPS]);
  assert.deepEqual(failed(fixtureRecords().filter((r) => !(r.event === 'quiet_stop' && r.id === 'A2'))), [STOPS]);
  const unstopped = trigger('RT2', 'quiet_sell', { afterStop: false }).filter((r) => !(r.event === 'quiet_stop' && r.id === 'A2'));
  assert.deepEqual(failed(unstopped), [SPAN, STOPS]);
  // A1's stop names the dump, but with another wallet, size, block or time than the key's record of it.
  for (const wrong of [{ wallet: 'trader9' }, { hype: 99 }, { block: 1 }, { time: 1 }]) {
    assert.deepEqual(failed(change((r) => r.event === 'quiet_stop' && r.id === 'A1', (r) => ({ ...r, stoppedBy: { ...r.stoppedBy, ...wrong } }))), [STOPS], JSON.stringify(wrong));
  }
  // The round trip holding at a stop: none at A1's (RT1 had sold), RT2 at A2's.
  assert.deepEqual(failed(change((r) => r.event === 'quiet_stop' && r.id === 'A1', (r) => ({ ...r, holding: 'RT2' }))), [STOPS]);
  assert.deepEqual(failed(change((r) => r.event === 'quiet_stop' && r.id === 'A2', (r) => ({ ...r, holding: null }))), [STOPS]);
  // With no stop, A1 was still active when A2 came.
  assert.deepEqual(failed(fixtureRecords().filter((r) => !(r.event === 'quiet_stop' && r.id === 'A1'))), [STOPS, ACTS]);
  // A2 was 5 s quiet, under SIM_QUIET_MIN (6 s): 'quiet' is wrong. A1's volume left out the launch, and its last outside swap is the pump.
  assert.deepEqual(failed(change((r) => r.event === 'quiet_activate' && r.id === 'A2', (r) => ({ ...r, reason: 'quiet' }))), [ACTS]);
  assert.deepEqual(failed(change((r) => r.event === 'quiet_activate' && r.id === 'A1', (r) => ({ ...r, outsideVolumeHype: 9.7 }))), [ACTS]);
  assert.deepEqual(failed(change((r) => r.event === 'quiet_activate' && r.id === 'A1', (r) => ({ ...r, lastOutsideSwapTx: txOf(1) }))), [ACTS]);
  // A bigger follower: 0.6 HYPE in A2's window is not low volume, so A2 had no reason to activate.
  const bigFollower = change((r) => r.step === 'follower', (r) => ({ ...r, poolQuoteHype: '0.6' }));
  assert.deepEqual(failed(bigFollower, chainOf(bigFollower)), [ACTS]);
  // A1 says it decided under SIM_QUIET_MIN 3 s; the run's was 6 s. Its reason would be the same.
  assert.deepEqual(failed(change((r) => r.event === 'quiet_activate' && r.id === 'A1', (r) => ({ ...r, quietMinSetting: 0.05 }))), [ACTS]);
  // A set before A2 (SIM_LOW_VOLUME_HYPE 0.6): A2 must have decided under it.
  const withSet = (lowVolumeHype) => {
    const list = fixtureRecords().map(({ seq, ...r }) => (r.event === 'quiet_activate' && r.id === 'A2' ? { ...r, lowVolumeHype } : r));
    list.splice(list.findIndex((r) => r.event === 'quiet_activate' && r.id === 'A2'), 0, K.settingsRecord({ time: 1502, block: 502, changes: { SIM_LOW_VOLUME_HYPE: '0.6' } }));
    return reseq(list);
  };
  assert.deepEqual(failed(withSet(0.6)), []);
  assert.deepEqual(failed(withSet(0.5)), [ACTS]);
  // A fractional SIM_QUIET_MIN (4.15 min is 249.00000000000003 s) never fails a correct key: the activation at
  // 1249 is on time, in the sum form supportLogic uses.
  const frac = { ...RUN, settings: { ...RUN.settings, quietMin: 4.15 } };
  const fracKey = [{ seq: 1, ...ev(249, { event: 'quiet_activate', label: 'quiet_round_trip', id: 'A1', reason: 'quiet', quietSince: 1000, quietForMin: 249 / 60, lastOutsideSwapTx: null, outsideVolumeHype: 0, ...QS, quietMinSetting: 4.15 }) }];
  assert.deepEqual(failed(fracKey, [], frac), []);
});

test('the switch\'s coverage checks run only for what the scenario expects: both reasons, both sides, a stop during a hold', () => {
  const TRIP = 'each quiet round trip sold exactly the tokens its buy got, after its hold, from the bot wallet';
  const REASONS_X = 'the bot activated for every reason the scenario expects';
  const SIDES_X = 'an outside swap of every side the scenario expects stopped the bot';
  const HOLD_X = 'a stop landed while a quiet round trip held its tokens, and that round trip sold after it';
  const run = { ...RUN, expect: { activateReasons: ['quiet', 'low_volume'], stopSides: ['sell', 'buy'], stopWhileHolding: true } };
  const records = fixtureRecords();
  assert.equal(K.checkKey({ records, summary: K.summarize({ records, run }), chainSwaps: chainOf(records) }).length, 18);
  assert.deepEqual(failed(records, undefined, run), []);
  // stopWhileHolding: false checks nothing.
  const noHold = { ...RUN, expect: { stopWhileHolding: false } };
  assert.equal(K.checkKey({ records, summary: K.summarize({ records, run: noHold }), chainSwaps: chainOf(records) }).length, 15);
  // Without A2: no low-volume activation, no stop by a buy, no stop during a hold.
  assert.deepEqual(failed(records.filter((r) => r.id !== 'A2' && r.id !== 'RT2'), undefined, run), [REASONS_X, SIDES_X, HOLD_X]);
  // RT2 never sold: the stop came during its hold, but no sell after it.
  assert.deepEqual(failed(records.filter((r) => !(r.id === 'RT2' && r.step === 'quiet_sell')), undefined, run), [TRIP, HOLD_X]);
});

// ---- The owner's rules on each swap: its label against the wallet that sent it, the ladder's sizes and
// caps, the round trips' settings, each under the settings in force at it ----

const LABEL_FITS = 'every swap, approval and failed transaction is labelled for the wallet that sent it: organic from a wallet that is not a bot, its step its scenario role; quiet_round_trip and dump_support_ladder from a bot wallet, role bot';
const LADDER_CAPS = 'every ladder swap is a buy, ladder_buy_1, 2, ... in order, of SIM_LADDER_FIRST_HYPE then SIM_LADDER_STEP_HYPE, within SIM_LADDER_MAX_BUYS and SIM_LADDER_MAX_HYPE, and an episode that ended max_buys or budget had reached that cap, under the run\'s settings';
const QUIET_BOUNDS = 'every quiet round trip is one buy, then no more than one sell; its buy is SIM_QUIET_BUY_MIN_HYPE to SIM_QUIET_BUY_MAX_HYPE, its hold SIM_QUIET_HOLD_MIN_SEC to SIM_QUIET_HOLD_MAX_SEC, and it bought SIM_QUIET_EVERY_MIN or more after the round trip before it in its activation, under the run\'s settings';
const changed = (match, f) => fixtureRecords().map((r) => (match(r) ? f(r) : r));
const swapIs = (id, step) => (r) => r.kind === 'swap' && r.id === id && r.step === step;
const withRun = (settings) => ({ ...RUN, settings: { ...RUN.settings, ...settings } });
// The fixture's records without seq, to splice; renumber() numbers them again.
const unnumbered = () => fixtureRecords().map(({ seq, ...r }) => r);
const renumber = (list) => list.map((r, i) => ({ seq: i + 1, ...r }));

test('checkKey catches a label that does not fit the wallet that sent it: a pattern from another wallet or role, organic from the bot wallet or off its role, an unknown label', () => {
  const noise = (r) => r.step === 'noise';
  for (const [what, key] of [
    // A ladder buy from a trader's wallet, and a round trip's buy with another role.
    ['a ladder buy from trader1', changed(swapIs('E2', 'ladder_buy_1'), (r) => ({ ...r, address: TRADER.toLowerCase(), wallet: 'trader1' }))],
    ['a quiet buy with role noise', changed(swapIs('RT1', 'quiet_buy'), (r) => ({ ...r, role: 'noise' }))],
    // The bot wallet's ladder buy keyed organic noise (E1's last: the ladder's order still holds), the
    // noise sent from the bot wallet, and an organic approval from it.
    ['a ladder buy keyed organic noise', changed(swapIs('E1', 'ladder_buy_2'), (r) => ({ ...r, label: 'organic', id: null, step: 'noise', role: 'noise' }))],
    ['organic noise from the bot', changed(noise, (r) => ({ ...r, address: BOT }))],
    ['an organic approval from the bot', changed((r) => r.kind === 'approve', (r) => ({ ...r, address: BOT }))],
    // Organic off its role: a dump keyed as a pump, a role no scenario has, the bot's role.
    ['a dump keyed as a pump', changed((r) => r.kind === 'swap' && r.block === 150, (r) => ({ ...r, step: 'pump' }))],
    ['an unknown role', changed(noise, (r) => ({ ...r, step: 'whale', role: 'whale' }))],
    ['organic with role bot', changed(noise, (r) => ({ ...r, step: 'bot', role: 'bot' }))],
    ['an unknown label', changed(noise, (r) => ({ ...r, label: 'noise_trader' }))],
  ]) assert.deepEqual(failed(key, chainOf(key)), [LABEL_FITS], what);
});

test('checkKey catches the ladder broken: a sell, a step out of order or off its size, a buy past SIM_LADDER_MAX_BUYS or SIM_LADDER_MAX_HYPE, a cap end the episode had not reached, a swap of no episode', () => {
  // A ladder buy turned into a sell, on the key and on the chain: no sells in the ladder.
  const sold = changed(swapIs('E1', 'ladder_buy_2'), (r) => ({ ...r, side: 'sell', hypeIn: '0.0', hypeOut: '0.1', tokensIn: r.tokensOut, tokensOut: '0.0' }));
  assert.deepEqual(failed(sold, chainOf(sold)), [LADDER_CAPS]);
  // Steps out of order; a first buy off SIM_LADDER_FIRST_HYPE; the settings' first and step sizes.
  assert.deepEqual(failed(changed(swapIs('E1', 'ladder_buy_2'), (r) => ({ ...r, step: 'ladder_buy_3' }))), [LADDER_CAPS]);
  assert.deepEqual(failed(changed(swapIs('E1', 'ladder_buy_1'), (r) => ({ ...r, hypeIn: '0.11' }))), [LADDER_CAPS]);
  assert.deepEqual(failed(fixtureRecords(), undefined, withRun({ ladderFirstHype: 0.2 })), [LADDER_CAPS]);
  assert.deepEqual(failed(fixtureRecords(), undefined, withRun({ ladderStepHype: 0.05 })), [LADDER_CAPS]);
  // The caps: E1 and E2 each made two buys of 0.1 HYPE.
  assert.deepEqual(failed(fixtureRecords(), undefined, withRun({ ladderMaxBuys: 1 })), [LADDER_CAPS]);
  assert.deepEqual(failed(fixtureRecords(), undefined, withRun({ ladderMaxHype: 0.15 })), [LADDER_CAPS]);
  // A cap end the episode had not reached: E2's max_buys under SIM_LADDER_MAX_BUYS 3; a budget end at
  // the buys cap (max_buys comes first) or with 1.8 HYPE left. With 0.25 HYPE, a third 0.1 HYPE buy
  // would pass it: budget.
  assert.deepEqual(failed(fixtureRecords(), undefined, withRun({ ladderMaxBuys: 3 })), [LADDER_CAPS]);
  const budget = changed((r) => r.event === 'episode_end' && r.id === 'E2', (r) => ({ ...r, reason: 'budget' }));
  assert.deepEqual(failed(budget), [LADDER_CAPS]);
  assert.deepEqual(failed(budget, undefined, withRun({ ladderMaxBuys: 3 })), [LADDER_CAPS]);
  assert.deepEqual(failed(budget, undefined, withRun({ ladderMaxBuys: 3, ladderMaxHype: 0.25 })), []);
  // The settings in force at the episode: a set before E2 (SIM_LADDER_MAX_BUYS 2) after a start at 3.
  const list = unnumbered();
  list.splice(list.findIndex((r) => r.event === 'episode_open' && r.id === 'E2'), 0, K.settingsRecord({ time: 1700, block: 700, changes: { SIM_LADDER_MAX_BUYS: '2' } }));
  assert.deepEqual(failed(renumber(list), undefined, withRun({ ladderMaxBuys: 3 })), []);
  // A ladder swap that names no episode.
  assert.deepEqual(failed(changed(swapIs('E1', 'ladder_buy_2'), (r) => ({ ...r, id: 'E9' }))), [LADDER_CAPS]);
});

test('checkKey catches a round trip off its settings: a second buy or sell, the sell first, a side swapped, a size or hold out of bounds, a buy sooner than SIM_QUIET_EVERY_MIN after the one before it', () => {
  const rt1 = { hype: '0.137', tokens: '555.5', pool: '0.132' };
  const after = (list, match) => list.findIndex(match) + 1;
  // A second sell under RT1 after it sold (the chain has it too), and a second buy a second after its first.
  const twoSells = unnumbered();
  twoSells.splice(after(twoSells, swapIs('RT1', 'quiet_sell')), 0, bot(101, 'sell', 'quiet_round_trip', 'RT1', 'quiet_sell', rt1, { activationId: 'A1', afterStop: false, holdSec: 90, heldSec: 91, deferredBy: null }));
  assert.deepEqual(failed(renumber(twoSells), chainOf(renumber(twoSells))), [QUIET_BOUNDS]);
  const twoBuys = unnumbered();
  twoBuys.splice(after(twoBuys, swapIs('RT1', 'quiet_buy')), 0, bot(11, 'buy', 'quiet_round_trip', 'RT1', 'quiet_buy', rt1, { activationId: 'A1', holdSec: 90, deferredBy: null }));
  assert.deepEqual(failed(renumber(twoBuys), chainOf(renumber(twoBuys))), [QUIET_BOUNDS]);
  // RT1's sell keyed before its buy; RT1's sell keyed as a buy (the chain agrees).
  const sellFirst = unnumbered();
  const [sell1] = sellFirst.splice(sellFirst.findIndex(swapIs('RT1', 'quiet_sell')), 1);
  sellFirst.splice(sellFirst.findIndex(swapIs('RT1', 'quiet_buy')), 0, sell1);
  assert.deepEqual(failed(renumber(sellFirst)), [QUIET_BOUNDS]);
  const asBuy = changed(swapIs('RT1', 'quiet_sell'), (r) => ({ ...r, side: 'buy' }));
  assert.deepEqual(failed(asBuy, chainOf(asBuy)), [QUIET_BOUNDS]);
  // The bounds, both ends counted: RT1 bought 0.137 HYPE and held 90 s, RT2 0.1 HYPE and 120 s.
  for (const s of [{ quietBuyMaxHype: 0.136 }, { quietBuyMinHype: 0.101 }, { quietHoldMaxSec: 119 }, { quietHoldMinSec: 91 }]) {
    assert.deepEqual(failed(fixtureRecords(), undefined, withRun(s)), [QUIET_BOUNDS], JSON.stringify(s));
  }
  assert.deepEqual(failed(fixtureRecords(), undefined, withRun({ quietBuyMinHype: 0.1, quietBuyMaxHype: 0.137, quietHoldMinSec: 90, quietHoldMaxSec: 120 })), []);
  // SIM_QUIET_EVERY_MIN: RT3, a second round trip in A1, bought 101 s after RT1 and sold 20 s later,
  // before the dump (the run's shortest hold 1 s). Too soon at 5 minutes; on time at 1, from the start or
  // from a set before RT3's buy.
  const withRt3 = (set = null) => {
    const l = unnumbered();
    const rt3 = [
      bot(111, 'buy', 'quiet_round_trip', 'RT3', 'quiet_buy', { hype: '0.1', tokens: '300', pool: '0.097' }, { activationId: 'A1', holdSec: 20, deferredBy: null }),
      bot(131, 'sell', 'quiet_round_trip', 'RT3', 'quiet_sell', { hype: '0.09', tokens: '300', pool: '0.093' }, { activationId: 'A1', afterStop: false, holdSec: 20, heldSec: 20, deferredBy: null }),
    ];
    l.splice(after(l, swapIs('RT1', 'quiet_sell')), 0, ...(set ? [K.settingsRecord({ time: 1105, block: 105, changes: set })] : []), ...rt3);
    return renumber(l);
  };
  assert.deepEqual(failed(withRt3(), undefined, withRun({ quietHoldMinSec: 1 })), [QUIET_BOUNDS]);
  assert.deepEqual(failed(withRt3(), undefined, withRun({ quietHoldMinSec: 1, quietEveryMin: 1 })), []);
  assert.deepEqual(failed(withRt3({ SIM_QUIET_EVERY_MIN: '1' }), undefined, withRun({ quietHoldMinSec: 1 })), []);
});
