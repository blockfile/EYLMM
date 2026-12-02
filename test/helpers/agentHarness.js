'use strict';
// The setup the tick*.test.js files share: one agent on the fake chain (agentFor), the paper dip that
// makes it buy (dipAndTick), and the helpers around them. Each file calls setupDb() once at its top;
// every helper here reads the database that call connected.
const test = require('node:test');
const { Wallet, keccak256 } = require('ethers');
const { HOLDERS, SPLITTER } = require('../../src/montra/abi');
const { buildAllowlist, deferredAllowlist } = require('../../src/send/allowlist');
const { createSendContext } = require('../../src/send/context');
const { createSendsRepo } = require('../../src/db/sends');
const { acquireLock } = require('../../src/db/lock');
const { getState, patchState } = require('../../src/db/state');
const { savePortfolio } = require('../../src/db/portfolio');
const { newPortfolio } = require('../../src/exec/portfolio');
const { createAgent } = require('../../src/agent/tick');
const { startMongo, clearDatabase } = require('./mongo');
const { fakeClock } = require('./clock');
const { W, TRADING_KEY, FEE_KEY, liveWorld, liveConfig, quietLog } = require('./liveWorld');

let mongo;
let db;
// startMongo builds every index once; each test starts from empty collections (clearDatabase,
// which drops no tables: see test/helpers/mongo.js). `onDb(db)` hands the file its connection.
function setupDb(onDb) {
  test.before(async () => { mongo = await startMongo(); db = mongo.db; onDb(db); });
  test.beforeEach(async () => { await clearDatabase(db); });
  test.after(async () => { await mongo.stop(); });
}

// Waits until the n-th Claude read (in `db`, the file's own connection) has been fully recorded. The read lands in two steps, the intel row and then its
// event (src/intel/claude.js record), and the event is the last write: a test that waits for the row alone ends with
// that write still to come, and it then lands after the next test's clearDatabase (a duplicate event seq).
const waitForIntel = async (db, n = 1) => {
  for (let i = 0; i < 2000; i += 1) {
    if (await db.collection('events').countDocuments({ type: 'intel' }) >= n) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`Claude's read ${n} was not recorded`);
};

// The three minutes before the test's start, as snapshots of the pool as it stands (`seeded: true`),
// so the agent starts with history, as a running deployment does: the rules read a fresh start as
// unknown until its 15 min window holds 2 one-minute returns (final re-review N3), and a test's
// ticks 5 s apart never get there. Counts of the agent's own snapshots leave these out (ownSnapshots).
async function warmHistory(db, world, clock) {
  const s = world.state;
  const head = world.head();
  const docs = [3, 2, 1].map((k) => ({
    at: new Date(clock.now() - k * 60_000), blockNumber: head - 60 * k, blockTime: world.timeOf(head) - 60 * k, mid: s.mid,
    tick: world.tick(), activeLiquidity: String(s.activeLiquidity), seeded: true,
  }));
  await db.collection('snapshots').insertMany(docs);
}
const NOT_SEEDED = { seeded: { $ne: true } };
const ownSnapshots = (db) => db.collection('snapshots').find(NOT_SEEDED);

const trading = new Wallet(TRADING_KEY);
const fee = new Wallet(FEE_KEY);
const E18 = 10n ** 18n;
const OWNER = 'test-agent';
const traderA = '0xa11ce00000000000000000000000000000000a11';
const traderB = '0xb0b0000000000000000000000000000000000b0b';

// One agent on the fake chain, its contexts built as agent.js builds them: dry unless the
// environment allows a live action, each sender guarded at construction by one shared deferred
// allowlist that the agent's init() sets. Each guarded sender is wrapped in a spy, so `sends`
// (trading) and `feeSends` hold every send handed to the sender, and `resends` every re-send of
// held bytes from either (a refused one too: it never reaches signing).
// `agentDb` is the database the agent itself is given (the test's own reads and writes use `db`).
// `history: false` starts it cold, with no snapshot before the test's (warmHistory).
async function agentFor({ env = {}, world: worldOpts = {}, switches = null, anthropicClient = null, readRpc = null, sleep = null, withFee = false, agentDb = null, history = true } = {}) {
  const clock = fakeClock(Date.parse('2026-12-01T12:00:00Z'));
  const world = liveWorld({ now: clock.now, ...worldOpts });
  const config = liveConfig(env);
  const log = quietLog();
  const dryRun = !(config.live.swapsAllowed || (config.live.fundingAllowed && config.funding.mode !== 'off'));
  const allowlist = deferredAllowlist();
  const resends = [];
  const spied = (wallet, into) => {
    const c = createSendContext({ config, wallet, repo: createSendsRepo(db), dryRun, allowlist, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
    const inner = c.sender;
    c.sender = { send: (a) => { into.push(a); return inner.send(a); }, resend: (a) => { resends.push(a); return inner.resend(a); } };
    return c;
  };
  const sends = [];
  const feeSends = [];
  const ctx = spied(trading, sends);
  const feeCtx = withFee ? spied(fee, feeSends) : null;
  const agent = createAgent({
    config, db: agentDb || db, readRpc: readRpc ? readRpc(world.rpc) : world.rpc, sendCtxs: { trading: ctx, fee: feeCtx }, wallets: { trading, fee: withFee ? fee : null },
    anthropicClient, now: clock.now, sleep: sleep || clock.sleep, log, owner: OWNER,
  });
  await getState(db, config);
  if (switches) await patchState(db, { switches });
  if (history) await warmHistory(db, world, clock);
  return { clock, world, config, log, ctx, feeCtx, sends, feeSends, resends, agent };
}

// Three quiet ticks with two other traders' swaps (pool volume for the volume-share check), then
// the price dips 1.5% under the reference: inside the engine's band at calm, a buy.
async function dipAndTick(a, { lock = true } = {}) {
  if (lock) await acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.setMid(0.000985);
}

const sendCalls = (world) => world.rpc.calls.filter((c) => c.method === 'eth_sendRawTransaction');
// A live context of an earlier run (its sends are the test's setup), on the same allowlist the agent builds.
const earlierContext = (a) => createSendContext({
  config: a.config, wallet: trading, repo: createSendsRepo(db), dryRun: false, read: a.world.rpc, sendRpc: a.world.rpc, now: a.clock.now, sleep: a.clock.sleep,
  allowlist: buildAllowlist({ poolInfo: a.world.poolInfo(), tradingAddress: trading.address, ownerAddress: W.owner }),
});
const lock = (a) => acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
const waitFor = async (check) => { for (let i = 0; i < 200 && !(await check()); i += 1) await new Promise((r) => setImmediate(r)); };
const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
// Funding from the splitter: the trading wallet holds 2000 of its 10000, so 10 claimable brings 2.
const FUND_ENV = { LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'splitter', SPLITTER: W.splitter, AI_MAX_CAPITAL_QUOTE: '1000000' };
const FUND_WORLD = { recipient: W.splitter, claimable: 10n * E18, split: { recipients: [HOLDERS, trading.address], shares: [8000, 2000] } };
// A paper portfolio of 1000 quote and no token, against a day start and a peak of our choosing.
const seedPaper = (over) => savePortfolio(db, 'paper', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01', avgCost: 0.001 }), ...over });

// Bytes signed and recorded 'sent' that never reached the node: their nonce is unused, so a resend
// would broadcast them for the first time.
async function unbroadcast(cycleId) {
  const raw = await trading.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await createSendsRepo(db).recordSend({ cycleId, leg: 'swap', step: 'swap', status: 'sent', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: trading.address });
  return keccak256(raw);
}

const swapRow = (cycleId) => createSendsRepo(db).findSend({ cycleId, leg: 'swap', step: 'swap' });

// start() runs recovery and then exactly one tick: the loop's sleep stops the agent.
async function startOnce(opts) {
  let agent = null;
  const a = await agentFor({ ...opts, sleep: async () => { agent.stop(); } });
  agent = a.agent;
  return a;
}

const statusCount = async (reason) => (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === reason).length;

module.exports = { warmHistory, ownSnapshots, NOT_SEEDED, trading, fee, E18, OWNER, traderA, traderB, agentFor, dipAndTick, sendCalls, earlierContext, lock, waitFor, ADDRESS, FUND_ENV, FUND_WORLD, seedPaper, unbroadcast, swapRow, startOnce, statusCount, setupDb, waitForIntel };
