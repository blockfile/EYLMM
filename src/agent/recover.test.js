'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { createSendContext } = require('../send/context');
const { runStep } = require('../send/steps');
const { buildHypeTransfer } = require('../montra/trade');
const { createSendsRepo } = require('../db/sends');
const { insertFunding } = require('../db/funding');
const { ensureIndexes } = require('../db/index');
const { recover } = require('./recover');
const { startMongo } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { W, TRADING_KEY, FEE_KEY, liveWorld, liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const fee = new Wallet(FEE_KEY);
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await db.dropDatabase(); await ensureIndexes(db); });
test.after(async () => { await mongo.stop(); });

function setup() {
  const clock = fakeClock(1_800_000_000_000);
  const world = liveWorld({ now: clock.now });
  world.setHype(trading.address, 10n ** 19n);
  world.setHype(fee.address, 10n ** 19n);
  const config = liveConfig({ LIVE_SWAPS_ALLOWED: 'true' });
  const ctx = (wallet, dryRun = false) => createSendContext({ config, wallet, repo: createSendsRepo(db), dryRun, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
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
  const r = await recover({ db, ctxs: { trading: s.ctx(trading), fee: s.ctx(fee) }, log });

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
  const r = await recover({ db, ctxs: { fee: s.ctx(fee) }, log });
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
