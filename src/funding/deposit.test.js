'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Interface, zeroPadValue, toBeHex } = require('ethers');
const { depositAmount, bookDeposit } = require('./deposit');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { newManagedLedger } = require('../engine/managedLedger');
const { acquireLock, releaseLock } = require('../db/lock');
const { startMongo } = require('../../test/helpers/mongo');

const QUOTE = '0x00000000000000000000000000000000000000a1';
const OTHER = '0x00000000000000000000000000000000000000b2';
const TRADING = '0x00000000000000000000000000000000000000c3';
const SENDER = '0x00000000000000000000000000000000000000d4';
const HASH = `0x${'ab'.repeat(32)}`;
const pool = { quote: QUOTE, quoteSymbol: 'MONTRA', quoteDecimals: 18, quoteIsNative: false };
const E18 = 10n ** 18n;
const NOW = 1_800_000_000_000;
const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const pad = (a) => zeroPadValue(a, 32);
const transfer = (token, to, value) => ({ address: token, topics: [TRANSFER.getEvent('Transfer').topicHash, pad(SENDER), pad(to)], data: toBeHex(value, 32) });
const mined = (logs) => ({ status: '0x1', logs });

test('a deposit is what the receipt shows reached the trading wallet in the quote token', () => {
  const receipt = mined([transfer(QUOTE, TRADING, 5n * E18), transfer(OTHER, TRADING, 9n * E18), transfer(QUOTE, SENDER, 7n * E18), transfer(QUOTE, TRADING, 2n * E18)]);
  assert.equal(depositAmount({ receipt, poolInfo: pool, trading: TRADING }), 7n * E18);
  assert.throws(() => depositAmount({ receipt: { ...receipt, status: '0x0' }, poolInfo: pool, trading: TRADING }), /not mined, or it reverted/);
  assert.throws(() => depositAmount({ receipt: null, poolInfo: pool, trading: TRADING }), /not mined/);
  assert.throws(() => depositAmount({ receipt: mined([transfer(OTHER, TRADING, 9n)]), poolInfo: pool, trading: TRADING }), /moved no MONTRA to the trading wallet/);
  assert.throws(() => depositAmount({ receipt: mined([{ ...transfer(QUOTE, TRADING, 9n), removed: true }]), poolInfo: pool, trading: TRADING }), /moved no MONTRA/);
});

test('with a HYPE quote the deposit is the value of a transaction sent to the trading wallet', () => {
  const native = { quoteIsNative: true, quoteSymbol: 'HYPE', quoteDecimals: 18 };
  assert.equal(depositAmount({ receipt: mined([]), tx: { to: TRADING, value: '0xde0b6b3a7640000' }, poolInfo: native, trading: TRADING }), E18);
  assert.throws(() => depositAmount({ receipt: mined([]), tx: { to: SENDER, value: '0xde0b6b3a7640000' }, poolInfo: native, trading: TRADING }), /moved no HYPE/);
});

test('a deposit is booked once: into the managed budget, the funding total, the day start and the peak', async () => {
  const mongo = await startMongo();
  const { db } = mongo;
  try {
    const row = newPortfolio({ startQuoteRaw: 400n * E18, day: '2027-01-15' });
    await savePortfolio(db, 'live', {
      ...row, fundingQuote: 447, dayStartCapitalQuote: 450, peakCapitalQuote: 450,
      managed: { ...newManagedLedger(NOW - 1000, 378n * E18), wallet: TRADING },
    });
    const receipt = mined([transfer(QUOTE, TRADING, 5500n * E18)]);
    const calls = [];
    const rpc = { call: async (method, params) => { calls.push([method, params[0]]); return method === 'eth_getTransactionReceipt' ? receipt : { to: QUOTE, value: '0x0' }; } };
    const args = { rpc, db, poolInfo: pool, trading: TRADING, hash: HASH.toUpperCase().replace('0X', '0x'), owner: 'deposit-test', now: () => NOW };

    assert.deepEqual(await bookDeposit(args), { amountRaw: 5500n * E18, booked: true });
    const p = await getPortfolio(db, 'live');
    assert.equal(p.managed.availableQuoteRaw, String(5878n * E18));
    assert.equal(p.fundingQuote, 5947);
    assert.equal(p.dayStartCapitalQuote, 5950);
    assert.equal(p.peakCapitalQuote, 5950);
    assert.deepEqual(calls.map((c) => c[1]), [HASH, HASH]);
    const stored = await db.collection('deposits').findOne({ _id: HASH });
    assert.equal(stored.booked, true);
    assert.equal(stored.amountRaw, String(5500n * E18));

    // The same hash again books nothing.
    assert.deepEqual(await bookDeposit(args), { amountRaw: 5500n * E18, booked: false });
    assert.equal((await getPortfolio(db, 'live')).managed.availableQuoteRaw, String(5878n * E18));
    // A booking that stopped before its mark is finished by the next run, and not booked twice.
    await db.collection('deposits').updateOne({ _id: HASH }, { $set: { booked: false } });
    assert.deepEqual(await bookDeposit(args), { amountRaw: 5500n * E18, booked: true });
    assert.equal((await getPortfolio(db, 'live')).managed.availableQuoteRaw, String(5878n * E18));
    // The lease is given back each time.
    assert.equal(await db.collection('locks').countDocuments(), 0);
  } finally {
    await mongo.stop();
  }
});

test('nothing is booked while an agent holds the lease, for another wallet\'s ledger, or without a hash', async () => {
  const mongo = await startMongo();
  const { db } = mongo;
  try {
    await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 0n, day: '2027-01-15' }), managed: { ...newManagedLedger(NOW - 1000, 10n), wallet: SENDER } });
    const rpc = { call: async () => assert.fail('the chain is not read') };
    const args = { rpc, db, poolInfo: pool, trading: TRADING, hash: HASH, owner: 'deposit-test', now: () => NOW };
    await assert.rejects(bookDeposit({ ...args, hash: '0x1234' }), /named by its transaction hash/);
    await assert.rejects(bookDeposit(args), /belongs to another trading wallet/);
    assert.equal(await db.collection('locks').countDocuments(), 0);
    assert.equal(await acquireLock(db, 'the-agent', 60_000, { nowMs: NOW }), true);
    await assert.rejects(bookDeposit(args), /an agent holds the lease/);
    assert.equal((await db.collection('locks').findOne({ _id: 'agent' })).owner, 'the-agent');
    await releaseLock(db, 'the-agent');
    assert.equal((await getPortfolio(db, 'live')).managed.availableQuoteRaw, '10');
    assert.equal(await db.collection('deposits').countDocuments(), 0);
  } finally {
    await mongo.stop();
  }
});
