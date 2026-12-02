'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MaxUint256, Wallet, ZeroAddress } = require('ethers');
const { ERC20, LENS } = require('../montra/abi');
const { RpcError } = require('../rpc/client');
const { PERMIT2, UNIVERSAL_ROUTER } = require('../montra/universal');
const { createSendContext } = require('../send/context');
const { buildAllowlist } = require('../send/allowlist');
const { createSendsRepo } = require('../db/sends');
const { getState, patchState } = require('../db/state');
const { topUpGas, gasRouteFor } = require('./gas');
const { startMongo } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { W, TRADING_KEY, liveWorld, liveConfig } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const E18 = 10n ** 18n;
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await db.collection('state').deleteMany({}); });
test.after(async () => { await mongo.stop(); });

// The world's RPC, with LaunchLens.tokenView answered by `answer()`.
const TOKEN_VIEW = LENS.getFunction('tokenView').selector;
const lensAnswering = (rpc, answer) => overlayRpc(rpc, { eth_call: (p, next) => (String(p[0].data).startsWith(TOKEN_VIEW) ? answer() : next()) });

async function setup({ quote = 'erc20', env = {} } = {}) {
  const clock = fakeClock(1_800_000_000_000);
  const world = liveWorld({ now: clock.now, quote });
  const config = liveConfig({ LIVE_SWAPS_ALLOWED: 'true', GAS_TOPUP_MAX_QUOTE: '50', ...env });
  const poolInfo = world.poolInfo();
  const gasRoute = await gasRouteFor({ rpc: world.rpc, poolInfo, config });
  const allowlist = buildAllowlist({ poolInfo, tradingAddress: trading.address, gasRoute });
  const ctx = createSendContext({ config, wallet: trading, repo: createSendsRepo(db), dryRun: false, allowlist, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
  await getState(db, config);
  return { clock, world, config, poolInfo, ctx, gasRoute };
}

test('gasRouteFor: none for a HYPE quote; GAS_ROUTE when set; else the quote\'s own Montra pool, then a plain pool to HYPE', async () => {
  const native = liveWorld({ quote: 'native' });
  assert.equal(await gasRouteFor({ rpc: native.rpc, poolInfo: native.poolInfo(), config: liveConfig() }), null);
  const erc = liveWorld({ quote: 'erc20' });
  const route = await gasRouteFor({ rpc: erc.rpc, poolInfo: erc.poolInfo(), config: liveConfig() });
  assert.deepEqual(route, [
    { intermediateCurrency: W.kntq, fee: 0x800000, tickSpacing: 200, hooks: W.hook, hookData: '0x' },
    { intermediateCurrency: ZeroAddress, fee: 3000, tickSpacing: 60, hooks: ZeroAddress, hookData: '0x' },
  ]);
  const set = [{ intermediateCurrency: ZeroAddress, fee: 500, tickSpacing: 10, hooks: ZeroAddress }];
  const configured = await gasRouteFor({ rpc: erc.rpc, poolInfo: erc.poolInfo(), config: liveConfig({ GAS_ROUTE: JSON.stringify(set) }) });
  assert.equal(configured.length, 1);
  assert.equal(configured[0].fee, 500);
});

test('topUpGas approves the quote to Permit2, Permit2 to the Universal Router, and swaps quote for GAS_TOPUP_HYPE', async () => {
  const s = await setup();
  s.world.setHype(trading.address, E18 / 100n); // 0.01 HYPE, under the 0.05 reserve
  s.world.setBalance(W.quote, trading.address, 100n * E18);
  const balances = { quoteRaw: 100n * E18, tokenRaw: 0n, hypeRaw: E18 / 100n };
  const step = await topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances });

  const [erc20, permit2, execute] = s.world.sent.map((x) => x.tx);
  const amountIn = (s.config.gas.topupHype * E18 * 102n) / ((E18 / 100n) * 100n); // the world's route pays 1/100
  assert.deepEqual([...ERC20.decodeFunctionData('approve', erc20.data)], [W.permit2, amountIn]);
  const pa = PERMIT2.decodeFunctionData('approve', permit2.data);
  assert.deepEqual([pa[0], pa[1], pa[2]], [W.quote, W.universalRouter, amountIn]);
  assert.equal(UNIVERSAL_ROUTER.decodeFunctionData('execute', execute.data)[0], '0x10');
  assert.equal(step.amountInRaw, String(amountIn));
  assert.equal(step.expectedOutRaw, String(amountIn / 100n));
  assert.match(step.cycleId, /^gas:\d+$/);
  assert.equal(s.world.balanceOf(ZeroAddress, trading.address), E18 / 100n + amountIn / 100n);
  assert.ok((await getState(db, s.config)).lastGasTopupAt instanceof Date);
});

test('topUpGas runs at most once an hour, never for a HYPE quote, and not above the reserve', async () => {
  const s = await setup({ env: { APPROVE_UNLIMITED: 'true' } });
  s.world.setBalance(W.quote, trading.address, 100n * E18);
  const low = { quoteRaw: 100n * E18, tokenRaw: 0n, hypeRaw: 0n };
  assert.equal(await topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances: { ...low, hypeRaw: s.config.gas.reserveHype } }), null);
  assert.ok(await topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances: low }));
  assert.deepEqual([...ERC20.decodeFunctionData('approve', s.world.sent[0].tx.data)], [W.permit2, MaxUint256]);
  s.clock.advance(30 * 60_000);
  assert.equal(await topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances: low }), null);
  assert.equal(s.world.sent.length, 3);
  s.clock.advance(31 * 60_000);
  assert.ok(await topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances: low }));
  assert.equal(s.world.sent.length, 4, 'the approvals stand; only the swap is sent again');

  const n = await setup({ quote: 'native' });
  assert.equal(await topUpGas({ ctxTrading: n.ctx, poolInfo: n.poolInfo, config: n.config, db, balances: low }), null);
  await patchState(db, { lastGasTopupAt: null });
});

test('item 12: with no gas route known, lastGasTopupAt is patched before the refusal, so it is tried (and warned) once an hour, not every tick', async () => {
  const s = await setup();
  // The lens's own answer for a quote that is not a Montra token: it reverts (no route), as against a
  // transport failure, which throws (s1b-27).
  s.ctx.read = lensAnswering(s.world.rpc, () => Promise.reject(new RpcError({ code: 3, message: 'execution reverted', data: '0x' })));
  const balances = { quoteRaw: 100n * E18, tokenRaw: 0n, hypeRaw: 0n };
  await assert.rejects(topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances }), /no gas route/);
  assert.ok((await getState(db, s.config)).lastGasTopupAt instanceof Date);
  s.clock.advance(5000);
  assert.equal(await topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances }), null, 'the next tick does not throw again');
  assert.equal(s.world.sent.length, 0);
});

test('topUpGas refuses to spend over GAS_TOPUP_MAX_QUOTE, sends nothing and does not retry within the hour', async () => {
  const s = await setup({ env: { GAS_TOPUP_MAX_QUOTE: '10' } }); // the top-up needs about 20.4
  s.world.setBalance(W.quote, trading.address, 100n * E18);
  const balances = { quoteRaw: 100n * E18, tokenRaw: 0n, hypeRaw: 0n };
  await assert.rejects(topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances }), /GAS_TOPUP_MAX_QUOTE/);
  assert.equal(s.world.sent.length, 0);
  assert.ok((await getState(db, s.config)).lastGasTopupAt instanceof Date);
  assert.equal(await topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances }), null);
});

test('topUpGas under GAS_TOPUP_MAX_QUOTE sends; with it unset the ceiling is 1% of the quote balance', async () => {
  const ok = await setup({ env: { GAS_TOPUP_MAX_QUOTE: '25' } });
  ok.world.setBalance(W.quote, trading.address, 100n * E18);
  assert.ok(await topUpGas({ ctxTrading: ok.ctx, poolInfo: ok.poolInfo, config: ok.config, db, balances: { quoteRaw: 100n * E18, tokenRaw: 0n, hypeRaw: 0n } }));
  assert.equal(ok.world.sent.length, 3);

  await db.collection('state').deleteMany({});
  const d = await setup({ env: { GAS_TOPUP_MAX_QUOTE: '' } });
  assert.equal(d.config.gas.topupMaxQuote, null);
  d.world.setBalance(W.quote, trading.address, 100n * E18);
  await assert.rejects(topUpGas({ ctxTrading: d.ctx, poolInfo: d.poolInfo, config: d.config, db, balances: { quoteRaw: 100n * E18, tokenRaw: 0n, hypeRaw: 0n } }), /1% of the quote balance/);
  assert.equal(d.world.sent.length, 0);
  await db.collection('state').deleteMany({});
  const big = await setup({ env: { GAS_TOPUP_MAX_QUOTE: '' } });
  big.world.setBalance(W.quote, trading.address, 5000n * E18);
  assert.ok(await topUpGas({ ctxTrading: big.ctx, poolInfo: big.poolInfo, config: big.config, db, balances: { quoteRaw: 5000n * E18, tokenRaw: 0n, hypeRaw: 0n } }));
});

// ---- cleanup Task 4 ----

test('s1b-31: both permit steps are paced in the approval lane, the swap in the trade lane', async () => {
  const s = await setup();
  s.world.setBalance(W.quote, trading.address, 100n * E18);
  const kinds = [];
  const inner = s.ctx.sender;
  s.ctx.sender = { send: (a) => { kinds.push(a.kind); return inner.send(a); }, resend: (a) => inner.resend(a) };
  assert.ok(await topUpGas({ ctxTrading: s.ctx, poolInfo: s.poolInfo, config: s.config, db, balances: { quoteRaw: 100n * E18, tokenRaw: 0n, hypeRaw: 0n } }));
  assert.deepEqual(kinds, ['approval', 'approval', 'trade']);
});

test('s1b-27: gasRouteFor is null only when the lens says the quote is no Montra token; a transport failure throws', async () => {
  const erc = liveWorld({ quote: 'erc20' });
  const routeWith = (answer) => gasRouteFor({ rpc: lensAnswering(erc.rpc, answer), poolInfo: erc.poolInfo(), config: liveConfig() });
  assert.equal(await routeWith(() => Promise.reject(new RpcError({ code: 3, message: 'execution reverted' }))), null);
  // A node that answers a revert with no data under -32000 says so in its message.
  assert.equal(await routeWith(() => Promise.reject(new RpcError({ code: -32000, message: 'execution reverted' }))), null);
  await assert.rejects(routeWith(() => Promise.reject(new Error('socket hang up'))), /socket hang up/);
  // The RPC client's own error for an HTTP failure is an RpcError too, but no answer from the node.
  await assert.rejects(routeWith(() => Promise.reject(new RpcError({ code: 503, message: 'HTTP 503 from RPC' }))), /HTTP 503/);
});
