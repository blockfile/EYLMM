'use strict';
// The ledger tests of moontra's src/db/repository.test.js, on ELYMM's string cycle ids, plus one
// that drives the real runStep through this repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { createSendsRepo } = require('./sends');
const { runStep } = require('../send/steps');
const { TOKEN } = require('../montra/abi');
const { A, TEST_KEY, montraWorld, testContext } = require('../../test/helpers/montra');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

let mongo;
let repo;
test.before(async () => { mongo = await startMongo(); repo = createSendsRepo(mongo.db); });
test.beforeEach(async () => { await clearDatabase(mongo.db); }); // each test from empty collections (M14)
test.after(async () => { if (mongo) await mongo.stop(); });

const H = (c) => '0x' + c.repeat(64);
const mine = async (cycleId) => (await repo.getUnsettledSends()).filter((s) => s.cycle_id === cycleId);

test('a send is upserted by cycle, leg and step, and a later write without raw keeps the bytes', async () => {
  const key = { cycleId: 'trade:1', leg: 'trade', step: 'swap' };
  await repo.recordSend({ ...key, status: 'signed', raw: '0xabc', hash: H('1'), nonce: 7, dryRun: false, from: '0xAbC' });
  await repo.recordSend({ ...key, status: 'mined', hash: H('1'), nonce: 7, dryRun: false, from: '0xAbC' });
  const s = await repo.findSend(key);
  assert.equal(s.status, 'mined');
  assert.equal(s.raw, '0xabc');
  assert.equal(s.from, '0xabc', 'addresses are stored lowercased');
  assert.equal(s.cycle_id, 'trade:1');
  assert.ok(s.at instanceof Date);
  assert.equal(s._id, undefined);
  assert.deepEqual(await mine('trade:1'), []);
});

test('unsettled sends are live signed/sent sends with bytes, oldest first; dry-run sends never are', async () => {
  await repo.recordSend({ cycleId: 'trade:2', leg: 'trade', step: 'approve', status: 'sent', raw: '0xdef', hash: H('2'), nonce: 8, dryRun: false });
  await repo.recordSend({ cycleId: 'trade:2', leg: 'trade', step: 'swap', status: 'signed', raw: '0x0f', hash: H('3'), nonce: 9, dryRun: false });
  await repo.recordSend({ cycleId: 'trade:2', leg: 'trade', step: 'dry', status: 'signed', hash: H('4'), nonce: 9, dryRun: true });
  assert.deepEqual((await mine('trade:2')).map((s) => s.step), ['approve', 'swap']);
});

test('a refused send stores its error and is never unsettled', async () => {
  const key = { cycleId: 'trade:3', leg: 'trade', step: 'swap' };
  await repo.recordSend({ ...key, status: 'refused', error: 'nope', hash: null, nonce: 1, dryRun: false });
  const s = await repo.findSend(key);
  assert.equal(s.status, 'refused');
  assert.equal(s.error, 'nope');
  assert.deepEqual(await mine('trade:3'), []);
});

test('a dropped send keeps its note and bytes and is never unsettled', async () => {
  const key = { cycleId: 'trade:4', leg: 'trade', step: 'swap' };
  await repo.recordSend({ ...key, status: 'signed', raw: '0x0a', hash: H('5'), nonce: 3, dryRun: false });
  assert.equal((await mine('trade:4')).length, 1);
  await repo.recordSend({ ...key, status: 'dropped', hash: H('5'), nonce: 3, dryRun: false, note: 'dropped: nonce 3 was taken' });
  const s = await repo.findSend(key);
  assert.equal(s.status, 'dropped');
  assert.equal(s.note, 'dropped: nonce 3 was taken');
  assert.equal(s.raw, '0x0a');
  assert.deepEqual(await mine('trade:4'), []);
});

test('orphaned sends are unsettled sends whose cycle is not running', async () => {
  await repo.recordSend({ cycleId: 'funding:5', leg: 'funding', step: 'claim', status: 'sent', raw: '0x0b', hash: H('6'), nonce: 4, dryRun: false });
  await repo.recordSend({ cycleId: 'trade:5', leg: 'trade', step: 'swap', status: 'sent', raw: '0x0c', hash: H('7'), nonce: 5, dryRun: false });
  const o = await repo.getOrphanedSends(['funding:5']);
  assert.ok(o.some((s) => s.cycle_id === 'trade:5'));
  assert.ok(!o.some((s) => s.cycle_id === 'funding:5'));
  assert.ok((await repo.getOrphanedSends(new Set(['trade:5']))).some((s) => s.cycle_id === 'funding:5'), 'a Set works too');
  assert.ok((await repo.getOrphanedSends()).some((s) => s.cycle_id === 'funding:5'), 'nothing running: every unsettled send');
  for (const [cycleId, leg, step] of [['funding:5', 'funding', 'claim'], ['trade:5', 'trade', 'swap']]) {
    await repo.recordSend({ cycleId, leg, step, status: 'mined', dryRun: false });
  }
});

test('markDropSuspect marks and clears a suspicion without touching the status', async () => {
  const key = { cycleId: 'funding:6', leg: 'funding', step: 'transfer' };
  await repo.recordSend({ ...key, status: 'sent', raw: '0x0d', hash: H('8'), nonce: 6, dryRun: false });
  await repo.markDropSuspect(key, { at: '2026-12-01T12:00:00.000Z', count: 7, hash: H('8') });
  let s = await repo.findSend(key);
  assert.equal(s.status, 'sent');
  assert.deepEqual(s.drop_suspect, { at: '2026-12-01T12:00:00.000Z', count: 7, hash: H('8') });
  assert.equal((await mine('funding:6')).length, 1, 'still held until a drop is confirmed');
  await repo.markDropSuspect(key, null);
  s = await repo.findSend(key);
  assert.equal(s.drop_suspect, undefined);
  assert.deepEqual((await repo.getSends({ cycleId: 'funding:6', leg: 'funding' })).map((r) => r.step), ['transfer']);
});

test('runStep on this ledger: sent once, recorded mined with its bytes, and never sent twice', async () => {
  const wallet = new Wallet(TEST_KEY);
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet, repo });
  const step = { cycleId: 'funding:7', leg: 'funding', step: 'distribute', kind: 'trade', cap: 300000n, build: async () => ({ to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n }) };
  const first = await runStep(ctx, step);
  const again = await runStep(ctx, step);
  assert.equal(world.sent.length, 1);
  assert.equal(again.resumed, true);
  const row = await repo.findSend(step);
  assert.equal(row.status, 'mined');
  assert.equal(row.hash, first.hash);
  assert.equal(row.from, wallet.address.toLowerCase());
  assert.ok(row.raw);
});
