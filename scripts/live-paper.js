'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { getAddress, formatUnits, parseEther, toQuantity, ZeroAddress } = require('ethers');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { loadConfig, DEFAULT_REGISTRY } = require('../src/config');
const { createRpc } = require('../src/rpc/client');
const { createAgent } = require('../src/agent/tick');
const { connect, ensureIndexes } = require('../src/db');
const { createLog, exitOnFailure } = require('../src/log');
const { readPool, resolvePool } = require('../src/market/pool');
const { ingestSwaps } = require('../src/market/ingest');
const { gasRouteFor } = require('../src/funding/gas');
const { quoteRoute } = require('../src/montra/universal');
const { QUIET_SWAP_DEFAULT_QUOTE } = require('../src/engine/managedQuiet');

const RPC = 'https://montralaunch.com/api/rpc';
const BUDGET = parseEther('2');
const MIN_ORDER = parseEther('0.01');
const MAX_ORDER = parseEther(String(QUIET_SWAP_DEFAULT_QUOTE));
const READ_ONLY = new Set([
  'eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash',
  'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getLogs', 'eth_getCode', 'eth_getBalance', 'eth_call',
]);

function paperRpc() {
  return createRpc({
    url: RPC, allowSend: false,
    fetchImpl: (url, init) => {
      const body = JSON.parse(init.body);
      const requests = Array.isArray(body) ? body : [body];
      if (requests.some((request) => !READ_ONLY.has(request.method))) throw new Error('paper transport accepts read methods only');
      return fetch(url, init);
    },
  });
}

async function quoteReader(rpc, pool) {
  if (pool.quoteIsNative) return async ({ hypeRaw }) => hypeRaw;
  const toHype = await gasRouteFor({ rpc, poolInfo: pool, config: { gas: { route: null } } });
  if (!toHype?.length || toHype.at(-1).intermediateCurrency !== ZeroAddress) {
    throw new Error(`No supported read-only route between HYPE and ${pool.quoteSymbol}`);
  }
  const fromHype = toHype.map((leg, i) => ({
    ...leg, intermediateCurrency: i === 0 ? pool.quote : toHype[i - 1].intermediateCurrency,
  })).reverse();
  return ({ blockNumber, hypeRaw }) => quoteRoute(rpc, pool.addresses.quoter, {
    currencyIn: ZeroAddress, path: fromHype, amountIn: hypeRaw, blockTag: toQuantity(blockNumber),
  });
}

async function seedMarketAnchor({ rpc, db, pool, read }) {
  // Use the public index to locate a candidate. The RPC verifies its block, swap and price.
  const url = `https://montralaunch.com/api/tokens/${pool.token.toLowerCase()}/trades?limit=1`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Cannot locate a paper market anchor (HTTP ${response.status})`);
  const hint = (await response.json()).trades?.[0];
  if (!hint) return null;
  if (!Number.isSafeInteger(hint.block) || hint.block < 0 || hint.block > read.blockNumber ||
      !Number.isSafeInteger(hint.logIndex) || !/^0x[0-9a-f]{64}$/i.test(hint.txHash ?? '')) {
    throw new Error('Invalid paper market anchor');
  }
  const history = await ingestSwaps({ rpc, db, poolInfo: pool, fromBlock: hint.block, toBlock: hint.block });
  const last = history.swaps.at(-1);
  if (history.cursor !== hint.block || last?.txHash !== hint.txHash.toLowerCase() || last.logIndex !== hint.logIndex ||
      last.sqrtPriceX96 !== read.sqrtPriceX96.toString()) throw new Error('Paper market anchor did not match the pinned pool price');
  return { block: last.blockNumber, at: date(last.blockTime), transaction: last.txHash };
}

const show = (raw, decimals) => raw == null ? null : formatUnits(BigInt(raw), decimals);
const date = sec => sec == null ? null : new Date(sec * 1000).toISOString();
const csv = (columns, rows) => [columns, ...rows].map((row) => row.map((x) => {
  const value = String(x ?? '');
  return /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
}).join(',')).join('\n') + '\n';

async function replace(dir, name, contents) {
  const file = path.join(dir, name);
  const temp = file + '.tmp';
  await fs.writeFile(temp, contents, 'utf8');
  await fs.rename(temp, file);
}

async function publish({ db, dir, pool, session, phase }) {
  const [state, wallet, snapshot, trades, decisions, swaps, sends] = await Promise.all([
    db.collection('state').findOne({ _id: 'agent' }),
    db.collection('portfolio').findOne({ _id: 'paper' }),
    db.collection('snapshots').findOne({}, { sort: { blockNumber: -1 } }),
    db.collection('trades').find({ mode: 'paper' }).sort({ id: 1 }).toArray(),
    db.collection('decisions').find({ mode: 'paper' }).sort({ id: 1 }).toArray(),
    db.collection('swaps').find({ blockTime: { $gte: Math.floor(session.startedMs / 1000) } })
      .sort({ blockNumber: 1, logIndex: 1 }).toArray(),
    db.collection('sends').countDocuments(),
  ]);
  if (sends) throw new Error('A separate paper test must have an empty send ledger');
  const byId = new Map(decisions.map((d) => [d.id, d]));
  const fills = trades.filter((x) => x.status === 'filled');
  const turnover = fills.reduce((total, fill) => total + BigInt(fill.quoteRaw), 0n);
  const latest = decisions.at(-1);
  const managed = state?.managedTrading?.summary;
  const market = state?.moduleB;
  const qd = pool.quoteDecimals;
  const portfolioValue = snapshot?.valuation?.capitalQuote ?? null;
  const status = {
    ...session, phase, updatedAt: new Date().toISOString(),
    market: { block: snapshot?.blockNumber ?? null, at: date(snapshot?.blockTime), price: snapshot?.mid ?? null,
      coveredFrom: date(state?.managedCoverage?.fromSec), mode: market?.mode ?? null, causes: market?.causes ?? [], observedSwaps: swaps.length },
    paper: { filledBuys: fills.filter((x) => x.side === 'buy').length, filledSells: fills.filter((x) => x.side === 'sell').length,
      turnover: show(turnover, qd), walletQuote: show(wallet?.quoteRaw, qd), tokens: show(wallet?.tokenRaw, pool.tokenDecimals),
      eligibleFeeCredit: show(wallet?.managed?.availableQuoteRaw, qd), realizedPnl: wallet?.realizedQuote ?? null,
      portfolioValue, pnl: portfolioValue === null ? null : portfolioValue - Number(session.virtualStartingQuote),
      simulatedGasHype: show(wallet?.gasWei, 18), lastOutcome: latest?.outcome ?? null,
      lastReason: latest?.proposal?.reason ?? managed?.candidateReason ?? latest?.error ?? null,
      quietCandidate: managed?.candidate ?? null, chainSends: sends },
    latestPaperCapInQuote: show(decisions.findLast((d) => d.paperQuoteCapRaw)?.paperQuoteCapRaw, qd),
  };
  await replace(dir, 'paper-trades.csv', csv(
    ['fill_id','time_utc','kind','side','status','amount_in_quote','token_units','fee_in_quote','quote_cap','quote_asset','block'],
    trades.map((x) => {
      const decision = byId.get(x.decisionId);
      return [x.id, date(x.blockTime), decision?.proposal?.managed?.kind, x.side, x.status, show(x.quoteRaw, qd),
        show(x.tokenRaw, pool.tokenDecimals), show(x.feeRaw, qd), show(decision?.paperQuoteCapRaw, qd), pool.quoteSymbol, x.blockNumber];
    }),
  ));
  await replace(dir, 'live-market-swaps.csv', csv(
    ['time_utc','side','amount_in_quote','quote_asset','block','transaction'],
    swaps.map((x) => [date(x.blockTime), x.side, x.quote, pool.quoteSymbol, x.blockNumber, x.txHash]),
  ));
  await replace(dir, 'paper-decisions.csv', csv(
    ['time_utc','outcome','reason','block','market','safety_checks'],
    decisions.map((x) => [x.at?.toISOString(), x.outcome, x.proposal?.reason ?? x.error, x.blockNumber,
      x.effective?.state, x.checks?.filter((c) => !c.ok).map((c) => c.code).join(' ')]),
  ));
  const shown = (value) => value == null ? '—' : typeof value === 'number' ? value.toFixed(6) : value;
  const report = [
    `# ${session.symbol}/${session.quoteAsset} live paper test`, '',
    `Status **${phase}**. Updated ${status.updatedAt}. Scheduled finish ${session.scheduledEnd}.`, '',
    '| Measure | Result |',
    '| --- | --- |',
    `| Virtual starting budget | 2 HYPE ≈ ${session.virtualStartingQuote} ${session.quoteAsset} |`,
    `| Latest pool block | ${shown(status.market.block)} |`,
    `| Outside swaps observed | ${status.market.observedSwaps} |`,
    `| Paper buys / sells | ${status.paper.filledBuys} / ${status.paper.filledSells} |`,
    `| Simulated turnover | ${status.paper.turnover} ${session.quoteAsset} |`,
    `| Virtual quote balance | ${shown(status.paper.walletQuote)} ${session.quoteAsset} |`,
    `| Eligible virtual fee credit | ${shown(status.paper.eligibleFeeCredit)} ${session.quoteAsset} |`,
    `| Marked P&L | ${shown(status.paper.pnl)} ${session.quoteAsset} |`,
    `| Latest decision | ${shown(status.paper.lastReason)} |`,
    `| On-chain sends | ${status.paper.chainSends} |`, '',
    'The 0.05 HYPE cap uses a read-only route quote pinned to each decision block. P&L uses the pool quote asset and the estimated liquidation value of open paper inventory.', '',
  ].join('\n');
  await replace(dir, 'report.md', report);
  await replace(dir, 'status.json', JSON.stringify(status, null, 2) + '\n');
}

async function main() {
  const [, , address, output, minutes = '120'] = process.argv;
  if (!address || !output || !Number.isSafeInteger(Number(minutes)) || Number(minutes) <= 0) {
    throw new Error('Usage: node scripts/live-paper.js <token-address> <new-output-directory> [minutes]');
  }
  const token = getAddress(address);
  const dir = path.resolve(output);
  await fs.mkdir(dir);
  const log = createLog({ name: 'live-paper' });
  const readRpc = paperRpc();
  if (BigInt(await readRpc.call('eth_chainId')) !== 99901n) throw new Error('Expected Elysium chain 99901');
  const pool = await resolvePool(readRpc, { registry: DEFAULT_REGISTRY, token });
  const initial = await readPool(readRpc, pool);
  const paperHypeQuote = await quoteReader(readRpc, pool);
  const amounts = await Promise.all([BUDGET, MIN_ORDER, MAX_ORDER].map((hypeRaw) => paperHypeQuote({
    blockNumber: initial.blockNumber, hypeRaw,
  })));
  const [budget, minOrder, maxOrder] = amounts;
  if (!(budget > maxOrder && maxOrder > minOrder && minOrder > 0n)) throw new Error('Paper conversion quote unavailable');
  const newQuote = (amount) => show(amount, pool.quoteDecimals);
  const mongod = await MongoMemoryServer.create({ binary: { version: '7.0.24' }, instance: { ip: '127.0.0.1' } });
  let client;
  let stops;
  let interval;
  let pending;
  try {
    const config = loadConfig({
      TOKEN: token, MONGODB_URI: mongod.getUri(), MONGODB_DB: 'elymm_live_paper',
      MONTRA_RPC_URL: RPC, STRATEGY_MODE: 'candle', TICK_MS: '10000',
      LIVE_SWAPS_ALLOWED: 'false', LIVE_FUNDING_ALLOWED: 'false', FUNDING_MODE: 'off', BURN_PCT: '0',
      MANAGED_TRADING_MODE: 'trade', MANAGED_PAPER_FEE_QUOTE: newQuote(budget), PAPER_START_QUOTE: newQuote(budget),
      MANAGED_PORTFOLIO_LOSS_STOPS: 'false', MANAGED_QUIET_SWAP_QUOTE: String(QUIET_SWAP_DEFAULT_QUOTE),
      OPPOSITE_SIDE_GAP_SEC: '300', MIN_TRADE_QUOTE: newQuote(minOrder), MAX_TRADE_QUOTE: newQuote(maxOrder),
      SIZE_TO_DEPTH: 'true',
    });
    const conn = await connect(config.mongoUri, config.mongoDb);
    client = conn.client;
    const { db } = conn;
    await ensureIndexes(db);
    await seedMarketAnchor({ rpc: readRpc, db, pool, read: initial });
    const startedMs = Date.now();
    const durationMs = Number(minutes) * 60_000;
    const session = {
      mode: 'live-data paper', token, symbol: pool.tokenSymbol, quoteAsset: pool.quoteSymbol, pool: pool.poolId,
      pid: process.pid, startedMs, startedAt: new Date(startedMs).toISOString(),
      scheduledEnd: new Date(startedMs + durationMs).toISOString(), initialBlock: initial.blockNumber,
      virtualBudgetHype: 2, virtualStartingQuote: newQuote(budget), perOrderCapHype: QUIET_SWAP_DEFAULT_QUOTE, minimumQuote: newQuote(minOrder),
    };
    const agent = createAgent({ config, db, readRpc, paperHypeQuote, log });
    const stop = () => { void agent.stop(); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    stops = setTimeout(stop, durationMs);
    const write = (phase) => publish({ db, dir, pool, session, phase });
    await write('starting');
    interval = setInterval(() => {
      if (pending) return;
      pending = write('running').catch((err) => log.warn(`paper export: ${err.message}`)).finally(() => { pending = null; });
    }, 10_000);
    log.info(`starting ${pool.tokenSymbol}/${pool.quoteSymbol} live-data paper run for ${minutes} minutes`);
    let failure;
    try { await agent.start(); } catch (err) { failure = err; }
    clearInterval(interval);
    await pending;
    await write(failure ? 'failed' : 'finished');
    if (failure) throw failure;
    log.info('paper run finished');
  } finally {
    clearInterval(interval);
    clearTimeout(stops);
    if (client) await client.close();
    await mongod.stop();
  }
}

if (require.main === module) main().catch(exitOnFailure('live paper'));

module.exports = { paperRpc, seedMarketAnchor };
