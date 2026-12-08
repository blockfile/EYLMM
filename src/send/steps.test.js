'use strict';
// runStep, settleSend and friends on a fake Montra. Adapted from moontra's src/chain/legs.test.js
// and swaps.test.js: the same rules, on plain steps instead of moontra's legs. Cycle ids are
// ELYMM's strings (`trade:<id>`, `funding:<id>`).
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, Transaction, toQuantity } = require('ethers');
const { A, TEST_KEY, montraWorld, testContext, memorySends } = require('../../test/helpers/montra');
const { liveWorld, W } = require('../../test/helpers/liveWorld');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { fakeClock } = require('../../test/helpers/clock');
const { HOOK, TOKEN, ALL_ERRORS } = require('../montra/abi');
const { buildTransfer, buildBuy, buildApprove, buildHypeTransfer } = require('../montra/trade');
const { RpcError } = require('../rpc/client');
const { runStep, settleSend, observeSend, heldRow, ledgerSignature, findLogs, refuseZeroQuote, LegError, ZERO_QUOTE } = require('./steps');

const wallet = new Wallet(TEST_KEY);
function setup(opts = {}, { dryRun = false } = {}) {
  const world = montraWorld({ wallet: wallet.address, ...opts });
  const repo = memorySends();
  const clock = fakeClock();
  const ctx = testContext({ world, wallet, repo, clock, dryRun });
  return { world, repo, ctx, clock };
}
// A step any wallet can send: the token's distribute(), as funding does in splitter mode.
const KEY = (cycleId) => ({ cycleId, leg: 'funding', step: 'distribute' });
const distributeStep = (ctx, cycleId, extra = {}) => runStep(ctx, { ...KEY(cycleId), kind: 'trade', cap: 300000n, build: async () => ({ to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n }), ...extra });
const row = (repo, cycleId) => repo.findSend(KEY(cycleId));
async function signedRaw(nonce = 0) {
  const raw = await wallet.signTransaction({ type: 2, chainId: 99901, nonce, to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n, gasLimit: 300000n, maxPriorityFeePerGas: 0n, maxFeePerGas: 10n ** 9n });
  return { raw, hash: Transaction.from(raw).hash };
}
// Any other use of the key at that nonce: a plain HYPE send to itself.
const signedSelf = (nonce) => wallet.signTransaction({ type: 2, chainId: 99901, nonce, to: wallet.address, data: '0x', value: 0n, gasLimit: 21000n, maxPriorityFeePerGas: 0n, maxFeePerGas: 10n ** 9n });
const statuses = (repo) => {
  const seen = [];
  const inner = repo.recordSend;
  repo.recordSend = async (r) => { seen.push(r.status); return inner(r); };
  return seen;
};

test('a live step is sent with tip 0, recorded mined, and a second run re-reads its receipt instead of sending again', async () => {
  const { world, ctx, repo } = setup();
  const first = await distributeStep(ctx, 'funding:1');
  assert.equal(first.resumed, false);
  assert.equal(world.sent[0].tx.maxPriorityFeePerGas, 0n);
  assert.equal((await row(repo, 'funding:1')).status, 'mined');
  const again = await distributeStep(ctx, 'funding:1', { build: async () => { throw new Error('must not build'); } });
  assert.equal(world.sent.length, 1);
  assert.equal(again.resumed, true);
  assert.equal(again.hash, first.hash);
});

test('signed bytes left by a crash are re-sent exactly, never re-signed', async () => {
  const { world, ctx, repo } = setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:2'), status: 'signed', raw, hash, nonce: 0, dryRun: false });
  const r = await distributeStep(ctx, 'funding:2', { build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal(world.attempts[0].raw, raw);
  assert.equal((await row(repo, 'funding:2')).status, 'mined');
});

test('the live gas limit is the estimate plus 30%', async () => {
  const { world, ctx } = setup();
  await distributeStep(ctx, 'funding:3', { cap: 999999n });
  assert.equal(world.sent[0].tx.gasLimit, 78000n); // fakeChain estimates 60,000
});

test('a dry run signs with the cap as its gas limit, broadcasts nothing, and is named dry_ in the ledger', async () => {
  const { world, ctx, repo } = setup({}, { dryRun: true });
  const real = ctx.sender.send;
  let signed;
  ctx.sender = { ...ctx.sender, send: async (a) => (signed = await real(a)) };
  const r = await distributeStep(ctx, 'funding:4', { cap: 123456n });
  assert.equal(r.dryRun, true);
  assert.equal(Transaction.from(signed.raw).gasLimit, 123456n);
  assert.equal(world.attempts.length, 0);
  assert.match(ledgerSignature(r), /^dry_0x[0-9a-f]{64}$/);
  assert.equal((await row(repo, 'funding:4')).dry_run, 1);
});

test('a failure after broadcast (recordSend throws on sent) leaves the row signed and the error maybeSent', async () => {
  const { ctx, repo } = setup();
  const inner = repo.recordSend;
  repo.recordSend = async (r) => { if (r.status === 'sent') throw new Error('mongo down'); return inner(r); };
  await assert.rejects(distributeStep(ctx, 'funding:10'), (e) => e.maybeSent === true && /mongo down/.test(e.message));
  assert.equal((await row(repo, 'funding:10')).status, 'signed');
});

test('a prior reverted send throws LegError and sends nothing', async () => {
  const { world, ctx, repo } = setup();
  await repo.recordSend({ ...KEY('funding:11'), status: 'reverted', hash: '0x' + '11'.repeat(32), dryRun: false });
  await assert.rejects(distributeStep(ctx, 'funding:11'), (e) => e instanceof LegError && /reverted/.test(e.message));
  assert.equal(world.attempts.length, 0);
});

test('a prior sent row with raw is re-sent with the identical bytes', async () => {
  const { world, ctx, repo } = setup();
  const { raw, hash } = await signedRaw();
  await repo.recordSend({ ...KEY('funding:12'), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  const r = await distributeStep(ctx, 'funding:12', { build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal(r.resumed, true);
  assert.equal(world.attempts[0].raw, raw);
});

test('a prior refused row is built and sent fresh', async () => {
  const { world, ctx, repo } = setup();
  await repo.recordSend({ ...KEY('funding:13'), status: 'refused', hash: null, dryRun: false, error: 'no' });
  const r = await distributeStep(ctx, 'funding:13');
  assert.equal(r.resumed, false);
  assert.equal(world.sent.length, 1);
  assert.equal((await row(repo, 'funding:13')).status, 'mined');
});

test('a prior dry-run row does not stop a live send', async () => {
  const { world, ctx, repo } = setup();
  await repo.recordSend({ ...KEY('funding:14'), status: 'signed', hash: '0x' + '22'.repeat(32), nonce: 0, dryRun: true });
  await distributeStep(ctx, 'funding:14');
  assert.equal(world.sent.length, 1);
});

test('a live row that cannot be resumed is not rebuilt; the error is maybeSent', async () => {
  const { world, ctx, repo } = setup();
  await repo.recordSend({ ...KEY('funding:15'), status: 'sent', hash: '0x' + '33'.repeat(32), nonce: 0, dryRun: false }); // no raw
  await assert.rejects(distributeStep(ctx, 'funding:15'), (e) => e instanceof LegError && e.maybeSent === true && /cannot tell/.test(e.message));
  assert.equal(world.attempts.length, 0);
});

test('a resume that fails after the bytes are out is marked maybeSent', async () => {
  const { ctx, repo } = setup();
  const { raw, hash } = await signedRaw();
  await repo.recordSend({ ...KEY('funding:16'), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  ctx.sender = { resend: async () => { throw new Error('link down'); } };
  await assert.rejects(distributeStep(ctx, 'funding:16'), (e) => e.maybeSent === true && /link down/.test(e.message));
});

test('a mined row whose receipt cannot be re-read is marked maybeSent', async () => {
  const { ctx, repo } = setup();
  await repo.recordSend({ ...KEY('funding:17'), status: 'mined', hash: '0x' + '44'.repeat(32), dryRun: false });
  await assert.rejects(distributeStep(ctx, 'funding:17'), (e) => e.maybeSent === true && /no receipt/.test(e.message));
});

test('a dry run never touches a live row', async () => {
  const { world, ctx, repo } = setup({}, { dryRun: true });
  await repo.recordSend({ ...KEY('funding:18'), status: 'sent', raw: '0x01', hash: '0x' + '55'.repeat(32), nonce: 3, dryRun: false });
  const before = { ...(await row(repo, 'funding:18')) };
  await assert.rejects(distributeStep(ctx, 'funding:18'), (e) => e.maybeSent === true && /a dry run must not touch it/.test(e.message));
  assert.deepEqual(await row(repo, 'funding:18'), before);
  assert.equal(world.attempts.length, 0);
});

test('an estimate that reverts with a decodable error is a LegError naming it, with no ledger row', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const data = ALL_ERRORS.encodeErrorResult('NotRecipient');
  const rpc = overlayRpc(world.rpc, { eth_estimateGas: async () => { throw new RpcError({ code: 3, message: 'execution reverted', data }); } });
  const repo = memorySends();
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo });
  await assert.rejects(distributeStep(ctx, 'funding:20'), (e) => e instanceof LegError && /NotRecipient/.test(e.message) && !e.maybeSent);
  assert.equal(repo.rows.size, 0);
  assert.equal(world.attempts.length, 0);
});

test('an estimate that fails without a revert says it could not estimate', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const rpc = overlayRpc(world.rpc, { eth_estimateGas: async () => { throw new Error('timeout'); } });
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo: memorySends() });
  await assert.rejects(distributeStep(ctx, 'funding:21'), (e) => e instanceof LegError && /could not estimate gas/.test(e.message));
});

test('a refusal before broadcast is recorded refused and rethrown', async () => {
  const { ctx, repo } = setup({ onSend: () => { throw new RpcError({ code: -32005, message: 'refused', data: { montra: 'scope' } }); } });
  await assert.rejects(distributeStep(ctx, 'funding:22'), (e) => e.action === 'permanent' && e.code === 'scope' && !e.maybeSent);
  const r = await row(repo, 'funding:22');
  assert.equal(r.status, 'refused');
  assert.match(r.error, /scope/);
});

// Rehearsal 2026-12-08: a claim refused at the nonce the owner had just used by hand was recorded
// with nonce null.
test('a send refused at a known nonce is recorded refused with that nonce', async () => {
  const { ctx, repo } = setup({ onSend: () => { throw new RpcError({ code: -32003, message: 'Transaction rejected: nonce too low' }); } });
  await assert.rejects(distributeStep(ctx, 'funding:24'), (e) => e.action === 'reread-nonce' && !e.maybeSent);
  const r = await row(repo, 'funding:24');
  assert.equal(r.status, 'refused');
  assert.equal(r.nonce, 0);
  assert.match(r.error, /nonce 0 .*nothing was sent/);
});

// ---- held bytes whose nonce another transaction took: suspected first, dropped 60 s later ----

test('held bytes whose nonce another transaction took are suspect first, dropped only 60 s later, then built fresh once', async () => {
  const { world, ctx, repo, clock } = setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:30'), status: 'signed', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]); // lands at nonce 0
  const seen = statuses(repo);
  await assert.rejects(distributeStep(ctx, 'funding:30'), (e) => e.maybeSent === true && /looks dropped/.test(e.message) && e.hash === hash);
  let held = await row(repo, 'funding:30');
  assert.equal(held.status, 'signed');
  assert.equal(held.drop_suspect.hash, hash);
  assert.equal(held.drop_suspect.count, 1);
  assert.equal(held.drop_suspect.at, new Date(clock.now()).toISOString());
  assert.deepEqual(seen, []);
  clock.advance(59_000);
  await assert.rejects(distributeStep(ctx, 'funding:30'), (e) => e.maybeSent === true && /looks dropped/.test(e.message));
  assert.equal((await row(repo, 'funding:30')).status, 'signed');
  assert.equal(world.sent.length, 1, 'only the other transaction');
  clock.advance(1_000);
  const r = await distributeStep(ctx, 'funding:30');
  assert.equal(seen[0], 'dropped');
  assert.notEqual(r.hash, hash);
  assert.equal(r.resumed, false);
  assert.ok(!world.attempts.some((a) => a.raw === raw), 'the dead bytes are never re-sent');
  assert.equal(world.sent.find((s) => s.hash === r.hash).tx.nonce, 1);
  assert.equal(world.sent.length, 2);
  held = await row(repo, 'funding:30');
  assert.equal(held.status, 'mined');
  assert.match(held.note, /dropped/);
  assert.match(held.note, new RegExp(hash));
  assert.equal(held.drop_suspect, undefined, 'the suspicion is cleared with the drop');
});

test('bytes the node still knows (pending) are never suspect; they are re-sent identically', async () => {
  const { world, ctx, repo } = setup({ onSend: () => ({ receipt: false }) });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:35'), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [raw]); // taken, pending, no receipt yet
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(1)]);
  world.land(world.sent[1].hash); // a later nonce lands: the mined count (2) is past ours, but ours is pending
  await assert.rejects(distributeStep(ctx, 'funding:35', { build: async () => { throw new Error('must not build'); } }), (e) => e.maybeSent === true);
  const r = await row(repo, 'funding:35');
  assert.equal(r.drop_suspect, undefined);
  assert.notEqual(r.status, 'dropped');
  assert.ok(world.attempts.filter((a) => a.raw === raw).length >= 2, 'the identical bytes were re-sent');
});

test('a suspicion is cleared when the node knows the transaction again', async () => {
  const { world, ctx, repo, clock } = setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:36'), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [raw]); // it landed...
  const lag = { receipt: true, tx: true };
  const lagging = overlayRpc(world.rpc, {
    eth_getTransactionReceipt: async (p, next) => (lag.receipt && p[0] === hash ? null : next()),
    eth_getTransactionByHash: async (p, next) => (lag.tx && p[0] === hash ? null : next()),
  });
  const ctx2 = testContext({ world: { ...world, rpc: lagging }, wallet, repo, clock });
  await assert.rejects(distributeStep(ctx2, 'funding:36'), (e) => e.maybeSent === true && /looks dropped/.test(e.message)); // ...but this node has neither
  assert.equal((await row(repo, 'funding:36')).drop_suspect.hash, hash);
  clock.advance(61_000);
  lag.tx = false; // the node knows it now, the receipt read still lags
  await assert.rejects(distributeStep(ctx2, 'funding:36', { build: async () => { throw new Error('must not build'); } }), (e) => e.maybeSent === true);
  assert.equal((await row(repo, 'funding:36')).drop_suspect, undefined, 'cleared');
  lag.receipt = false;
  const r = await distributeStep(ctx, 'funding:36', { build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal((await row(repo, 'funding:36')).status, 'mined');
});

test('a suspicion recorded for other bytes does not count for new ones', async () => {
  const { world, ctx, repo, clock } = setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:37'), status: 'signed', raw, hash, nonce: 0, dryRun: false });
  await repo.markDropSuspect(KEY('funding:37'), { at: new Date(clock.now() - 3_600_000).toISOString(), count: 1, hash: '0x' + '77'.repeat(32) });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]);
  await assert.rejects(distributeStep(ctx, 'funding:37'), (e) => e.maybeSent === true && /looks dropped/.test(e.message));
  const r = await row(repo, 'funding:37');
  assert.equal(r.status, 'signed', 'not dropped on an old suspicion of other bytes');
  assert.equal(r.drop_suspect.hash, hash);
});

test('a transaction-by-hash read that fails leaves the step unfinished, never dropped', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const rpc = overlayRpc(world.rpc, { eth_getTransactionByHash: async () => { throw new Error('tx read failed'); } });
  const repo = memorySends();
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:38'), status: 'signed', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]);
  await assert.rejects(distributeStep(ctx, 'funding:38'), (e) => e.maybeSent === true && /tx read failed/.test(e.message));
  const r = await row(repo, 'funding:38');
  assert.equal(r.status, 'signed');
  assert.equal(r.drop_suspect, undefined);
});

test('held bytes that landed themselves are settled from their receipt, not dropped', async () => {
  const { world, ctx, repo } = setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:31'), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [raw]); // our own bytes took nonce 0
  const r = await distributeStep(ctx, 'funding:31', { build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal(r.resumed, true);
  assert.equal((await row(repo, 'funding:31')).status, 'mined');
});

test('a nonce count that cannot be read leaves the step unfinished, never dropped', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const rpc = overlayRpc(world.rpc, { eth_getTransactionCount: async (p, next) => { if (p[1] === 'latest') throw new Error('link down'); return next(); } });
  const repo = memorySends();
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:32'), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await assert.rejects(distributeStep(ctx, 'funding:32'), (e) => e.maybeSent === true && /link down/.test(e.message));
  assert.equal((await row(repo, 'funding:32')).status, 'sent');
  assert.equal(world.attempts.length, 0);
});

test('a receipt that cannot be re-read after the count leaves the step unfinished, never dropped', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const rpc = overlayRpc(world.rpc, { eth_getTransactionReceipt: async () => { throw new Error('receipt read failed'); } });
  const repo = memorySends();
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('funding:33'), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]);
  await assert.rejects(distributeStep(ctx, 'funding:33'), (e) => e.maybeSent === true && /receipt read failed/.test(e.message));
  assert.equal((await row(repo, 'funding:33')).status, 'sent');
});

test('a dropped row moved nothing, so it is built and sent fresh like a refused one', async () => {
  const { world, ctx, repo } = setup();
  await repo.recordSend({ ...KEY('funding:34'), status: 'dropped', hash: '0x' + '66'.repeat(32), nonce: 0, dryRun: false });
  const r = await distributeStep(ctx, 'funding:34');
  assert.equal(r.resumed, false);
  assert.equal(world.sent.length, 1);
  assert.equal((await row(repo, 'funding:34')).status, 'mined');
});

// moontra's probe N2: a landed transfer whose receipt is read from a node a block behind.
const TKEY = { cycleId: 'funding:9', leg: 'funding', step: 'transfer' };
const transferStep = (ctx) => runStep(ctx, { ...TKEY, kind: 'transfer', cap: 100000n, build: async () => buildTransfer({ token: A.montra, to: A.dead, amount: 700n }) });
async function heldTransfer() {
  let hold = true;
  const world = montraWorld({ wallet: wallet.address, onSend: (rec) => (hold && rec.tx.to === A.montra ? { receipt: false } : null) });
  world.setBalance(A.montra, wallet.address, 2000n);
  const repo = memorySends();
  const clock = fakeClock();
  await assert.rejects(transferStep(testContext({ world, wallet, repo, clock })), (e) => e.maybeSent === true);
  const held = await repo.findSend(TKEY);
  assert.equal(held.status, 'sent');
  hold = false;
  world.land(held.hash); // it LANDED: the up-to-date node's count is now nonce + 1
  const transfers = () => world.sent.filter((s) => s.tx.to === A.montra && TOKEN.parseTransaction({ data: s.tx.data }).name === 'transfer');
  return { world, repo, clock, held, transfers };
}

test('a landed transfer whose receipt read lags is never dropped and never paid twice', async () => {
  const { world, repo, clock, held, transfers } = await heldTransfer();
  let lagged = false;
  const read = overlayRpc(world.rpc, { eth_getTransactionReceipt: async (p, next) => {
    if (!lagged && p[0] === held.hash) { lagged = true; return null; }
    return next();
  } });
  const r = await transferStep(testContext({ world: { ...world, rpc: read }, wallet, repo, clock }));
  assert.equal(transfers().length, 1, 'paid once');
  assert.equal(r.hash, held.hash);
  const settled = await repo.findSend(TKEY);
  assert.equal(settled.status, 'mined');
  assert.equal(settled.drop_suspect, undefined);
});

test('receipt and transaction both read from a lagging node: suspect, then settled mined, never re-signed', async () => {
  const { world, repo, clock, held, transfers } = await heldTransfer();
  let lagging = true;
  const read = overlayRpc(world.rpc, {
    eth_getTransactionReceipt: async (p, next) => (lagging && p[0] === held.hash ? null : next()),
    eth_getTransactionByHash: async (p, next) => (lagging && p[0] === held.hash ? null : next()),
  });
  const ctx = testContext({ world: { ...world, rpc: read }, wallet, repo, clock });
  await assert.rejects(transferStep(ctx), (e) => e.maybeSent === true && /looks dropped/.test(e.message));
  assert.equal((await repo.findSend(TKEY)).status, 'sent');
  clock.advance(61_000);
  lagging = false; // the node has caught up by the confirming resume
  await transferStep(ctx);
  const settled = await repo.findSend(TKEY);
  assert.equal(settled.status, 'mined');
  assert.equal(settled.hash, held.hash);
  assert.equal(transfers().length, 1, 'paid once');
});

// An allowlist change since the bytes were signed: the guard refuses to re-send them, but a receipt
// (or a confirmed drop) still settles the row, by reads only.
const { NotAllowedError } = require('./allowlist');
const REFUSING = Object.freeze({ check() { throw new NotAllowedError('LaunchRouter: only swapExactIn (got distribute)'); } });
async function heldUnderRefusingList(cycleId) {
  const { world, repo, clock } = setup();
  const ctx = testContext({ world, wallet, repo, clock, allowlist: REFUSING });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY(cycleId), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  return { world, repo, ctx, raw, hash };
}

test('a held row the current allowlist refuses is still settled by its receipt, and never broadcast', async () => {
  const { world, repo, ctx, raw, hash } = await heldUnderRefusingList('trade:50');
  await world.rpc.call('eth_sendRawTransaction', [raw]); // it landed long ago
  const before = world.attempts.length;
  const out = await settleSend(ctx, await row(repo, 'trade:50'));
  assert.equal(out.hash, hash);
  assert.ok(out.receipt);
  assert.equal((await row(repo, 'trade:50')).status, 'mined');
  assert.equal(world.attempts.length, before, 'nothing was broadcast');
});

test('a held row the allowlist refuses, with no receipt and no drop verdict, stays maybe-sent and broadcasts nothing', async () => {
  const { world, repo, ctx } = await heldUnderRefusingList('trade:51');
  await assert.rejects(settleSend(ctx, await row(repo, 'trade:51')), (e) => e.maybeSent === true && /only swapExactIn/.test(e.message));
  assert.equal((await row(repo, 'trade:51')).status, 'sent');
  assert.equal(world.attempts.length, 0);
});

// ---- a trade's swap past its signed deadline: expired unsent (review 2026-12-08) ----
// A swap whose bytes never reached the chain was re-sent only past its deadline (after the sender's
// 60 s confirm wait, or by a process that took the lock after the 60 s lease), LaunchRouter refused
// it Expired, and the row stayed held for good: every live trade, funding cycle and burn with it.
// Past its deadline a swap can never fill, whatever its bytes do (at worst they are mined as a
// reverted no-op). So a trade's swap past its signed deadline, with its nonce unused and no node
// knowing it, goes the drop's two phases and is then recorded dropped, expired unsent. Nothing else.

const E18 = 10n ** 18n;
// One Montra pool on a fake Elysium whose blocks follow the clock, and a funded trading wallet.
function swapSetup() {
  const clock = fakeClock(1_800_000_000_000);
  const world = liveWorld({ now: clock.now });
  world.setHype(wallet.address, 1000n * E18);
  const repo = memorySends();
  return { clock, world, repo, ctx: testContext({ world, wallet, repo, clock }) };
}
const SWAP = (id) => ({ cycleId: `trade:${id}`, leg: 'swap', step: 'swap' });
// Bytes signed at `nonce`, recorded signed under `key` and never broadcast: unless `body` is given, a
// buy of 1 HYPE with a deadline 60 s after the latest block, as liveSwap builds a trade's swap.
async function heldBytes(s, key, { nonce = 0, body = null } = {}) {
  const pool = s.world.poolInfo();
  const deadline = s.world.timeOf(s.world.head()) + 60;
  const tx = body || buildBuy({ router: W.router, key: pool.key, quoteIsCurrency0: pool.quoteIsCurrency0, quote: pool.quote, amountIn: E18, minOut: 1n, recipient: wallet.address, deadline: BigInt(deadline) });
  const raw = await wallet.signTransaction({ type: 2, chainId: 99901, nonce, to: tx.to, data: tx.data, value: tx.value, gasLimit: 350000n, maxPriorityFeePerGas: 0n, maxFeePerGas: 10n ** 9n });
  const hash = Transaction.from(raw).hash;
  await s.repo.recordSend({ ...key, status: 'signed', raw, hash, nonce, dryRun: false, from: wallet.address });
  return { raw, hash, deadline };
}
const settleRow = async (s, key, ctx = s.ctx) => settleSend(ctx, await s.repo.findSend(key));
const observeRow = async (s, key) => observeSend(s.ctx, await s.repo.findSend(key));
const EXPIRED_WAIT = /looks expired unsent/;

test('a held swap past its deadline, its nonce unused and no node knowing it, is suspected, then recorded dropped as expired unsent a minute on, and never re-sent', async () => {
  const s = swapSetup();
  const { hash, deadline } = await heldBytes(s, SWAP(70));
  s.clock.advance(75_000); // a 15 s send timeout and the sender's 60 s confirm wait: past the 60 s deadline
  await assert.rejects(settleRow(s, SWAP(70)), (e) => e.maybeSent === true && e.hash === hash && EXPIRED_WAIT.test(e.message));
  let row = await s.repo.findSend(SWAP(70));
  assert.equal(row.status, 'signed');
  assert.deepEqual([row.drop_suspect.hash, row.drop_suspect.at, row.drop_suspect.expired.deadline], [hash, new Date(s.clock.now()).toISOString(), deadline]);
  s.clock.advance(59_000);
  await assert.rejects(settleRow(s, SWAP(70)), (e) => e.maybeSent === true && EXPIRED_WAIT.test(e.message));
  assert.equal((await s.repo.findSend(SWAP(70))).status, 'signed', 'never on a suspicion under a minute old');
  s.clock.advance(1_000);
  assert.deepEqual(await settleRow(s, SWAP(70)), { dropped: true, expired: true });
  row = await s.repo.findSend(SWAP(70));
  assert.equal(row.status, 'dropped');
  assert.match(row.note, /^expired unsent: /);
  assert.match(row.note, new RegExp(hash));
  assert.equal(row.drop_suspect, undefined, 'the suspicion goes with the verdict');
  assert.equal(s.world.attempts.length, 0, 'never re-sent past its deadline');
});

test('observed only (its switch off, or the agent killed), an expired swap is recorded dropped the same way, by reads alone', async () => {
  const s = swapSetup();
  await heldBytes(s, SWAP(71));
  s.clock.advance(75_000);
  assert.equal(await observeRow(s, SWAP(71)), null, 'suspected first');
  s.clock.advance(60_000);
  assert.deepEqual(await observeRow(s, SWAP(71)), { dropped: true, expired: true });
  assert.equal((await s.repo.findSend(SWAP(71))).status, 'dropped');
  assert.equal(s.world.attempts.length, 0);
});

test('a leg resuming a swap that expired unsent fails as moved nothing: it is never built again from its stale decision', async () => {
  const s = swapSetup();
  await heldBytes(s, SWAP(72));
  s.clock.advance(75_000);
  const resume = () => runStep(s.ctx, { ...SWAP(72), kind: 'trade', cap: 350000n, build: async () => { throw new Error('must not build'); } });
  await assert.rejects(resume(), (e) => e.maybeSent === true && EXPIRED_WAIT.test(e.message));
  s.clock.advance(60_000);
  await assert.rejects(resume(), (e) => e instanceof LegError && !e.maybeSent && /expired unsent/.test(e.message) && /never built again/.test(e.message));
  assert.equal((await s.repo.findSend(SWAP(72))).status, 'dropped');
  assert.equal(s.world.attempts.length, 0, 'nothing sent: neither the dead bytes nor new ones');
});

// The read node a block behind: the account's count, the receipt and the transaction as `lag` says.
function behind(s, hash, lag) {
  const rpc = overlayRpc(s.world.rpc, {
    eth_getTransactionCount: async (p, next) => (lag.count && p[1] === 'latest' ? '0x0' : next()),
    eth_getTransactionReceipt: async (p, next) => (lag.receipt && p[0] === hash ? null : next()),
    eth_getTransactionByHash: async (p, next) => (lag.receipt && p[0] === hash ? null : next()),
  });
  return testContext({ world: { ...s.world, rpc }, wallet, repo: s.repo, clock: s.clock });
}

test('a swap that landed in time is never recorded expired, though a node a block behind first shows its nonce unused and no receipt', async () => {
  const s = swapSetup();
  const { raw, hash } = await heldBytes(s, SWAP(73));
  await s.world.rpc.call('eth_sendRawTransaction', [raw]); // it landed, before its deadline
  s.clock.advance(75_000);
  const lag = { count: true, receipt: true };
  const ctx = behind(s, hash, lag);
  await assert.rejects(settleRow(s, SWAP(73), ctx), (e) => e.maybeSent === true && EXPIRED_WAIT.test(e.message));
  s.clock.advance(61_000);
  lag.count = false;
  lag.receipt = false; // caught up by the confirming look
  assert.equal((await settleRow(s, SWAP(73), ctx)).hash, hash);
  const row = await s.repo.findSend(SWAP(73));
  assert.deepEqual([row.status, row.drop_suspect], ['mined', undefined]);
  assert.equal(s.world.sent.length, 1, 'filled once');
});

test('a swap that landed, whose receipt shows up while the count still lags, is settled mined, never recorded expired', async () => {
  const s = swapSetup();
  const { raw, hash } = await heldBytes(s, SWAP(74));
  await s.world.rpc.call('eth_sendRawTransaction', [raw]);
  s.clock.advance(75_000);
  const lag = { count: true, receipt: true };
  const ctx = behind(s, hash, lag);
  await assert.rejects(settleRow(s, SWAP(74), ctx), (e) => e.maybeSent === true && EXPIRED_WAIT.test(e.message));
  lag.receipt = false; // the receipt shows up; the count is still a block behind
  assert.equal((await settleRow(s, SWAP(74), ctx)).hash, hash);
  const row = await s.repo.findSend(SWAP(74));
  assert.deepEqual([row.status, row.drop_suspect], ['mined', undefined]);
});

test('a suspicion counts only for the rule that made it: a swap that landed, whose count catches up while its receipt still lags, is suspected afresh and never dropped on the expiry\'s suspicion', async () => {
  const s = swapSetup();
  const { raw, hash } = await heldBytes(s, SWAP(81));
  await s.world.rpc.call('eth_sendRawTransaction', [raw]);
  s.clock.advance(75_000);
  const lag = { count: true, receipt: true };
  const ctx = behind(s, hash, lag);
  await assert.rejects(settleRow(s, SWAP(81), ctx), (e) => e.maybeSent === true && EXPIRED_WAIT.test(e.message));
  s.clock.advance(61_000);
  lag.count = false; // the count has caught up; the receipt and the transaction still lag
  await assert.rejects(settleRow(s, SWAP(81), ctx), (e) => e.maybeSent === true && /looks dropped/.test(e.message));
  let row = await s.repo.findSend(SWAP(81));
  assert.equal(row.status, 'signed');
  assert.equal(row.drop_suspect.expired, undefined, 'a drop\'s own suspicion, from now');
  lag.receipt = false;
  assert.equal((await settleRow(s, SWAP(81), ctx)).hash, hash);
  row = await s.repo.findSend(SWAP(81));
  assert.deepEqual([row.status, row.drop_suspect], ['mined', undefined]);
});

test('a swap that landed, its nonce used and its receipt read, is settled at once: never suspected, never expired', async () => {
  const s = swapSetup();
  const { raw, hash } = await heldBytes(s, SWAP(75));
  await s.world.rpc.call('eth_sendRawTransaction', [raw]);
  s.clock.advance(3_600_000);
  assert.equal((await settleRow(s, SWAP(75))).hash, hash);
  const row = await s.repo.findSend(SWAP(75));
  assert.deepEqual([row.status, row.drop_suspect], ['mined', undefined]);
  assert.equal(s.world.sent.length, 1);
});

test('only a trade\'s swap is ever recorded expired: an approval, a transfer, a claim, a burn, other bytes under a swap\'s key, and a swap under another key are re-sent as before', async () => {
  const poolId = liveWorld().pool.poolId;
  const cases = [
    ['an approval', { cycleId: 'trade:76', leg: 'swap', step: 'approve' }, buildApprove({ token: W.token, spender: W.router, amount: E18 })],
    ['a transfer', { cycleId: 'funding:76', leg: 'funding', step: 'to-trading' }, buildHypeTransfer({ to: W.owner, amount: 1n })],
    ['a claim', { cycleId: 'funding:77', leg: 'funding', step: 'claim' }, { to: W.hook, data: HOOK.encodeFunctionData('claim', [poolId, wallet.address]), value: 0n }],
    ['a burn', { cycleId: 'burn:76', leg: 'burn', step: 'burn' }, { to: W.token, data: TOKEN.encodeFunctionData('burn', [1n]), value: 0n }],
    ['a transfer under a swap\'s key', SWAP(76), buildHypeTransfer({ to: W.owner, amount: 1n })],
    ['a swap under a funding key', { cycleId: 'funding:78', leg: 'funding', step: 'swap' }, null],
  ];
  for (const [what, key, body] of cases) {
    const s = swapSetup();
    const { raw } = await heldBytes(s, key, { body });
    s.clock.advance(3_600_000);
    await settleRow(s, key).catch(() => null); // refused or not, as the chain says
    const row = await s.repo.findSend(key);
    assert.ok(s.world.attempts.some((x) => x.raw === raw), `${what}: re-sent as before`);
    assert.notEqual(row.status, 'dropped', what);
    assert.equal(row.drop_suspect, undefined, what);
  }
});

test('a latest-block read that fails is no verdict: the held swap is neither suspected nor re-sent', async () => {
  const s = swapSetup();
  await heldBytes(s, SWAP(79));
  s.clock.advance(75_000);
  const rpc = overlayRpc(s.world.rpc, { eth_getBlockByNumber: async () => { throw new Error('block read failed'); } });
  const ctx = testContext({ world: { ...s.world, rpc }, wallet, repo: s.repo, clock: s.clock });
  await assert.rejects(settleRow(s, SWAP(79), ctx), (e) => e.maybeSent === true && /block read failed/.test(e.message));
  const row = await s.repo.findSend(SWAP(79));
  assert.deepEqual([row.status, row.drop_suspect], ['signed', undefined]);
  assert.equal(s.world.attempts.length, 0);
});

test('a re-send refused Expired is no verdict by itself: while the read node\'s latest block is not past the deadline, the row stays held as before', async () => {
  const s = swapSetup();
  const { raw } = await heldBytes(s, SWAP(80));
  s.clock.advance(61_000); // the sequencer's block is 1 s past the deadline
  const lag = { on: true }; // the read node's latest block is one behind: at the deadline, not past it
  const rpc = overlayRpc(s.world.rpc, { eth_getBlockByNumber: async (p, next) => {
    const b = await next();
    return lag.on && b ? { ...b, number: toQuantity(BigInt(b.number) - 1n), timestamp: toQuantity(BigInt(b.timestamp) - 1n) } : b;
  } });
  const ctx = testContext({ world: { ...s.world, rpc }, wallet, repo: s.repo, clock: s.clock });
  await assert.rejects(settleRow(s, SWAP(80), ctx), (e) => e.maybeSent === true && e.revert && e.revert.name === 'Expired');
  const row = await s.repo.findSend(SWAP(80));
  assert.deepEqual([row.status, row.drop_suspect], ['signed', undefined]);
  lag.on = false;
  await assert.rejects(settleRow(s, SWAP(80), ctx), (e) => e.maybeSent === true && EXPIRED_WAIT.test(e.message));
  assert.equal(s.world.attempts.filter((x) => x.raw === raw).length, 1, 'not re-sent once its deadline reads as past');
});

// ---- the helpers beside runStep ----

test('settleSend settles an orphaned held row by its own bytes and never builds', async () => {
  const { world, ctx, repo } = setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ ...KEY('trade:40'), status: 'sent', raw, hash, nonce: 0, dryRun: false });
  const out = await settleSend(ctx, await row(repo, 'trade:40'));
  assert.equal(out.hash, hash);
  assert.ok(out.receipt);
  assert.deepEqual(world.attempts.map((a) => a.raw), [raw]);
  assert.equal((await row(repo, 'trade:40')).status, 'mined');
});

test('heldRow returns only a live signed or sent row', async () => {
  const { ctx, repo } = setup();
  await repo.recordSend({ ...KEY('trade:41'), status: 'sent', raw: '0x01', hash: '0x' + '88'.repeat(32), nonce: 0, dryRun: false });
  await repo.recordSend({ ...KEY('trade:42'), status: 'signed', hash: '0x' + '99'.repeat(32), nonce: 0, dryRun: true });
  await repo.recordSend({ ...KEY('trade:43'), status: 'mined', hash: '0x' + 'aa'.repeat(32), nonce: 0, dryRun: false });
  assert.equal((await heldRow(ctx, KEY('trade:41'))).status, 'sent');
  assert.equal(await heldRow(ctx, KEY('trade:42')), null);
  assert.equal(await heldRow(ctx, KEY('trade:43')), null);
  assert.equal(await heldRow(ctx, KEY('trade:44')), null);
});

test('refuseZeroQuote refuses a zero quote before any send, unless the swap is already on the ledger', async () => {
  const { ctx, repo } = setup();
  const swapKey = { cycleId: 'trade:50', leg: 'trade', step: 'swap' };
  await assert.rejects(refuseZeroQuote(ctx, swapKey, 0n), (e) => e instanceof LegError && e.message === ZERO_QUOTE);
  await refuseZeroQuote(ctx, swapKey, 5n);
  await repo.recordSend({ ...swapKey, status: 'sent', raw: '0x01', hash: '0x' + 'bb'.repeat(32), nonce: 0, dryRun: false });
  await refuseZeroQuote(ctx, swapKey, 0n); // a resume settles from the ledger whatever the quote says
});

test('findLogs keeps only the named event from the named contract', () => {
  const mk = (address, poolId, to, amount) => {
    const ev = HOOK.encodeEventLog('CreatorFeesClaimed', [poolId, to, amount]);
    return { address, topics: ev.topics, data: ev.data };
  };
  const pool = '0x' + 'cc'.repeat(32);
  const receipt = { logs: [mk(A.hook, pool, wallet.address, 11n), mk(A.router, pool, wallet.address, 5n), { address: A.hook, topics: ['0x' + '00'.repeat(32)], data: '0x' }] };
  const found = findLogs(receipt, { address: A.hook, iface: HOOK, event: 'CreatorFeesClaimed' });
  assert.equal(found.length, 1);
  assert.equal(found[0].args.amount, 11n);
});
