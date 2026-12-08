'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, Transaction, getAddress } = require('ethers');
const { ERC20, HOLDERS, HOOK, SPLITTER, TOKEN } = require('../montra/abi');
const { buildHypeTransfer } = require('../montra/trade');
const { RpcError } = require('../rpc/client');
const { createSendContext } = require('../send/context');
const { buildAllowlist, guardAllowlist } = require('../send/allowlist');
const { createSendsRepo } = require('../db/sends');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { eventsAfter } = require('../db/events');
const { runFunding, fundingDue, checkFundingSetup, collectedAmount, bookFunding, landedPatch, RECIPIENT_RISK } = require('./claim');
const { recover } = require('../agent/recover');
const { BarredError } = require('../exec/live');
const { startMongo } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { dbFailing } = require('../../test/helpers/dbProxy');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { W, TRADING_KEY, FEE_KEY, liveWorld, liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const fee = new Wallet(FEE_KEY);
const E18 = 10n ** 18n;
let mongo;
let db;
let nextId = 0;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
// The funding cycles and the send ledger too: recover() reads every running cycle and unsettled send.
test.beforeEach(async () => { await Promise.all(['portfolio', 'funding', 'sends'].map((c) => db.collection(c).deleteMany({}))); });
test.after(async () => { await mongo.stop(); });

const SPLIT_ENV = { LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'splitter', SPLITTER: W.splitter, AI_MAX_CAPITAL_QUOTE: '1000000', OWNER_ADDRESS: W.owner };
const RECIPIENT_ENV = { LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'recipient', AI_MAX_CAPITAL_QUOTE: '1000000', OWNER_ADDRESS: W.owner };

function setup({ quote = 'native', env, world: worldOpts = {} }) {
  const clock = fakeClock(1_800_000_000_000);
  const world = liveWorld({ now: clock.now, quote, ...worldOpts });
  const config = liveConfig(env);
  const poolInfo = world.poolInfo();
  const allowlist = buildAllowlist({ poolInfo, tradingAddress: trading.address, feeAddress: fee.address, ownerAddress: config.ownerAddress, splitter: config.funding.splitter });
  const ctx = (wallet) => {
    return createSendContext({ config, wallet, repo: createSendsRepo(db), dryRun: false, allowlist, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
  };
  return { clock, world, config, poolInfo, ctxTrading: ctx(trading), ctxFee: ctx(fee) };
}

const splitWorld = { recipient: W.splitter, claimable: 10n * E18, split: { recipients: [HOLDERS, trading.address], shares: [8000, 2000] } };
// What each send was, by its target: distribute() has one selector on the splitter and the token.
const LABELS = { [W.splitter]: ['splitter', SPLITTER], [W.hook]: ['hook', HOOK], [W.token]: ['token', TOKEN], [W.quote]: ['quote', ERC20] };
const sentNames = (world) => world.sent.map(({ tx }) => {
  if (tx.data === '0x') return `hype->${tx.to}`;
  const [label, iface] = LABELS[tx.to];
  return `${label}.${iface.parseTransaction({ data: tx.data }).name}`;
});

test('splitter mode: distribute, collect exactly what is owed, keep the holders\' stream moving, book the funding', async () => {
  const s = setup({ env: SPLIT_ENV, world: splitWorld });
  const fundingId = (nextId += 1);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId });

  assert.deepEqual(sentNames(s.world), ['splitter.distribute', 'splitter.collect', 'token.distribute']);
  const collect = SPLITTER.decodeFunctionData('collect', s.world.sent[1].tx.data);
  assert.deepEqual([...collect], [trading.address, 2n * E18], 'collect(trading, owed), not collect(trading, 0)');
  assert.equal(doc.status, 'done');
  assert.equal(doc.claimedRaw, String(2n * E18));
  assert.equal(doc.toTradingRaw, String(2n * E18));
  assert.equal(doc.toOwnerRaw, '0');
  assert.deepEqual(doc.steps.map((x) => x.name), ['distribute', 'collect', 'holders']);
  assert.ok(doc.steps.every((x) => x.status === 'mined' && /^0x[0-9a-f]{64}$/.test(x.hash)));
  assert.equal(s.world.balanceOf(s.world.quoteAddr, trading.address), 2n * E18);
  const ledger = await createSendsRepo(db).getSends({ cycleId: `funding:${fundingId}`, leg: 'funding' });
  assert.deepEqual(ledger.map((r) => r.step).sort(), ['collect', 'distribute', 'holders']);
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 2);
  const events = (await eventsAfter(db, 0, 1000)).filter((e) => e.type === 'funding' && e.data.id === fundingId);
  assert.equal(events.length, 1);
  assert.equal(events[0].data.status, 'done');
});

test('splitter mode: what a collect brings over AI_MAX_CAPITAL_QUOTE goes to OWNER_ADDRESS', async () => {
  const s = setup({ env: { ...SPLIT_ENV, AI_MAX_CAPITAL_QUOTE: '1' }, world: splitWorld });
  s.world.setHype(trading.address, E18 / 2n); // 0.5 HYPE before; 2.5 after the collect; cap 1
  const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.deepEqual(sentNames(s.world), ['splitter.distribute', 'splitter.collect', `hype->${W.owner}`, 'token.distribute']);
  assert.equal(doc.toOwnerRaw, String(3n * E18 / 2n));
  assert.equal(doc.toTradingRaw, String(2n * E18), 'what reached the trading wallet: the collect');
  assert.equal(s.world.balanceOf(s.world.quoteAddr, W.owner), 3n * E18 / 2n);
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 0.5);
});

// Final review item 2: the over-cap sweep must not take the gas.
const MAX_FEE = 2n * 500_000_000n; // the world's base fee, doubled (feeFieldsFromBase)
const TRANSFER_ALLOWANCE = 200_000n * MAX_FEE; // the to-owner step's gas cap at that fee

test('item 2: a HYPE quote with capital mostly in tokens: the sweep leaves GAS_RESERVE_HYPE and the transfer\'s gas', async () => {
  const s = setup({ env: { ...SPLIT_ENV, AI_MAX_CAPITAL_QUOTE: '1' }, world: splitWorld });
  s.world.setHype(trading.address, E18 / 10n); // 0.1 HYPE; 2.1 after the collect
  s.world.setBalance(W.token, trading.address, 100_000n * E18); // about 100 HYPE of tokens: the excess is far over the HYPE held
  const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  const held = 21n * E18 / 10n;
  const sent = held - s.config.gas.reserveHype - TRANSFER_ALLOWANCE;
  assert.equal(doc.status, 'done');
  assert.equal(doc.toOwnerRaw, String(sent));
  assert.equal(s.world.balanceOf(s.world.quoteAddr, W.owner), sent);
  assert.ok(s.world.balanceOf(s.world.quoteAddr, trading.address) >= s.config.gas.reserveHype, 'at least the reserve is left');
});

test('item 2: when the HYPE held is within the reserve and the transfer gas, nothing is swept and the doc says why', async () => {
  const s = setup({ env: { ...SPLIT_ENV, AI_MAX_CAPITAL_QUOTE: '1' }, world: { ...splitWorld, claimable: E18 / 5n } }); // collects 0.04 HYPE
  s.world.setBalance(W.token, trading.address, 100_000n * E18);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.deepEqual(sentNames(s.world), ['splitter.distribute', 'splitter.collect', 'token.distribute']);
  assert.equal(doc.status, 'done');
  assert.equal(doc.toOwnerRaw, '0');
  assert.match(doc.error, /over AI_MAX_CAPITAL_QUOTE.*gas/);
  assert.equal(s.world.balanceOf(s.world.quoteAddr, trading.address), E18 / 25n);
});

test('item 2: an ERC-20 quote keeps enough for one gas top-up: GAS_TOPUP_MAX_QUOTE, else 1% of the quote', async () => {
  const run = async (env) => {
    const s = setup({ quote: 'erc20', env: { ...SPLIT_ENV, AI_MAX_CAPITAL_QUOTE: '1', ...env }, world: splitWorld });
    s.world.setBalance(W.quote, trading.address, 10n * E18); // 12 after the collect
    s.world.setBalance(W.token, trading.address, 100_000n * E18);
    const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
    return { s, doc };
  };
  const capped = await run({ GAS_TOPUP_MAX_QUOTE: '3' });
  assert.equal(capped.doc.toOwnerRaw, String(9n * E18));
  assert.equal(capped.s.world.balanceOf(W.quote, trading.address), 3n * E18);
  const onePct = await run({});
  assert.equal(onePct.doc.toOwnerRaw, String(12n * E18 - 12n * E18 / 100n));
  assert.equal(onePct.s.world.balanceOf(W.quote, trading.address), 12n * E18 / 100n);
});

// Final review item 9: a mined collect with no Collected log is an error, as a claim with no
// CreatorFeesClaimed is, never a silent zero.
test('item 9: collectedAmount throws when the receipt has no Collected log for the trading wallet', () => {
  const { SPLITTER: S } = require('../montra/abi');
  const log = (recipient, to, amount) => ({ address: W.splitter, ...S.encodeEventLog('Collected', [recipient, to, amount]) });
  assert.equal(collectedAmount({ logs: [log(trading.address, trading.address, 5n)] }, { splitter: W.splitter, me: trading.address }), 5n);
  assert.throws(() => collectedAmount({ logs: [] }, { splitter: W.splitter, me: trading.address }), /no Collected/);
  assert.throws(() => collectedAmount({ logs: [log(W.owner, W.owner, 5n)] }, { splitter: W.splitter, me: trading.address }), /no Collected/);
});

test('recipient mode: claim, split by FUNDING_AI_PCT from CreatorFeesClaimed (never the balance), pay both', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '70' }, world: { recipient: fee.address, claimable: 10n * E18 } });
  s.world.setBalance(W.quote, fee.address, 5n * E18); // already in the fee wallet: never split
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.deepEqual(sentNames(s.world), ['hook.claim', 'quote.transfer', 'quote.transfer']);
  assert.ok(s.world.sent.every((x) => x.from === fee.address));
  assert.equal(doc.claimedRaw, String(10n * E18));
  assert.equal(doc.toTradingRaw, String(7n * E18));
  assert.equal(doc.toOwnerRaw, String(3n * E18));
  assert.equal(s.world.balanceOf(W.quote, trading.address), 7n * E18);
  assert.equal(s.world.balanceOf(W.quote, W.owner), 3n * E18);
  assert.equal(s.world.balanceOf(W.quote, fee.address), 5n * E18);
  assert.deepEqual(doc.steps.map((x) => x.name), ['claim', 'to-trading', 'to-owner']);
});

test('recipient mode: the trading wallet gets only the room under AI_MAX_CAPITAL_QUOTE; the rest goes to OWNER_ADDRESS', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, AI_MAX_CAPITAL_QUOTE: '100' }, world: { recipient: fee.address, claimable: 10n * E18 } });
  s.world.setBalance(W.quote, trading.address, 96n * E18); // room: 4
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.toTradingRaw, String(4n * E18));
  assert.equal(doc.toOwnerRaw, String(6n * E18));
});

// The launch setup (2026-12-08): the creator's own wallet takes the fees and is OWNER_ADDRESS too.
// Config lowercases OWNER_ADDRESS; the wallet's address is checksummed.
test('recipient mode: when OWNER_ADDRESS is the fee wallet itself, its share stays there: no transfer to itself', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '80', OWNER_ADDRESS: fee.address }, world: { recipient: fee.address, claimable: 10n * E18 } });
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.deepEqual(sentNames(s.world), ['hook.claim', 'quote.transfer'], 'the claim and the trading wallet\'s 80%, nothing else');
  assert.deepEqual(doc.steps.map((x) => x.name), ['claim', 'to-trading']);
  assert.equal(doc.status, 'done');
  assert.equal(doc.claimedRaw, String(10n * E18));
  assert.equal(doc.toTradingRaw, String(8n * E18));
  assert.equal(doc.toOwnerRaw, String(2n * E18), 'the owner\'s share: it stays in the owner\'s (the fee) wallet');
  assert.equal(s.world.balanceOf(W.quote, trading.address), 8n * E18);
  assert.equal(s.world.balanceOf(W.quote, fee.address), 2n * E18);
});

test('Montra\'s bar on the claim fails the cycle and throws BarredError', async () => {
  const s = setup({ quote: 'erc20', env: RECIPIENT_ENV, world: { recipient: fee.address, claimable: 10n * E18 } });
  s.world.state.next = { refuse: new RpcError({ code: -32005, message: 'barred', data: { montra: 'barred' } }) };
  const fundingId = (nextId += 1);
  await assert.rejects(runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId }), BarredError);
  const doc = await db.collection('funding').findOne({ id: fundingId });
  assert.equal(doc.status, 'failed');
  assert.equal(s.world.sent.length, 0);
});

test('a claim that may still land leaves the cycle running, with the error noted', async () => {
  const s = setup({ quote: 'erc20', env: RECIPIENT_ENV, world: { recipient: fee.address, claimable: 10n * E18 } });
  s.world.state.next = { hold: true };
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'running');
  assert.match(doc.error, /may still land/);
});

test('runFunding refuses dry-run contexts', async () => {
  const s = setup({ env: SPLIT_ENV, world: splitWorld });
  const dry = createSendContext({ config: s.config, wallet: trading, repo: createSendsRepo(db), dryRun: true, read: s.world.rpc, sendRpc: s.world.rpc });
  await assert.rejects(runFunding({ ctxTrading: dry, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) }), /dry run/);
});

test('fundingDue: every FUNDING_EVERY_MIN, at once on request, only when something would arrive', async () => {
  const s = setup({ env: { ...SPLIT_ENV, FUNDING_MIN_CLAIM: '1' }, world: splitWorld });
  const args = { rpc: s.world.rpc, poolInfo: s.poolInfo, config: s.config, tradingAddress: trading.address };
  const nowMs = Date.parse('2026-12-01T12:00:00Z');
  const recent = { lastFundingAt: new Date(nowMs - 10 * 60_000), fundingRequested: false };
  assert.deepEqual(await fundingDue({ ...args, state: recent, nowMs }), { due: false, evaluated: false, reason: 'not yet', expectedRaw: null });
  const asked = await fundingDue({ ...args, state: { ...recent, fundingRequested: true }, nowMs });
  assert.equal(asked.due, true);
  assert.equal(asked.reason, 'operator');
  assert.equal(asked.expectedRaw, 2n * E18); // 20% of the claimable 10
  const old = { lastFundingAt: new Date(nowMs - 61 * 60_000), fundingRequested: false };
  assert.equal((await fundingDue({ ...args, state: old, nowMs })).reason, 'schedule');
  s.world.state.claimable = E18 / 2n; // 0.1 for the trading wallet, under FUNDING_MIN_CLAIM 1
  const small = await fundingDue({ ...args, state: old, nowMs });
  assert.equal(small.due, false);
  assert.equal(small.evaluated, true);
  assert.match(small.reason, /FUNDING_MIN_CLAIM/);
});

test('checkFundingSetup refuses a recipient that is not the fee wallet, and a splitter without the trading wallet', async () => {
  const r = setup({ quote: 'erc20', env: RECIPIENT_ENV, world: { recipient: W.stranger } });
  const args = { rpc: r.world.rpc, poolInfo: r.poolInfo, config: r.config, tradingAddress: trading.address, feeAddress: fee.address };
  await assert.rejects(checkFundingSetup(args), /not the fee wallet/);
  r.world.state.recipient = fee.address;
  assert.deepEqual(await checkFundingSetup(args), { warnings: [RECIPIENT_RISK], tradingShareBps: null });

  const sp = setup({ env: SPLIT_ENV, world: { recipient: W.splitter, split: { recipients: [HOLDERS, W.owner], shares: [8000, 2000] } } });
  const sargs = { rpc: sp.world.rpc, poolInfo: sp.poolInfo, config: sp.config, tradingAddress: trading.address, feeAddress: null };
  await assert.rejects(checkFundingSetup(sargs), /does not list the trading wallet/);
  sp.world.state.split.recipients = [HOLDERS, trading.address];
  assert.deepEqual(await checkFundingSetup(sargs), { warnings: [], tradingShareBps: 2000 });
});

// A read that fails once the first two sends (distribute, collect) are out.
function readDownAfter(ctx, world, sends) {
  const state = { armed: true };
  ctx.read = new Proxy(world.rpc, {
    get(target, key) {
      if (state.armed && world.sent.length >= sends && (key === 'call' || key === 'batch')) return async () => { throw new Error('rpc down'); };
      return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
    },
  });
  return state;
}

test('a read that fails after the collect still books it, and the next cycle returns the stranded excess to the owner', async () => {
  const s = setup({ env: { ...SPLIT_ENV, AI_MAX_CAPITAL_QUOTE: '1' }, world: splitWorld });
  s.world.setHype(trading.address, E18 / 2n);
  const state = readDownAfter(s.ctxTrading, s.world, 2);
  const first = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(first.status, 'failed');
  assert.equal(first.claimedRaw, String(2n * E18), 'the collected amount is on the document');
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 2, 'and booked');
  state.armed = false;
  const second = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(second.status, 'done');
  assert.equal(second.toOwnerRaw, String(3n * E18 / 2n), 'the whole excess over the cap, not just what was newly collected');
  assert.equal(s.world.balanceOf(s.world.quoteAddr, W.owner), 3n * E18 / 2n);
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 0.5, 'the return is booked out again');
});

test('recipient mode: to-owner failing after to-trading mined still books what reached the trading wallet', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '70' }, world: { recipient: fee.address, claimable: 10n * E18 } });
  const strict = buildAllowlist({ poolInfo: s.poolInfo, tradingAddress: trading.address, feeAddress: fee.address });
  s.ctxFee.sender = guardAllowlist(s.ctxFee.sender, strict); // the owner is not on it: to-owner is refused
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'failed');
  assert.deepEqual(doc.steps.map((x) => [x.name, x.status]), [['claim', 'mined'], ['to-trading', 'mined'], ['to-owner', 'failed']]);
  assert.equal(doc.steps[2].hash, null, 'refused before signing: no hash');
  assert.equal(doc.claimedRaw, String(10n * E18));
  assert.equal(doc.toTradingRaw, String(7n * E18));
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 7);
});

test('a failing holders distribute() does not fail the cycle', async () => {
  const s = setup({ env: SPLIT_ENV, world: splitWorld });
  const inner = s.ctxTrading.sender;
  s.ctxTrading.sender = {
    send: (a) => (String(a.tx.to).toLowerCase() === W.token.toLowerCase() ? Promise.reject(new Error('holders down')) : inner.send(a)),
    resend: (a) => inner.resend(a),
  };
  const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'done');
  assert.ok(doc.error.includes("holders' distribute() did not go through: holders down"));
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 2);
});

test('funding is added to the starting capital of the day and the peak, so it hides no loss', async () => {
  const s = setup({ env: SPLIT_ENV, world: splitWorld });
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 0n, startTokenRaw: 0n, day: '2027-01-15' }), dayStartCapitalQuote: 100, peakCapitalQuote: 120 });
  await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  const p = await getPortfolio(db, 'live');
  assert.equal(p.fundingQuote, 2);
  assert.equal(p.dayStartCapitalQuote, 102);
  assert.equal(p.peakCapitalQuote, 122);
});

// ---- cleanup Task 4 ----

// The world's onSend, holding the receipt of the n-th send (1-based) until the test lands it.
const holdSend = (n) => {
  let count = 0;
  return () => ((count += 1) === n ? { receipt: false } : null);
};
const ledgerRow = (fundingId, step) => createSendsRepo(db).findSend({ cycleId: `funding:${fundingId}`, leg: 'funding', step });

test('s1b-36: a recipient to-trading transfer held at first and landed later is booked once, by recovery', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '70' }, world: { recipient: fee.address, claimable: 10n * E18, onSend: holdSend(2) } });
  const fundingId = (nextId += 1);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId });
  assert.equal(doc.status, 'running', 'the to-trading transfer may still land');
  assert.equal(doc.toTradingRaw, String(7n * E18));
  assert.equal(await getPortfolio(db, 'live'), null, 'nothing booked while it may still land');

  s.world.land(s.world.sent[1].hash);
  const ctxs = { trading: s.ctxTrading, fee: s.ctxFee };
  const r = await recover({ db, ctxs, log: quietLog(), poolInfo: s.poolInfo, now: s.clock.now });
  assert.deepEqual(r, { settled: 1, unsettled: 0, abandoned: [fundingId] });
  assert.equal((await ledgerRow(fundingId, 'to-trading')).status, 'mined');
  const live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, 7, 'what reached the trading wallet is booked');
  assert.deepEqual(live.fundingBooked, [`${fundingId}:to-trading`]);

  await recover({ db, ctxs, log: quietLog(), poolInfo: s.poolInfo, now: s.clock.now });
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 7, 'a second recovery books nothing');
});

test('s1b-36: bookFunding books a key once', async () => {
  const s = setup({ env: SPLIT_ENV, world: splitWorld });
  const nowMs = s.clock.now();
  await bookFunding(db, s.poolInfo, 2n * E18, nowMs, '41:collect');
  await bookFunding(db, s.poolInfo, 2n * E18, nowMs, '41:collect');
  let p = await getPortfolio(db, 'live');
  assert.equal(p.fundingQuote, 2);
  assert.deepEqual(p.fundingBooked, ['41:collect']);
  await bookFunding(db, s.poolInfo, -E18, nowMs, '41:to-owner');
  p = await getPortfolio(db, 'live');
  assert.equal(p.fundingQuote, 1, 'another step of the same cycle is its own key');
  // The row remembers its last 50 keys: 49 more push out only the oldest.
  for (let i = 0; i < 49; i += 1) await bookFunding(db, s.poolInfo, 0n, nowMs, `${100 + i}:collect`);
  p = await getPortfolio(db, 'live');
  assert.equal(p.fundingBooked.length, 50);
  assert.equal(p.fundingBooked[0], '41:to-owner');
  assert.ok(!p.fundingBooked.includes('41:collect'));
});

// A read RPC whose first call or batch fails; every later one goes through.
function failsOnce(rpc) {
  let armed = true;
  return new Proxy(rpc, {
    get(target, key) {
      const v = target[key];
      if (typeof v !== 'function') return v;
      if (key !== 'call' && key !== 'batch') return v.bind(target);
      return async (...args) => {
        if (armed) {
          armed = false;
          throw new Error('rpc down');
        }
        return v.apply(target, args);
      };
    },
  });
}

test('s1b-35: recipient mode: a trading-wallet read that fails comes before the claim, so nothing is claimed and a later cycle claims it all', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '70' }, world: { recipient: fee.address, claimable: 10n * E18 } });
  s.ctxTrading.read = failsOnce(s.ctxTrading.read);
  const firstId = (nextId += 1);
  const first = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: firstId });
  assert.equal(first.status, 'failed');
  assert.match(first.error, /rpc down/);
  assert.equal(s.world.sent.length, 0, 'the cycle failed before any send');
  assert.equal(await ledgerRow(firstId, 'claim'), null);
  const second = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(second.status, 'done');
  assert.equal(second.claimedRaw, String(10n * E18));
  assert.equal(second.toTradingRaw, String(7n * E18));
});

test('s1b-37: a withdrawal booked past the day start or the peak leaves 0 there (unset), never a negative', async () => {
  const s = setup({ env: SPLIT_ENV, world: splitWorld });
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 0n, startTokenRaw: 0n, day: '2027-01-15' }), dayStartCapitalQuote: 100, peakCapitalQuote: 120 });
  await bookFunding(db, s.poolInfo, -150n * E18, s.clock.now(), '42:to-owner');
  const p = await getPortfolio(db, 'live');
  assert.equal(p.fundingQuote, -150);
  assert.equal(p.dayStartCapitalQuote, 0, 'not -50');
  assert.equal(p.peakCapitalQuote, 0, 'not -30');
});

test('s1b-37: a splitter cycle that collects 2 and sweeps 5 records toTradingRaw 2 (the collect), toOwnerRaw 5', async () => {
  const s = setup({ env: { ...SPLIT_ENV, AI_MAX_CAPITAL_QUOTE: '1' }, world: splitWorld });
  s.world.setHype(trading.address, 4n * E18); // 6 after the collect; cap 1: 5 over
  const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'done');
  assert.equal(doc.claimedRaw, String(2n * E18));
  assert.equal(doc.toTradingRaw, String(2n * E18));
  assert.equal(doc.toOwnerRaw, String(5n * E18));
  assert.equal(doc.collectRaw, String(2n * E18), 'what the collect was built to take, recorded before it was sent');
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, -3);
});

test('s1b-30: a claim mined and reverted fails the cycle, saying so, instead of leaving it running', async () => {
  const s = setup({ quote: 'erc20', env: RECIPIENT_ENV, world: { recipient: fee.address, claimable: 10n * E18 } });
  s.world.state.next = { revert: true };
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'failed');
  assert.match(doc.error, /mined and reverted/);
  assert.doesNotMatch(doc.error, /may still land/);
  assert.deepEqual(doc.steps, [{ name: 'claim', hash: s.world.sent[0].hash, status: 'reverted' }]);
});

test('s1b-29: a claim that may still land records its step as held, with its hash', async () => {
  const s = setup({ quote: 'erc20', env: RECIPIENT_ENV, world: { recipient: fee.address, claimable: 10n * E18 } });
  s.world.state.next = { hold: true };
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'running');
  assert.deepEqual(doc.steps.at(-1), { name: 'claim', hash: s.world.sent[0].hash, status: 'held' });
});

test('s1b-25: recipient mode with nothing claimable is empty: nothing booked, no transfer', async () => {
  const s = setup({ quote: 'erc20', env: RECIPIENT_ENV, world: { recipient: fee.address, claimable: 0n } });
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'empty');
  assert.deepEqual(sentNames(s.world), ['hook.claim'], 'a claim of nothing, and no transfer');
  assert.equal(await getPortfolio(db, 'live'), null);
});

test('s1b-25: splitter mode with nothing owed is empty: nothing booked, nothing sent', async () => {
  const s = setup({ env: SPLIT_ENV, world: { ...splitWorld, claimable: 0n } });
  const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'empty');
  assert.deepEqual(s.world.sent, []);
  assert.equal(await getPortfolio(db, 'live'), null);
});

// ---- Task 4 fix round 1 (M1): a cycle runFunding marks failed is never revisited by recovery ----

test('M1: a booking that fails right after to-trading mined is made before the cycle is marked failed', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '70' }, world: { recipient: fee.address, claimable: 10n * E18 } });
  const fundingId = (nextId += 1);
  const failing = dbFailing(db, 'portfolio', 'replaceOne', 1, 'portfolio write down');
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db: failing, poolInfo: s.poolInfo, config: s.config, fundingId });
  assert.equal(doc.status, 'failed');
  assert.match(doc.error, /portfolio write down/);
  const live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, 7, 'what reached the trading wallet is booked all the same');
  assert.deepEqual(live.fundingBooked, [`${fundingId}:to-trading`]);
});

test('M1: a collect mined with no Collected log fails the cycle, and what it collected is booked first', async () => {
  const s = setup({ env: SPLIT_ENV, world: splitWorld });
  const COLLECT = SPLITTER.getFunction('collect').selector;
  const inner = s.ctxTrading.sender;
  s.ctxTrading.sender = {
    send: async (a) => {
      const r = await inner.send(a);
      return String(a.tx.data).startsWith(COLLECT) ? { ...r, receipt: { ...r.receipt, logs: [] } } : r;
    },
    resend: (a) => inner.resend(a),
  };
  const fundingId = (nextId += 1);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, db, poolInfo: s.poolInfo, config: s.config, fundingId });
  assert.equal(doc.status, 'failed');
  assert.match(doc.error, /no Collected/);
  assert.equal((await ledgerRow(fundingId, 'collect')).status, 'mined');
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 2, 'collect(me, owed) took exactly collectRaw');
});

test('M1: when that booking fails too, the cycle stays running, and recovery books it', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '70' }, world: { recipient: fee.address, claimable: 10n * E18 } });
  const fundingId = (nextId += 1);
  const failing = dbFailing(db, 'portfolio', 'replaceOne', 2, 'portfolio write down');
  await assert.rejects(runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db: failing, poolInfo: s.poolInfo, config: s.config, fundingId }), /portfolio write down/);
  assert.equal((await db.collection('funding').findOne({ id: fundingId })).status, 'running', 'left for recovery');
  assert.equal(await getPortfolio(db, 'live'), null);
  const r = await recover({ db, ctxs: { trading: s.ctxTrading, fee: s.ctxFee }, log: quietLog(), poolInfo: s.poolInfo, now: s.clock.now });
  assert.deepEqual(r.abandoned, [fundingId]);
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 7);
});

// ---- final review I1 + L35: the record of a cycle that stops short says what each step moved ----

test('I1: recipient mode: a to-trading refused after the claim mined fails the cycle; claimed is set, the step reads failed, and toTrading and toOwner say nothing moved', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '70' }, world: { recipient: fee.address, claimable: 10n * E18 } });
  // The trading wallet is off this list: the fee wallet's transfer to it is refused before signing.
  const strict = buildAllowlist({ poolInfo: s.poolInfo, tradingAddress: W.stranger, feeAddress: fee.address, ownerAddress: W.owner });
  s.ctxFee.sender = guardAllowlist(s.ctxFee.sender, strict);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'failed');
  assert.equal(doc.claimedRaw, String(10n * E18));
  assert.deepEqual(doc.steps.map((x) => [x.name, x.status]), [['claim', 'mined'], ['to-trading', 'failed']]);
  assert.deepEqual([doc.toTradingRaw, doc.toOwnerRaw], ['0', '0'], 'claimed − toTrading − toOwner is what stayed in the fee wallet');
  assert.equal(s.world.balanceOf(W.quote, fee.address), 10n * E18);
  assert.equal(await getPortfolio(db, 'live'), null, 'nothing reached the trading wallet');
});

test('L35: recovery writes the steps of the cycle it abandons as they settled: a to-trading held and landed later reads mined, and toTrading is what it booked', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '70' }, world: { recipient: fee.address, claimable: 10n * E18, onSend: holdSend(2) } });
  const fundingId = (nextId += 1);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId });
  assert.deepEqual(doc.steps.map((x) => [x.name, x.status]), [['claim', 'mined'], ['to-trading', 'held']]);
  s.world.land(s.world.sent[1].hash);
  await recover({ db, ctxs: { trading: s.ctxTrading, fee: s.ctxFee }, log: quietLog(), poolInfo: s.poolInfo, now: s.clock.now });
  const f = await db.collection('funding').findOne({ id: fundingId });
  assert.equal(f.status, 'failed');
  assert.deepEqual(f.steps.map((x) => [x.name, x.hash, x.status]), [['claim', s.world.sent[0].hash, 'mined'], ['to-trading', s.world.sent[1].hash, 'mined']]);
  assert.deepEqual([f.claimedRaw, f.toTradingRaw, f.toOwnerRaw], [String(10n * E18), String(7n * E18), '0'], 'the 3 meant for the owner never left the fee wallet');
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 7);
});

// Review 2026-12-08 (KW-2): with OWNER_ADDRESS the fee wallet itself, the owner's share never moves:
// it is his once claimed. A cycle recovery abandons records it as a done cycle does, so claimed −
// toTrading − toOwner stays what was left in the fee wallet that should have moved.
test('KW-2: with OWNER_ADDRESS the fee wallet, a cycle abandoned after its to-trading landed records the owner\'s share as a done one does', async () => {
  const s = setup({ quote: 'erc20', env: { ...RECIPIENT_ENV, FUNDING_AI_PCT: '80', OWNER_ADDRESS: fee.address }, world: { recipient: fee.address, claimable: 10n * E18, onSend: holdSend(2) } });
  const fundingId = (nextId += 1);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId });
  assert.deepEqual(doc.steps.map((x) => [x.name, x.status]), [['claim', 'mined'], ['to-trading', 'held']]);
  s.world.land(s.world.sent[1].hash);
  await recover({ db, ctxs: { trading: s.ctxTrading, fee: s.ctxFee }, log: quietLog(), poolInfo: s.poolInfo, now: s.clock.now });
  const f = await db.collection('funding').findOne({ id: fundingId });
  assert.equal(f.status, 'failed');
  assert.deepEqual([f.claimedRaw, f.toTradingRaw, f.toOwnerRaw], [String(10n * E18), String(8n * E18), String(2n * E18)], 'nothing to move by hand: the bot\'s 8 landed, and the owner\'s 2 are his already');
  assert.equal(s.world.balanceOf(W.quote, fee.address), 2n * E18);
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 8);
});

test('KW-2: landedPatch: with OWNER_ADDRESS the fee wallet, the owner\'s share is his once the claim landed, whatever became of the to-trading', () => {
  const row = (step, status, hash) => ({ step, status, hash, at: new Date(0) });
  const own = { mode: 'recipient', ownerIsFee: true, claimedRaw: '10', toTradingRaw: '7', toOwnerRaw: '3', steps: [{ name: 'claim', hash: '0xc', status: 'mined' }, { name: 'to-trading', hash: '0xt', status: 'held' }] };
  // The to-trading never landed: the bot's 7 stayed in the fee wallet, to move by hand; the 3 are the owner's.
  assert.deepEqual(landedPatch(own, [row('claim', 'mined', '0xc'), row('to-trading', 'dropped', '0xt')]), {
    steps: [{ name: 'claim', hash: '0xc', status: 'mined' }, { name: 'to-trading', hash: '0xt', status: 'dropped' }], toTradingRaw: '0', toOwnerRaw: '3',
  });
  // A claim that never landed brought nobody a share.
  assert.equal(landedPatch({ ...own, steps: [{ name: 'claim', hash: '0xc', status: 'held' }] }, [row('claim', 'dropped', '0xc')]).toOwnerRaw, '0');
});

test('L35: landedPatch: each step as its ledger row settled it, steps the record missed added, and the amounts of the transfers that landed', () => {
  const row = (step, status, hash = `0x${step.length}`) => ({ step, status, hash, at: new Date(0) });
  const recipient = { mode: 'recipient', claimedRaw: '10', toTradingRaw: '7', toOwnerRaw: '3', steps: [{ name: 'claim', hash: '0xc', status: 'mined' }, { name: 'to-trading', hash: '0xt', status: 'held' }] };
  assert.deepEqual(landedPatch(recipient, [row('claim', 'mined', '0xc'), row('to-trading', 'dropped', '0xt')]), {
    steps: [{ name: 'claim', hash: '0xc', status: 'mined' }, { name: 'to-trading', hash: '0xt', status: 'dropped' }], toTradingRaw: '0', toOwnerRaw: '0',
  });
  // A crash after the to-owner send, before the record was written: the ledger has the step.
  assert.deepEqual(landedPatch(recipient, [row('claim', 'mined', '0xc'), row('to-trading', 'mined', '0xt'), row('to-owner', 'refused', null)]), {
    steps: [{ name: 'claim', hash: '0xc', status: 'mined' }, { name: 'to-trading', hash: '0xt', status: 'mined' }, { name: 'to-owner', hash: null, status: 'failed' }], toTradingRaw: '7', toOwnerRaw: '0',
  });
  // Splitter: a collect held and landed after its cycle stopped is its claim and its toTrading (collectRaw).
  const splitter = { mode: 'splitter', collectRaw: '2', claimedRaw: null, toTradingRaw: null, toOwnerRaw: null, steps: [{ name: 'distribute', hash: '0xd', status: 'mined' }, { name: 'collect', hash: '0xk', status: 'held' }] };
  assert.deepEqual(landedPatch(splitter, [row('distribute', 'mined', '0xd'), row('collect', 'mined', '0xk')]), {
    steps: [{ name: 'distribute', hash: '0xd', status: 'mined' }, { name: 'collect', hash: '0xk', status: 'mined' }], claimedRaw: '2', toTradingRaw: '2', toOwnerRaw: '0',
  });
});

// ---- The launch of 2026-12-08: the fee wallet is the owner's own, used by hand between cycles ----
const OWNER_IS_FEE_ENV = { ...RECIPIENT_ENV, FUNDING_AI_PCT: '80', OWNER_ADDRESS: fee.address };
const countReads = (world, who) => world.rpc.calls.filter((c) => c.method === 'eth_getTransactionCount' && c.params[1] === 'pending' && getAddress(c.params[0]) === who).length;

test('recipient mode: each cycle reads the fee wallet\'s nonce from the chain again, and never the trading wallet\'s', async () => {
  const s = setup({ env: OWNER_IS_FEE_ENV, world: { recipient: fee.address, claimable: 10n * E18 } });
  s.world.setHype(trading.address, 100n * E18);
  // The trading wallet's count, seeded by a send of its own (plain HYPE to OWNER_ADDRESS is allowed).
  const tradingSend = () => s.ctxTrading.sender.send({ wallet: trading, tx: { ...buildHypeTransfer({ to: fee.address, amount: 1n }), gasLimit: 21000n } });
  await tradingSend();
  await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  // The owner sends from the fee wallet by hand: nonce 2, after the claim (0) and the bot's share (1).
  const raw = await fee.signTransaction({ type: 2, chainId: 99901, nonce: 2, to: W.stranger, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  s.world.handlers.eth_sendRawTransaction([raw]);
  s.world.state.claimable = 10n * E18;
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee: s.ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
  assert.equal(doc.status, 'done');
  assert.deepEqual(s.world.sent.filter((x) => x.tx.to === W.hook).map((x) => x.tx.nonce), [0, 3]);
  assert.equal(s.world.attempts.length, s.world.sent.length, 'the second claim was signed at the chain\'s next nonce at once');
  assert.equal(countReads(s.world, fee.address), 2, 'once per cycle');
  await tradingSend();
  assert.equal(countReads(s.world, trading.address), 1, 'the trading wallet\'s count is kept through the cycles');
  assert.deepEqual(s.world.sent.filter((x) => x.from === trading.address).map((x) => x.tx.nonce), [0, 1]);
});

test('recipient mode: a to-trading the RPC took and then answered \'Transaction rejected: nonce too low\' is settled from its receipt: never signed again, the bot paid once', async () => {
  const s = setup({ env: OWNER_IS_FEE_ENV, world: { recipient: fee.address, claimable: 10n * E18 } });
  // The fee wallet's send RPC passes the to-trading on, then answers as if a retry of it was refused.
  let answered = false;
  const sendRpc = overlayRpc(s.world.rpc, {
    eth_sendRawTransaction: async (params, next) => {
      const out = await next();
      if (!answered && getAddress(Transaction.from(params[0]).to) === trading.address) {
        answered = true;
        throw new RpcError({ code: -32003, message: 'Transaction rejected: nonce too low' });
      }
      return out;
    },
  });
  const allowlist = buildAllowlist({ poolInfo: s.poolInfo, tradingAddress: trading.address, feeAddress: fee.address, ownerAddress: s.config.ownerAddress });
  const ctxFee = createSendContext({ config: s.config, wallet: fee, repo: createSendsRepo(db), dryRun: false, allowlist, read: s.world.rpc, sendRpc, now: s.clock.now, sleep: s.clock.sleep });
  const fundingId = (nextId += 1);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId });
  assert.equal(answered, true);
  assert.equal(doc.status, 'done');
  assert.deepEqual(doc.steps.map((x) => [x.name, x.status]), [['claim', 'mined'], ['to-trading', 'mined']]);
  assert.equal(s.world.attempts.filter((x) => x.tx.to === trading.address).length, 1, 'one set of bytes, never signed again');
  assert.equal(s.world.balanceOf(s.world.quoteAddr, trading.address), 8n * E18);
  assert.equal((await ledgerRow(fundingId, 'to-trading')).status, 'mined');
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 8, 'booked once');
});

// Final checks review 2026-12-08: the fee wallet's send RPC takes the to-trading's bytes (it passed
// them on, then failed over), then answers `answer(nonce)`. The bytes land only after the sender's
// 5 s receipt check: `took` holds their hash, for the test to land them.
function feeCtxTakingThenAnswering(s, answer) {
  const took = [];
  const sendRpc = overlayRpc(s.world.rpc, {
    eth_sendRawTransaction: async (params, next) => {
      const tx = Transaction.from(params[0]);
      if (took.length || getAddress(tx.to) !== trading.address) return next();
      s.world.state.next = { hold: true }; // taken; its receipt is still to come
      await next();
      took.push(tx.hash);
      throw answer(tx.nonce);
    },
  });
  const allowlist = buildAllowlist({ poolInfo: s.poolInfo, tradingAddress: trading.address, feeAddress: fee.address, ownerAddress: s.config.ownerAddress });
  const ctxFee = createSendContext({ config: s.config, wallet: fee, repo: createSendsRepo(db), dryRun: false, allowlist, read: s.world.rpc, sendRpc, now: s.clock.now, sleep: s.clock.sleep });
  return { ctxFee, took };
}

test('recipient mode: a to-trading the RPC took and then answered a next nonce in words not the sequencer\'s own (-32603, -32003), landing after the 5 s check, is never signed again: the bot is paid once', async () => {
  for (const code of [-32603, -32003]) {
    await db.collection('funding').deleteMany({});
    await db.collection('sends').deleteMany({});
    const s = setup({ env: OWNER_IS_FEE_ENV, world: { recipient: fee.address, claimable: 10n * E18 } });
    const { ctxFee, took } = feeCtxTakingThenAnswering(s, (nonce) => new RpcError({ code, message: `nonce too low: address ${fee.address}, tx: ${nonce} state: ${nonce + 1}` }));
    await runFunding({ ctxTrading: s.ctxTrading, ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId: (nextId += 1) });
    assert.equal(took.length, 1, String(code));
    s.world.land(took[0]);
    assert.equal(s.world.attempts.filter((x) => x.tx.to === trading.address).length, 1, `${code}: one set of bytes, never signed at the next nonce`);
    assert.equal(s.world.balanceOf(s.world.quoteAddr, trading.address), 8n * E18, `${code}: the bot is paid once`);
  }
});

test('recipient mode: a to-trading the RPC took and then answered a bare \'nonce too low\' under another code is held as maybe sent, never refused, and booked once from its receipt', async () => {
  const s = setup({ env: OWNER_IS_FEE_ENV, world: { recipient: fee.address, claimable: 10n * E18 } });
  const { ctxFee, took } = feeCtxTakingThenAnswering(s, () => new RpcError({ code: -32603, message: 'nonce too low' }));
  const fundingId = (nextId += 1);
  const doc = await runFunding({ ctxTrading: s.ctxTrading, ctxFee, db, poolInfo: s.poolInfo, config: s.config, fundingId });
  assert.equal(doc.status, 'running', 'it may still land');
  assert.deepEqual(doc.steps.map((x) => [x.name, x.status]), [['claim', 'mined'], ['to-trading', 'held']]);
  assert.equal((await ledgerRow(fundingId, 'to-trading')).status, 'signed', 'never recorded refused');
  s.world.land(took[0]);
  const r = await recover({ db, ctxs: { trading: s.ctxTrading, fee: ctxFee }, log: quietLog(), poolInfo: s.poolInfo, now: s.clock.now });
  assert.deepEqual(r.abandoned, [fundingId]);
  assert.equal((await ledgerRow(fundingId, 'to-trading')).status, 'mined');
  assert.equal(s.world.attempts.filter((x) => x.tx.to === trading.address).length, 1, 'one set of bytes');
  assert.equal(s.world.balanceOf(s.world.quoteAddr, trading.address), 8n * E18, 'the bot is paid once');
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 8, 'and it is booked once');
});

// Final checks review 2026-12-08: on a paper start the fee key is not loaded, and the recipient read
// has nothing to be compared with. The missing fee wallet is named before anything is read, so a
// failing read is never hidden behind the start's "the fee key is not loaded" warning.
test('checkFundingSetup in recipient mode with no fee wallet names it before any read', async () => {
  const s = setup({ env: RECIPIENT_ENV, world: { recipient: fee.address } });
  const rpc = overlayRpc(s.world.rpc, { eth_call: async () => { throw new RpcError({ code: 502, message: 'HTTP 502 from RPC' }); } });
  await assert.rejects(checkFundingSetup({ rpc, poolInfo: s.poolInfo, config: s.config, tradingAddress: trading.address, feeAddress: null }), /^Error: FUNDING_MODE=recipient needs the fee wallet \(FEE_KEYSTORE or FEE_PRIVATE_KEY\)$/);
  assert.equal(rpc.calls.length, 0, 'nothing was read');
});
