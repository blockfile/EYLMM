'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, keccak256 } = require('ethers');
const { createSendContext } = require('../send/context');
const { buildAllowlist } = require('../send/allowlist');
const { runStep } = require('../send/steps');
const { buildHypeTransfer } = require('../montra/trade');
const { createSendsRepo } = require('../db/sends');
const { insertFunding, updateFunding } = require('../db/funding');
const { getPortfolio } = require('../db/portfolio');
const { bookLandedFunding } = require('../funding/claim');
const { recover } = require('./recover');
const { STUCK_AFTER } = require('../exec/live');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { W, TRADING_KEY, FEE_KEY, liveWorld, liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const fee = new Wallet(FEE_KEY);
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

function setup() {
  const clock = fakeClock(1_800_000_000_000);
  const world = liveWorld({ now: clock.now });
  world.setHype(trading.address, 10n ** 19n);
  world.setHype(fee.address, 10n ** 19n);
  const config = liveConfig({ LIVE_SWAPS_ALLOWED: 'true' });
  const allowlist = buildAllowlist({ poolInfo: world.poolInfo(), tradingAddress: trading.address, feeAddress: fee.address, ownerAddress: W.owner });
  const ctx = (wallet, dryRun = false) => createSendContext({ config, wallet, repo: createSendsRepo(db), dryRun, allowlist, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
  return { clock, world, config, ctx };
}

// A send that went out but whose receipt was never seen: its row stays 'sent', with its bytes.
async function heldSend(s, wallet, cycleId) {
  s.world.state.next = { hold: true };
  await assert.rejects(runStep(s.ctx(wallet), {
    cycleId, leg: 'funding', step: 'to-owner', kind: 'transfer', cap: 21000n,
    build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }),
  }), (err) => err.maybeSent === true);
  return s.world.sent[s.world.sent.length - 1].hash;
}

test('recover settles a send that landed, by its own bytes, and abandons its finished funding cycle', async () => {
  const s = setup();
  await insertFunding(db, { id: 7, mode: 'recipient' });
  const hash = await heldSend(s, fee, 'funding:7');
  const repo = createSendsRepo(db);
  assert.equal((await repo.getUnsettledSends()).length, 1);
  s.world.land(hash);

  const log = quietLog();
  const r = await recover({ db, ctxs: { trading: s.ctx(trading), fee: s.ctx(fee) }, log, mayResend: () => true });

  assert.deepEqual(r, { settled: 1, unsettled: 0, abandoned: [7] });
  assert.equal((await repo.findSend({ cycleId: 'funding:7', leg: 'funding', step: 'to-owner' })).status, 'mined');
  assert.equal(s.world.sent.length, 1, 'nothing new was signed');
  const f = await db.collection('funding').findOne({ id: 7 });
  assert.equal(f.status, 'failed');
  assert.match(f.error, /abandoned/);
  assert.equal((await db.collection('events').find({ type: 'funding' }).toArray()).length, 1);
});

test('a send that may still land keeps its funding cycle running and is reported unsettled', async () => {
  const s = setup();
  await insertFunding(db, { id: 8, mode: 'recipient' });
  await heldSend(s, fee, 'funding:8');
  const log = quietLog();
  // Not landed: the node has the transaction but no receipt, so it is waited for, never re-signed.
  const r = await recover({ db, ctxs: { fee: s.ctx(fee) }, log, mayResend: () => true });
  assert.equal(r.unsettled, 1);
  assert.deepEqual(r.abandoned, []);
  assert.equal((await db.collection('funding').findOne({ id: 8 })).status, 'running');
  assert.ok(log.lines.some((l) => /still unsettled/.test(l.message)));
});

test('a send from a wallet with no key here, or with sending off in the environment, is left alone', async () => {
  const s = setup();
  await heldSend(s, fee, 'funding:9');
  const log = quietLog();
  let r = await recover({ db, ctxs: { trading: s.ctx(trading) }, log });
  assert.equal(r.unsettled, 1);
  assert.ok(log.lines.some((l) => /no key for that wallet/.test(l.message)));
  r = await recover({ db, ctxs: { fee: s.ctx(fee, true) }, log });
  assert.equal(r.unsettled, 1);
  assert.ok(log.lines.some((l) => /cannot be settled now/.test(l.message)));
  assert.equal(s.world.sent.length, 1);
});

// Bytes signed and recorded 'sent' that never reached the node: their nonce is unused, so a resend
// would broadcast them for the first time.
async function unbroadcast(s, cycleId) {
  const raw = await trading.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await createSendsRepo(db).recordSend({ cycleId, leg: 'swap', step: 'swap', status: 'sent', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: trading.address });
  return keccak256(raw);
}

// A context whose sender records every resend it is asked for.
function spiedCtx(s, wallet, resends) {
  const c = s.ctx(wallet);
  const inner = c.sender;
  c.sender = { send: (a) => inner.send(a), resend: (a) => { resends.push(a); return inner.resend(a); } };
  return c;
}

test('without leave to re-send, a send that landed is settled by its receipt alone, never through the sender', async () => {
  const s = setup();
  await insertFunding(db, { id: 10, mode: 'recipient' });
  const hash = await heldSend(s, fee, 'funding:10');
  s.world.land(hash);
  const resends = [];
  const log = quietLog();
  const r = await recover({ db, ctxs: { fee: spiedCtx(s, fee, resends) }, log }); // mayResend defaults to never
  assert.deepEqual(r, { settled: 1, unsettled: 0, abandoned: [10] });
  assert.equal((await createSendsRepo(db).findSend({ cycleId: 'funding:10', leg: 'funding', step: 'to-owner' })).status, 'mined');
  assert.equal(resends.length, 0);
  assert.equal(s.world.attempts.length, 1, 'only the original broadcast');
});

test('without leave to re-send, bytes whose nonce is unused are never broadcast; with leave they are', async () => {
  const s = setup();
  const hash = await unbroadcast(s, 'trade:5');
  const resends = [];
  const log = quietLog();
  const asked = [];
  let r = await recover({ db, ctxs: { trading: spiedCtx(s, trading, resends) }, log, mayResend: (row) => { asked.push(row.cycle_id); return false; } });
  assert.deepEqual(asked, ['trade:5']);
  assert.equal(r.unsettled, 1);
  assert.equal(resends.length, 0);
  assert.equal(s.world.attempts.length, 0);
  assert.ok(log.lines.some((l) => /still unsettled/.test(l.message) && /never re-sent/.test(l.message)));
  assert.equal((await createSendsRepo(db).findSend({ cycleId: 'trade:5', leg: 'swap', step: 'swap' })).status, 'sent');

  r = await recover({ db, ctxs: { trading: spiedCtx(s, trading, resends) }, log, mayResend: () => true });
  assert.equal(r.settled, 1);
  assert.equal(resends.length, 1);
  assert.equal(s.world.sent[0].hash, hash, 'the same bytes, broadcast once leave was given');
});

// ---- cleanup Task 4 (s1b-36) ----

test('an abandoned splitter cycle whose to-owner send landed late books -toOwnerRaw, once', async () => {
  const s = setup();
  const poolInfo = s.world.poolInfo();
  await insertFunding(db, { id: 11, mode: 'splitter' });
  // The sweep was recorded before its send (claim.js), then the send was held.
  await updateFunding(db, 11, { claimedRaw: '0', toTradingRaw: '0', toOwnerRaw: String(15n * 10n ** 17n), error: 'held (a send may still land; it is settled on a later tick)' });
  const hash = await heldSend(s, trading, 'funding:11');
  s.world.land(hash);
  const r = await recover({ db, ctxs: { trading: s.ctx(trading) }, log: quietLog(), poolInfo, now: s.clock.now });
  assert.deepEqual(r, { settled: 1, unsettled: 0, abandoned: [11] });
  let live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, -1.5);
  assert.deepEqual(live.fundingBooked, ['11:to-owner']);
  // Booking the abandoned cycle again changes nothing.
  const f = await db.collection('funding').findOne({ id: 11 });
  assert.equal(f.status, 'failed');
  await bookLandedFunding({ db, poolInfo, doc: f, repo: createSendsRepo(db), nowMs: s.clock.now() });
  live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, -1.5);
});

test('without the pool, recovery abandons a cycle whose send landed late but books nothing, and says so', async () => {
  const s = setup();
  await insertFunding(db, { id: 12, mode: 'splitter' });
  await updateFunding(db, 12, { toOwnerRaw: '1' });
  const hash = await heldSend(s, trading, 'funding:12');
  s.world.land(hash);
  const log = quietLog();
  const r = await recover({ db, ctxs: { trading: s.ctx(trading) }, log });
  assert.deepEqual(r.abandoned, [12]);
  assert.equal(await getPortfolio(db, 'live'), null);
  assert.ok(log.lines.some((l) => l.level === 'warn' && /funding cycle 12/.test(l.message) && /not booked/.test(l.message)));
});

// M2 (final review): a funding send the node returns in a block, never with its receipt. It is never
// sent again, its cycle stays running (nothing is credited without a receipt), and once it has been
// seen STUCK_AFTER times one status event (send_stuck) and an error say so; later passes add none.
test('M2: a funding send in a block whose receipt never reads is held, never re-sent, and reported once', async () => {
  const s = setup();
  await insertFunding(db, { id: 13, mode: 'recipient' });
  const hash = await heldSend(s, fee, 'funding:13');
  s.world.land(hash);
  const receiptOf = s.world.handlers.eth_getTransactionReceipt;
  s.world.handlers.eth_getTransactionReceipt = ([h]) => (h === hash ? null : receiptOf([h]));
  const log = quietLog();
  const ctxs = { trading: s.ctx(trading), fee: s.ctx(fee) };
  const attempts = s.world.attempts.length;
  for (let i = 0; i < STUCK_AFTER + 2; i += 1) {
    const r = await recover({ db, ctxs, log, mayResend: () => true, poolInfo: s.world.poolInfo(), now: s.clock.now, config: s.config });
    assert.deepEqual([r.unsettled, r.abandoned], [1, []]);
  }
  assert.equal(s.world.attempts.length, attempts, 'never sent again');
  const row = await createSendsRepo(db).findSend({ cycleId: 'funding:13', leg: 'funding', step: 'to-owner' });
  assert.deepEqual([row.status, row.included.count, row.included.reported], ['sent', STUCK_AFTER + 2, true]);
  assert.equal((await db.collection('funding').findOne({ id: 13 })).status, 'running');
  const stuck = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'send_stuck');
  assert.equal(stuck.length, 1);
  assert.equal(log.lines.filter((l) => l.level === 'error' && /funding:13 .*in block .*no receipt/.test(l.message)).length, 1);
});

// N1 (final re-review): recovery reads a held send's receipt through the read RPC, so the advice
// names that one: READ_RPC_URL when it is set, else MONTRA_RPC_URL (where every read goes then).
test('N1: the send_stuck error names the RPC the receipts are read through', async () => {
  const stuckLine = async (env) => {
    await clearDatabase(db);
    const s = setup();
    await insertFunding(db, { id: 14, mode: 'recipient' });
    const hash = await heldSend(s, fee, 'funding:14');
    s.world.land(hash);
    const receiptOf = s.world.handlers.eth_getTransactionReceipt;
    s.world.handlers.eth_getTransactionReceipt = ([h]) => (h === hash ? null : receiptOf([h]));
    const log = quietLog();
    const config = liveConfig({ LIVE_SWAPS_ALLOWED: 'true', ...env });
    for (let i = 0; i < STUCK_AFTER; i += 1) await recover({ db, ctxs: { fee: s.ctx(fee) }, log, mayResend: () => true, poolInfo: s.world.poolInfo(), now: s.clock.now, config });
    const lines = log.lines.filter((l) => l.level === 'error').map((l) => l.message);
    assert.equal(lines.length, 1);
    return lines[0];
  };
  const plain = await stuckLine({});
  assert.match(plain, /point MONTRA_RPC_URL \(where the receipts are read\) at a node that returns its receipt/);
  const split = await stuckLine({ READ_RPC_URL: 'http://read.invalid' });
  assert.match(split, /point READ_RPC_URL \(where the receipts are read\) at a node that returns its receipt/);
  assert.doesNotMatch(split, /MONTRA_RPC_URL/);
});

// Review 2026-12-08 (keyless-fee-row-blocks): a held send of a wallet whose key this process does not
// load (live funding turned off in the environment leaves the fee key unloaded) is watched through the
// read RPC alone: its receipt settles it, and a confirmed drop releases it, as with the key. Nothing is
// ever signed or sent for it. Left unsettled it would block every live trade and burn for as long as
// the key stays away. Without a read RPC to look through, it is left alone as before.
test('a held send from a wallet with no key here is settled from its receipt through the read RPC, never re-sent', async () => {
  const s = setup();
  await insertFunding(db, { id: 15, mode: 'recipient' });
  const hash = await heldSend(s, fee, 'funding:15');
  s.world.land(hash);
  const log = quietLog();
  const r = await recover({ db, ctxs: { trading: s.ctx(trading) }, log, mayResend: () => true, read: s.world.rpc, now: s.clock.now });
  assert.deepEqual(r, { settled: 1, unsettled: 0, abandoned: [15] });
  assert.equal((await createSendsRepo(db).findSend({ cycleId: 'funding:15', leg: 'funding', step: 'to-owner' })).status, 'mined');
  assert.equal(s.world.attempts.length, 1, 'only the original broadcast');
  assert.equal((await db.collection('funding').findOne({ id: 15 })).status, 'failed');
});

test('a held send from a wallet with no key here, whose nonce the wallet\'s own later transaction used, is dropped once that holds a minute on', async () => {
  const s = setup();
  await insertFunding(db, { id: 16, mode: 'recipient' });
  // Bytes signed at nonce 0 and recorded, never broadcast (a refusal that may have been a send).
  const raw = await fee.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  const repo = createSendsRepo(db);
  await repo.recordSend({ cycleId: 'funding:16', leg: 'funding', step: 'claim', status: 'signed', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: fee.address });
  // The owner, by hand, sends from the same wallet at that nonce: it lands, and the held bytes never can.
  const mine = await fee.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 2n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await s.world.rpc.call('eth_sendRawTransaction', [mine]);
  const attempts = s.world.attempts.length;
  const log = quietLog();
  const keyless = () => recover({ db, ctxs: { trading: s.ctx(trading) }, log, mayResend: () => true, read: s.world.rpc, now: s.clock.now });
  let r = await keyless();
  assert.deepEqual([r.unsettled, r.abandoned], [1, []], 'suspected first, never dropped on one look');
  assert.ok(log.lines.some((l) => /funding:16/.test(l.message) && /no key for that wallet/.test(l.message) && /only watched/.test(l.message)));
  s.clock.advance(30_000);
  r = await keyless();
  assert.equal(r.unsettled, 1);
  s.clock.advance(31_000);
  r = await keyless();
  assert.deepEqual(r, { settled: 1, unsettled: 0, abandoned: [16] });
  const row = await repo.findSend({ cycleId: 'funding:16', leg: 'funding', step: 'claim' });
  assert.equal(row.status, 'dropped');
  assert.equal(s.world.attempts.length, attempts, 'nothing signed or sent for it');
  // Without the read RPC, nothing is looked at: as before.
  await clearDatabase(db);
  await insertFunding(db, { id: 17, mode: 'recipient' });
  await repo.recordSend({ cycleId: 'funding:17', leg: 'funding', step: 'claim', status: 'signed', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: fee.address });
  r = await recover({ db, ctxs: { trading: s.ctx(trading) }, log, now: s.clock.now });
  assert.equal(r.unsettled, 1);
});

// Review 2026-12-08 (KW-1): bytes that never reached the chain leave their nonce unused. Watched with
// no key, such a send never settles by itself, and nothing trades or burns meanwhile: the log names
// the wallet and the nonce, and what settles it.
test('a held send from a wallet with no key here, whose nonce is still unused, is logged with what settles it', async () => {
  const s = setup();
  await insertFunding(db, { id: 18, mode: 'recipient' });
  // Bytes signed at nonce 0 and recorded, never broadcast (a refusal that may have been a send).
  const raw = await fee.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await createSendsRepo(db).recordSend({ cycleId: 'funding:18', leg: 'funding', step: 'to-trading', status: 'signed', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: fee.address });
  const log = quietLog();
  const r = await recover({ db, ctxs: { trading: s.ctx(trading) }, log, mayResend: () => true, read: s.world.rpc, now: s.clock.now });
  assert.equal(r.unsettled, 1);
  const line = log.lines.find((l) => l.level === 'warn' && /funding:18/.test(l.message));
  assert.ok(line, JSON.stringify(log.lines));
  assert.match(line.message, /no key for that wallet .*only watched/);
  assert.match(line.message, /No live trade or burn goes until it settles/);
  assert.match(line.message, new RegExp(`another transaction from ${fee.address} at its nonce 0`, 'i'));
  assert.match(line.message, /a start with that wallet's key and its switch on sends it again/);
  assert.equal(s.world.attempts.length, 0, 'nothing signed or sent for it');
});

// Final checks review 2026-12-08: a cycle recovery abandons, with the claim's share stranded in the
// fee wallet, gets the log line a cycle that fails at once gets (README): the step it stopped at, and why.
test('a funding cycle recovery abandons is logged as failed at the step it stopped at, with why', async () => {
  const s = setup();
  const repo = createSendsRepo(db);
  const signed = (nonce, to) => fee.signTransaction({ type: 2, chainId: 99901, nonce, to, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await insertFunding(db, { id: 21, mode: 'recipient' });
  // The claim landed at nonce 0. The to-trading was signed at 1 and never reached the chain (the send
  // RPC hung up every time), and the owner's own send by hand then took nonce 1.
  const claimRaw = await signed(0, W.owner);
  await s.world.rpc.call('eth_sendRawTransaction', [claimRaw]);
  await repo.recordSend({ cycleId: 'funding:21', leg: 'funding', step: 'claim', status: 'mined', hash: keccak256(claimRaw), nonce: 0, dryRun: false, from: fee.address });
  const transferRaw = await signed(1, trading.address);
  await repo.recordSend({ cycleId: 'funding:21', leg: 'funding', step: 'to-trading', status: 'signed', raw: transferRaw, hash: keccak256(transferRaw), nonce: 1, dryRun: false, from: fee.address });
  await updateFunding(db, 21, {
    steps: [{ name: 'claim', hash: keccak256(claimRaw), status: 'mined' }, { name: 'to-trading', hash: keccak256(transferRaw), status: 'held' }],
    error: 'socket hang up (a send may still land; it is settled on a later tick)',
  });
  await s.world.rpc.call('eth_sendRawTransaction', [await signed(1, W.stranger)]);
  const log = quietLog();
  const ctxs = { trading: s.ctx(trading), fee: s.ctx(fee) };
  assert.deepEqual((await recover({ db, ctxs, log, now: s.clock.now })).abandoned, [], 'suspected dropped first');
  s.clock.advance(60_000);
  assert.deepEqual((await recover({ db, ctxs, log, now: s.clock.now })).abandoned, [21]);
  const lines = log.lines.filter((l) => /^funding cycle 21 /.test(l.message));
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(lines[0].level, 'warn');
  assert.match(lines[0].message, /^funding cycle 21 failed at its to-trading step: socket hang up \(a send may still land; it is settled on a later tick\); interrupted before it finished; abandoned once its sends were settled\./);
  assert.equal(s.world.attempts.filter((x) => x.tx.to === trading.address).length, 0, 'nothing was sent to the trading wallet');
});
