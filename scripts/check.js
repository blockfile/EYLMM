'use strict';
// npm run check (spec 11): a read-only smoke test against the real RPC. It resolves the token's
// pool, reads it, quotes a buy and a sell of MIN_TRADE_QUOTE, reads what the creator could claim,
// and prints it all. Every call goes through guardSends with dryRun: nothing can be signed or sent.
const { toQuantity } = require('ethers');
const { LENS } = require('../src/montra/abi');
const { callView } = require('../src/montra/call');
const { createRpc } = require('../src/rpc/client');
const { guardSends } = require('../src/send/dryrun');
const { resolvePool, readPool, quoteExactInAt } = require('../src/market/pool');
const { toNum, toRaw } = require('../src/market/price');
const { loadConfig, redactUrl } = require('../src/config');
const { redactText } = require('../src/log');

// Required settings the check does not use: it can run before the database and paper settings exist.
const PLACEHOLDERS = { MONGODB_URI: 'mongodb://unused.invalid', PAPER_START_QUOTE: '1', MIN_TRADE_QUOTE: '1' };

async function runCheck({ config, rpc, print = (line) => process.stdout.write(`${line}\n`) }) {
  const read = guardSends(rpc, { dryRun: true });
  const pool = await resolvePool(read, { registry: config.registry, token: config.token });
  const p = await readPool(read, pool, {});
  const tag = p.blockNumber;
  const buyIn = toRaw(config.engine.minTradeQuote, pool.quoteDecimals);
  const sellIn = toRaw(Number(config.engine.minTradeQuote) / p.mid, pool.tokenDecimals);
  const [buyOut, sellOut, [claimable]] = await Promise.all([
    quoteExactInAt(read, pool, { side: 'buy', amountInRaw: buyIn, blockTag: tag }),
    quoteExactInAt(read, pool, { side: 'sell', amountInRaw: sellIn, blockTag: tag }),
    callView(read, { to: pool.addresses.lens, iface: LENS, fn: 'creatorClaimable', args: [pool.hook, pool.poolId], blockTag: toQuantity(tag) }),
  ]);
  const q = (raw) => toNum(raw, pool.quoteDecimals);
  const t = (raw) => toNum(raw, pool.tokenDecimals);
  const report = {
    token: pool.token, tokenSymbol: pool.tokenSymbol, quote: pool.quote, quoteSymbol: pool.quoteSymbol, poolId: pool.poolId, hook: pool.hook,
    blockNumber: p.blockNumber, blockTime: p.blockTime, mid: p.mid, totalFeePips: p.totalFee, buyFeePips: p.buyFee,
    antiSnipe: p.buyFee > p.totalFee || p.earlyBuyFeeUntil > p.blockTime,
    buy: { in: q(buyIn), out: t(buyOut) },
    sell: { in: t(sellIn), out: q(sellOut) },
    claimable: q(claimable),
  };
  // The RPC as scheme and host only: READ_RPC_URL may carry an API key in its path or query.
  print(`ELYMM check (read-only) via ${redactUrl(rpc.url)}`);
  print(`pool      ${report.tokenSymbol}/${report.quoteSymbol}  ${report.poolId}  hook ${report.hook}`);
  print(`block     ${report.blockNumber} at ${new Date(report.blockTime * 1000).toISOString()}`);
  print(`mid       ${report.mid} ${report.quoteSymbol} per ${report.tokenSymbol}`);
  print(`fee       ${report.totalFeePips / 1e4}% (buy ${report.buyFeePips / 1e4}%)${report.antiSnipe ? '  ANTI-SNIPE WINDOW' : ''}`);
  print(`buy       ${report.buy.in} ${report.quoteSymbol} -> ${report.buy.out} ${report.tokenSymbol}`);
  print(`sell      ${report.sell.in} ${report.tokenSymbol} -> ${report.sell.out} ${report.quoteSymbol}`);
  print(`claimable ${report.claimable} ${report.quoteSymbol} (creator fees)`);
  return report;
}

// An RPC error can carry the request URL (and its API key): the failure line is redacted like a log line.
const failureLine = (err) => `check failed: ${redactText(err && err.message)}`;

// What main's catch does: the redacted failure line to stderr, then a non-zero exit.
function handleFailure(err, { stderr = process.stderr, exit = process.exit } = {}) {
  stderr.write(`${failureLine(err)}\n`);
  exit(1);
}

async function main() {
  require('dotenv').config();
  const env = { ...process.env };
  for (const [k, v] of Object.entries(PLACEHOLDERS)) if (!env[k] || !String(env[k]).trim()) env[k] = v;
  const config = loadConfig(env);
  await runCheck({ config, rpc: createRpc({ url: config.readRpcUrl, allowSend: false }) });
}

if (require.main === module) {
  main().catch((err) => handleFailure(err));
}

module.exports = { runCheck, failureLine, handleFailure, PLACEHOLDERS };
