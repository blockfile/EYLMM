'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MaxUint256, Wallet } = require('ethers');
const { ERC20, ROUTER } = require('../montra/abi');
const { RpcError } = require('../rpc/client');
const { createSendContext } = require('../send/context');
const { settleSend, runStep } = require('../send/steps');
const { buildHypeTransfer } = require('../montra/trade');
const { buildAllowlist, NotAllowedError } = require('../send/allowlist');
const { createSendsRepo } = require('../db/sends');
const { liveSwap, resolvePendingTrades, settleStuckTrade, BarredError, STUCK_AFTER } = require('./live');
const { startMongo } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { W, TRADING_KEY, liveWorld, liveConfig } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const E18 = 10n ** 18n;
let mongo;
let db;
let nextDecision = 100;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

function setup({ quote = 'native', env = {}, allowFor = trading.address, dryRun = false } = {}) {
  const clock = fakeClock(1_800_000_000_000);
  const world = liveWorld({ now: clock.now, quote });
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
// in), stored pending and stuck, as resolvePendingTrades leaves it after 10 failed reads. Its `at`
// is an hour before its block, so a test can tell the two apart.
async function stuckTrade({ ctx, clock, id, side = 'buy', amountInRaw = String(E18), expectedOutRaw = String(1000n * E18), minOutRaw = String(990n * E18), over = {} }) {
  const decisionId = (nextDecision += 1);
  const r = await runStep(ctx, { ...swapKey(decisionId), kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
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

test('trade_settle: a receipt that cannot be read books gas 0 and the note says so; the trade keeps its time and has no block', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const s = await stuckTrade({ ctx, clock, id: 9021, side: 'sell', amountInRaw: String(1000n * E18), expectedOutRaw: String(E18), minOutRaw: String((99n * E18) / 100n) });
  const real = ctx.read.call.bind(ctx.read);
  ctx.read.call = async (m, a) => {
    if (m === 'eth_getTransactionReceipt') throw new Error('rpc down');
    return real(m, a);
  };
  try {
    const done = await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9021, amountOutRaw: String(E18), reason: 'read on the explorer' });
    assert.equal(done.outcome, 'live_filled');
    assert.match(done.note, /its receipt could not be read, so gas is booked as 0/);
    const t = done.trade;
    assert.deepEqual([t.status, t.gasWei, t.blockNumber, t.blockTime], ['filled', '0', null, null]);
    assert.equal(t.at.getTime(), s.at.getTime(), 'no block time to take');
    assert.deepEqual([t.quoteRaw, t.tokenRaw], [String(E18), String(1000n * E18)], 'a sell pays the token and receives the quote');
    assert.equal(t.slippageBps, 0);
    assert.equal(t.txHash, s.hash);
    assert.equal((await db.collection('trades').findOne({ id: 9021 })).gasWei, '0');
  } finally {
    await db.collection('trades').deleteMany({ id: 9021 });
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

test('trade_settle: a receipt whose block number or gas does not parse never throws: gas is booked 0 and the note says so', async () => {
  const { world, clock, poolInfo, ctx } = setup();
  world.setHype(trading.address, 10n * E18);
  const s = await stuckTrade({ ctx, clock, id: 9041 });
  const real = ctx.read.call.bind(ctx.read);
  ctx.read.call = async (m, a) => {
    const r = await real(m, a);
    return m === 'eth_getTransactionReceipt' && r ? { ...r, blockNumber: 'not a block' } : r;
  };
  try {
    const done = await settleStuckTrade({ ctx, db, poolInfo, tradeId: 9041, amountOutRaw: String(995n * E18), reason: 'x' });
    assert.equal(done.outcome, 'live_filled');
    assert.match(done.note, /its receipt could not be read, so gas is booked as 0/);
    assert.deepEqual([done.trade.gasWei, done.trade.blockNumber, done.trade.blockTime], ['0', null, null]);
    assert.equal(done.trade.at.getTime(), s.at.getTime());
  } finally {
    await db.collection('trades').deleteMany({ id: 9041 });
  }
});
