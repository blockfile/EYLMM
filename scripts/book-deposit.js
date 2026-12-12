'use strict';
// Test funding: books quote the owner sent to the trading wallet by hand as managed budget.
//
//   node scripts/book-deposit.js <transaction-hash>
//
// Stop the agent first (it is refused while an agent holds the lease). The amount is read from the
// transfer's receipt, each transfer is booked once, and nothing is signed or sent: the chain is
// only read. See src/funding/deposit.js.
require('dotenv').config();
const { formatUnits } = require('ethers');
const { loadConfig } = require('../src/config');
const { loadWallets } = require('../src/wallets');
const { connect } = require('../src/db');
const { createRpc } = require('../src/rpc/client');
const { guardSends } = require('../src/send/dryrun');
const { resolvePool } = require('../src/market/pool');
const { getPortfolio } = require('../src/db/portfolio');
const { bookDeposit } = require('../src/funding/deposit');
const { exitOnFailure } = require('../src/log');

async function main() {
  const [, , hash] = process.argv;
  if (!hash) throw new Error('Usage: node scripts/book-deposit.js <transaction-hash>');
  const config = loadConfig(process.env);
  const wallets = loadWallets(config);
  if (!wallets.trading) throw new Error('no trading wallet is configured: there is no live budget to fund');
  const trading = wallets.trading.address;
  const rpc = guardSends(createRpc({ url: config.readRpcUrl, allowSend: false }), { dryRun: true });
  const { client, db } = await connect(config.mongoUri, config.mongoDb);
  try {
    const poolInfo = await resolvePool(rpc, { registry: config.registry, token: config.token });
    const show = (raw) => `${formatUnits(BigInt(raw), poolInfo.quoteDecimals)} ${poolInfo.quoteSymbol}`;
    const before = (await getPortfolio(db, 'live'))?.managed?.availableQuoteRaw ?? null;
    if (before === null) throw new Error('the live managed ledger is not open yet: start the agent live with MANAGED_TRADING_MODE=trade first');
    const r = await bookDeposit({ rpc, db, poolInfo, trading, hash, owner: `book-deposit:${process.pid}` });
    const after = (await getPortfolio(db, 'live')).managed.availableQuoteRaw;
    process.stdout.write(`${r.booked ? 'booked' : 'already booked, nothing changed:'} ${show(r.amountRaw)} to ${trading}\nmanaged budget ${show(before)} -> ${show(after)}\n`);
  } finally {
    await client.close().catch(() => {});
  }
}

if (require.main === module) main().then(() => process.exit(0), exitOnFailure('deposit booking'));

module.exports = { main };
