'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Transaction, getAddress } = require('ethers');
const { RpcError } = require('../rpc/client');
const { deferredAllowlist } = require('../send/allowlist');
const { createSendContext } = require('../send/context');
const { createSendsRepo } = require('../db/sends');
const { getPortfolio } = require('../db/portfolio');
const { burnTotals } = require('../db/burns');
const { createAgent } = require('./tick');
const { W, quietLog } = require('../../test/helpers/liveWorld');
const { trading, E18, traderA, traderB, agentFor, dipAndTick, lock, swapRow, setupDb } = require('../../test/helpers/agentHarness');

// Review 2026-12-08 (expired-unsent stall), on the fake chain. A live swap whose bytes never reached
// the chain was re-sent only past its 60 s deadline, the re-send was refused Expired, and its row
// stayed held: no trade, funding or burn ever again, the agent alive and unpaused. Two ways in: its
// first send got no answer (the send RPC's 15 s timeout, or an outage), so the sender re-sent it
// after its 60 s confirm wait; or the process died between writing the swap and sending it, and the
// next one took the lock only after the 60 s lease. Past its deadline a swap can never fill: it is
// recorded dropped, expired unsent, once the drop's two phases agree, booked as never run, and the
// bot trades again at the nonce it freed.

let db;
setupDb((d) => { db = d; });

const ENV = { LIVE_SWAPS_ALLOWED: 'true', BURN_PCT: '1', LIVE_BURNS_ALLOWED: 'true' };
const LIVE = { swaps: true, funding: false };
const NEVER_RAN = 'the swap expired unsent: it never ran and cost nothing';
const toRouter = (raw) => getAddress(Transaction.from(raw).to) === W.router;
const liveTrades = () => db.collection('trades').find({ mode: 'live' }).sort({ id: 1 }).toArray();
const filledLive = () => db.collection('trades').countDocuments({ mode: 'live', status: 'filled' });
const timeout = (a) => () => {
  a.clock.advance(15_000); // the send RPC's timeout: no answer, and the chain never saw the bytes
  throw new Error('The operation was aborted due to timeout');
};

// Every router send the agent makes, in order. The first ones are answered by `answers`, one each in
// turn, instead of by the chain; the rest go through to it.
function routerSends(a, answers = []) {
  const send = a.world.handlers.eth_sendRawTransaction;
  const seen = [];
  a.world.handlers.eth_sendRawTransaction = (params) => {
    if (!toRouter(params[0])) return send(params);
    seen.push(params[0]);
    const answer = answers.shift();
    return answer ? answer() : send(params);
  };
  return seen;
}

// Ticks 5 s apart until a live trade has filled, at most `max` of them.
async function tickUntilFilled(a, max = 40) {
  for (let i = 0; i < max && !(await filledLive()); i += 1) {
    a.clock.advance(5000);
    await a.agent.tick();
  }
}

// What the trade that expired was booked as: never run (nothing moved, no gas, no burn owed), and its
// decision says so.
async function bookedNeverRun(stuck) {
  const t = await db.collection('trades').findOne({ id: stuck.id });
  assert.deepEqual([t.status, t.booked, t.amountOutRaw, t.quoteRaw, t.tokenRaw, t.feeRaw, t.gasWei], ['reverted', true, '0', '0', '0', '0', '0']);
  assert.equal(t.burnOwedRaw, undefined, 'no burn owed');
  assert.equal(t.bookNote, NEVER_RAN);
  const d = await db.collection('decisions').findOne({ id: stuck.decisionId });
  assert.deepEqual([d.outcome, d.tradeId, d.error], ['live_reverted', t.id, NEVER_RAN]);
  return t;
}

test('a live buy whose first send got no answer, re-sent past its deadline and refused Expired, is recorded expired unsent a minute on: booked as never run, and the bot buys again at the freed nonce', async () => {
  const a = await agentFor({ env: ENV, switches: LIVE });
  a.world.setHype(trading.address, 1000n * E18);
  const seen = routerSends(a, [timeout(a)]);
  await dipAndTick(a);
  await a.agent.tick();
  const [stuck] = await liveTrades();
  assert.equal(stuck.status, 'pending');
  const held = await swapRow(`trade:${stuck.decisionId}`);
  assert.deepEqual([held.status, held.nonce], ['signed', 0]);
  assert.deepEqual(seen, [held.raw, held.raw], 'sent, then sent again after the confirm wait and refused Expired');
  assert.equal(a.world.sent.length, 0, 'the chain never took it');

  await tickUntilFilled(a);
  const row = await swapRow(`trade:${stuck.decisionId}`);
  assert.equal(row.status, 'dropped');
  assert.match(row.note, /^expired unsent: /);
  assert.equal(seen.filter((r) => r === held.raw).length, 2, 'never re-sent past its deadline from recovery');
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /still unsettled: .*looks expired unsent/.test(l.message)), 'the operator sees it while it is suspected');
  assert.ok(a.log.lines.some((l) => /expired unsent: it never ran/.test(l.message)), 'and when it is recorded');
  const t = await bookedNeverRun(stuck);

  // Trading went on: the next buy went out at the nonce the expired swap never used, and filled.
  const [, next] = await liveTrades();
  assert.ok(next, 'trading went on');
  assert.deepEqual([next.side, next.status], ['buy', 'filled']);
  assert.equal(a.world.sent.find((x) => x.hash === next.txHash).tx.nonce, 0);
  const live = await getPortfolio(db, 'live');
  assert.deepEqual(live.bookedTradeIds, [t.id, next.id]);
  assert.equal(live.gasWei, next.gasWei, 'the expired swap paid no gas');
  assert.equal(live.feesQuote, Number(BigInt(next.feeRaw)) / 1e18, 'nor any fee');
  assert.equal(live.realizedQuote, 0);
  assert.equal((await burnTotals(db, 'live')).owing, 1, 'only the filled buy owes a burn');
});

test('with the nonce tracker one past the expired swap (its re-send answered "already known"), the next buy is refused nonce-high, re-signed at the freed nonce and mined', async () => {
  const a = await agentFor({ env: ENV, switches: LIVE });
  a.world.setHype(trading.address, 1000n * E18);
  routerSends(a, [timeout(a), () => { throw new RpcError({ code: -32000, message: 'already known' }); }]);
  await dipAndTick(a);
  await a.agent.tick();
  const [stuck] = await liveTrades();
  assert.equal(stuck.status, 'pending');

  await tickUntilFilled(a);
  assert.equal((await swapRow(`trade:${stuck.decisionId}`)).status, 'dropped');
  await bookedNeverRun(stuck);
  const [, next] = await liveTrades();
  assert.ok(next, 'trading went on');
  assert.equal(next.status, 'filled');
  const ours = a.world.attempts.filter((x) => toRouter(x.raw));
  assert.deepEqual(ours.map((x) => x.tx.nonce), [1, 0], 'signed where the tracker stood, then at the nonce the chain named');
  assert.equal(a.world.sent.find((x) => x.hash === next.txHash).tx.nonce, 0);
});

// The next process after a hard kill: a new lock owner with its own send context (sender, nonce
// tracker, scheduler), on the same database, chain and clock. Its sleep moves the clock (the lock wait
// and the gap between ticks), and it stops itself once `until()` holds, or after `max` sleeps.
function nextProcess(a, { until, max = 80 }) {
  const ctx = createSendContext({ config: a.config, wallet: trading, repo: createSendsRepo(db), dryRun: false, allowlist: deferredAllowlist(), read: a.world.rpc, sendRpc: a.world.rpc, now: a.clock.now, sleep: a.clock.sleep });
  const log = quietLog();
  let agent = null;
  let sleeps = 0;
  const sleep = async (ms) => {
    a.clock.advance(ms);
    sleeps += 1;
    if (sleeps >= max || await until()) agent.stop();
  };
  agent = createAgent({ config: a.config, db, readRpc: a.world.rpc, sendCtxs: { trading: ctx, fee: null }, wallets: { trading }, now: a.clock.now, sleep, log, owner: 'the-next-process' });
  return { agent, log };
}

test('killed between a live sell\'s approval and its swap: the next process takes the lock after the lease, records the swap expired unsent a minute on, books it as never run, and trades again at the freed nonce', async () => {
  const a = await agentFor({ env: ENV, switches: LIVE });
  a.world.setHype(trading.address, 1000n * E18);
  a.world.setBalance(W.token, trading.address, 1_000_000n * E18);
  // The process dies once the swap's row is written signed, before its bytes go out.
  let died;
  const dead = new Promise((r) => { died = r; });
  const seen = routerSends(a, [() => { died(); return new Promise(() => {}); }]);
  await lock(a);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 300 });
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  // The rise comes with a swap, as on chain: the next process's reads then agree with the stored
  // swaps, and it probes depth (rehearsal E, 2026-12-08).
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 1 });
  a.world.setMid(0.00102);
  const last = a.agent.tick();
  await Promise.race([dead, last.then(() => { throw new Error('the tick ended before its swap went out'); })]);
  const decision = await db.collection('decisions').findOne({ outcome: 'live_pending' });
  assert.equal(decision.proposal.action, 'sell');
  const held = await swapRow(`trade:${decision.id}`);
  assert.deepEqual([held.status, held.nonce], ['signed', 1], 'its approval took nonce 0');
  assert.equal(await db.collection('trades').countDocuments(), 0, 'it died before its trade was written');

  const b = nextProcess(a, { until: filledLive });
  await b.agent.start();
  assert.ok(b.log.lines.some((l) => /took the agent lock after waiting/.test(l.message)), 'it waited out the dead process\'s lease: past the swap\'s deadline');
  const row = await swapRow(`trade:${decision.id}`);
  assert.equal(row.status, 'dropped');
  assert.match(row.note, /^expired unsent: /);
  assert.equal(seen.filter((r) => r === held.raw).length, 1, 'never re-sent: only the dead process tried it');
  assert.ok(b.log.lines.some((l) => l.level === 'warn' && /still unsettled: .*looks expired unsent/.test(l.message)));
  const [stuck, next] = await liveTrades();
  assert.equal(stuck.decisionId, decision.id, 'its decision was adopted as a trade');
  assert.equal(stuck.side, 'sell');
  await bookedNeverRun(stuck);
  assert.ok(next, 'trading went on');
  assert.equal(next.status, 'filled');
  const after = a.world.sent.filter((x) => x.from === trading.address && x.tx.nonce >= 1);
  assert.ok(after.length >= 1 && after[0].tx.nonce === 1, 'the next send took the nonce the expired swap never used');
});
