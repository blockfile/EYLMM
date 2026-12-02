'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HOOK, LENS, SPLITTER } = require('../montra/abi');
const { buildHypeTransfer } = require('../montra/trade');
const { runStep } = require('../send/steps');
const { getState, patchState } = require('../db/state');
const { getPortfolio } = require('../db/portfolio');
const { insertCommand, listCommands } = require('../db/commands');
const { insertFunding } = require('../db/funding');
const { nextSeq } = require('../db/counters');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { W } = require('../../test/helpers/liveWorld');
const { dbOverriding } = require('../../test/helpers/dbProxy');
const { NOT_SEEDED, trading, fee, E18, agentFor, dipAndTick, earlierContext, lock, FUND_ENV, FUND_WORLD, seedPaper, unbroadcast, swapRow, startOnce, statusCount, setupDb } = require('../../test/helpers/agentHarness');

let db;
setupDb((d) => { db = d; });

test('a loss limit tripped while nothing is proposed stops funding too', async () => {
  const a = await agentFor({ env: FUND_ENV, world: FUND_WORLD, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 });
  await a.agent.tick();
  assert.ok((await getState(db, a.config)).pauses.daily_loss);
  assert.equal(await db.collection('funding').countDocuments(), 0);
  assert.equal(a.world.sent.length, 0);
  // The same tick without the loss: the cycle is due and runs.
  await patchState(db, { 'pauses.daily_loss': null });
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1000 });
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'done');
});

test('funding that runFunding booked is kept: the tick neither books it again nor saves over it', async () => {
  const a = await agentFor({ env: { ...FUND_ENV, LIVE_SWAPS_ALLOWED: 'true' }, world: FUND_WORLD, switches: { swaps: true, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'done');
  let live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, 2);
  assert.ok(Math.abs(live.dayStartCapitalQuote - 1002) < 1e-9, `day start ${live.dayStartCapitalQuote}`);
  assert.ok(Math.abs(live.peakCapitalQuote - 1002) < 1e-9, `peak ${live.peakCapitalQuote}`);
  a.clock.advance(5000);
  await a.agent.tick();
  live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, 2);
  assert.ok(Math.abs(live.dayStartCapitalQuote - 1002) < 1e-9, `day start ${live.dayStartCapitalQuote}`);
  assert.equal(await db.collection('funding').countDocuments(), 1);
});

test('no funding cycle starts while a funding send may still land', async () => {
  const a = await agentFor({ env: { ...FUND_ENV, OWNER_ADDRESS: W.owner }, world: FUND_WORLD, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  // A previous cycle whose last send went out and was never seen again.
  await nextSeq(db, 'funding'); // the next cycle would be #2, so a second cycle would show
  await insertFunding(db, { id: 1, mode: 'splitter' });
  const earlier = earlierContext(a);
  a.world.state.next = { hold: true };
  await assert.rejects(runStep(earlier, {
    cycleId: 'funding:1', leg: 'funding', step: 'to-owner', kind: 'transfer', cap: 21000n,
    build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }),
  }), (err) => err.maybeSent === true);
  await lock(a);
  await a.agent.tick();
  assert.equal(await db.collection('funding').countDocuments(), 1);
  assert.equal((await db.collection('funding').findOne({ id: 1 })).status, 'running');
  assert.equal(a.world.sent.length, 1, 'nothing new was signed');
});

// s1b-39: step 2's recovery abandons every running cycle whose sends are settled, and an unsettled
// send stops step 11 before it looks, so the guard is the last line: here a cycle is running when
// step 11 reads (it appears once the due check reads the chain, after recovery).
const CREATOR_CLAIMABLE = LENS.getFunction('creatorClaimable').selector;

const isClaimableRead = (params) => Boolean(params[0] && typeof params[0].data === 'string' && params[0].data.startsWith(CREATOR_CLAIMABLE));

test('s1b-39: a funding cycle still running when one is due: no other starts, nothing is sent, and it is logged', async () => {
  let appeared = false;
  const readRpc = (rpc) => overlayRpc(rpc, {
    eth_call: async (params, next) => {
      if (!appeared && isClaimableRead(params)) {
        appeared = true;
        await insertFunding(db, { id: 1, mode: 'splitter' });
      }
      return next();
    },
  });
  const a = await agentFor({ env: FUND_ENV, world: FUND_WORLD, switches: { swaps: false, funding: true }, readRpc });
  a.world.setHype(trading.address, 1000n * E18);
  await nextSeq(db, 'funding'); // a second cycle would be #2
  await lock(a);
  await a.agent.tick();
  assert.equal(appeared, true, 'the funding check ran');
  assert.equal(await db.collection('funding').countDocuments(), 1);
  assert.equal((await db.collection('funding').findOne({ id: 1 })).status, 'running');
  assert.equal(a.world.sent.length, 0);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /funding is due, but a cycle is still running/.test(l.message)));
});

test('s1b-45: a failed read of the running funding cycles never fails the tick: no funding, and the tick still finishes', async () => {
  // The first `find` on funding is step 2's recovery; the second, step 11's, fails.
  let finds = 0;
  const agentDb = dbOverriding(db, 'funding', 'find', (call, args) => {
    finds += 1;
    if (finds === 2) throw new Error('funding read down');
    return call(...args);
  });
  const a = await agentFor({ env: FUND_ENV, world: FUND_WORLD, switches: { swaps: false, funding: true }, agentDb });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal(finds, 2, 'step 11 read the running cycles');
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 1);
  assert.equal((await getState(db, a.config)).lastTickAt.getTime(), a.clock.now());
  assert.equal(await db.collection('funding').countDocuments(), 0, 'no cycle on an unknown');
  assert.equal(a.world.sent.length, 0);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /reading the running funding cycles failed: funding read down/.test(l.message)));
});

test('s1b-36: a funding collect that lands after its cycle stopped is booked by the next tick\'s recovery, once', async () => {
  const COLLECT = SPLITTER.getFunction('collect').selector;
  let held = null;
  const onSend = (rec) => {
    if (held || !String(rec.tx.data).startsWith(COLLECT)) return null;
    held = rec.hash;
    return { receipt: false };
  };
  const a = await agentFor({ env: FUND_ENV, world: { ...FUND_WORLD, onSend }, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'running', 'the collect may still land');
  assert.equal(await getPortfolio(db, 'live'), null);
  a.world.land(held);
  a.clock.advance(5000);
  await a.agent.tick();
  const f = await db.collection('funding').findOne();
  assert.equal(f.status, 'failed');
  assert.match(f.error, /abandoned/);
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 2);
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 2, 'booked once');
});

// M2 (Task 4 fix round 1): a funding send step 2 leaves unsettled may land before step 3 reads the
// wallet. The world moves the money when it takes the send (a held receipt is still to come), so the
// next tick's wallet read is exactly that. Each test: tick 1 funds (its send held), tick 2 values the
// wallet with the send unsettled, then the send lands and tick 3's recovery books it.
const LIVE_FUND_ENV = { ...FUND_ENV, LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner };

const holdFirst = (match) => {
  const held = { hash: null };
  held.onSend = (rec) => {
    if (held.hash || !match(rec)) return null;
    held.hash = rec.hash;
    return { receipt: false };
  };
  return held;
};

const near = (x, want, what) => assert.ok(Math.abs(x - want) < 1e-9, `${what} ${x}, expected ${want}`);

test('M2: a funding return that leaves the wallet before it is booked sets no kill and no daily-loss pause', async () => {
  const held = holdFirst((rec) => String(rec.tx.to).toLowerCase() === W.owner.toLowerCase());
  // A cap of 500: the 1002 after the collect sweeps 502 to the owner, half the capital.
  const a = await agentFor({ env: { ...LIVE_FUND_ENV, AI_MAX_CAPITAL_QUOTE: '500' }, world: { ...FUND_WORLD, onSend: held.onSend }, switches: { swaps: true, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  const f = await db.collection('funding').findOne();
  assert.equal(f.status, 'running', 'the return may still land');
  assert.equal(f.toOwnerRaw, String(502n * E18));
  a.clock.advance(5000);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.equal(state.kill, null, 'not killed on a capital the return has left before it is booked');
  assert.ok(!(state.pauses && state.pauses.daily_loss), 'no daily-loss pause either');
  let live = await getPortfolio(db, 'live');
  near(live.peakCapitalQuote, 1002, 'peak');
  near(live.dayStartCapitalQuote, 1002, 'day start');
  a.world.land(held.hash);
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.kill, null);
  assert.ok(!(state.pauses && state.pauses.daily_loss));
  live = await getPortfolio(db, 'live');
  near(live.fundingQuote, -500, 'funding');
  near(live.peakCapitalQuote, 500, 'peak, once the return is booked');
  near(live.dayStartCapitalQuote, 500, 'day start, once the return is booked');
});

test('M2: a collect that reaches the wallet before it is booked does not raise the stored peak', async () => {
  const COLLECT = SPLITTER.getFunction('collect').selector;
  const held = holdFirst((rec) => String(rec.tx.data).startsWith(COLLECT));
  const a = await agentFor({ env: LIVE_FUND_ENV, world: { ...FUND_WORLD, onSend: held.onSend }, switches: { swaps: true, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'running', 'the collect may still land');
  a.clock.advance(5000);
  await a.agent.tick();
  let live = await getPortfolio(db, 'live');
  near(live.peakCapitalQuote, 1000, 'peak while the collect is not booked');
  near(live.dayStartCapitalQuote, 1000, 'day start while the collect is not booked');
  a.world.land(held.hash);
  a.clock.advance(5000);
  await a.agent.tick();
  live = await getPortfolio(db, 'live');
  near(live.fundingQuote, 2, 'funding');
  near(live.peakCapitalQuote, 1002, 'peak: the collect counted once');
  near(live.dayStartCapitalQuote, 1002, 'day start');
});

test('item 4: with a trading key and live swaps allowed, start is refused while the pool\'s fee recipient is the trading wallet', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { recipient: trading.address } });
  await assert.rejects(a.agent.start(), /fee recipient is the trading wallet/);
  assert.equal(await db.collection('locks').countDocuments(), 0, 'the lock is released');
  assert.equal(a.world.attempts.length, 0);
  // Paper only (live swaps not allowed): the check does not apply.
  const p = await startOnce({ world: { recipient: trading.address } });
  await p.agent.start();
  assert.ok(p.log.lines.some((l) => /^tick 1 /.test(l.message)));
});

test('item 4: a fee recipient that later becomes the trading wallet is caught within 10 minutes and kills the agent', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill, null);
  a.world.state.recipient = trading.address;
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill, null, 'not read again yet');
  a.clock.advance(10 * 60_000);
  await lock(a);
  await a.agent.tick();
  const { kill } = await getState(db, a.config);
  assert.equal(kill.by, 'agent');
  assert.match(kill.reason, /fee recipient .*trading wallet/);
  const events = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'recipient_is_trading');
  assert.equal(events.length, 1);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('I-1: live swaps on a quote that is not HYPE refuse to start while GAS_TOPUP_MAX_QUOTE is blank', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { quote: 'erc20' } });
  await assert.rejects(a.agent.start(), /GAS_TOPUP_MAX_QUOTE is required with LIVE_SWAPS_ALLOWED=true/);
  assert.equal(await db.collection('locks').countDocuments(), 0, 'the lock is released');
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 0, 'no tick ran');
  assert.equal(a.world.attempts.length, 0);
  // With it set, it starts.
  const s = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', GAS_TOPUP_MAX_QUOTE: '5' }, world: { quote: 'erc20' } });
  await s.agent.start();
  assert.ok(s.log.lines.some((l) => /^tick 1 /.test(l.message)));
  // Paper only (live swaps not allowed), or a HYPE quote: the check does not apply.
  const p = await startOnce({ world: { quote: 'erc20' } });
  await p.agent.start();
  assert.ok(p.log.lines.some((l) => /^tick 1 /.test(l.message)));
  const n = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true' } });
  await n.agent.start();
  assert.ok(n.log.lines.some((l) => /^tick 1 /.test(l.message)));
});

// The recipient read (LaunchHook.recipientOf) among the agent's eth_calls.
const RECIPIENT_OF = HOOK.getFunction('recipientOf').selector;

const isRecipientRead = (params) => Boolean(params[0] && typeof params[0].data === 'string' && params[0].data.startsWith(RECIPIENT_OF));

test('M-2: a confirmed resume after a fee-recipient kill reads the recipient again on that tick: still the trading wallet, it kills again before any send', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  a.world.state.recipient = trading.address;
  // 10 minutes to the next recipient check, ticking every 200 s: a gap over half the 15 min window
  // would read unknown for minutes after (M5), and the agent would not trade below.
  for (let i = 0; i < 3; i += 1) {
    a.clock.advance(200_000);
    await lock(a);
    await a.agent.tick();
  }
  assert.equal((await getState(db, a.config)).kill.by, 'agent', 'the recipient check killed it');
  assert.equal(await statusCount('recipient_is_trading'), 1);
  // While it is killed the price dips under the reference: a buy, once it may trade again.
  await dipAndTick(a);
  await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  await a.agent.tick();
  assert.deepEqual((await listCommands(db, { limit: 1 }))[0].result.cleared, ['kill'], 'the resume cleared the kill');
  const { kill } = await getState(db, a.config);
  assert.equal(kill && kill.by, 'agent', 'killed again on that tick, not up to 10 minutes later');
  assert.match(kill.reason, /fee recipient .*trading wallet/);
  assert.equal(await statusCount('recipient_is_trading'), 2);
  assert.equal(a.sends.length, 0, 'nothing was sent');
  assert.equal(await db.collection('trades').countDocuments(), 0);
  // Fixed on chain: the next confirmed resume reads it at once, and the agent trades.
  a.world.state.recipient = W.stranger;
  await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill, null);
  assert.equal(await db.collection('trades').countDocuments({ mode: 'live', status: 'filled' }), 1);
});

test('M-2: the re-read comes from the state: a resume whose batch failed after it cleared the kill still has the recipient read before any send', async () => {
  let failId = null;
  // A command's finish fails once (a database blip), after the resume before it was applied.
  const agentDb = dbOverriding(db, 'commands', 'findOneAndUpdate', async (call, [filter, ...rest]) => {
    if (failId !== null && filter && filter.id === failId && filter.status === 'pending') {
      failId = null;
      throw new Error('a database blip');
    }
    return call(filter, ...rest);
  });
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false }, agentDb });
  a.world.setHype(trading.address, 1000n * E18);
  await patchState(db, { kill: { reason: 'the pool\'s fee recipient is now the trading wallet', at: new Date(a.clock.now()), by: 'agent' } });
  await dipAndTick(a); // killed throughout; init read the recipient (a stranger then)
  a.world.state.recipient = trading.address;
  await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  failId = (await insertCommand(db, { type: 'limits', body: { maxTradePct: 4 }, by: 'ab12cd34' })).id;
  await assert.rejects(a.agent.tick(), /a database blip/);
  assert.equal((await getState(db, a.config)).kill, null, 'the resume cleared the kill before the batch failed');
  assert.equal(a.sends.length, 0);
  // The next tick: the limits command is applied again, and neither command says a kill was cleared.
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  const { kill } = await getState(db, a.config);
  assert.equal(kill && kill.by, 'agent', 'the recipient was read again: still the trading wallet, killed again');
  assert.equal(await statusCount('recipient_is_trading'), 1);
  assert.equal(a.sends.length, 0, 'nothing was sent');
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('M-2: while the recipient read a resume asked for fails, nothing is sent or re-sent; the next tick that reads it re-sends and trades', async () => {
  let failRead = false;
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false },
    readRpc: (rpc) => overlayRpc(rpc, { eth_call: async (p, next) => { if (failRead && isRecipientRead(p)) throw new Error('read timed out'); return next(); } }),
  });
  a.world.setHype(trading.address, 1000n * E18);
  await patchState(db, { kill: { reason: 'the pool\'s fee recipient is now the trading wallet', at: new Date(a.clock.now()), by: 'agent' } });
  await dipAndTick(a);
  await unbroadcast('trade:14'); // held bytes that step 2 re-sends once it may
  await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  failRead = true;
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill, null, 'the resume was applied');
  assert.equal(a.sends.length, 0, 'the recipient is not known: nothing is sent');
  assert.equal(a.resends.length, 0, 'nor re-sent');
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:14')).status, 'sent');
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /fee recipient failed: read timed out.*nothing is sent until it is read/.test(l.message)));
  failRead = false;
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  assert.equal(a.resends.length, 1, 'read, and not the trading wallet: the held bytes are re-sent');
  assert.equal((await swapRow('trade:14')).status, 'mined');
  assert.equal(await db.collection('trades').countDocuments({ mode: 'live', status: 'filled' }), 1, 'and it trades');
  assert.equal((await getState(db, a.config)).kill, null);
});
