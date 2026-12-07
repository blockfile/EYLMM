'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Interface, Wallet, ZeroAddress, keccak256, toUtf8Bytes } = require('ethers');
const { TOKEN } = require('../montra/abi');
const { deferredAllowlist, NotAllowedError } = require('../send/allowlist');
const { createSendContext } = require('../send/context');
const { createSendsRepo } = require('../db/sends');
const { getState, patchState } = require('../db/state');
const { getPortfolio } = require('../db/portfolio');
const { burnTotals, insertBurn } = require('../db/burns');
const { RpcError } = require('../rpc/client');
const { createAgent } = require('./tick');
const { W, liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { trading, E18, OWNER, traderA, traderB, agentFor, dipAndTick, lock, startOnce, setupDb } = require('../../test/helpers/agentHarness');
const { dbFailing } = require('../../test/helpers/dbProxy');

// The live burn (src/burn/step.js) on the fake chain: after a filled live trade, a later tick sends
// token.burn(amount) from the trading wallet for exactly what is owed (1% of the tokens traded),
// read back from the receipt's Transfer to the zero address. Never more than is owed or held, never
// two at once, never while anything is unsettled, and never without LIVE_BURNS_ALLOWED.

let db;
setupDb((d) => { db = d; });

const BURN_ENV = { LIVE_SWAPS_ALLOWED: 'true', BURN_PCT: '1', LIVE_BURNS_ALLOWED: 'true', BURN_EVERY_SEC: '10' };
const LIVE = { swaps: true, funding: false };
const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);

const burnSends = (sends) => sends.filter((s) => s.tx.to.toLowerCase() === W.token.toLowerCase() && s.tx.data.startsWith(TOKEN.getFunction('burn').selector));
const burnAmountOf = (s) => BigInt(TOKEN.decodeFunctionData('burn', s.tx.data)[0]);
const burnRows = () => db.collection('burns').find({}, { projection: { _id: 0 } }).sort({ id: 1 }).toArray();
const eventsOf = (type) => db.collection('events').find({ type }).sort({ seq: 1 }).toArray();
const tokensOf = (a) => a.world.balanceOf(W.token, trading.address);
const liveTrades = () => db.collection('trades').find({ mode: 'live' }).sort({ id: 1 }).toArray();

// A live agent on a funded wallet that has bought on the dip: one filled live buy, booked. On an
// ERC-20 quote the wallet holds that quote, and HYPE for gas.
async function boughtOnDip({ env = BURN_ENV, world = {}, switches = LIVE, tokens = 0n } = {}) {
  const a = await agentFor({ env, world, switches });
  if (a.world.native) a.world.setHype(trading.address, 1000n * E18);
  else {
    a.world.setQuote(trading.address, 1000n * E18);
    a.world.setHype(trading.address, 10n * E18);
  }
  if (tokens) a.world.setBalance(W.token, trading.address, tokens);
  await dipAndTick(a);
  await a.agent.tick();
  const trades = await liveTrades();
  assert.equal(trades.length, 1, 'one live trade');
  assert.deepEqual([trades[0].side, trades[0].status], ['buy', 'filled']);
  return { a, buy: trades[0] };
}

// The next tick, `ms` on.
async function tickAfter(a, ms = 5000) {
  a.clock.advance(ms);
  await a.agent.tick();
}

// The same database, chain and clock, with another environment: the agent restarted. `wallet` is
// its trading wallet (`trading` unless given; null: no trading key at all).
function restart(a, env, wallet = trading) {
  const config = liveConfig(env);
  const dryRun = !(config.live.swapsAllowed || config.live.fundingAllowed);
  const sends = [];
  let ctx = null;
  if (wallet) {
    ctx = createSendContext({ config, wallet, repo: createSendsRepo(db), dryRun, allowlist: deferredAllowlist(), read: a.world.rpc, sendRpc: a.world.rpc, now: a.clock.now, sleep: a.clock.sleep });
    const inner = ctx.sender;
    ctx.sender = { send: (x) => { sends.push(x); return inner.send(x); }, resend: (x) => inner.resend(x) };
  }
  const log = quietLog();
  const agent = createAgent({ config, db, readRpc: a.world.rpc, sendCtxs: { trading: ctx, fee: null }, wallets: { trading: wallet }, now: a.clock.now, sleep: a.clock.sleep, log, owner: OWNER });
  return { ...a, config, log, ctx, sends, agent };
}

// Another trading wallet, for a restart with another key (a test key, never funded anywhere).
const other = new Wallet(keccak256(toUtf8Bytes('ELYMM test: another trading wallet')));

test('a live buy, then a burn of exactly 1% of the tokens received, from the trading wallet, read from its receipt', async () => {
  const { a, buy } = await boughtOnDip();
  const owed = BigInt(buy.tokenRaw) / 100n;
  assert.equal(buy.burnOwedRaw, String(owed), 'the buy carries its owed');
  assert.equal(burnSends(a.sends).length, 0, 'nothing is burned on the tick that traded');
  const before = tokensOf(a);
  await tickAfter(a);
  const sent = burnSends(a.sends);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].wallet.address, trading.address);
  assert.equal(burnAmountOf(sent[0]), owed);
  assert.equal(sent[0].tx.value || 0n, 0n);
  assert.equal(tokensOf(a), before - owed, 'the wallet holds exactly 1% less');
  const [row] = await burnRows();
  assert.deepEqual(
    [row.mode, row.status, row.amountRaw, row.burnedRaw, row.cycleId, row.from, row.error],
    ['live', 'confirmed', String(owed), String(owed), `burn:${row.id}`, trading.address.toLowerCase(), null],
  );
  assert.equal(row.txHash, a.world.sent[a.world.sent.length - 1].hash);
  const ledger = await createSendsRepo(db).findSend({ cycleId: `burn:${row.id}`, leg: 'burn', step: 'burn' });
  assert.equal(ledger.status, 'mined');
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: owed, inFlightRaw: 0n, confirmed: 1, owing: 1 });
  assert.deepEqual((await eventsOf('burn_sent')).map((e) => e.data.id), [row.id]);
  assert.deepEqual((await eventsOf('burn_confirmed')).map((e) => [e.data.id, e.data.burnedRaw]), [[row.id, String(owed)]]);
  // Nothing is owed any more: later ticks send nothing.
  await tickAfter(a, 15_000);
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1);
});

test('a confirmed live burn is a cost in the live P&L: its tokens leave at the row\'s average cost, booked once', async () => {
  const near = (actual, expected, what) => assert.ok(Math.abs(Number(actual) - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
  const { a, buy } = await boughtOnDip();
  const owed = BigInt(buy.tokenRaw) / 100n;
  const before = await getPortfolio(db, 'live');
  await tickAfter(a);
  const [burn] = await burnRows();
  assert.equal(burn.status, 'confirmed');
  for (let i = 0; i < 3; i += 1) await tickAfter(a, 15_000);
  assert.equal((await liveTrades()).length, 1, 'no other trade moved the P&L');
  const live = await getPortfolio(db, 'live');
  const cost = (Number(owed) / 1e18) * before.avgCost;
  assert.ok(cost > 0);
  near(live.avgCost, before.avgCost, 'the average cost');
  near(live.realizedQuote, before.realizedQuote - cost, 'realized');
  near(live.today.realizedQuote, before.today.realizedQuote - cost, 'realized today');
  assert.deepEqual(live.burnsBooked, [burn.id]);
  assert.equal((await burnRows())[0].costBooked, true);
});

test('a failed live burn is a cost in the live P&L once an operator has reviewed it, at what the chain showed', async () => {
  const near = (actual, expected, what) => assert.ok(Math.abs(Number(actual) - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
  const { a, buy } = await boughtOnDip({ world: { burnLogs: () => [] } });
  const owed = BigInt(buy.tokenRaw) / 100n;
  const before = await getPortfolio(db, 'live');
  await tickAfter(a);
  const [burn] = await burnRows();
  assert.equal(burn.status, 'failed');
  await tickAfter(a, 15_000);
  near((await getPortfolio(db, 'live')).realizedQuote, before.realizedQuote, 'not booked before its review');
  await db.collection('burns').updateOne({ id: burn.id }, { $set: { burnedRaw: String(owed), reviewedAt: new Date(a.clock.now()) } });
  for (let i = 0; i < 2; i += 1) await tickAfter(a, 15_000);
  near((await getPortfolio(db, 'live')).realizedQuote, before.realizedQuote - (Number(owed) / 1e18) * before.avgCost, 'booked once reviewed, once');
});

test('a live sell, then a burn of exactly 1% of the tokens sold, taken from what the wallet still holds', async () => {
  const a = await agentFor({ env: BURN_ENV, switches: LIVE });
  a.world.setHype(trading.address, 1000n * E18);
  a.world.setBalance(W.token, trading.address, 1_000_000n * E18);
  await lock(a);
  await a.agent.tick();
  a.clock.advance(5000);
  // Enough of the pool's volume from others that our sell stays under MAX_VOLUME_SHARE_PCT.
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 300 });
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.setMid(0.00102);
  await a.agent.tick();
  const [sell] = await liveTrades();
  assert.deepEqual([sell.side, sell.status], ['sell', 'filled']);
  const owed = BigInt(sell.tokenRaw) / 100n;
  assert.equal(sell.burnOwedRaw, String(owed));
  const held = tokensOf(a);
  assert.equal(held, 1_000_000n * E18 - BigInt(sell.tokenRaw));
  await tickAfter(a);
  const sent = burnSends(a.sends);
  assert.equal(sent.length, 1);
  assert.equal(burnAmountOf(sent[0]), owed);
  assert.equal(tokensOf(a), held - owed);
  assert.equal((await burnRows())[0].status, 'confirmed');
});

test('with LIVE_BURNS_ALLOWED=false nothing is burned and the owed adds up; once it is true, one burn catches it all up, once', async () => {
  const off = { ...BURN_ENV, LIVE_BURNS_ALLOWED: 'false' };
  const { a, buy } = await boughtOnDip({ env: off });
  for (let i = 0; i < 4; i += 1) await tickAfter(a, 15_000);
  // A second buy on a deeper dip, a minute and a half on.
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  a.world.setMid(0.000965);
  await tickAfter(a, 30_000);
  const trades = await liveTrades();
  assert.equal(trades.length, 2, 'two live buys');
  const owed = trades.reduce((s, t) => s + BigInt(t.burnOwedRaw), 0n);
  assert.equal(owed, BigInt(buy.tokenRaw) / 100n + BigInt(trades[1].tokenRaw) / 100n);
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 0, 'not one burn sent');
  assert.deepEqual(await burnRows(), []);
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: 0n, inFlightRaw: 0n, confirmed: 0, owing: 2 });

  const b = restart(a, BURN_ENV);
  const before = tokensOf(b);
  await tickAfter(b, 15_000);
  let sent = burnSends(b.sends);
  assert.equal(sent.length, 1, 'one burn, on the first tick it may');
  assert.equal(burnAmountOf(sent[0]), owed, 'for everything owed');
  assert.equal(tokensOf(b), before - owed);
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: owed, inFlightRaw: 0n, confirmed: 1, owing: 2 });
  // The agent goes on trading (here a third buy on the same dip): what was caught up is never
  // burned again, and a later burn takes only what later fills owe.
  for (let i = 0; i < 4; i += 1) await tickAfter(b, 15_000);
  const later = (await liveTrades()).slice(2).reduce((s, t) => s + BigInt(t.burnOwedRaw), 0n);
  sent = burnSends(b.sends);
  assert.equal(sent.slice(1).reduce((s, x) => s + burnAmountOf(x), 0n), later);
  const totals = await burnTotals(db, 'live');
  assert.equal(totals.owedRaw, owed + later);
  assert.equal(totals.burnedRaw + totals.inFlightRaw, sent.reduce((s, x) => s + burnAmountOf(x), 0n));
});

test('a burn whose outcome is unknown blocks the next one, across a restart, until its receipt settles it; then it is not sent again', async () => {
  const { a, buy } = await boughtOnDip();
  const owed = BigInt(buy.tokenRaw) / 100n;
  a.world.state.next = { hold: true };
  await tickAfter(a);
  assert.equal(burnSends(a.sends).length, 1);
  let [row] = await burnRows();
  assert.equal(row.status, 'sent', 'in flight: its outcome is not known');
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: 0n, inFlightRaw: owed, confirmed: 0, owing: 1 });
  const held = a.world.sent[a.world.sent.length - 1].hash;
  for (let i = 0; i < 3; i += 1) await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1, 'no second burn while the first may land');

  const b = restart(a, BURN_ENV);
  await lock(b);
  await tickAfter(b, 15_000);
  assert.equal(burnSends(b.sends).length, 0, 'nor after a restart');
  assert.equal((await burnRows())[0].status, 'sent');

  b.world.land(held);
  await tickAfter(b, 15_000);
  [row] = await burnRows();
  assert.deepEqual([row.status, row.burnedRaw, row.txHash], ['confirmed', String(owed), held]);
  for (let i = 0; i < 3; i += 1) await tickAfter(b, 15_000);
  assert.equal(burnSends(b.sends).length, 0, 'the landed burn is never sent again');
  assert.equal((await burnRows()).length, 1);
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: owed, inFlightRaw: 0n, confirmed: 1, owing: 1 });
});

test('a burn never takes more than the wallet holds; the rest stays owed and goes in the next burn, BURN_EVERY_SEC later', async () => {
  const { a, buy } = await boughtOnDip();
  const owed = BigInt(buy.tokenRaw) / 100n;
  const left = owed / 3n;
  a.world.setBalance(W.token, trading.address, left);
  await tickAfter(a);
  let sent = burnSends(a.sends);
  assert.equal(sent.length, 1);
  assert.equal(burnAmountOf(sent[0]), left, 'only what the wallet holds');
  assert.equal(tokensOf(a), 0n);
  a.world.setBalance(W.token, trading.address, 1000n * E18);
  await tickAfter(a, 5000);
  assert.equal(burnSends(a.sends).length, 1, 'not again within BURN_EVERY_SEC');
  await tickAfter(a, 5000);
  sent = burnSends(a.sends);
  assert.equal(sent.length, 2);
  assert.equal(burnAmountOf(sent[1]), owed - left, 'the rest of the owed, no more');
  for (let i = 0; i < 3; i += 1) await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 2);
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: owed, inFlightRaw: 0n, confirmed: 2, owing: 1 });
});

test('a receipt with no Transfer to the zero address fails the burn and stops every later one until an operator reviews it', async () => {
  const { a, buy } = await boughtOnDip({ world: { burnLogs: () => [] } });
  const owed = BigInt(buy.tokenRaw) / 100n;
  await tickAfter(a);
  let [row] = await burnRows();
  assert.deepEqual([row.status, row.burnedRaw], ['failed', '0']);
  assert.match(row.error, /no Transfer from the trading wallet to the zero address/);
  assert.equal((await eventsOf('burn_failed')).length, 1);
  assert.ok(a.log.lines.some((l) => l.level === 'error' && /burn #1 failed/.test(l.message)));
  for (let i = 0; i < 3; i += 1) await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1, 'nothing more is burned until it is reviewed');
  // The operator reads the chain: the wallet did lose the tokens. They record it and review the burn.
  await db.collection('burns').updateOne({ id: row.id }, { $set: { burnedRaw: String(owed), reviewedAt: new Date(a.clock.now()) } });
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1, 'nothing is outstanding once it is counted');
  [row] = await burnRows();
  assert.equal(row.status, 'failed', 'its record stays as it was judged');
});

test('a receipt that burned another amount fails the burn with what it shows; reviewed, the next burn takes only the difference', async () => {
  const { a, buy } = await boughtOnDip({ world: { burnLogs: (amount, from) => [{ address: W.token, ...TRANSFER.encodeEventLog('Transfer', [from, ZeroAddress, amount - 5n]) }] } });
  const owed = BigInt(buy.tokenRaw) / 100n;
  await tickAfter(a);
  const [row] = await burnRows();
  assert.deepEqual([row.status, row.amountRaw, row.burnedRaw], ['failed', String(owed), String(owed - 5n)]);
  assert.match(row.error, new RegExp(`burned ${owed - 5n}, not the ${owed} sent`));
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1);
  await db.collection('burns').updateOne({ id: row.id }, { $set: { reviewedAt: new Date(a.clock.now()) } });
  a.world.state.burnLogs = null;
  await tickAfter(a, 15_000);
  const sent = burnSends(a.sends);
  assert.equal(sent.length, 2);
  assert.equal(burnAmountOf(sent[1]), 5n);
});

test('a burn that is mined and reverts is a failed burn: nothing burned, and nothing more until it is reviewed', async () => {
  const { a } = await boughtOnDip();
  a.world.state.next = { revert: true };
  await tickAfter(a);
  const [row] = await burnRows();
  assert.deepEqual([row.status, row.burnedRaw], ['failed', '0']);
  assert.match(row.error, /reverted/);
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1);
});

test('Montra\'s bar on a burn pauses the agent for an hour; the refused burn moved nothing, and once the bar is over the owed is burned', async () => {
  const { a, buy } = await boughtOnDip();
  const owed = BigInt(buy.tokenRaw) / 100n;
  const held = tokensOf(a);
  a.world.state.next = { refuse: new RpcError({ code: -32005, message: 'barred for an hour', data: { montra: 'barred' } }) };
  await tickAfter(a);
  const at = a.clock.now();
  const { barred } = (await getState(db, a.config)).pauses;
  assert.deepEqual([barred.at, barred.until], [new Date(at), new Date(at + 3_600_000)]);
  const [row] = await burnRows();
  assert.deepEqual([row.status, row.burnedRaw], ['refused', '0']);
  assert.equal(tokensOf(a), held, 'nothing burned');
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: 0n, inFlightRaw: 0n, confirmed: 0, owing: 1 });
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1, 'no burn while barred');
  a.clock.advance(3_600_000);
  for (let i = 0; i < 4; i += 1) await tickAfter(a, 15_000);
  assert.ok(burnSends(a.sends).length >= 2, 'it burns again once the bar is over');
  const totals = await burnTotals(db, 'live');
  assert.equal(totals.burnedRaw, totals.owedRaw, 'everything owed, burned once');
});

test('a refused burn whose ledger row still holds its signed bytes (the "refused" write failed) stays in flight: the bytes land once, and nothing is burned twice', async () => {
  const { a, buy } = await boughtOnDip();
  const owed = BigInt(buy.tokenRaw) / 100n;
  const before = tokensOf(a);
  // The node refuses the burn outright (nothing taken), and the ledger's 'refused' write fails once:
  // the row keeps status 'signed' and the bytes, which recovery may broadcast later.
  a.world.state.next = { refuse: new RpcError({ code: -32000, message: 'insufficient funds for gas * price + value' }) };
  const record = a.ctx.repo.recordSend;
  let failed = false;
  a.ctx.repo.recordSend = async (x) => {
    if (!failed && x.status === 'refused') {
      failed = true;
      throw new Error('sends.updateOne failed');
    }
    return record(x);
  };
  await tickAfter(a);
  assert.ok(failed, 'the ledger write failed');
  const [row] = await burnRows();
  assert.equal(row.status, 'sent', 'in flight: its bytes may still go out');
  assert.equal((await createSendsRepo(db).findSend({ cycleId: `burn:${row.id}`, leg: 'burn', step: 'burn' })).status, 'signed');
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: 0n, inFlightRaw: owed, confirmed: 0, owing: 1 });
  for (let i = 0; i < 4; i += 1) await tickAfter(a, 15_000);
  assert.equal(tokensOf(a), before - owed, 'the chain burned what is owed, once');
  assert.deepEqual((await burnRows()).map((r) => [r.id, r.status, r.burnedRaw]), [[row.id, 'confirmed', String(owed)]]);
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: owed, inFlightRaw: 0n, confirmed: 1, owing: 1 });
  assert.equal(burnSends(a.sends).length, 1, 'never a second burn');
});

test('a burn left sent with no send signed (a crash before its send) moved nothing: the next tick says so, and the owed is burned after it', async () => {
  const { a, buy } = await boughtOnDip();
  const owed = BigInt(buy.tokenRaw) / 100n;
  const crashed = await insertBurn(db, { mode: 'live', status: 'sent', amountRaw: owed, cycleId: 'burn:1', from: trading.address.toLowerCase(), at: new Date(a.clock.now()) });
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: 0n, inFlightRaw: owed, confirmed: 0, owing: 1 });
  await tickAfter(a, 15_000);
  let [row] = await burnRows();
  assert.deepEqual([row.id, row.status, row.burnedRaw], [crashed.id, 'refused', '0']);
  assert.match(row.error, /never signed/);
  await tickAfter(a, 15_000);
  const sent = burnSends(a.sends);
  assert.equal(sent.length, 1);
  assert.equal(burnAmountOf(sent[0]), owed);
  [, row] = await burnRows();
  assert.deepEqual([row.status, row.burnedRaw], ['confirmed', String(owed)]);
});

// The start refuses the dev wallet (the tests below it); the burn step checks creator() again, on
// its own, when a burn is due (a second guard): here creator() first reads as the trading wallet then.
test('the dev wallet never burns: a trading wallet that is the token\'s creator() sends no burn, and says so', async () => {
  const { a } = await boughtOnDip();
  a.world.state.creator = trading.address;
  for (let i = 0; i < 3; i += 1) await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 0);
  assert.deepEqual(await burnRows(), []);
  const errors = a.log.lines.filter((l) => l.level === 'error' && /creator\(\)/.test(l.message));
  assert.equal(errors.length, 1, 'said once');
  assert.match(errors[0].message, /dev wallet/);
});

test('a creator() that cannot be read sends no burn that tick; once it reads, the burn goes', async () => {
  const { a } = await boughtOnDip();
  a.world.state.creator = null;
  await tickAfter(a);
  assert.equal(burnSends(a.sends).length, 0);
  a.world.state.creator = W.creator;
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1);
});

test('the dev wallet never trades with BURN_PCT above 0: a trading wallet that is the token\'s creator() refuses the start, so no live trade can owe a burn it would never send', async () => {
  const a = await agentFor({ env: BURN_ENV, world: { creator: trading.address }, switches: LIVE });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await assert.rejects(a.agent.tick(), /the trading wallet 0x[0-9a-fA-F]{40} is the token's creator\(\) \(the dev wallet\): ELYMM never trades from the dev wallet with BURN_PCT above 0/);
  // The dip that would make it buy: still refused, and nothing is traded, owed or burned.
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  a.world.setMid(0.000985);
  for (let i = 0; i < 3; i += 1) {
    a.clock.advance(5000);
    await assert.rejects(a.agent.tick(), /dev wallet/);
  }
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.equal(a.sends.length, 0);
  assert.equal(await db.collection('burns').countDocuments(), 0);
  // start() is refused the same way, and gives the lock back.
  const s = await startOnce({ env: BURN_ENV, world: { creator: trading.address }, switches: LIVE });
  await assert.rejects(s.agent.start(), /never trades from the dev wallet/);
  assert.equal(await db.collection('locks').countDocuments(), 0, 'the lock is released');
  assert.equal(s.world.attempts.length, 0);
});

test('the dev-wallet start check needs a trading key, LIVE_SWAPS_ALLOWED and BURN_PCT above 0: paper only, or with BURN_PCT=0, it starts as before', async () => {
  const paper = await startOnce({ env: { BURN_PCT: '1' }, world: { creator: trading.address } });
  await paper.agent.start();
  assert.ok(paper.log.lines.some((l) => /^tick 1 /.test(l.message)));
  const off = await startOnce({ env: { ...BURN_ENV, BURN_PCT: '0' }, world: { creator: trading.address } });
  await off.agent.start();
  assert.ok(off.log.lines.some((l) => /^tick 1 /.test(l.message)));
});

test('with BURN_PCT above 0 and live swaps allowed, a creator() that cannot be read refuses the start (fail closed); once it reads, the agent starts', async () => {
  const a = await startOnce({ env: BURN_ENV, world: { creator: null }, switches: LIVE });
  await assert.rejects(a.agent.start(), /the token's creator\(\) could not be read/);
  assert.equal(await db.collection('locks').countDocuments(), 0, 'the lock is released');
  assert.equal(a.world.attempts.length, 0);
  const b = await startOnce({ env: BURN_ENV, switches: LIVE });
  await b.agent.start();
  assert.ok(b.log.lines.some((l) => /^tick 1 /.test(l.message)));
});

test('the owed is the wallet\'s that traded: a start with another trading wallet, or none, is refused while live burns owe for its trades; burned, the switch goes', async () => {
  const off = { ...BURN_ENV, LIVE_BURNS_ALLOWED: 'false' };
  const { a, buy } = await boughtOnDip({ env: off });
  const owed = BigInt(buy.tokenRaw) / 100n;
  // The operator moves to another trading wallet on the same database, with live burns on. It holds
  // tokens of its own, which no trade of the agent's brought.
  const b = restart(a, BURN_ENV, other);
  b.world.setHype(other.address, 1000n * E18);
  b.world.setBalance(W.token, other.address, owed / 2n);
  await lock(b);
  const refusal = new RegExp(`trading wallet ${other.address} is not ${trading.address}, the wallet the live burns are owed for: ${owed} raw token owed is not burned yet`);
  await assert.rejects(tickAfter(b, 15_000), refusal);
  await assert.rejects(tickAfter(b, 15_000), refusal);
  assert.equal(b.world.attempts.length, a.world.attempts.length, 'nothing sent');
  assert.equal(b.world.balanceOf(W.token, other.address), owed / 2n, 'not one of its tokens burned');
  assert.deepEqual(await burnRows(), []);
  // No trading key at all: refused too, so the wallet the owed is for is never written over.
  const keyless = restart(a, off, null);
  await lock(keyless);
  await assert.rejects(tickAfter(keyless, 15_000), /trading wallet \(none\) is not/);
  assert.equal((await getState(db, a.config)).info.tradingAddress, trading.address);
  // Review 2026-12-08 (F1): the refusal says what burns the owed. A start with that wallet on paper
  // (live swaps off, or the swaps switch off) never burns it, so restarting alone never clears it.
  await assert.rejects(tickAfter(keyless, 15_000), (err) => /start with 0x[0-9a-fA-F]{40} again, live: LIVE_SWAPS_ALLOWED=true and LIVE_BURNS_ALLOWED=true, the swaps switch on, and no pause or kill \(only then does a live burn go\), until its live trades are booked and GET \/api\/burns\?mode=live shows nothing owed, or use a new MONGODB_DB$/.test(err.message));

  // Back on the wallet that traded, with live burns on: its owed is burned from it.
  const back = restart(a, BURN_ENV);
  await lock(back);
  await tickAfter(back, 15_000);
  assert.equal(burnSends(back.sends).length, 1);
  assert.equal(burnAmountOf(burnSends(back.sends)[0]), owed);
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: owed, burnedRaw: owed, inFlightRaw: 0n, confirmed: 1, owing: 1 });
  // Nothing owed any more: the other wallet starts. It burns only what its own trades owe, never
  // the tokens it brought.
  const next = restart(a, BURN_ENV, other);
  await lock(next);
  for (let i = 0; i < 3; i += 1) await tickAfter(next, 15_000);
  const ownOwed = (await liveTrades()).slice(1).reduce((s, t) => s + BigInt(t.burnOwedRaw || '0'), 0n);
  assert.ok(burnSends(next.sends).reduce((s, x) => s + burnAmountOf(x), 0n) <= ownOwed);
  assert.ok(next.world.balanceOf(W.token, other.address) >= owed / 2n);
  assert.equal((await getState(db, a.config)).info.tradingAddress, other.address);
});

test('with BURN_PCT above 0, a start with another trading wallet is refused while a live trade of the last one is not booked yet (it would owe at booking)', async () => {
  const a = await agentFor({ env: BURN_ENV, switches: LIVE });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  a.world.state.next = { hold: true };
  await a.agent.tick();
  const [t] = await liveTrades();
  assert.equal(t.status, 'pending');
  const b = restart(a, BURN_ENV, other);
  await lock(b);
  await assert.rejects(tickAfter(b, 15_000), /a live trade of it is not booked yet/);
  // With BURN_PCT=0 no booking owes anything: it starts as before.
  const z = restart(a, { ...BURN_ENV, BURN_PCT: '0' }, other);
  await lock(z);
  await tickAfter(z, 15_000);
});

test('no burn while the wallet\'s HYPE is not above the gas reserve (an ERC-20 quote: HYPE is gas only)', async () => {
  // On a HYPE quote, HYPE at the reserve is nearly all the capital: the loss limits would pause
  // the agent first. With an ERC-20 quote it is only the gas, as on a MONTRA pool.
  const { a } = await boughtOnDip({ env: { ...BURN_ENV, GAS_TOPUP_MAX_QUOTE: '5' }, world: { quote: 'erc20' } });
  a.world.setHype(trading.address, a.config.gas.reserveHype);
  await tickAfter(a);
  assert.equal(burnSends(a.sends).length, 0);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /HYPE .* is not above GAS_RESERVE_HYPE/.test(l.message)), 'and says why');
  a.world.setHype(trading.address, 10n * E18);
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1);
});

test('no live burn while paused, killed, or with the swaps switch off; it goes once they are lifted', async () => {
  const { a } = await boughtOnDip();
  await patchState(db, { 'pauses.operator': { reason: 'test', at: new Date(a.clock.now()), until: null } });
  await tickAfter(a, 15_000);
  await patchState(db, { 'pauses.operator': null, kill: { reason: 'test', at: new Date(a.clock.now()), by: 'operator' } });
  await tickAfter(a, 15_000);
  await patchState(db, { kill: null, switches: { swaps: false, funding: false } });
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 0);
  await patchState(db, { switches: LIVE });
  await tickAfter(a, 15_000);
  assert.equal(burnSends(a.sends).length, 1);
});

test('with BURN_PCT=0 a live agent stamps nothing and burns nothing, whatever LIVE_BURNS_ALLOWED says', async () => {
  const a = await agentFor({ env: { ...BURN_ENV, BURN_PCT: '0' }, switches: LIVE });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  await a.agent.tick();
  for (let i = 0; i < 3; i += 1) await tickAfter(a, 15_000);
  const [t] = await liveTrades();
  assert.equal(t.status, 'filled');
  assert.equal('burnOwedRaw' in t, false);
  assert.equal(burnSends(a.sends).length, 0);
  assert.equal(await db.collection('burns').countDocuments(), 0);
});

test('with live burns off (BURN_PCT=0, or LIVE_BURNS_ALLOWED=false) the agent\'s send allowlist refuses token.burn from the trading wallet; on, it allows it', async () => {
  const burnTx = (amount) => ({ to: W.token, data: TOKEN.encodeFunctionData('burn', [amount]), value: 0n, gasLimit: 100_000n });
  for (const env of [{ ...BURN_ENV, BURN_PCT: '0' }, { ...BURN_ENV, LIVE_BURNS_ALLOWED: 'false' }]) {
    const a = await agentFor({ env, switches: LIVE });
    a.world.setHype(trading.address, 1000n * E18);
    a.world.setBalance(W.token, trading.address, 1000n * E18);
    await lock(a);
    await a.agent.tick();
    await assert.rejects(a.ctx.sender.send({ wallet: trading, tx: burnTx(1n) }), (err) => err instanceof NotAllowedError && /got token\.burn/.test(err.message));
    assert.equal(a.world.attempts.length, 0, 'nothing signed or sent');
    assert.equal(a.world.balanceOf(W.token, trading.address), 1000n * E18);
  }
  const on = await agentFor({ env: BURN_ENV, switches: LIVE });
  await lock(on);
  await on.agent.tick();
  assert.equal(on.ctx.allowlist.allows(trading.address, burnTx(1n)), true);
});

// Review 2026-12-08 (merge-orphan-wallet-change): a live swap whose trade was never written (the
// process died between them, or the write failed) is no trade yet, so GET /api/burns shows nothing
// owed for it; but the next live tick adopts it (adoptOrphans), and it owes at its booking. A start
// with another trading wallet is refused while such a decision is left, before that wallet adopts it:
// it would book the old wallet's swap and burn its owed from the new wallet's tokens.
test('with BURN_PCT above 0, a start with another trading wallet is refused while a live swap of the last one has no trade yet', async () => {
  const a = await agentFor({ env: BURN_ENV, switches: LIVE, agentDb: dbFailing(db, 'trades', 'insertOne', 1, 'trades write failed') });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  await assert.rejects(a.agent.tick(), /trades write failed/);
  const orphan = await db.collection('decisions').findOne({ outcome: 'live_pending' });
  assert.equal(orphan.tradeId, null);
  assert.equal(await db.collection('trades').countDocuments(), 0, 'the swap landed; its trade was not written');
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: 0n, burnedRaw: 0n, inFlightRaw: 0n, confirmed: 0, owing: 0 }, 'nothing owed shows yet');

  const b = restart(a, BURN_ENV, other);
  b.world.setHype(other.address, 1000n * E18);
  b.world.setBalance(W.token, other.address, 10n ** 24n);
  await lock(b);
  const refusal = new RegExp(`trading wallet ${other.address} is not ${trading.address}, the wallet the live burns are owed for: a live trade of it is not booked yet`);
  await assert.rejects(tickAfter(b, 15_000), refusal);
  assert.equal(b.sends.length, 0, 'nothing sent');
  assert.equal(b.world.balanceOf(W.token, other.address), 10n ** 24n, 'not one of its tokens burned');
  assert.equal(await db.collection('trades').countDocuments(), 0, 'and the swap is not adopted by the other wallet');
  assert.equal((await getState(db, a.config)).info.tradingAddress, trading.address);

  // Back on the wallet that swapped: its swap is adopted and booked, and the owed is burned from it.
  const back = restart(a, BURN_ENV);
  await lock(back);
  await tickAfter(back, 15_000);
  const [t] = await liveTrades();
  assert.deepEqual([t.decisionId, t.status, t.booked], [orphan.id, 'filled', true]);
  const owed = BigInt(t.burnOwedRaw);
  assert.ok(owed > 0n);
  for (let i = 0; i < 3 && !burnSends(back.sends).length; i += 1) await tickAfter(back, 15_000);
  assert.deepEqual(burnSends(back.sends).map((x) => [x.wallet.address, burnAmountOf(x)]), [[trading.address, owed]]);
  // Nothing owed and nothing to book: the other wallet starts.
  const next = restart(a, BURN_ENV, other);
  await lock(next);
  await tickAfter(next, 15_000);
  assert.equal((await getState(db, a.config)).info.tradingAddress, other.address);
  assert.equal(next.world.balanceOf(W.token, other.address), 10n ** 24n);
});

test('with BURN_PCT above 0, a live swap with no trade whose bytes are still on their way refuses another trading wallet too, which could never settle it', async () => {
  const a = await agentFor({ env: BURN_ENV, switches: LIVE, agentDb: dbFailing(db, 'trades', 'insertOne', 1, 'trades write failed') });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  a.world.state.next = { hold: true };
  await assert.rejects(a.agent.tick(), /trades write failed/);
  const orphan = await db.collection('decisions').findOne({ outcome: 'live_pending' });
  assert.equal((await createSendsRepo(db).findSend({ cycleId: `trade:${orphan.id}`, leg: 'swap', step: 'swap' })).status, 'sent');
  const b = restart(a, BURN_ENV, other);
  await lock(b);
  await assert.rejects(tickAfter(b, 15_000), /a live trade of it is not booked yet/);
  assert.equal(await db.collection('trades').countDocuments(), 0, 'not adopted by a wallet that could never settle its swap');
  // Its own wallet still can: the swap lands, and the start with it books the trade.
  a.world.land(a.world.sent[a.world.sent.length - 1].hash);
  const back = restart(a, BURN_ENV);
  await lock(back);
  await tickAfter(back, 15_000);
  const [t] = await liveTrades();
  assert.deepEqual([t.decisionId, t.status, t.booked], [orphan.id, 'filled', true]);
});
