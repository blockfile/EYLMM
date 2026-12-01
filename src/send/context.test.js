'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, getAddress } = require('ethers');
const { createSendContext } = require('./context');
const { NotAllowedError, deferredAllowlist } = require('./allowlist');
const { buildHypeTransfer } = require('../montra/trade');
const { A, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { fakeFetch } = require('../../test/helpers/fakeFetch');
const { fakeClock } = require('../../test/helpers/clock');

const wallet = new Wallet(TEST_KEY);

test('dryRun must be given as true or false', () => {
  const rpc = fakeRpc({});
  assert.throws(() => createSendContext({ config: testConfig(), wallet, read: rpc, sendRpc: rpc }), /needs dryRun: true or false/);
  assert.throws(() => createSendContext({ config: testConfig(), wallet, read: rpc, sendRpc: rpc, dryRun: 'false' }), /needs dryRun/);
});

// The send transport, not the allowlist, is under test here: allowlist.test.js has its own tests.
const ALLOW_ALL = { check() {} };
const BLOCK = { number: '0x10', timestamp: '0x1', baseFeePerGas: '0x3b9aca00' };

test('a dry-run context signs but never broadcasts, and exposes no raw send RPC', async () => {
  const inner = fakeRpc({ eth_sendRawTransaction: () => '0xhash', eth_getBlockByNumber: () => BLOCK, eth_getTransactionCount: () => '0x0' });
  const ctx = createSendContext({ config: testConfig(), wallet, read: inner, sendRpc: inner, dryRun: true });
  assert.equal(ctx.dryRun, true);
  assert.equal(ctx.sendRpc, undefined, 'the unguarded send RPC is not on the context');
  const out = await ctx.sender.send({ wallet, tx: { ...buildHypeTransfer({ to: A.dead, amount: 1n }), gasLimit: 21000n }, kind: 'transfer' });
  assert.equal(out.dryRun, true);
  assert.ok(!inner.calls.some((c) => c.method === 'eth_sendRawTransaction'));
});

test('item 16: a live context needs an allowlist, and its sender is guarded by it at construction', async () => {
  const rpc = fakeRpc({});
  assert.throws(() => createSendContext({ config: testConfig(), wallet, read: rpc, sendRpc: rpc, dryRun: false }), /live context .*needs an allowlist/);
  assert.throws(() => createSendContext({ config: testConfig(), wallet, read: rpc, sendRpc: rpc, dryRun: false, allowlist: {} }), /needs an allowlist/);
  const refuseAll = { check: () => { throw new NotAllowedError('nothing is allowed here'); } };
  const ctx = createSendContext({ config: testConfig(), wallet, read: rpc, sendRpc: rpc, dryRun: false, allowlist: refuseAll });
  assert.equal(ctx.sendRpc, undefined);
  await assert.rejects(ctx.sender.send({ wallet, tx: { ...buildHypeTransfer({ to: A.dead, amount: 1n }), gasLimit: 21000n }, kind: 'transfer' }), NotAllowedError);
  assert.equal(rpc.calls.length, 0, 'refused before any read, signature or send');
  // A deferred allowlist (the agent builds it once the pool is known) refuses everything until set.
  const later = deferredAllowlist();
  const waiting = createSendContext({ config: testConfig(), wallet, read: rpc, sendRpc: rpc, dryRun: false, allowlist: later });
  await assert.rejects(waiting.sender.send({ wallet, tx: { ...buildHypeTransfer({ to: A.dead, amount: 1n }), gasLimit: 21000n }, kind: 'transfer' }), /not built yet/);
  assert.equal(waiting.allowlist, later, 'the agent sets it through the context');
});

test('reads go to READ_RPC_URL on a read-only client; sends go to MONTRA_RPC_URL', async () => {
  const config = testConfig({ MONTRA_RPC_URL: 'https://send.invalid', READ_RPC_URL: 'https://read.invalid' });
  const answers = {
    read: { eth_chainId: '0xread', eth_getBlockByNumber: BLOCK, eth_getTransactionReceipt: { status: '0x1', blockNumber: '0x10', logs: [], gasUsed: '0x5208', effectiveGasPrice: '0x1' } },
    send: { eth_getTransactionCount: '0x0', eth_sendRawTransaction: '0xsent' },
  };
  const f = fakeFetch([(url, init) => {
    const side = url.includes('read') ? 'read' : 'send';
    const body = JSON.parse(init.body);
    const one = (b) => (Object.hasOwn(answers[side], b.method)
      ? { jsonrpc: '2.0', id: b.id, result: answers[side][b.method] }
      : { jsonrpc: '2.0', id: b.id, error: { code: -32601, message: `${side} has no ${b.method}` } });
    return { json: Array.isArray(body) ? body.map(one) : one(body) };
  }]);
  const ctx = createSendContext({ config, wallet, dryRun: false, allowlist: ALLOW_ALL, fetchImpl: f });
  assert.equal(await ctx.read.call('eth_chainId'), '0xread');
  await assert.rejects(ctx.read.call('eth_sendRawTransaction', ['0x02']), /read-only/);
  await ctx.sender.send({ wallet, tx: { ...buildHypeTransfer({ to: A.dead, amount: 1n }), gasLimit: 21000n }, kind: 'transfer' });
  const methodsAt = (u) => f.seen.filter((s) => s.url === u).flatMap((s) => [].concat(JSON.parse(s.init.body)).map((b) => b.method));
  assert.deepEqual(methodsAt('https://send.invalid'), ['eth_getTransactionCount', 'eth_sendRawTransaction']);
  assert.ok(methodsAt('https://read.invalid').includes('eth_getTransactionReceipt'));
});

test('addresses() loads Montra\'s registry once and caches it', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet });
  const a = await ctx.addresses();
  const b = await ctx.addresses();
  assert.equal(a, b);
  assert.equal(a.router, getAddress(A.router));
  assert.equal(a.lens, getAddress(A.lens));
  assert.equal(world.rpc.calls.filter((c) => c.method === 'eth_call').length, 9); // 8 names + hooks(), once
});

test('a live context signs for chain 99901 with tip 0, and paces sends by SEND_GAP_MS', async () => {
  const clock = fakeClock();
  const world = montraWorld({ wallet: wallet.address, now: clock.now }); // the world stamps each send with this clock
  const ctx = testContext({ world, wallet, clock, config: testConfig({ SEND_GAP_MS: '5000' }) });
  await ctx.sender.send({ wallet, tx: { ...buildHypeTransfer({ to: A.dead, amount: 1n }), gasLimit: 21000n }, kind: 'transfer' });
  await ctx.sender.send({ wallet, tx: { ...buildHypeTransfer({ to: A.dead, amount: 2n }), gasLimit: 21000n }, kind: 'transfer' });
  const [one, two] = world.sent;
  assert.equal(one.tx.chainId, 99901n);
  assert.equal(one.tx.maxPriorityFeePerGas, 0n);
  assert.ok(two.at - one.at >= 5000, `second send ${two.at - one.at} ms after the first`);
});
