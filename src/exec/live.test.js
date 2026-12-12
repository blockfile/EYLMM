'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MaxUint256, Wallet, toQuantity } = require('ethers');
const { ERC20, ROUTER } = require('../montra/abi');
const { RpcError } = require('../rpc/client');
const { createSendContext } = require('../send/context');
const { settleSend, runStep, LegError } = require('../send/steps');
const { GAS, buildBuy, buildHypeTransfer } = require('../montra/trade');
const { buildAllowlist, NotAllowedError } = require('../send/allowlist');
const { createSendsRepo } = require('../db/sends');
const { tradeStats } = require('../db/trades');
const { opposite_side_gap: oppositeSideGap } = require('../risk/checks');
const { liveSwap, resolvePendingTrades, settleStuckTrade, BarredError, STUCK_AFTER } = require('./live');
const { tradeView } = require('../api/serialize');
const { startMongo } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { riskCtx } = require('../../test/helpers/riskCtx');
const { W, TRADING_KEY, liveWorld, liveConfig } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const E18 = 10n ** 18n;
let mongo;
let db;
let nextDecision = 100;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

function setup({ quote = 'native', env = {}, allowFor = trading.address, dryRun = false, world: worldOpts = {} } = {}) {
  const clock = fakeClock(1_800_000_000_000);
  const world = liveWorld({ now: clock.now, quote, ...worldOpts });
  const config = liveConfig({ LIVE_SWAPS_ALLOWED: 'true', ...env });
  const poolInfo = world.poolInfo();
  const allowlist = buildAllowlist({ poolInfo, tradingAddress: allowFor, ownerAddress: W.owner });
  const ctx = createSendContext({ config, wallet: trading, repo: createSendsRepo(db), dryRun, allowlist, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
  return { clock, world, config, poolInfo, ctx };
}

function proposal(world, side, amountInRaw, { slippageBps = 50, expectedOutRaw } = {}) {
  const expected = expectedOutRaw ?? world.outFor(side, amountInRaw);
  return {
    action: side, reason: 'test', d: side === 'buy' ? -0.02 : 0.02, t: 0.01, amountInRaw, amountInQuote: 1,
    expectedOutRaw: expected, minOutRaw: (expected * BigInt(10000 - slippageBps)) / 10000n, impactBps: 1.5,
    blockNumber: world.head(), blockTime: world.timeOf(world.head()), state: 'calm',
  };
}

const swapKey = (decisionId) => ({ cycleId: `trade:${decisionId}`, leg: 'swap', step: 'swap' });

test('a HYPE buy is one swap to the trading wallet, value = amountIn, deadline = latest block + DEADLINE_SEC; the fill comes from the receipt', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const decisionId = (nextDecision += 1);
  const amountIn = E18;
  const p = proposal(world, 'buy', amountIn);
  const deadline = BigInt(world.timeOf(world.head()) + config.engine.deadlineSec);

  const trade = await liveSwap({ ctx, db, poolInfo, proposal: p, decisionId, config });

  assert.equal(world.sent.length, 1);
  const tx = world.sent[0].tx;
  const s = ROUTER.decodeFunctionData('swapExactIn', tx.data)[0];
  assert.equal(s.recipient, trading.address);
  assert.equal(s.amountIn, amountIn);
  assert.equal(s.minAmountOut, p.minOutRaw);
  assert.equal(s.deadline, deadline);
  assert.equal(tx.value, amountIn);
  assert.equal(tx.maxPriorityFeePerGas, 0n);
  assert.equal(trade.status, 'filled');
  assert.equal(trade.side, 'buy');
  assert.equal(trade.mode, 'live');
  assert.equal(trade.decisionId, decisionId);
  assert.equal(trade.id, null, 'insertTrade (Task 11) assigns the id');
  assert.equal(trade.at.getTime(), trade.blockTime * 1000);
  assert.equal(trade.quoteRaw, String(amountIn)); // the pool's (amountIn - fee) plus the hook's fee
  assert.equal(trade.tokenRaw, String(p.expectedOutRaw));
  assert.equal(trade.amountInRaw, String(amountIn));
  assert.equal(trade.amountOutRaw, String(p.expectedOutRaw));
  assert.equal(trade.feeRaw, String(world.feeFor('buy', amountIn)));
  const fee = world.feeFor('buy', amountIn);
  assert.equal(trade.creatorPartRaw, String(fee - fee / 4n)); // the world's protocol part is a quarter of the fee
  assert.equal(trade.slippageBps, 0);
  assert.equal(trade.gasWei, String(60_000n * 500_000_000n));
  assert.equal(trade.txHash, world.sent[0].hash);
  assert.equal(trade.blockTime, world.timeOf(trade.blockNumber));
  assert.ok(Math.abs(trade.price - 1 / (Number(p.expectedOutRaw) / 1e18)) < 1e-12); // quote per token, fee included
  assert.equal(world.balanceOf(W.token, trading.address), p.expectedOutRaw);
  assert.equal((await ctx.repo.findSend(swapKey(decisionId))).status, 'mined');
});

test('a sell approves exactly its tokens to LaunchRouter, then swaps; it receives the pool\'s quote less the fee', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setBalance(W.token, trading.address, 5000n * E18);
  const decisionId = (nextDecision += 1);
  const amountIn = 1000n * E18;
  const p = proposal(world, 'sell', amountIn);

  const trade = await liveSwap({ ctx, db, poolInfo, proposal: p, decisionId, config });

  const [approve, swap] = world.sent.map((x) => x.tx);
  assert.equal(approve.to, W.token);
  assert.deepEqual([...ERC20.decodeFunctionData('approve', approve.data)], [W.router, amountIn]);
  assert.equal(swap.to, W.router);
  assert.equal(swap.value, 0n);
  assert.equal(trade.status, 'filled');
  assert.equal(trade.tokenRaw, String(amountIn));
  assert.equal(trade.quoteRaw, String(p.expectedOutRaw));
  assert.equal(trade.amountOutRaw, String(p.expectedOutRaw));
  assert.equal(trade.feeRaw, String(world.feeFor('sell', amountIn)));
  assert.equal((await ctx.repo.findSend({ cycleId: `trade:${decisionId}`, leg: 'swap', step: 'approve' })).status, 'mined');
});

test('an ERC-20 quote buy approves the quote; with APPROVE_UNLIMITED a later buy needs no approval', async () => {
  const { world, config, poolInfo, ctx } = setup({ quote: 'erc20', env: { APPROVE_UNLIMITED: 'true' } });
  world.setBalance(W.quote, trading.address, 100n * E18);
  await liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId: (nextDecision += 1), config });
  const [approve, swap] = world.sent.map((x) => x.tx);
  assert.equal(approve.to, W.quote);
  assert.deepEqual([...ERC20.decodeFunctionData('approve', approve.data)], [W.router, MaxUint256]);
  assert.equal(swap.value, 0n);
  await liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId: (nextDecision += 1), config });
  assert.equal(world.sent.length, 3, 'the second buy sent only its swap');
});

test('managed sales use an approval-only tick and a swap deadline tied to the qualifying market read', async () => {
  const { clock, world, config, poolInfo, ctx } = setup();
  world.setBalance(W.token, trading.address, 5000n * E18);
  const args = { ctx, db, poolInfo, config };
  const managed = { kind: 'profit' };
  const initial = { ...proposal(world, 'sell', 1000n * E18), managed };
  const id = (nextDecision += 1);
  assert.deepEqual(await liveSwap({ ...args, proposal: initial, decisionId: id }), { approvalOnly: true });
  assert.equal(await ctx.repo.findSend(swapKey(id)), null);
  assert.equal(world.sent.length, 1);

  clock.advance((config.engine.deadlineSec + 1) * 1000);
  await assert.rejects(liveSwap({ ...args, proposal: initial, decisionId: (nextDecision += 1) }), /expired before signing/);
  assert.equal(world.sent.length, 1);

  const fresh = { ...proposal(world, 'sell', 1000n * E18), managed };
  clock.advance(2000);
  const fill = await liveSwap({ ...args, proposal: fresh, decisionId: (nextDecision += 1) });
  assert.equal(fill.status, 'filled');
  const [call] = ROUTER.decodeFunctionData('swapExactIn', world.sent.at(-1).tx.data);
  assert.equal(call.deadline, BigInt(fresh.blockTime + config.engine.deadlineSec));
});

test('item 11: the MONTRA pairing (quote is currency1): a sell\'s fill reads the quote from amount1 and the token from amount0', async () => {
  const { world, config, poolInfo, ctx } = setup({ quote: 'erc20' });
  assert.equal(poolInfo.quoteIsCurrency0, false);
  world.setBalance(W.token, trading.address, 5000n * E18);
  const amountIn = 1000n * E18;
  const p = proposal(world, 'sell', amountIn);
  const trade = await liveSwap({ ctx, db, poolInfo, proposal: p, decisionId: (nextDecision += 1), config });
  assert.equal(trade.status, 'filled');
  assert.equal(trade.tokenRaw, String(amountIn));
  assert.equal(trade.amountInRaw, String(amountIn));
  assert.equal(trade.quoteRaw, String(p.expectedOutRaw), 'the pool\'s quote less the fee');
  assert.equal(trade.feeRaw, String(world.feeFor('sell', amountIn)));
  assert.equal(world.balanceOf(W.quote, trading.address), p.expectedOutRaw);
  assert.ok(Math.abs(trade.price - 0.001 * 0.998) / trade.price < 0.01, `price ${trade.price}`);
});

test('a swap mined but reverted is a reverted trade that paid only gas', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  world.state.next = { revert: true };
  const decisionId = (nextDecision += 1);
  const trade = await liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId, config });
  assert.equal(trade.status, 'reverted');
  assert.equal(trade.amountOutRaw, '0');
  assert.equal(trade.gasWei, String(60_000n * 500_000_000n));
  assert.equal(trade.txHash, world.sent[0].hash);
  assert.equal((await ctx.repo.findSend(swapKey(decisionId))).status, 'reverted');
});

// The sender has seen the swap's receipt (it says reverted) once `ctx.sender.send` has returned:
// `after(method, args)` then answers the reads liveSwap makes itself (undefined: the real answer).
function afterTheSend(ctx, after) {
  const inner = ctx.sender;
  let sent = false;
  ctx.sender = { ...inner, send: async (args) => { try { return await inner.send(args); } finally { sent = true; } } };
  const real = ctx.read.call.bind(ctx.read);
  const control = { on: true };
  ctx.read.call = async (m, a) => {
    const out = sent && control.on ? await after(m, a) : undefined;
    return out === undefined ? real(m, a) : out;
  };
  return control;
}

// s1b-20: a reverted swap whose receipt a lagging node does not return yet was booked reverted at
// once, with gas 0 and no block: the gas it paid was never counted.
test('a reverted swap whose receipt first reads null is pending, then booked reverted with its real gas', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  world.state.next = { revert: true };
  const decisionId = (nextDecision += 1);
  const blind = afterTheSend(ctx, (m) => (m === 'eth_getTransactionReceipt' ? null : undefined));
  const trade = await liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId, config });
  assert.deepEqual([trade.status, trade.txHash, trade.gasWei], ['pending', world.sent[0].hash, '0']);
  assert.match(trade.resolveError, /no receipt yet/);
  await db.collection('trades').insertOne({ ...trade, id: 9065 });
  blind.on = false;
  try {
    const done = (await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9065);
    assert.equal(done.outcome, 'live_reverted');
    assert.deepEqual([done.trade.status, done.trade.gasWei], ['reverted', String(60_000n * 500_000_000n)]);
    assert.ok(Number.isSafeInteger(done.trade.blockNumber));
  } finally {
    await db.collection('trades').deleteMany({ id: 9065 });
  }
});

test('a swap with no receipt yet is pending; once it lands and is settled, resolvePendingTrades fills it', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  world.state.next = { hold: true };
  const decisionId = (nextDecision += 1);
  const p = proposal(world, 'buy', E18);
  const trade = await liveSwap({ ctx, db, poolInfo, proposal: p, decisionId, config });
  assert.equal(trade.status, 'pending');
  assert.equal(trade.txHash, world.sent[0].hash);
  const row = await ctx.repo.findSend(swapKey(decisionId));
  assert.equal(row.status, 'sent');
  // The tick stores it with insertTrade (Task 11), which assigns the id.
  await db.collection('trades').insertOne({ ...trade, id: 9001 });
  assert.deepEqual(await resolvePendingTrades({ ctx, db, poolInfo }), [], 'still on its way');

  world.land(trade.txHash);
  await settleSend(ctx, row);
  const [done] = await resolvePendingTrades({ ctx, db, poolInfo });
  assert.equal(done.outcome, 'live_filled');
  assert.equal(done.trade.status, 'filled');
  assert.equal(done.trade.tokenRaw, String(p.expectedOutRaw));
  const stored = await db.collection('trades').findOne({ id: 9001 });
  assert.equal(stored.status, 'filled');
  assert.equal(stored.quoteRaw, String(E18));
});

test('a pending trade whose swap was dropped is finished as reverted at no cost', async () => {
  const { world, poolInfo, ctx } = setup();
  const decisionId = (nextDecision += 1);
  await ctx.repo.recordSend({ ...swapKey(decisionId), status: 'dropped', hash: '0x' + 'dd'.repeat(32), nonce: 3, dryRun: false, from: trading.address });
  await db.collection('trades').insertOne({ id: 9002, mode: 'live', decisionId, side: 'sell', status: 'pending', amountInRaw: '5', expectedOutRaw: '4', minOutRaw: '3', impactBps: 1, txHash: '0x' + 'dd'.repeat(32), at: new Date() });
  const [done] = await resolvePendingTrades({ ctx, db, poolInfo });
  assert.equal(done.outcome, 'live_reverted');
  assert.equal(done.trade.gasWei, '0');
  assert.match(done.note, /dropped/);
  assert.equal(world.sent.length, 0);
});

// Review 2026-12-08 (expired-unsent stall): a swap whose first send got no answer, and whose re-send
// after the sender's confirm wait was refused Expired, is pending. Resumed by its own leg past its
// deadline it is suspected, then recorded dropped (expired unsent) a minute on, and the leg fails as
// moved nothing: it is never built again from the proposal of a decision minutes old.
test('a swap that expired unsent is never rebuilt by its own leg: liveSwap throws, nothing is sent, and the next decision is the tick\'s', async () => {
  const { world, config, poolInfo, ctx, clock } = setup();
  world.setHype(trading.address, 10n * E18);
  const decisionId = (nextDecision += 1);
  const p = proposal(world, 'buy', E18);
  const send = world.handlers.eth_sendRawTransaction;
  let first = true;
  world.handlers.eth_sendRawTransaction = (params) => {
    if (!first) return send(params);
    first = false;
    clock.advance(15_000); // the send RPC's timeout: no answer, and the chain never saw the bytes
    throw new Error('The operation was aborted due to timeout');
  };
  const swap = () => liveSwap({ ctx, db, poolInfo, proposal: p, decisionId, config });
  assert.equal((await swap()).status, 'pending');
  assert.equal((await ctx.repo.findSend(swapKey(decisionId))).status, 'signed');
  clock.advance(5_000);
  assert.equal((await swap()).status, 'pending', 'suspected first');
  clock.advance(60_000);
  await assert.rejects(swap(), (e) => e instanceof LegError && !e.maybeSent && /expired unsent/.test(e.message));
  assert.equal((await ctx.repo.findSend(swapKey(decisionId))).status, 'dropped');
  assert.equal(world.sent.length, 0, 'nothing ever went out');
});

test('Montra\'s bar throws BarredError, and the swap is recorded refused', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  world.state.next = { refuse: new RpcError({ code: -32005, message: 'barred for an hour', data: { montra: 'barred' } }) };
  const decisionId = (nextDecision += 1);
  await assert.rejects(liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId, config }), BarredError);
  assert.equal(world.sent.length, 0);
  assert.equal(world.attempts.length, 1);
  assert.equal((await ctx.repo.findSend(swapKey(decisionId))).status, 'refused');
});

test('a refusal before broadcast (the pool would pay less than minOut) throws with nothing taken', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const p = proposal(world, 'buy', E18, { expectedOutRaw: world.outFor('buy', E18) * 2n });
  const decisionId = (nextDecision += 1);
  await assert.rejects(liveSwap({ ctx, db, poolInfo, proposal: p, decisionId, config }), /minimum output|TooLittleReceived/);
  assert.equal(world.sent.length, 0);
  assert.equal((await ctx.repo.findSend(swapKey(decisionId))).status, 'refused');
});

test('a zero quote, a dry-run context and a wallet off the allowlist each send nothing', async () => {
  const a = setup();
  await assert.rejects(liveSwap({ ...a, db, proposal: proposal(a.world, 'buy', E18, { expectedOutRaw: 0n }), decisionId: (nextDecision += 1) }), /quote for this swap is 0/);
  assert.equal(a.world.attempts.length, 0);

  const b = setup({ dryRun: true });
  await assert.rejects(liveSwap({ ...b, db, proposal: proposal(b.world, 'buy', E18), decisionId: (nextDecision += 1) }), /dry run/);

  const c = setup({ allowFor: W.stranger });
  c.world.setHype(trading.address, 10n * E18);
  const decisionId = (nextDecision += 1);
  await assert.rejects(liveSwap({ ...c, db, proposal: proposal(c.world, 'buy', E18), decisionId }), NotAllowedError);
  assert.equal(c.world.attempts.length, 0, 'refused before signing');
  assert.equal((await c.ctx.repo.findSend(swapKey(decisionId))).status, 'refused');
});

test('a swap mined but unreadable afterwards is pending with its hash, and resolvePendingTrades books it', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const decisionId = (nextDecision += 1);
  const p = proposal(world, 'buy', E18);
  const real = ctx.read.call.bind(ctx.read);
  let broken = true;
  ctx.read.call = async (m, a) => {
    if (broken && m === 'eth_getBlockByNumber' && a[0] !== 'latest') throw new Error('rpc down');
    return real(m, a);
  };
  const trade = await liveSwap({ ctx, db, poolInfo, proposal: p, decisionId, config });
  assert.equal(trade.status, 'pending');
  assert.equal(trade.txHash, world.sent[0].hash);
  broken = false;
  await db.collection('trades').insertOne({ ...trade, id: 9003 });
  const done = (await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9003);
  assert.equal(done.outcome, 'live_filled');
});

// s1b-20, s1b-22: a read that fails after the swap went out leaves the trade pending for
// resolvePendingTrades, and the error is kept on it rather than dropped.
test('a receipt read that throws after a revert, or after a fill, leaves the trade pending with the error on it', async () => {
  const reverted = setup();
  reverted.world.setHype(trading.address, 10n * E18);
  reverted.world.state.next = { revert: true };
  afterTheSend(reverted.ctx, (m) => (m === 'eth_getTransactionReceipt' ? Promise.reject(new Error('rpc down')) : undefined));
  const r = await liveSwap({ ...reverted, db, proposal: proposal(reverted.world, 'buy', E18), decisionId: (nextDecision += 1) });
  assert.deepEqual([r.status, r.txHash], ['pending', reverted.world.sent[0].hash]);
  assert.equal(r.resolveError, 'mined and reverted, but its receipt could not be read: rpc down');

  const filled = setup();
  filled.world.setHype(trading.address, 10n * E18);
  afterTheSend(filled.ctx, (m, a) => (m === 'eth_getBlockByNumber' && a[0] !== 'latest' ? Promise.reject(new Error('rpc down')) : undefined));
  const f = await liveSwap({ ...filled, db, proposal: proposal(filled.world, 'buy', E18), decisionId: (nextDecision += 1) });
  assert.deepEqual([f.status, f.txHash], ['pending', filled.world.sent[0].hash]);
  assert.equal(f.resolveError, 'mined, but its fill could not be read now: rpc down');
});

// s1b-15: the node's estimate refuses a swap that would fail, before anything is signed.
test('a swap the node says would fail is refused before signing: no ledger row, no trade', async () => {
  const estimateGas = () => { throw new RpcError({ code: 3, message: 'execution reverted' }); };
  const { world, config, poolInfo, ctx } = setup({ world: { estimateGas } });
  world.setHype(trading.address, 10n * E18);
  const decisionId = (nextDecision += 1);
  await assert.rejects(liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId, config }), (err) => err instanceof LegError && /would fail|could not estimate/.test(err.message));
  assert.equal(await ctx.repo.findSend(swapKey(decisionId)), null);
  assert.deepEqual([world.attempts.length, world.sent.length], [0, 0]);
  assert.equal(await db.collection('trades').countDocuments({ decisionId }), 0);
});

// Final review item 1: a fill is never booked without its block's time, from the swap's own
// receipt either (a node may answer null for a block it does not have yet): it stays pending, and
// is re-read.
test('a swap whose block the node does not return is left pending, never filled without a time; resolvePendingTrades books it once the block is read', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const decisionId = (nextDecision += 1);
  const real = ctx.read.call.bind(ctx.read);
  let blind = 'null';
  ctx.read.call = async (m, a) => {
    if (!blind || m !== 'eth_getBlockByNumber' || a[0] === 'latest') return real(m, a);
    return blind === 'null' ? null : { ...(await real(m, a)), timestamp: '0x0' }; // no block, or one at time 0
  };
  const trade = await liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId, config });
  assert.equal(trade.status, 'pending');
  await db.collection('trades').insertOne({ ...trade, id: 9004 });
  for (const [attempt, answer] of [[1, 'null'], [2, 'zero']]) {
    blind = answer;
    assert.equal((await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9004), undefined, answer);
    const row = await db.collection('trades').findOne({ id: 9004 });
    assert.deepEqual([row.status, row.resolveAttempts], ['pending', attempt], answer);
    assert.match(row.resolveError, /^the swap was mined, but its block \d+ could not be read$/);
  }
  blind = null;
  const done = (await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9004);
  assert.equal(done.trade.status, 'filled');
  assert.ok(Number.isFinite(done.trade.blockTime) && done.trade.blockTime > 0);
});

test('item 3: a pending trade whose fill cannot be read stays pending, counted, and never stops the others; at 10 tries it is stuck', async () => {
  const { world, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  // Trade A's swap row is mined, but its receipt has no Swap log (a plain transfer stands in).
  const bad = (nextDecision += 1);
  const r = await runStep(ctx, { ...swapKey(bad), kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  await db.collection('trades').insertOne({ id: 9010, mode: 'live', decisionId: bad, side: 'buy', status: 'pending', amountInRaw: '1', expectedOutRaw: '1', minOutRaw: '1', impactBps: 1, txHash: r.hash, at: new Date() });
  // Trade B's swap was dropped: it resolves as before.
  const fine = (nextDecision += 1);
  await ctx.repo.recordSend({ ...swapKey(fine), status: 'dropped', hash: '0x' + 'ee'.repeat(32), nonce: 4, dryRun: false, from: trading.address });
  await db.collection('trades').insertOne({ id: 9011, mode: 'live', decisionId: fine, side: 'sell', status: 'pending', amountInRaw: '5', expectedOutRaw: '4', minOutRaw: '3', impactBps: 1, txHash: '0x' + 'ee'.repeat(32), at: new Date() });
  const heard = [];
  const onError = async (e) => { heard.push(e); };
  try {
    const done = await resolvePendingTrades({ ctx, db, poolInfo, onError });
    assert.deepEqual(done.map((d) => d.trade.id), [9011]);
    let a = await db.collection('trades').findOne({ id: 9010 });
    assert.deepEqual([a.status, a.resolveAttempts, a.stuck], ['pending', 1, undefined]);
    assert.match(a.resolveError, /0 Swap/);
    assert.deepEqual(heard.map((h) => [h.trade.id, h.attempts, h.stuck]), [[9010, 1, false]]);
    for (let i = 2; i <= STUCK_AFTER + 1; i += 1) await resolvePendingTrades({ ctx, db, poolInfo, onError });
    a = await db.collection('trades').findOne({ id: 9010 });
    assert.deepEqual([a.status, a.resolveAttempts, a.stuck], ['pending', STUCK_AFTER + 1, true]);
    assert.match(a.error, /could not be read after 10 attempts/);
    assert.deepEqual(heard.filter((h) => h.stuck).map((h) => h.attempts), [STUCK_AFTER], 'stuck is reported once');
    assert.equal(heard[heard.length - 1].trade.stuck, true);
    // Once it can be settled after all (here: its row turns out dropped), it is no longer stuck.
    await ctx.repo.recordSend({ ...swapKey(bad), status: 'dropped', hash: r.hash, nonce: 0, dryRun: false, from: trading.address });
    const [settled] = await resolvePendingTrades({ ctx, db, poolInfo, onError });
    assert.equal(settled.trade.id, 9010);
    assert.equal(settled.trade.stuck, undefined);
    assert.equal(settled.trade.error, undefined);
    a = await db.collection('trades').findOne({ id: 9010 });
    assert.deepEqual([a.status, a.stuck, a.error, a.resolveAttempts], ['reverted', undefined, undefined, STUCK_AFTER + 1]);
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: [9010, 9011] } });
  }
});

// hd-1: a swap mined in the send ledger whose receipt the node does not return (a lagging node, a
// pruned receipt, a reorg) was skipped without counting: never stuck, so trade_settle could not
// reach it, and trading stayed blocked behind it with no way out.
test('a mined row whose receipt reads null counts each attempt, is stuck at 10 and is then settled by trade_settle', async () => {
  const { world, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const id = (nextDecision += 1);
  const hash = '0x' + 'ab'.repeat(32);
  await ctx.repo.recordSend({ ...swapKey(id), status: 'mined', hash, nonce: 7, dryRun: false, from: trading.address });
  await db.collection('trades').insertOne({ id: 9060, mode: 'live', decisionId: id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18), impactBps: 1, txHash: hash, at: new Date() });
  const real = ctx.read.call.bind(ctx.read);
  ctx.read.call = async (m, a) => (m === 'eth_getTransactionReceipt' && a[0] === hash ? null : real(m, a));
  const heard = [];
  const onError = async (e) => { heard.push(e); };
  try {
    for (let i = 1; i <= STUCK_AFTER; i += 1) await resolvePendingTrades({ ctx, db, poolInfo, onError });
    const t = await db.collection('trades').findOne({ id: 9060 });
    assert.deepEqual([t.status, t.resolveAttempts, t.stuck], ['pending', STUCK_AFTER, true]);
    assert.match(t.resolveError, /no receipt/);
    const mine = heard.filter((h) => h.trade.id === 9060);
    assert.equal(mine.length, STUCK_AFTER, 'each read that returned no receipt is heard');
    assert.deepEqual(mine.filter((h) => h.stuck).map((h) => h.attempts), [STUCK_AFTER], 'stuck once, at attempt 10');
    // The way out: the operator settles it (the gates are as before: its row is mined).
    const out = await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9060, amountOutRaw: String(995n * E18), reason: 'confirmed on explorer', deadlineSec: 45 });
    assert.equal(out.outcome, 'live_filled');
    assert.deepEqual([out.trade.status, out.trade.amountOutRaw, out.trade.gasWei, out.trade.settledBy], ['filled', String(995n * E18), '0', 'operator']);
  } finally {
    await db.collection('trades').deleteMany({ id: 9060 });
  }
});

test('the receipt appearing later books the trade and clears stuck', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const decisionId = (nextDecision += 1);
  const p = proposal(world, 'buy', E18);
  const { txHash: hash } = await liveSwap({ ctx, db, poolInfo, proposal: p, decisionId, config }); // mined: its receipt is a fill
  await db.collection('trades').insertOne({ id: 9061, mode: 'live', decisionId, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(p.expectedOutRaw), minOutRaw: String(p.minOutRaw), impactBps: 1.5, txHash: hash, at: new Date() });
  const real = ctx.read.call.bind(ctx.read);
  let blind = true;
  ctx.read.call = async (m, a) => (blind && m === 'eth_getTransactionReceipt' && a[0] === hash ? null : real(m, a));
  try {
    for (let i = 1; i <= STUCK_AFTER; i += 1) await resolvePendingTrades({ ctx, db, poolInfo });
    assert.equal((await db.collection('trades').findOne({ id: 9061 })).stuck, true);
    blind = false;
    const done = (await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9061);
    assert.equal(done.outcome, 'live_filled');
    assert.deepEqual([done.trade.status, done.trade.tokenRaw], ['filled', String(p.expectedOutRaw)]);
    assert.equal('stuck' in done.trade, false);
    const stored = await db.collection('trades').findOne({ id: 9061 });
    assert.deepEqual([stored.status, stored.stuck, stored.error, stored.resolveAttempts], ['filled', undefined, undefined, STUCK_AFTER]);
  } finally {
    await db.collection('trades').deleteMany({ id: 9061 });
  }
});

test('a reverted row whose receipt reads null is booked reverted, gas 0, on its 10th read', async () => {
  const { poolInfo, ctx } = setup();
  const id = (nextDecision += 1);
  const hash = '0x' + 'ac'.repeat(32); // the world has no receipt for it: the node returns null
  await ctx.repo.recordSend({ ...swapKey(id), status: 'reverted', hash, nonce: 8, dryRun: false, from: trading.address });
  await db.collection('trades').insertOne({ id: 9062, mode: 'live', decisionId: id, side: 'sell', status: 'pending', amountInRaw: '5', expectedOutRaw: '4', minOutRaw: '3', impactBps: 1, txHash: hash, at: new Date() });
  try {
    for (let i = 1; i < STUCK_AFTER; i += 1) {
      assert.equal((await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9062), undefined, `read ${i}`);
    }
    const t = await db.collection('trades').findOne({ id: 9062 });
    assert.deepEqual([t.status, t.resolveAttempts, t.stuck], ['pending', STUCK_AFTER - 1, undefined]);
    const done = (await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9062);
    assert.equal(done.outcome, 'live_reverted');
    assert.deepEqual([done.trade.status, done.trade.gasWei, done.trade.blockNumber, done.trade.blockTime, done.trade.txHash], ['reverted', '0', null, null, hash]);
    assert.match(done.note, /no receipt in 10 reads/);
    assert.equal((await db.collection('trades').findOne({ id: 9062 })).status, 'reverted');
  } finally {
    await db.collection('trades').deleteMany({ id: 9062 });
  }
});

// Rehearsal E, 2026-12-08: the website links each trade's txHash to the explorer. A live trade whose
// swap never went out kept the hash of bytes signed but never broadcast (trade 8, a sell killed
// between its approval and its swap, was served "reverted" with a hash no explorer has). It is
// booked notSent, and the public API serves it with no hash (tradeView: GET /api/trades and the
// trade event). Nothing else it books changes.
test('a live trade whose swap never went out (no ledger row, refused, dropped, expired unsent) is booked notSent, and the API serves it with no hash', async () => {
  const { world, poolInfo, ctx } = setup();
  const cases = [
    { id: 9101, row: null, note: 'no ledger row for the swap: it never went out' },
    { id: 9102, row: { status: 'refused' }, note: 'the swap was refused: it never ran and cost nothing' },
    { id: 9103, row: { status: 'dropped' }, note: 'the swap was dropped: it never ran and cost nothing' },
    { id: 9104, row: { status: 'dropped', note: 'expired unsent: past its signed deadline' }, note: 'the swap expired unsent: it never ran and cost nothing' },
  ];
  try {
    for (const c of cases) {
      c.decisionId = (nextDecision += 1);
      c.hash = `0x${c.id.toString(16).padStart(64, '0')}`;
      if (c.row) await ctx.repo.recordSend({ ...swapKey(c.decisionId), ...c.row, hash: c.hash, nonce: 4, dryRun: false, from: trading.address });
      await db.collection('trades').insertOne({ id: c.id, mode: 'live', decisionId: c.decisionId, side: 'sell', status: 'pending', amountInRaw: '5', expectedOutRaw: '4', minOutRaw: '3', impactBps: 1, txHash: c.hash, at: new Date() });
    }
    const done = await resolvePendingTrades({ ctx, db, poolInfo });
    for (const c of cases) {
      const d = done.find((x) => x.trade.id === c.id);
      assert.deepEqual([d.outcome, d.note, d.trade.status, d.trade.amountOutRaw, d.trade.gasWei, d.trade.notSent], ['live_reverted', c.note, 'reverted', '0', '0', true], `trade ${c.id}`);
      const stored = await db.collection('trades').findOne({ id: c.id });
      assert.deepEqual([stored.notSent, stored.bookNote, stored.txHash], [true, c.note, c.hash], 'the record keeps its hash; only the public view leaves it out');
      const v = tradeView(stored, poolInfo);
      assert.deepEqual([v.status, v.txHash, v.notSent], ['reverted', null, true], `trade ${c.id} as the API serves it`);
    }
    assert.equal(world.sent.length, 0);
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: cases.map((c) => c.id) } });
  }
});

test('a swap that ran is never booked notSent: filled, mined and reverted, and reverted with no receipt in 10 reads each keep their hash where the API serves it', async () => {
  const served = (t, poolInfo) => { const v = tradeView(t, poolInfo); return [v.txHash, v.notSent]; };
  const ids = [9111, 9112, 9113];
  try {
    // Filled: held, then landed and settled.
    let { world, config, poolInfo, ctx } = setup();
    world.setHype(trading.address, 10n * E18);
    world.state.next = { hold: true };
    let decisionId = (nextDecision += 1);
    const held = await liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId, config });
    await db.collection('trades').insertOne({ ...held, id: 9111 });
    world.land(held.txHash);
    await settleSend(ctx, await ctx.repo.findSend(swapKey(decisionId)));
    let done = (await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9111);
    assert.deepEqual([done.trade.status, 'notSent' in done.trade], ['filled', false]);
    assert.deepEqual(served(await db.collection('trades').findOne({ id: 9111 }), poolInfo), [held.txHash, false]);

    // Mined and reverted, its receipt read a tick later.
    ({ world, config, poolInfo, ctx } = setup());
    world.setHype(trading.address, 10n * E18);
    world.state.next = { revert: true };
    decisionId = (nextDecision += 1);
    const blind = afterTheSend(ctx, (m) => (m === 'eth_getTransactionReceipt' ? null : undefined));
    const reverted = await liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId, config });
    await db.collection('trades').insertOne({ ...reverted, id: 9112 });
    blind.on = false;
    done = (await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9112);
    assert.deepEqual([done.trade.status, 'notSent' in done.trade], ['reverted', false]);
    assert.deepEqual(served(await db.collection('trades').findOne({ id: 9112 }), poolInfo), [world.sent[0].hash, false]);

    // Reverted by its ledger row, with no receipt in 10 reads: it ran.
    ({ poolInfo, ctx } = setup());
    decisionId = (nextDecision += 1);
    const hash = '0x' + 'ae'.repeat(32);
    await ctx.repo.recordSend({ ...swapKey(decisionId), status: 'reverted', hash, nonce: 8, dryRun: false, from: trading.address });
    await db.collection('trades').insertOne({ id: 9113, mode: 'live', decisionId, side: 'sell', status: 'pending', amountInRaw: '5', expectedOutRaw: '4', minOutRaw: '3', impactBps: 1, txHash: hash, resolveAttempts: STUCK_AFTER - 1, at: new Date() });
    done = (await resolvePendingTrades({ ctx, db, poolInfo })).find((d) => d.trade.id === 9113);
    assert.match(done.note, /no receipt in 10 reads/);
    assert.equal('notSent' in done.trade, false);
    assert.deepEqual(served(await db.collection('trades').findOne({ id: 9113 }), poolInfo), [hash, false]);
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: ids } });
  }
});

test('a malformed transaction is refused before signing: a refused row, not pending', async () => {
  const { world, config, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const decisionId = (nextDecision += 1);
  const inner = ctx.sender;
  ctx.sender = { ...inner, send: (args) => inner.send({ ...args, tx: { ...args.tx, value: 1.5 } }), resend: inner.resend };
  await assert.rejects(liveSwap({ ctx, db, poolInfo, proposal: proposal(world, 'buy', E18), decisionId, config }), NotAllowedError);
  assert.equal(world.attempts.length, 0);
  assert.equal((await ctx.repo.findSend(swapKey(decisionId))).status, 'refused');
});

// ---- trade_settle (hardening Task 3): the operator settles a stuck live trade ----

// A live trade whose swap row is mined but whose receipt has no Swap log (a plain transfer stands
// in; `build`, when given, makes the swap that is sent instead), stored pending and stuck, as
// resolvePendingTrades leaves it after 10 failed reads. Its `at` is an hour before its block, so a
// test can tell the two apart.
async function stuckTrade({ ctx, clock, id, side = 'buy', amountInRaw = String(E18), expectedOutRaw = String(1000n * E18), minOutRaw = String(990n * E18), over = {}, build = null }) {
  const decisionId = (nextDecision += 1);
  const step = build
    ? { kind: 'trade', cap: GAS.swapCap, build: async () => build() }
    : { kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) };
  const r = await runStep(ctx, { ...swapKey(decisionId), ...step });
  const at = new Date(clock.now() - 3_600_000);
  const error = `its fill could not be read after ${STUCK_AFTER} attempts: no Swap log`;
  await db.collection('trades').insertOne({
    id, mode: 'live', decisionId, side, status: 'pending', amountInRaw, expectedOutRaw, minOutRaw, impactBps: 1.5, txHash: r.hash, at,
    resolveAttempts: STUCK_AFTER, resolveError: 'no Swap log', stuck: true, error, ...over,
  });
  return { decisionId, hash: r.hash, at };
}

test('trade_settle: a stuck trade is booked filled with the operator\'s amount out and its recorded amount in; gas, block and time come from its receipt', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const s = await stuckTrade({ ctx, clock, id: 9020 });
  try {
    const done = await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9020, amountOutRaw: String(995n * E18), reason: 'read on the explorer' });
    assert.equal(done.outcome, 'live_filled');
    assert.match(done.note, /settled by the operator/);
    assert.match(done.note, /gas from its receipt/);
    const block = Number(BigInt((await world.rpc.call('eth_getTransactionReceipt', [s.hash])).blockNumber));
    const t = done.trade;
    assert.equal(t.status, 'filled');
    assert.deepEqual([t.amountInRaw, t.amountOutRaw], [String(E18), String(995n * E18)]);
    assert.deepEqual([t.quoteRaw, t.tokenRaw], [String(E18), String(995n * E18)], 'a buy pays the quote and receives the token');
    assert.ok(Math.abs(t.price - 1 / 995) < 1e-15, `price ${t.price}`);
    assert.equal(t.slippageBps, 50, '995 of an expected 1000');
    assert.deepEqual([t.expectedOutRaw, t.minOutRaw, t.impactBps], [String(1000n * E18), String(990n * E18), 1.5]);
    assert.equal(t.gasWei, String(60_000n * 500_000_000n));
    assert.deepEqual([t.blockNumber, t.blockTime], [block, world.timeOf(block)]);
    assert.equal('blockTimeFrom' in t, false, 'its own block\'s time: not marked');
    assert.equal(t.at.getTime(), t.blockTime * 1000);
    assert.equal(t.txHash, s.hash);
    assert.deepEqual([t.feeRaw, t.creatorPartRaw], [null, null], 'the fee is not known: the operator reads only what the wallet received');
    assert.deepEqual([t.settledBy, t.settleReason], ['operator', 'read on the explorer']);
    assert.deepEqual([t.stuck, t.error, t.resolveAttempts], [undefined, undefined, STUCK_AFTER], 'no longer stuck; its attempts stay as history');
    assert.deepEqual(await db.collection('trades').findOne({ id: 9020 }), t, 'stored as returned');
  } finally {
    await db.collection('trades').deleteMany({ id: 9020 });
  }
});

// Final review item 1: a settled trade is never booked without a time. One booked with a null
// blockTime fell out of every integrity window and gap, so the agent could trade the other side at
// once and buy past MAX_NET_BUY_PCT_24H. With its block's time unknown, it is booked at the latest
// time it can have been mined: the latest block's.
test('trade_settle: a receipt that cannot be read books gas 0 and no block, at the latest block\'s time (blockTimeFrom settle), and the note says so', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const s = await stuckTrade({ ctx, clock, id: 9021, side: 'sell', amountInRaw: String(1000n * E18), expectedOutRaw: String(E18), minOutRaw: String((99n * E18) / 100n) });
  clock.advance(30_000); // the chain has moved on past the swap's block
  const real = ctx.read.call.bind(ctx.read);
  ctx.read.call = async (m, a) => {
    if (m === 'eth_getTransactionReceipt') throw new Error('rpc down');
    return real(m, a);
  };
  try {
    const done = await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9021, amountOutRaw: String(E18), reason: 'read on the explorer', deadlineSec: 60 });
    assert.equal(done.outcome, 'live_filled');
    assert.equal(done.note, 'settled by the operator; its receipt could not be read, so gas is booked as 0, and it is booked at the latest block\'s time (it was mined no later)');
    const t = done.trade;
    const latest = world.timeOf(world.head());
    assert.deepEqual([t.status, t.gasWei, t.blockNumber, t.blockTime, t.blockTimeFrom], ['filled', '0', null, latest, 'settle']);
    assert.equal(t.at.getTime(), latest * 1000, 'its time is the one it is booked at');
    assert.deepEqual([t.quoteRaw, t.tokenRaw], [String(E18), String(1000n * E18)], 'a sell pays the token and receives the quote');
    assert.equal(t.slippageBps, 0);
    assert.equal(t.txHash, s.hash);
    assert.deepEqual(await db.collection('trades').findOne({ id: 9021 }), t, 'stored as returned');
  } finally {
    await db.collection('trades').deleteMany({ id: 9021 });
  }
});

// hd-2: a lagging node's latest block can come before the swap's own block. Booked at it, the trade
// would land before it happened, outside the windows: it is booked at the later of the two bounds.
test('trade_settle: on a lagging node whose latest block predates the trade, it is booked at its own time plus DEADLINE_SEC, not at the stale latest', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const s = await stuckTrade({ ctx, clock, id: 9063 });
  const atMs = s.at.getTime();
  const real = ctx.read.call.bind(ctx.read);
  ctx.read.call = async (m, a) => {
    if (m === 'eth_getTransactionReceipt') throw new Error('rpc down');
    if (m === 'eth_getBlockByNumber' && a[0] === 'latest') return { ...(await real(m, a)), timestamp: toQuantity(Math.floor(atMs / 1000) - 100) };
    return real(m, a);
  };
  try {
    const done = await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9063, amountOutRaw: String(995n * E18), reason: 'x', deadlineSec: 45 });
    assert.equal(done.outcome, 'live_filled');
    const t = done.trade;
    assert.deepEqual([t.blockNumber, t.blockTime, t.blockTimeFrom], [null, Math.ceil(atMs / 1000) + 45, 'settle']);
    assert.equal(t.at.getTime(), (Math.ceil(atMs / 1000) + 45) * 1000);
    assert.ok(done.note.endsWith('it is booked at its own time plus DEADLINE_SEC, 45 s (the router mines it no later), later than the latest block\'s time'), done.note);
  } finally {
    await db.collection('trades').deleteMany({ id: 9063 });
  }
});

// hd-4: DEADLINE_SEC may have changed since the swap was sent; its own deadline is in its signed
// bytes, which the send ledger keeps through the later 'mined' write.
test('trade_settle: the swap\'s own signed deadline bounds the time, whatever DEADLINE_SEC is now', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const at = new Date(clock.now()); // the trade's own time: its swap was built and sent then
  const deadline = Math.floor(at.getTime() / 1000) + 30;
  const build = () => buildBuy({
    router: poolInfo.addresses.router, key: poolInfo.key, quoteIsCurrency0: poolInfo.quoteIsCurrency0, quote: poolInfo.quote,
    amountIn: E18, minOut: 990n * E18, recipient: trading.address, deadline: BigInt(deadline),
  });
  const s = await stuckTrade({ ctx, clock, id: 9064, build, over: { at } });
  // Every block read fails, and the receipt too: only the bounds are left.
  const real = ctx.read.call.bind(ctx.read);
  const blind = { ...ctx, read: { ...ctx.read, call: async (m, a) => (m === 'eth_getTransactionReceipt' || m === 'eth_getBlockByNumber' ? Promise.reject(new Error('rpc down')) : real(m, a)) } };
  const settle = () => settleStuckTrade({ ctx: blind, db, poolInfo, tradeId: 9064, amountOutRaw: String(995n * E18), reason: 'x', deadlineSec: 5 });
  try {
    const stuck = await db.collection('trades').findOne({ id: 9064 });
    const signed = await settle();
    assert.deepEqual([signed.trade.blockTime, signed.trade.blockTimeFrom], [deadline, 'settle']);
    assert.ok(signed.note.endsWith('it is booked at its signed deadline (the router mines it no later)'), signed.note);
    // Without its signed bytes, its own time plus DEADLINE_SEC (as it is now) is the bound.
    await db.collection('trades').replaceOne({ id: 9064 }, stuck);
    await db.collection('sends').updateOne({ cycle_id: `trade:${s.decisionId}`, leg: 'swap', step: 'swap' }, { $unset: { raw: '' } });
    const own = await settle();
    assert.deepEqual([own.trade.blockTime, own.trade.blockTimeFrom], [Math.ceil(at.getTime() / 1000) + 5, 'settle']);
    assert.ok(own.note.endsWith('it is booked at its own time plus DEADLINE_SEC, 5 s (the router mines it no later)'), own.note);
  } finally {
    await db.collection('trades').deleteMany({ id: 9064 });
  }
});

test('trade_settle: a receipt whose block cannot be read (or reads as time 0) books its gas and block number, at the latest block\'s time', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const real = ctx.read.call.bind(ctx.read);
  let answer = null;
  ctx.read.call = async (m, a) => {
    if (answer && m === 'eth_getBlockByNumber' && a[0] !== 'latest') {
      if (answer === 'throw') throw new Error('rpc down');
      return { ...(await real(m, a)), timestamp: '0x0' };
    }
    return real(m, a);
  };
  const ids = [9042, 9047];
  try {
    for (const [i, broken] of ['throw', 'zero'].entries()) {
      answer = null;
      const s = await stuckTrade({ ctx, clock, id: ids[i] });
      const block = Number(BigInt((await world.rpc.call('eth_getTransactionReceipt', [s.hash])).blockNumber));
      clock.advance(30_000);
      answer = broken;
      const done = await settleStuckTrade({ ctx, db, poolInfo, tradeId: ids[i], amountOutRaw: String(995n * E18), reason: 'x', deadlineSec: 60 });
      assert.equal(done.note, 'settled by the operator; gas from its receipt, and its block\'s time could not be read, so it is booked at the latest block\'s time (it was mined no later)', broken);
      const t = done.trade;
      assert.deepEqual([t.blockNumber, t.gasWei], [block, String(60_000n * 500_000_000n)], broken);
      assert.deepEqual([t.blockTime, t.blockTimeFrom], [world.timeOf(world.head()), 'settle'], broken);
      assert.ok(t.blockTime > world.timeOf(block), 'later than its block: the latest it can have been mined');
    }
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: ids } });
  }
});

test('trade_settle: with no block readable at all, the trade is booked at its own time plus DEADLINE_SEC, the latest the router could have mined it', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const real = ctx.read.call.bind(ctx.read);
  // The settle's reads only: no receipt, and every block read fails, or answers null (a node that
  // does not have the block).
  const blind = (answer) => ({
    ...ctx,
    read: {
      ...ctx.read,
      call: async (m, a) => {
        if (m === 'eth_getTransactionReceipt') throw new Error('rpc down');
        if (m === 'eth_getBlockByNumber') {
          if (answer === 'throw') throw new Error('rpc down');
          return null;
        }
        return real(m, a);
      },
    },
  });
  const ids = [9043, 9044];
  try {
    for (const [i, answer] of ['throw', 'null'].entries()) {
      const s = await stuckTrade({ ctx, clock, id: ids[i] });
      const done = await settleStuckTrade({ ctx: blind(answer), db, poolInfo, tradeId: ids[i], amountOutRaw: String(995n * E18), reason: 'x', deadlineSec: 60 });
      assert.equal(done.note, 'settled by the operator; its receipt could not be read, so gas is booked as 0, and it is booked at its own time plus DEADLINE_SEC, 60 s (the router mines it no later)', answer);
      const t = done.trade;
      assert.deepEqual([t.status, t.blockNumber, t.blockTime, t.blockTimeFrom], ['filled', null, s.at.getTime() / 1000 + 60, 'settle'], answer);
      assert.equal(t.at.getTime(), (s.at.getTime() / 1000 + 60) * 1000);
    }
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: ids } });
  }
});

test('trade_settle: with no time to book it at (no block readable, and no own time or deadline), the settle is refused settle_failed and nothing is written', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const real = ctx.read.call.bind(ctx.read);
  const blind = { ...ctx, read: { ...ctx.read, call: async (m, a) => (m === 'eth_getTransactionReceipt' || m === 'eth_getBlockByNumber' ? Promise.reject(new Error('rpc down')) : real(m, a)) } };
  const cases = [[9045, { at: null }, 60], [9046, {}, undefined]];
  try {
    for (const [id, over, deadlineSec] of cases) {
      await stuckTrade({ ctx, clock, id, over });
      const before = await db.collection('trades').findOne({ id });
      const out = await settleStuckTrade({ ctx: blind, db, poolInfo, tradeId: id, amountOutRaw: String(995n * E18), reason: 'x', deadlineSec });
      assert.equal(out.refused.code, 'settle_failed', String(id));
      assert.match(out.refused.message, new RegExp(`^trade #${id} cannot be given a time: .*nothing was booked; send the settle again once the node answers$`));
      assert.deepEqual(await db.collection('trades').findOne({ id }), before, `${id}: still pending and stuck`);
    }
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: cases.map((c) => c[0]) } });
  }
});

test('trade_settle: a buy settled with its receipt unread is the last buy at once: it counts in net buying and in the hour, and a sell waits out the opposite-side gap', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const versionId = 'v1.77'; // this test's trades only: other tests leave live trades behind
  const nowSec = () => world.timeOf(world.head());
  // A live buy of 2 filled from its receipt two hours ago, and the stuck buy of 1 (its `at` an hour ago).
  await db.collection('trades').insertOne({
    id: 9050, mode: 'live', versionId, decisionId: (nextDecision += 1), side: 'buy', status: 'filled', blockNumber: 1, blockTime: nowSec() - 7200,
    amountInRaw: String(2n * E18), quoteRaw: String(2n * E18), tokenRaw: String(2000n * E18), impactBps: 1, at: new Date((nowSec() - 7200) * 1000),
  });
  await stuckTrade({ ctx, clock, id: 9051, over: { versionId } });
  const real = ctx.read.call.bind(ctx.read);
  ctx.read.call = async (m, a) => {
    if (m === 'eth_getTransactionReceipt') throw new Error('rpc down');
    return real(m, a);
  };
  try {
    await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9051, amountOutRaw: String(995n * E18), reason: 'x', deadlineSec: 60 });
    const stats = await tradeStats(db, { mode: 'live', versionId, blockTimeNow: nowSec(), quoteDecimals: 18 });
    assert.deepEqual(stats.lastBuyAt, new Date(nowSec() * 1000), 'the settled buy, not the one two hours ago');
    assert.deepEqual([stats.tradesLastHour, stats.ourVol60mQuote, stats.netBuy24hQuote], [1, 1, 3]);
    const sell = (blockTime) => oppositeSideGap(riskCtx({ proposal: { action: 'sell' }, poolRead: { blockTime }, lastBuyAt: stats.lastBuyAt }));
    const blocked = sell(nowSec());
    assert.equal(blocked.ok, false);
    assert.match(blocked.detail, /^last buy 0 s ago < 600 s$/);
    assert.equal(sell(nowSec() + 600).ok, true, 'ten minutes on, a sell may go');
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: [9050, 9051] } });
  }
});

test('trade_settle: only a trade still pending and stuck is settled; one settled meanwhile, or one not stuck, is left as it is', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  await stuckTrade({ ctx, clock, id: 9022 });
  await db.collection('trades').updateOne({ id: 9022 }, { $set: { status: 'reverted' }, $unset: { stuck: '', error: '' } }); // settled by its receipt meanwhile
  await stuckTrade({ ctx, clock, id: 9023, over: { stuck: false } });
  try {
    for (const id of [9022, 9023]) {
      const before = await db.collection('trades').findOne({ id });
      const out = await settleStuckTrade({ ctx, db, poolInfo, tradeId: id, amountOutRaw: String(995n * E18), reason: 'x' });
      assert.equal(out.refused.code, 'already_settled', String(id));
      assert.match(out.refused.message, new RegExp(`trade #${id} is no longer pending and stuck`));
      assert.deepEqual(await db.collection('trades').findOne({ id }), before, String(id));
    }
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: [9022, 9023] } });
  }
});

// settleRefusal refuses these when the command is planned, with a message for each; this is the
// guard at the write, should the row differ by then.
test('trade_settle: only a swap whose ledger row is mined is settled; reverted, dropped, refused, still sent, or no row at all is refused swap_not_mined', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const cases = ['reverted', 'dropped', 'refused', 'sent', null].map((status) => [status, new RegExp(`has no mined swap in the send ledger \\(${status || 'no row'}\\)`)]);
  const ids = [];
  try {
    for (const [i, [status, why]] of cases.entries()) {
      const id = 9030 + i;
      ids.push(id);
      const s = await stuckTrade({ ctx, clock, id });
      if (status) await ctx.repo.recordSend({ ...swapKey(s.decisionId), status, hash: s.hash, nonce: 0, dryRun: false, from: trading.address });
      else await db.collection('sends').deleteOne({ cycle_id: `trade:${s.decisionId}`, leg: 'swap', step: 'swap' });
      const before = await db.collection('trades').findOne({ id });
      const out = await settleStuckTrade({ ctx, db, poolInfo, tradeId: id, amountOutRaw: String(995n * E18), reason: 'x' });
      assert.equal(out.refused.code, 'swap_not_mined', String(status));
      assert.match(out.refused.message, why, String(status));
      assert.deepEqual(await db.collection('trades').findOne({ id }), before, `${status}: left as it is`);
    }
  } finally {
    await db.collection('trades').deleteMany({ id: { $in: ids } });
  }
});

test('trade_settle: a readable receipt that says the swap did not succeed is refused swap_not_mined, even on a mined row', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  await stuckTrade({ ctx, clock, id: 9040 }); // its row is mined
  const real = ctx.read.call.bind(ctx.read);
  let status = '0x0';
  ctx.read.call = async (m, a) => {
    const r = await real(m, a);
    return m === 'eth_getTransactionReceipt' && r ? { ...r, status } : r;
  };
  try {
    for (status of ['0x0', 0, undefined]) {
      const before = await db.collection('trades').findOne({ id: 9040 });
      const out = await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9040, amountOutRaw: String(995n * E18), reason: 'x' });
      assert.equal(out.refused.code, 'swap_not_mined', String(status));
      assert.match(out.refused.message, /has a receipt that says its swap did not succeed/);
      assert.deepEqual(await db.collection('trades').findOne({ id: 9040 }), before);
    }
  } finally {
    await db.collection('trades').deleteMany({ id: 9040 });
  }
});

test('trade_settle: a receipt whose block number or gas does not parse never throws: gas is booked 0 and the note says so, at the latest block\'s time', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  await stuckTrade({ ctx, clock, id: 9041 });
  const real = ctx.read.call.bind(ctx.read);
  ctx.read.call = async (m, a) => {
    const r = await real(m, a);
    return m === 'eth_getTransactionReceipt' && r ? { ...r, blockNumber: 'not a block' } : r;
  };
  try {
    const done = await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9041, amountOutRaw: String(995n * E18), reason: 'x', deadlineSec: 60 });
    assert.equal(done.outcome, 'live_filled');
    assert.match(done.note, /its receipt could not be read, so gas is booked as 0, and it is booked at the latest block's time/);
    const latest = world.timeOf(world.head());
    assert.deepEqual([done.trade.gasWei, done.trade.blockNumber, done.trade.blockTime, done.trade.blockTimeFrom], ['0', null, latest, 'settle']);
    assert.equal(done.trade.at.getTime(), latest * 1000);
  } finally {
    await db.collection('trades').deleteMany({ id: 9041 });
  }
});
