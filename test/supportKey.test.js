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
// first dump stops it; two episodes ('followed' and 'max_buys'); between them the bot activates on low
// volume (A2), and the recovery stops it while its round trip holds, which still sells.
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
    ev(1003, { event: 'episode_end', id: 'E2', reason: 'max_buys', buys: 1, spentWei: parseEther('0.1'), followerTx: null, openedAt: 1701 }),
  ];
  return list.map((r, i) => ({ seq: i + 1, ...r }));
}
// The run's settings (readSettings' keys): the switch's are QS's, which every activation records.
const RUN = {
  scenario: 'fixture', complete: true, bots: [BOT], startAt: 1000, fromBlock: 1, toBlock: 1100,
  settings: { quietMin: 0.1, lowVolumeWindowMin: 1, lowVolumeHype: 0.5, lowVolumeGapMin: 0.05, outsideMinHype: MIN, followWaitMin: 5, dumpTriggerPct: 35 },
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
    records: 23, swaps: 14, approvals: 1, events: 8, failed: 0,
    byLabel: { organic: 7, quiet_round_trip: 4, dump_support_ladder: 3 },
    byStep: { launch: 1, pump: 1, quiet_buy: 2, quiet_sell: 2, dump: 2, ladder_buy_1: 2, ladder_buy_2: 1, follower: 1, recovery: 1, noise: 1 },
    endReasons: { followed: 1, max_buys: 1 },
    activateReasons: { quiet: 1, low_volume: 1 },
    stopSides: { sell: 1, buy: 1 },
  });
  assert.deepEqual(s.episodes.map((e) => [e.id, e.buys, e.spentHype, e.endReason, e.followerTx]), [['E1', 2, '0.2', 'followed', txOf(500)], ['E2', 1, '0.1', 'max_buys', null]]);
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
