'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { keccak256 } = require('ethers');
const { HOLDERS, HOOK, SPLITTER } = require('../montra/abi');
const { RpcError } = require('../rpc/client');
const { buildHypeTransfer } = require('../montra/trade');
const { NotAllowedError } = require('../send/allowlist');
const { runStep } = require('../send/steps');
const { createSendsRepo } = require('../db/sends');
const { acquireLock } = require('../db/lock');
const { getState, patchState } = require('../db/state');
const { insertDecision } = require('../db/decisions');
const { insertTrade } = require('../db/trades');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertCommand, listCommands } = require('../db/commands');
const { insertFunding } = require('../db/funding');
const { liveSwap, STUCK_AFTER } = require('../exec/live');
const { newPortfolio } = require('../exec/portfolio');
const { clearDatabase } = require('../../test/helpers/mongo');
const { dbFailing, dbOverriding } = require('../../test/helpers/dbProxy');
const { W } = require('../../test/helpers/liveWorld');
const { NOT_SEEDED, trading, fee, E18, OWNER, traderA, traderB, agentFor, dipAndTick, earlierContext, lock, FUND_ENV, FUND_WORLD, unbroadcast, swapRow, startOnce, setupDb } = require('../../test/helpers/agentHarness');

let db;
setupDb((d) => { db = d; });

test('both switches on: a live buy is sent through the allowlist, filled from its receipt, and books our self-rebate', async () => {
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', FUNDING_MODE: 'splitter', SPLITTER: W.splitter },
    world: { recipient: W.splitter, split: { recipients: [HOLDERS, trading.address], shares: [8000, 2000] } },
    switches: { swaps: true, funding: false },
  });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  await a.agent.tick();

  assert.equal(a.sends.length, 1);
  const t = await db.collection('trades').findOne();
  assert.equal(t.mode, 'live');
  assert.equal(t.status, 'filled');
  assert.equal(t.txHash, a.world.sent[0].hash);
  assert.equal((await db.collection('decisions').findOne({ id: t.decisionId })).outcome, 'live_filled');
  const fee = BigInt(t.feeRaw);
  assert.equal(t.creatorPartRaw, String(fee - fee / 4n));
  const live = await getPortfolio(db, 'live');
  const expected = (Number(fee - fee / 4n) / 1e18) * 0.2; // our splitter slot is 2000 of 10000
  assert.ok(Math.abs(live.selfRebateQuote - expected) < 1e-12, `${live.selfRebateQuote} vs ${expected}`);
});

test('start() settles an unsettled send before the first tick, which then books the pending live trade', async () => {
  let agent;
  // The loop's sleep between ticks stops the agent: start() runs recovery and exactly one tick.
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false },
    sleep: async () => { agent.stop(); },
  });
  agent = a.agent;
  a.world.setHype(trading.address, 1000n * E18);
  // A previous run: a live buy whose receipt was never seen.
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const amountIn = 10n * E18;
  const expectedOutRaw = a.world.outFor('buy', amountIn);
  const proposal = { action: 'buy', amountInRaw: amountIn, expectedOutRaw, minOutRaw: (expectedOutRaw * 99n) / 100n, impactBps: 1 };
  a.world.state.next = { hold: true };
  const pending = await liveSwap({ ctx: earlierContext(a), db, poolInfo: a.world.poolInfo(), proposal, decisionId: decision.id, config: a.config });
  assert.equal(pending.status, 'pending');
  await insertTrade(db, pending);
  a.world.land(pending.txHash);

  await agent.start();

  const row = await createSendsRepo(db).findSend({ cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap' });
  assert.equal(row.status, 'mined');
  const settledAt = a.log.lines.findIndex((l) => /settled/.test(l.message));
  const firstTick = a.log.lines.findIndex((l) => /^tick 1 /.test(l.message));
  assert.ok(settledAt >= 0 && settledAt < firstTick, 'recovery ran before the first tick');
  const t = await db.collection('trades').findOne({ decisionId: decision.id });
  assert.equal(t.status, 'filled');
  assert.equal((await db.collection('decisions').findOne({ id: decision.id })).outcome, 'live_filled');
  assert.equal(a.world.sent.length, 1, 'nothing new was signed');
  assert.equal(await db.collection('locks').countDocuments(), 0, 'stop() released the lock');
  // Booked into the live portfolio once: by the tick that saw it settle, never again.
  assert.equal((await getPortfolio(db, 'live')).today.trades, 1);
  await acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
  await agent.tick();
  const live = await getPortfolio(db, 'live');
  assert.equal(live.today.trades, 1);
  assert.equal(live.feesQuote, Number(BigInt(t.feeRaw)) / 1e18);
});

test('every live send context, trading and fee, is behind the allowlist: a transaction off it is refused before signing', async () => {
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'recipient', AI_MAX_CAPITAL_QUOTE: '1000000', OWNER_ADDRESS: W.owner },
    world: { recipient: fee.address }, withFee: true,
  });
  const persist = async () => {};
  const toOwner = { ...buildHypeTransfer({ to: W.owner, amount: 1n }), gasLimit: 21000n };
  // Before the agent has resolved the pool, the deferred allowlist refuses even what it will allow.
  await assert.rejects(a.ctx.sender.send({ wallet: trading, tx: toOwner, kind: 'transfer', persist }), /not built yet/);
  await lock(a);
  await a.agent.tick();
  assert.equal(a.ctx.allowlist.isSet(), true, 'init() set the real list');
  const calls = a.world.rpc.calls.length;
  await assert.rejects(a.ctx.sender.send({ wallet: trading, tx: { ...buildHypeTransfer({ to: W.stranger, amount: 1n }), gasLimit: 21000n }, kind: 'transfer', persist }), NotAllowedError);
  const redirect = { to: W.hook, data: HOOK.encodeFunctionData('updateRecipient', [a.world.pool.poolId, W.stranger]), value: 0n, gasLimit: 100_000n };
  await assert.rejects(a.feeCtx.sender.send({ wallet: fee, tx: redirect, kind: 'trade', persist }), NotAllowedError);
  assert.equal(a.world.rpc.calls.length, calls, 'refused before any nonce read, signature or send');
  assert.equal(a.world.attempts.length, 0);
});

test('a live swap whose approval may have gone out is recorded as an error, never as a block, and nothing trades until it settles', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', GAS_TOPUP_MAX_QUOTE: '5' }, world: { quote: 'erc20' }, switches: { swaps: true, funding: false } });
  a.world.setQuote(trading.address, 1000n * E18);
  a.world.setHype(trading.address, 10n * E18);
  await dipAndTick(a);
  a.world.state.next = { hold: true }; // the approval is taken but its receipt never comes
  await a.agent.tick();
  const decision = await db.collection('decisions').findOne({ outcome: { $ne: 'wait' } });
  assert.equal(decision.outcome, 'error');
  assert.ok(decision.checks.length >= 16 && decision.checks.every((c) => c.ok), 'every check passed: it was not blocked');
  assert.ok(decision.error);
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.equal(a.world.sent.length, 1);
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal(await db.collection('decisions').countDocuments({ outcome: { $ne: 'wait' } }), 1, 'no new proposal behind the unsettled approval');
  assert.equal(a.world.sent.length, 1);
});

test('with LIVE_SWAPS_ALLOWED but the swaps switch off, held trade bytes whose nonce is unused are not re-sent on start or in a tick; with it on they are', async () => {
  // Funding is fully on, so step 2 runs: it must not settle the swaps switch's row by re-sending it.
  const a = await startOnce({ env: { ...FUND_ENV, LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, world: FUND_WORLD, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  const hash = await unbroadcast('trade:5');
  await a.agent.start();
  assert.ok(a.log.lines.some((l) => /^tick 1 /.test(l.message)), 'start() ran its tick');
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:5')).status, 'sent');
  assert.equal(await db.collection('funding').countDocuments(), 0, 'and the unsettled row holds funding back');

  await patchState(db, { 'switches.swaps': true });
  await lock(a);
  await a.agent.tick();
  assert.equal(a.resends.length, 1);
  assert.equal(a.world.sent[0].hash, hash);
  assert.equal((await swapRow('trade:5')).status, 'mined');
});

test('with its switch off, a held send whose receipt exists is settled from the receipt alone', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner } });
  a.world.setHype(trading.address, 1000n * E18);
  const earlier = earlierContext(a);
  a.world.state.next = { hold: true };
  await assert.rejects(runStep(earlier, {
    cycleId: 'trade:6', leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n,
    build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }),
  }), (err) => err.maybeSent === true);
  a.world.land(a.world.sent[0].hash);
  await a.agent.start();
  assert.equal((await swapRow('trade:6')).status, 'mined');
  assert.equal(a.resends.length, 0, 'never through the sender');
  assert.equal(a.world.attempts.length, 1, 'only the original broadcast');
  assert.ok(a.log.lines.some((l) => /settled from its receipt/.test(l.message)));
});

test('while killed nothing is re-sent, even with both switches on', async () => {
  const a = await startOnce({ env: { ...FUND_ENV, LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, world: FUND_WORLD, switches: { swaps: true, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await patchState(db, { kill: { reason: 'checking', at: new Date(a.clock.now()), by: 'ab12cd34' } });
  await unbroadcast('trade:7');
  await a.agent.start(); // recovery at start, then step 2 of a live tick
  assert.ok(a.log.lines.some((l) => /^tick 1 live/.test(l.message)));
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:7')).status, 'sent');
});

test('a live buy pending across ticks, with its tokens already in the wallet, books avgCost once', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  a.world.state.next = { hold: true }; // the swap is taken and moves the wallet, but no receipt is seen
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.equal(t.status, 'pending');
  assert.ok(a.world.balanceOf(W.token, trading.address) > 0n, 'the wallet already holds the tokens');
  a.clock.advance(5000);
  await a.agent.tick(); // still unsettled: the stored row keeps its own balances
  assert.equal((await getPortfolio(db, 'live')).tokenRaw, '0');
  a.world.land(t.txHash);
  a.clock.advance(5000);
  await a.agent.tick();
  const filled = await db.collection('trades').findOne({ id: t.id });
  assert.equal(filled.status, 'filled');
  const live = await getPortfolio(db, 'live');
  const price = (Number(BigInt(filled.quoteRaw)) / 1e18) / (Number(BigInt(filled.tokenRaw)) / 1e18);
  assert.ok(Math.abs(live.avgCost - price) / price < 1e-9, `avgCost ${live.avgCost} vs fill price ${price}`);
  assert.equal(live.today.trades, 1);
  assert.equal(live.tokenRaw, a.world.balanceOf(W.token, trading.address).toString(), 'the wallet is the truth again');
});

// hd-15: a fill written filled but not yet booked (a crash, or a booking that threw) is booked by
// step 2 on a later tick. Until then step 9 keeps the stored live row: re-based onto the wallet,
// which already shows the fill, the row would then book it a second time.
test('a fill left unbooked keeps step 9 from re-basing the live row onto the wallet', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  const tokens = 990n * E18;
  a.world.setHype(trading.address, 999n * E18);
  a.world.setBalance(W.token, trading.address, tokens); // the wallet already shows the buy
  await savePortfolio(db, 'live', newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }));
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const blockTime = Math.floor(a.clock.now() / 1000) - 60;
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'filled', blockNumber: 1, blockTime, at: new Date(blockTime * 1000),
    amountInRaw: String(E18), amountOutRaw: String(tokens), quoteRaw: String(E18), tokenRaw: String(tokens), expectedOutRaw: String(tokens), minOutRaw: String(tokens),
    impactBps: 1, feeRaw: '0', creatorPartRaw: '0', gasWei: '0', txHash: '0x' + '12'.repeat(32), booked: false,
  });
  // A send recovery cannot settle (from a wallet this agent has no key for) keeps step 2 from running.
  const raw = await fee.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await createSendsRepo(db).recordSend({ cycleId: 'funding:1', leg: 'collect', step: 'collect', status: 'sent', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: fee.address });
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('trades').findOne({ id: t.id })).booked, false, 'step 2 did not run');
  assert.equal((await getPortfolio(db, 'live')).tokenRaw, '0', 'the stored row keeps its own balances');

  await db.collection('sends').deleteMany({ cycle_id: 'funding:1' });
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await db.collection('trades').findOne({ id: t.id })).booked, true);
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.today.trades, live.bookedTradeIds], [1, [t.id]]);
  assert.ok(Math.abs(live.avgCost - 1 / 990) < 1e-15, `avgCost ${live.avgCost}: one booking's, 1 quote for 990 tokens`);
  assert.equal(live.tokenRaw, String(tokens), 'the wallet is the truth again');
});

test('Montra\'s bar on a live swap pauses the agent for an hour and emits a status event', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  a.world.state.next = { refuse: new RpcError({ code: -32005, message: 'barred for an hour', data: { montra: 'barred' } }) };
  const at = a.clock.now();
  await a.agent.tick();
  const { barred } = (await getState(db, a.config)).pauses;
  assert.deepEqual([barred.at, barred.until], [new Date(at), new Date(at + 3_600_000)]);
  assert.match(barred.reason, /barred/);
  assert.deepEqual((await db.collection('events').find({ type: 'status' }).toArray()).map((e) => e.data.reason), ['barred']);
  assert.equal((await db.collection('decisions').findOne({ outcome: { $ne: 'wait' } })).outcome, 'error');
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('item 3: a pending live trade whose receipt cannot be read as a fill never stops the tick; after 10 tries it is marked stuck, once', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  // A previous run's swap row is mined, but its receipt has no Swap log (here: a plain transfer).
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const earlier = earlierContext(a);
  const r = await runStep(earlier, { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const t = await insertTrade(db, { id: null, mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: '1', expectedOutRaw: '1', minOutRaw: '1', impactBps: 1, txHash: r.hash, at: new Date(a.clock.now()) });
  await lock(a);
  await a.agent.tick();
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 1, 'the tick went on to its snapshot');
  let row = await db.collection('trades').findOne({ id: t.id });
  assert.equal(row.status, 'pending', 'left pending: trading stays blocked behind it');
  assert.equal(row.resolveAttempts, 1);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && new RegExp(`trade #${t.id}`).test(l.message)));
  for (let i = 0; i < 10; i += 1) { a.clock.advance(5000); await a.agent.tick(); }
  row = await db.collection('trades').findOne({ id: t.id });
  assert.equal(row.status, 'pending');
  assert.equal(row.stuck, true);
  assert.match(row.error, /Swap/);
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 11);
  const stuck = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'trade_stuck');
  assert.equal(stuck.length, 1, 'one status event, when it became stuck');
  assert.equal(await db.collection('decisions').countDocuments({ outcome: { $in: ['live_filled', 'paper_filled'] } }), 0, 'nothing traded behind it');
});

// hd-1: a mined swap whose receipt the node does not return counts as a failed read too.
test('a pending live trade whose mined swap has no receipt is marked stuck and sends one trade_stuck status', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const hash = '0x' + 'ab'.repeat(32); // mined in the ledger; the node has no receipt for it
  await createSendsRepo(db).recordSend({ cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', status: 'mined', hash, nonce: 0, dryRun: false, from: trading.address });
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: hash, at: new Date(a.clock.now()), resolveAttempts: STUCK_AFTER - 1, resolveError: 'no receipt yet',
  });
  await lock(a);
  await a.agent.tick();
  const row = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([row.status, row.resolveAttempts, row.stuck], ['pending', STUCK_AFTER, true]);
  assert.match(row.error, /no receipt/);
  const stuck = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'trade_stuck');
  assert.equal(stuck.length, 1, 'one status event, when it became stuck');
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 1, 'the tick went on to its snapshot');
});

test('item 11: the MONTRA pairing (an ERC-20 quote that is currency1): pool read, mid, depth, ingest sides, and a live buy read from its receipt', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', GAS_TOPUP_MAX_QUOTE: '5' }, world: { quote: 'erc20' }, switches: { swaps: true, funding: false } });
  assert.equal(a.world.pool.quoteIsCurrency0, false, 'the fixture: the token 0x7e57… sorts before the quote 0x9a07…, so the quote is currency1');
  a.world.setQuote(trading.address, 1000n * E18);
  a.world.setHype(trading.address, 10n * E18); // gas: an ERC-20 quote is not HYPE
  await dipAndTick(a);

  // Pool read and mid: quote per token, the right way up.
  const [first] = await db.collection('snapshots').find(NOT_SEEDED).sort({ at: 1 }).limit(1).toArray();
  assert.ok(Math.abs(first.mid - 0.001) / 0.001 < 1e-6, `mid ${first.mid}`);
  assert.equal(first.valuation.mode, 'live');
  assert.ok(Math.abs(first.valuation.capitalQuote - 1000) < 1e-9, `capital ${first.valuation.capitalQuote}`);
  // Depth: small, finite impacts both ways (the probe sizes are in the quote, converted at mid for a sell).
  assert.equal(first.depth.length, 3);
  for (const p of first.depth) for (const bps of [p.buyImpactBps, p.sellImpactBps]) assert.ok(Number.isFinite(bps) && bps >= 0 && bps < 10, `impact ${bps} bps`);

  // Ingest: the other traders' buy and sell, with the quote amounts on the quote's side.
  const byTrader = Object.fromEntries((await db.collection('swaps').find().toArray()).map((s) => [s.trader.toLowerCase(), s]));
  const buy = byTrader[traderA.toLowerCase()];
  const sell = byTrader[traderB.toLowerCase()];
  assert.equal(buy.side, 'buy');
  assert.equal(sell.side, 'sell');
  assert.ok(Math.abs(buy.quote - 150 * 0.998) < 0.01, `buy quote ${buy.quote}`);
  assert.ok(Math.abs(buy.token - (150 * 0.998) / 0.001) / buy.token < 0.01, `buy token ${buy.token}`);
  assert.ok(Math.abs(sell.token - 150 / 0.001) < 1, `sell token ${sell.token}`);
  assert.ok(Math.abs(sell.priceAfter - 0.001) / 0.001 < 1e-6, `price after ${sell.priceAfter}`);

  // The dip: a live buy, the quote approved to LaunchRouter, the fill read from the receipt.
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.deepEqual([t.mode, t.side, t.status], ['live', 'buy', 'filled']);
  const [approve, swap] = a.world.sent.map((x) => x.tx);
  assert.equal(approve.to, W.quote);
  assert.equal(swap.to, W.router);
  const amountIn = BigInt(t.amountInRaw);
  assert.equal(t.quoteRaw, String(amountIn), 'a buy paid the pool\'s quote plus the fee: the whole amount in');
  assert.equal(t.tokenRaw, String(a.world.outFor('buy', amountIn)));
  assert.equal(t.feeRaw, String(a.world.feeFor('buy', amountIn)));
  assert.ok(Math.abs(t.price - 0.000985 / 0.998) / t.price < 0.01, `price ${t.price}`);
  const live = await getPortfolio(db, 'live');
  assert.equal(live.tokenRaw, t.tokenRaw);
  assert.equal(BigInt(live.quoteRaw), 1000n * E18 - amountIn);
});

const SETTLE_REASON = 'read on the explorer';

const eventsOf = async (type, id) => (await db.collection('events').find({ type }).sort({ seq: 1 }).toArray()).map((e) => e.data).filter((d) => d.id === id);

// A live buy of 1 HYPE that a previous run made: its swap is mined and its receipt reads as a fill,
// but the trade was left pending and marked stuck (as after 10 failed reads). The live row holds
// the wallet as it was before the buy. With `settle`, the operator's trade_settle is queued with
// what the buy really received. Then one tick, and what it booked.
async function stuckBuyTicked({ settle }) {
  await clearDatabase(db);
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }));
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const expected = a.world.outFor('buy', E18);
  const proposal = { action: 'buy', amountInRaw: E18, expectedOutRaw: expected, minOutRaw: (expected * 99n) / 100n, impactBps: 1 };
  const fill = await liveSwap({ ctx: earlierContext(a), db, poolInfo: a.world.poolInfo(), proposal, decisionId: decision.id, config: a.config });
  assert.equal(fill.status, 'filled', 'the receipt reads as a fill');
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(expected), minOutRaw: String(proposal.minOutRaw),
    impactBps: 1, txHash: fill.txHash, at: new Date(a.clock.now()), stuck: true, error: 'its fill could not be read after 10 attempts: rpc down', resolveAttempts: 10,
  });
  await db.collection('decisions').updateOne({ id: decision.id }, { $set: { tradeId: t.id } });
  if (settle) await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw: fill.amountOutRaw, reason: SETTLE_REASON }, by: 'ab12cd34' });
  await lock(a);
  await a.agent.tick();
  return {
    fill,
    trade: await db.collection('trades').findOne({ id: t.id }, { projection: { _id: 0 } }),
    portfolio: await getPortfolio(db, 'live'),
    decision: await db.collection('decisions').findOne({ id: decision.id }, { projection: { _id: 0 } }),
    tradeEvents: await eventsOf('trade', t.id),
    decisionEvents: await eventsOf('decision', decision.id),
    commands: await listCommands(db, { limit: 10 }),
  };
}

test('trade_settle: the operator\'s settle books a stuck trade as its receipt would have: the trade, the live row, the decision and their events', async () => {
  const read = await stuckBuyTicked({ settle: false }); // step 2 reads the fill from its receipt
  const settled = await stuckBuyTicked({ settle: true }); // step 1 settles it from the operator's amount
  const { feeRaw, creatorPartRaw, settledBy, settleReason, bookNote, ...booked } = settled.trade;
  const { feeRaw: readFee, creatorPartRaw: readCreator, bookNote: readNote, ...readBooked } = read.trade;
  // The note each booking gives its decision, kept on the trade (L15).
  assert.deepEqual([bookNote, readNote], ['settled by the operator; gas from its receipt', null]);
  assert.equal(readBooked.status, 'filled');
  assert.deepEqual(booked, readBooked, 'every field a fill books: amounts, price, slippage, gas, block and time');
  assert.deepEqual([feeRaw, creatorPartRaw, settledBy, settleReason], [null, null, 'operator', SETTLE_REASON]);
  assert.equal(readFee, read.fill.feeRaw);
  // The live row: the same inventory, cost basis, P&L, gas and trade count. Only the fee is not known
  // (and savePortfolio stamps updatedAt from the wall clock).
  const withoutFees = ({ _id, updatedAt, feesQuote, today: { feesQuote: todayFees, ...today }, ...rest }) => ({ ...rest, today });
  assert.deepEqual(withoutFees(settled.portfolio), withoutFees(read.portfolio));
  assert.equal(settled.portfolio.today.trades, 1);
  assert.deepEqual([settled.portfolio.feesQuote, read.portfolio.feesQuote > 0], [0, true]);
  // The decision has the same outcome; its note says the operator settled it.
  assert.deepEqual([read.decision.outcome, read.decision.error], ['live_filled', null]);
  assert.equal(settled.decision.outcome, 'live_filled');
  assert.equal(settled.decision.error, 'settled by the operator; gas from its receipt');
  // One decision event and one trade event each, as the trade settles.
  for (const x of [read, settled]) {
    assert.deepEqual(x.decisionEvents.map((d) => d.outcome), ['live_filled']);
    assert.deepEqual(x.tradeEvents.map((d) => [d.status, d.stuck]), [['filled', undefined]]);
  }
  const [cmd] = settled.commands;
  assert.deepEqual([cmd.type, cmd.status], ['trade_settle', 'applied']);
  assert.deepEqual(cmd.result, { tradeId: settled.trade.id, status: 'filled', amountOutRaw: settled.fill.amountOutRaw, gasWei: settled.trade.gasWei, note: settled.decision.error });
});

test('trade_settle books a stuck trade once, with live swaps switched off too: a second settle is already_settled, nothing is left pending, and the live row counts one trade', async () => {
  // Swaps off (mode paper), as an operator may leave them while a trade is stuck: step 2 does not
  // run, and the settle still books the live row.
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: false, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  // A previous run's swap row is mined, but its receipt has no Swap log (here: a plain transfer).
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const r = await runStep(earlierContext(a), { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: r.hash, at: new Date(a.clock.now()), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  const body = { tradeId: t.id, amountOutRaw: String(995n * E18), reason: SETTLE_REASON };
  await insertCommand(db, { type: 'trade_settle', body, by: 'ab12cd34' });
  await insertCommand(db, { type: 'trade_settle', body, by: 'ab12cd34' });
  await lock(a);
  await a.agent.tick();
  const codesNow = async () => (await listCommands(db, { limit: 10 })).reverse().map((c) => [c.status, c.status === 'rejected' ? c.result.code : null]);
  assert.deepEqual(await codesNow(), [['applied', null], ['rejected', 'already_settled']]);
  const row = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([row.status, row.amountOutRaw, row.settledBy, row.stuck], ['filled', String(995n * E18), 'operator', undefined]);
  assert.equal(await db.collection('trades').countDocuments({ mode: 'live', status: 'pending' }), 0, 'nothing pending: trading is no longer blocked behind it');
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.today.trades, live.tokenRaw, live.gasWei], [1, String(995n * E18), String(60_000n * 500_000_000n)], 'booked on a new live row: the token received and the receipt\'s gas');
  assert.equal((await db.collection('decisions').findOne({ id: decision.id })).outcome, 'live_filled');
  assert.ok(a.log.lines.some((l) => l.level === 'info' && new RegExp(`live trade #${t.id} .*settled by the operator`).test(l.message)));
  // A third on a later tick is refused the same way and books nothing more.
  await insertCommand(db, { type: 'trade_settle', body, by: 'ab12cd34' });
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  assert.deepEqual((await codesNow()).slice(2), [['rejected', 'already_settled']]);
  assert.equal((await getPortfolio(db, 'live')).today.trades, 1);
  assert.equal((await eventsOf('trade', t.id)).length, 1, 'one trade event: settled once');
});

// Final review item 1: a settle never books a trade without a time. With no block readable while it
// settles, the agent books it at the trade's own time plus DEADLINE_SEC (the latest the router could
// have mined it), so the integrity checks count it as recent.
test('trade_settle: with no block readable while it settles, the agent books the trade at its own time plus DEADLINE_SEC, marked, and the decision says so', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner, DEADLINE_SEC: '45' }, switches: { swaps: false, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick(); // init, with the chain readable
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const r = await runStep(earlierContext(a), { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const at = new Date(a.clock.now());
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: r.hash, at, stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw: String(995n * E18), reason: SETTLE_REASON }, by: 'ab12cd34' });
  const real = a.world.rpc.call.bind(a.world.rpc);
  a.world.rpc.call = async (m, args) => (m === 'eth_getTransactionReceipt' || m === 'eth_getBlockByNumber' ? Promise.reject(new Error('rpc down')) : real(m, args));
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  const [cmd] = await listCommands(db, { limit: 1 });
  assert.deepEqual([cmd.type, cmd.status], ['trade_settle', 'applied']);
  const row = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([row.status, row.blockNumber, row.blockTime, row.blockTimeFrom], ['filled', null, at.getTime() / 1000 + 45, 'settle']);
  const { error } = await db.collection('decisions').findOne({ id: decision.id });
  assert.equal(error, 'settled by the operator; its receipt could not be read, so gas is booked as 0, and it is booked at its own time plus DEADLINE_SEC, 45 s (the router mines it no later)');
});

// hd-13: start() applies the commands queued while the agent was down (tick.js startUp), with the
// tick's settle hook. A stuck live buy that a previous run left (its swap mined, its receipt with no
// Swap log), a trade_settle for it of `amountOutRaw` queued, and a kill behind it; then start(),
// which applies them before its one tick.
async function settleQueuedAtStart(amountOutRaw) {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }));
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const r = await runStep(earlierContext(a), { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: r.hash, at: new Date(a.clock.now()), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw, reason: SETTLE_REASON }, by: 'ab12cd34' });
  await insertCommand(db, { type: 'kill', body: { reason: 'stop after the settle' }, by: 'ab12cd34' });
  await a.agent.start();
  const cmds = (await listCommands(db, { limit: 10 })).reverse().map((c) => [c.type, c.status, c.status === 'rejected' ? c.result.code : null]);
  return { a, t, cmds, trade: await db.collection('trades').findOne({ id: t.id }), live: await getPortfolio(db, 'live'), state: await getState(db, a.config) };
}

test('start() applies a trade_settle queued while the agent was down, and the kill queued behind it', async () => {
  const { t, cmds, trade, live, state } = await settleQueuedAtStart(String(995n * E18));
  assert.deepEqual(cmds, [['trade_settle', 'applied', null], ['kill', 'applied', null]]);
  assert.deepEqual([trade.status, trade.settledBy, trade.amountOutRaw, trade.stuck, trade.booked], ['filled', 'operator', String(995n * E18), undefined, true]);
  // Booked onto the live row once (its tick then takes the balances from the wallet).
  assert.deepEqual([live.today.trades, live.bookedTradeIds], [1, [t.id]]);
  assert.ok(Math.abs(live.avgCost - 1 / 995) < 1e-15, `avgCost ${live.avgCost}: 1 quote for 995 tokens`);
  assert.equal(state.kill.reason, 'stop after the settle');
});

test('start() rejects a queued trade_settle under minOutRaw (invalid_amount) with nothing booked, and still applies the kill queued behind it', async () => {
  const { cmds, trade, live, state } = await settleQueuedAtStart(String(989n * E18));
  assert.deepEqual(cmds, [['trade_settle', 'rejected', 'invalid_amount'], ['kill', 'applied', null]]);
  assert.deepEqual([trade.status, trade.stuck, trade.booked], ['pending', true, undefined]);
  assert.deepEqual([live.today.trades, live.avgCost, live.bookedTradeIds], [0, 0, undefined], 'nothing booked');
  assert.equal(state.kill.reason, 'stop after the settle');
});

test('trade_settle: a settle that throws (a database error) is rejected settle_failed and logged; a kill queued behind it still applies, and the tick goes on', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const r = await runStep(earlierContext(a), { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: r.hash, at: new Date(a.clock.now()), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw: String(995n * E18), reason: SETTLE_REASON }, by: 'ab12cd34' });
  await insertCommand(db, { type: 'kill', body: { reason: 'stop now' }, by: 'ab12cd34' });
  // The settle's read of the send ledger fails once.
  const findSend = a.ctx.repo.findSend;
  let failures = 1;
  a.ctx.repo.findSend = async (key) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('mongo down');
    }
    return findSend(key);
  };
  await lock(a);
  await a.agent.tick();
  const cmds = (await listCommands(db, { limit: 10 })).reverse();
  assert.deepEqual(cmds.map((c) => [c.type, c.status, c.status === 'rejected' ? c.result.code : null]), [['trade_settle', 'rejected', 'settle_failed'], ['kill', 'applied', null]]);
  assert.equal((await getState(db, a.config)).kill.reason, 'stop now');
  const row = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([row.status, row.stuck], ['pending', true], 'nothing was settled');
  assert.ok(a.log.lines.some((l) => l.level === 'error' && new RegExp(`settling trade #${t.id} failed: mongo down`).test(l.message)));
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 1, 'the tick went on to its snapshot');
});

// C1 (final review), the live twin: a step 12 live fill read from its receipt at once is written
// `booked: false` and booked onto the live row as step 2 books, so a throw after its insert never
// loses it (avgCost, today, the self-rebate), and nothing books it twice.
test('C1: a step 12 live fill whose trade event fails is booked once: today.trades, avgCost and bookedTradeIds hold it exactly once', async () => {
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false },
    agentDb: dbOverriding(db, 'events', 'insertOne', (call, [doc, ...rest]) => (doc.type === 'trade' ? Promise.reject(new Error('events down')) : call(doc, ...rest))),
  });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  const before = await getPortfolio(db, 'live');
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.deepEqual([t.mode, t.status], ['live', 'filled']);
  a.clock.advance(5000);
  await a.agent.tick();
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.today.trades, live.bookedTradeIds], [1, [t.id]]);
  assert.ok(live.avgCost !== before.avgCost && live.avgCost > 0, 'the fill moved the cost basis');
  assert.equal((await db.collection('trades').findOne({ id: t.id })).booked, true);
});

test('C1: a step 12 live fill whose decision update fails is booked by the next tick\'s step 2, once, and its decision finished', async () => {
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false },
    agentDb: dbFailing(db, 'decisions', 'updateOne', 1, 'transient db error'),
  });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  await assert.rejects(a.agent.tick(), /transient db error/);
  const t = await db.collection('trades').findOne();
  assert.deepEqual([t.mode, t.status], ['live', 'filled']);
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.today.trades, live.bookedTradeIds], [1, [t.id]]);
  assert.equal(live.feesQuote, Number(BigInt(t.feeRaw)) / 1e18);
  assert.equal((await db.collection('trades').findOne({ id: t.id })).booked, true);
  const decision = await db.collection('decisions').findOne({ id: t.decisionId });
  assert.deepEqual([decision.outcome, decision.tradeId], ['live_filled', t.id]);
  assert.equal(a.world.sent.length, 1, 'nothing more was sent');
});

// M2 (final review): a held swap whose transaction the node returns in a block, but whose receipt it
// never returns. Before, each tick re-sent it, waited out its confirm wait and held it again, so the
// trade never became stuck and trade_settle could not reach it. Now each such answer is counted on
// the send row (no re-send); at STUCK_AFTER the pool's Swap log from that transaction proves it
// succeeded, the row is recorded mined, and the trade goes the stuck -> trade_settle way.
test('M2: a swap mined in a block whose receipt never reads is handed to the stuck trade path, and the operator settles it', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  a.world.state.next = { hold: true };
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.equal(t.status, 'pending');
  // The swap lands, with its logs; this node returns the transaction with its block, never its receipt.
  a.world.land(t.txHash);
  const receiptOf = a.world.handlers.eth_getTransactionReceipt;
  a.world.handlers.eth_getTransactionReceipt = ([h]) => (h === t.txHash ? null : receiptOf([h]));
  const sentBefore = a.world.attempts.length;
  for (let i = 0; i < 2 * STUCK_AFTER + 2; i += 1) {
    a.clock.advance(5000);
    await a.agent.tick();
  }
  assert.equal(a.world.attempts.length, sentBefore, 'a transaction in a block is never sent again');
  const row = await swapRow(`trade:${t.decisionId}`);
  assert.equal(row.status, 'mined');
  assert.ok(row.included.count >= STUCK_AFTER);
  const stuck = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([stuck.status, stuck.stuck], ['pending', true]);
  const statuses = (await db.collection('events').find({ type: 'status' }).toArray()).map((e) => e.data.reason);
  assert.ok(statuses.includes('trade_stuck'), 'a status event says so');

  const amountOutRaw = a.world.outFor('buy', BigInt(t.amountInRaw));
  await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw: String(amountOutRaw), reason: SETTLE_REASON }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  const settled = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([settled.status, settled.settledBy, settled.booked], ['filled', 'operator', true]);
  assert.equal((await getPortfolio(db, 'live')).today.trades, 1);
});

// Review 2026-12-08 (integrity-2, failclosed-2): a live swap that landed but whose trade was never
// written (its write failed, or the process died between the swap and its record) left its decision
// live_pending with no trade, which every check missed: the next opposite trade went with nobody in
// between. The next tick's step 2 gives such a decision the pending trade liveSwap would have
// returned, and books it from the swap's receipt, before any new trade.
test('a live fill whose trade write failed is adopted by the next tick: booked once, its decision finished, and a sell then waits for an outside trade after it', async () => {
  // The rise below comes with no swap (nobody else trades), so every read after it fails the swaps
  // check and takes no depth probe (rehearsal E, 2026-12-08). A probe every 60 ticks keeps the first
  // one fresh for 15 min (3 x 60 ticks of 5 s), past this test's 11.
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', DEPTH_EVERY_TICKS: '60' }, switches: { swaps: true, funding: false },
    agentDb: dbFailing(db, 'trades', 'insertOne', 1, 'trades write failed'),
  });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  await assert.rejects(a.agent.tick(), /trades write failed/);
  const decision = await db.collection('decisions').findOne({ outcome: 'live_pending' });
  assert.ok(decision, 'the decision was written before the swap');
  assert.equal(decision.tradeId, null);
  assert.equal(await db.collection('trades').countDocuments(), 0, 'the swap landed; its trade was not written');
  assert.equal((await swapRow(`trade:${decision.id}`)).status, 'mined');

  a.clock.advance(5000);
  await a.agent.tick();
  const t = await db.collection('trades').findOne({ decisionId: decision.id });
  assert.deepEqual([t.mode, t.side, t.status, t.booked, t.txHash], ['live', 'buy', 'filled', true, a.world.sent[0].hash]);
  const done = await db.collection('decisions').findOne({ id: decision.id });
  assert.deepEqual([done.outcome, done.tradeId], ['live_filled', t.id]);
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.today.trades, live.bookedTradeIds], [1, [t.id]]);
  assert.equal(a.world.sent.length, 1, 'nothing more was sent');

  // The price rises well past the band (the reference catches up slowly); nobody else trades. Past
  // the 10 min gap the sell still waits for an outside trade after the adopted buy.
  a.world.setMid(0.00103);
  for (let s = 0; s < 640; s += 5) {
    a.clock.advance(5000);
    await a.agent.tick();
  }
  assert.equal(await db.collection('trades').countDocuments({ side: 'sell' }), 0, 'no sell with nobody in between');
  const gaps = (await db.collection('decisions').find({ 'proposal.action': 'sell' }).toArray())
    .map((d) => d.checks.find((c) => c.code === 'opposite_side_gap')).filter((c) => c && !c.ok).map((c) => c.detail);
  assert.ok(gaps.includes('0 outside trades since the last buy, 1 needed'), gaps.join('; '));
});

test('start(): a live swap sent just before a crash, with no trade written, is settled, adopted and booked before the first tick trades', async () => {
  let agent;
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false },
    sleep: async () => { agent.stop(); },
  });
  agent = a.agent;
  a.world.setHype(trading.address, 1000n * E18);
  // A previous run: its decision, then its swap sent, then the process died before the trade was written.
  const amountIn = 10n * E18;
  const expectedOutRaw = a.world.outFor('buy', amountIn);
  const proposal = { action: 'buy', reason: 'a previous run', amountInRaw: amountIn, expectedOutRaw, minOutRaw: (expectedOutRaw * 99n) / 100n, impactBps: 1 };
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal, checks: [], tradeId: null, error: null });
  a.world.state.next = { hold: true };
  const sent = await liveSwap({ ctx: earlierContext(a), db, poolInfo: a.world.poolInfo(), proposal, decisionId: decision.id, config: a.config });
  assert.equal(sent.status, 'pending');
  a.world.land(sent.txHash);

  await agent.start();
  const t = await db.collection('trades').findOne({ decisionId: decision.id });
  assert.ok(t, 'its trade was written');
  assert.deepEqual([t.mode, t.side, t.status, t.txHash, t.booked], ['live', 'buy', 'filled', sent.txHash, true]);
  assert.equal(t.amountOutRaw, String(expectedOutRaw), 'read from its receipt');
  const done = await db.collection('decisions').findOne({ id: decision.id });
  assert.deepEqual([done.outcome, done.tradeId], ['live_filled', t.id]);
  assert.equal((await getPortfolio(db, 'live')).today.trades, 1);
  assert.equal(a.world.sent.length, 1, 'nothing new was signed');
});

test('a live decision left live_pending whose swap never went out (no ledger row) is closed as never sent, and blocks nothing after', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  const proposal = { action: 'buy', reason: 'a previous run', amountInRaw: E18, expectedOutRaw: 1000n * E18, minOutRaw: 990n * E18, impactBps: 1 };
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal, checks: [], tradeId: null, error: null });
  await lock(a);
  await a.agent.tick();
  const t = await db.collection('trades').findOne({ decisionId: decision.id });
  assert.deepEqual([t.status, t.amountOutRaw, t.gasWei, t.bookNote], ['reverted', '0', '0', 'no ledger row for the swap: it never went out']);
  const done = await db.collection('decisions').findOne({ id: decision.id });
  assert.deepEqual([done.outcome, done.tradeId, done.error], ['live_reverted', t.id, 'no ledger row for the swap: it never went out']);
  assert.equal(await db.collection('trades').countDocuments({ status: 'pending' }), 0, 'nothing left pending to block trading');
});

// Review 2026-12-08 (keyless-fee-row-blocks): at this launch the fee wallet is the owner's own, which
// he also uses by hand. A claim of ELYMM's that the node refused as maybe-sent stays held, and the
// owner's own transaction then takes its nonce. Restarted with live funding off in the environment,
// the agent loads no fee key: the held claim is still settled from the chain (dropped once that is
// confirmed), its cycle abandoned, and live trading goes on, rather than waiting for the key for good.
test('a held fee-wallet send with no fee key loaded (live funding off in the environment) is settled from the chain, and live trading goes on', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  assert.equal(a.feeCtx, null, 'no fee key in this process');
  a.world.setHype(trading.address, 1000n * E18);
  a.world.setHype(fee.address, 10n * E18);
  await insertFunding(db, { id: 1, mode: 'recipient' });
  const tx = (value) => ({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  const raw = await fee.signTransaction(tx(1n));
  const repo = createSendsRepo(db);
  await repo.recordSend({ cycleId: 'funding:1', leg: 'funding', step: 'claim', status: 'signed', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: fee.address });
  await a.world.rpc.call('eth_sendRawTransaction', [await fee.signTransaction(tx(2n))]); // the owner's own, by hand
  const attempts = a.world.attempts.length;

  await dipAndTick(a);
  for (let i = 0; i < 20 && !(await db.collection('trades').countDocuments({ mode: 'live' })); i += 1) {
    await a.agent.tick();
    a.clock.advance(5000);
  }
  const claim = await repo.findSend({ cycleId: 'funding:1', leg: 'funding', step: 'claim' });
  assert.equal(claim.status, 'dropped');
  assert.equal((await db.collection('funding').findOne({ id: 1 })).status, 'failed');
  const [t] = await db.collection('trades').find({ mode: 'live' }).toArray();
  assert.ok(t, `live trading went on: ${JSON.stringify(a.log.lines.filter((l) => l.level !== 'debug').slice(-3))}`);
  assert.equal(t.status, 'filled');
  assert.ok(a.world.attempts.slice(attempts).every((x) => x.from === trading.address), 'nothing signed or sent from the fee wallet');
});
