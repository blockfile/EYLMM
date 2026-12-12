'use strict';
const { Interface, getAddress } = require('ethers');
const { sameAddress } = require('../montra/address');
const { bookFunding } = require('./claim');
const { getPortfolio } = require('../db/portfolio');
const { acquireLock, releaseLock } = require('../db/lock');

// A deposit made by hand (test funding): quote the owner sent to the trading wallet in a transfer
// of his own. The live managed budget counts only what the funding cycle claimed, so quote that
// arrives any other way raises the wallet's balance and nothing else; and unbooked, it would read
// as a gain and hide the day's losses from the loss limits. A deposit is booked as funding is
// (bookFunding): into fundingQuote, the day's start and the peak, and into the managed budget.
//
// The amount is never typed: it is what the transfer's own receipt shows reached the trading wallet.
// Each transfer is booked once, by its hash (the `deposits` collection), and only while no agent
// holds the lease: the booking writes the portfolio row the agent's ticks write.

const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const TRANSFER_TOPIC = TRANSFER.getEvent('Transfer').topicHash;
const HASH = /^0x[0-9a-f]{64}$/;

// What a mined transfer moved into the trading wallet, in raw quote: the quote token's Transfer logs
// to it, or the transaction's own value for a HYPE quote. Throws when the transfer failed or moved
// nothing there.
function depositAmount({ receipt, tx, poolInfo, trading }) {
  if (!receipt || BigInt(receipt.status ?? 0) !== 1n) throw new Error('the transfer is not mined, or it reverted');
  let amount = 0n;
  if (poolInfo.quoteIsNative) {
    if (tx && tx.to && sameAddress(tx.to, trading)) amount = BigInt(tx.value ?? 0);
  } else {
    for (const l of receipt.logs || []) {
      if (l.removed || !l.topics || l.topics[0] !== TRANSFER_TOPIC || !sameAddress(l.address, poolInfo.quote)) continue;
      const { args } = TRANSFER.parseLog({ topics: l.topics, data: l.data });
      if (sameAddress(args.to, trading)) amount += BigInt(args.value);
    }
  }
  if (amount <= 0n) throw new Error(`the transfer moved no ${poolInfo.quoteSymbol} to the trading wallet ${getAddress(trading)}`);
  return amount;
}

// Books one deposit. → { amountRaw, booked }: booked is false when this hash was booked before.
// `owner` names this process on the agent's lease, which is held for the booking and given back.
async function bookDeposit({ rpc, db, poolInfo, trading, hash, owner, now = Date.now }) {
  const id = String(hash).toLowerCase();
  if (!HASH.test(id)) throw new Error('a deposit is named by its transaction hash');
  if (!(await acquireLock(db, owner, 60_000, { nowMs: now() }))) {
    throw new Error('an agent holds the lease: stop the agent before booking a deposit');
  }
  try {
    const ledgerWallet = (await getPortfolio(db, 'live'))?.managed?.wallet;
    if (ledgerWallet && !sameAddress(ledgerWallet, trading)) throw new Error('the managed ledger belongs to another trading wallet');
    const [receipt, tx] = await Promise.all([
      rpc.call('eth_getTransactionReceipt', [id]),
      rpc.call('eth_getTransactionByHash', [id]),
    ]);
    const amount = depositAmount({ receipt, tx, poolInfo, trading });
    const deposits = db.collection('deposits');
    const seen = await deposits.findOne({ _id: id });
    if (seen && seen.booked === true) return { amountRaw: amount, booked: false };
    const nowMs = now();
    if (!seen) await deposits.insertOne({ _id: id, amountRaw: amount.toString(), wallet: String(trading).toLowerCase(), at: new Date(nowMs), booked: false });
    // Once by its key, as a funding step is: a booking that stopped before the mark below is not
    // booked twice by the run that finishes it.
    await bookFunding(db, poolInfo, amount, nowMs, `deposit:${id}`);
    await deposits.updateOne({ _id: id }, { $set: { booked: true, bookedAt: new Date(now()) } });
    return { amountRaw: amount, booked: true };
  } finally {
    await releaseLock(db, owner);
  }
}

module.exports = { depositAmount, bookDeposit };
