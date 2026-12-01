'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { ERC20, HOLDERS, HOOK, SPLITTER, TOKEN } = require('../montra/abi');
const { RpcError } = require('../rpc/client');
const { createSendContext } = require('../send/context');
const { buildAllowlist, guardAllowlist } = require('../send/allowlist');
const { createSendsRepo } = require('../db/sends');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { eventsAfter } = require('../db/events');
const { runFunding, fundingDue, checkFundingSetup, RECIPIENT_RISK } = require('./claim');
const { BarredError } = require('../exec/live');
const { startMongo } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { W, TRADING_KEY, FEE_KEY, liveWorld, liveConfig } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const fee = new Wallet(FEE_KEY);
const E18 = 10n ** 18n;
let mongo;
let db;
let nextId = 0;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await db.collection('portfolio').deleteMany({}); });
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
    const c = createSendContext({ config, wallet, repo: createSendsRepo(db), dryRun: false, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
    c.sender = guardAllowlist(c.sender, allowlist);
    return c;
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
  assert.equal(doc.toTradingRaw, String(E18 / 2n));
  assert.equal(s.world.balanceOf(s.world.quoteAddr, W.owner), 3n * E18 / 2n);
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 0.5);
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
  assert.deepEqual(await checkFundingSetup(args), { warnings: [RECIPIENT_RISK], tradingShareBps: 10000 });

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
  assert.deepEqual(doc.steps.map((x) => x.name), ['claim', 'to-trading']);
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
