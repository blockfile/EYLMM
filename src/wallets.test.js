'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Wallet, encryptKeystoreJsonSync } = require('ethers');
const { loadConfig } = require('./config');
const { loadWallets } = require('./wallets');

const BASE = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5' };
const OWNER = '0x00000000000000000000000000000000000000AA';
const KEY_A = '0x' + '11'.repeat(32);
const KEY_B = '0x' + '22'.repeat(32);
const cfg = (over) => loadConfig({ ...BASE, ...over });
const RECIPIENT_LIVE = { LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'recipient', AI_MAX_CAPITAL_QUOTE: '100', OWNER_ADDRESS: OWNER };

// A keystore with a cheap scrypt, so the test is fast.
const tempDirs = [];
test.after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
function keystoreFile(key, pass) {
  const w = new Wallet(key);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elymm-ks-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'k.json');
  fs.writeFileSync(file, encryptKeystoreJsonSync({ address: w.address, privateKey: w.privateKey }, pass, { scrypt: { N: 1 << 10 } }));
  return file;
}

test('paper: no key is needed and none is read', () => {
  const out = loadWallets(cfg({ TRADING_KEYSTORE: '/nonexistent/k.json', TRADING_PRIVATE_KEY: 'not-a-key' }));
  assert.deepEqual(out, { trading: null, fee: null });
});

test('live swaps load the trading key from a raw key; no fee key', () => {
  const { trading, fee } = loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_PRIVATE_KEY: KEY_A }));
  assert.equal(trading.address, new Wallet(KEY_A).address);
  assert.equal(fee, null);
});

test('a raw key without 0x is accepted', () => {
  const { trading } = loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_PRIVATE_KEY: KEY_A.slice(2) }));
  assert.equal(trading.address, new Wallet(KEY_A).address);
});

test('a live switch without its key refuses to start', () => {
  assert.throws(() => loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true' })), /^Error: TRADING_KEYSTORE or TRADING_PRIVATE_KEY: required$/);
  assert.throws(() => loadWallets(cfg({ ...RECIPIENT_LIVE, TRADING_PRIVATE_KEY: KEY_A })), /^Error: FEE_KEYSTORE or FEE_PRIVATE_KEY: required$/);
});

test('a keystore wins over a raw key', () => {
  const file = keystoreFile(KEY_A, 'pw');
  const { trading } = loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_KEYSTORE: file, TRADING_PRIVATE_KEY: KEY_B, KEYSTORE_PASSPHRASE: 'pw' }));
  assert.equal(trading.address, new Wallet(KEY_A).address);
});

test('a keystore needs the passphrase, and a wrong one is refused without echoing it', () => {
  const file = keystoreFile(KEY_A, 'pw');
  assert.throws(() => loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_KEYSTORE: file })), /^Error: KEYSTORE_PASSPHRASE: required to decrypt TRADING_KEYSTORE$/);
  assert.throws(
    () => loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_KEYSTORE: file, KEYSTORE_PASSPHRASE: 'wrong-pass' })),
    (e) => /^TRADING_KEYSTORE: could not decrypt/.test(e.message) && !e.message.includes('wrong-pass'),
  );
  assert.throws(() => loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_KEYSTORE: '/nonexistent/k.json', KEYSTORE_PASSPHRASE: 'pw' })), /^Error: TRADING_KEYSTORE: cannot read/);
});

test('a malformed raw key is refused without echoing it', () => {
  assert.throws(
    () => loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_PRIVATE_KEY: '0x1234deadbeef' })),
    (e) => e.message === 'TRADING_PRIVATE_KEY: not a valid private key' && !e.message.includes('1234deadbeef'),
  );
});

test('recipient mode loads the fee wallet from FEE_KEYSTORE, and the keystore wins over FEE_PRIVATE_KEY', () => {
  const file = keystoreFile(KEY_B, 'pw');
  const { trading, fee } = loadWallets(cfg({ ...RECIPIENT_LIVE, TRADING_PRIVATE_KEY: KEY_A, FEE_KEYSTORE: file, FEE_PRIVATE_KEY: KEY_A, KEYSTORE_PASSPHRASE: 'pw' }));
  assert.equal(trading.address, new Wallet(KEY_A).address);
  assert.equal(fee.address, new Wallet(KEY_B).address);
});

test('live recipient funding loads both keys, and refuses the same wallet twice', () => {
  const { trading, fee } = loadWallets(cfg({ ...RECIPIENT_LIVE, TRADING_PRIVATE_KEY: KEY_A, FEE_PRIVATE_KEY: KEY_B }));
  assert.equal(trading.address, new Wallet(KEY_A).address);
  assert.equal(fee.address, new Wallet(KEY_B).address);
  assert.throws(
    () => loadWallets(cfg({ ...RECIPIENT_LIVE, TRADING_PRIVATE_KEY: KEY_A, FEE_PRIVATE_KEY: KEY_A.slice(2) })),
    /^Error: FEE_KEYSTORE or FEE_PRIVATE_KEY: the fee wallet must not be the trading wallet$/,
  );
});

test('live splitter funding needs only the trading key; live funding with mode off needs none', () => {
  const splitter = loadWallets(cfg({ LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'splitter', SPLITTER: '0x00000000000000000000000000000000000000bb', AI_MAX_CAPITAL_QUOTE: '100', TRADING_PRIVATE_KEY: KEY_A }));
  assert.equal(splitter.trading.address, new Wallet(KEY_A).address);
  assert.equal(splitter.fee, null);
  assert.deepEqual(loadWallets(cfg({ LIVE_FUNDING_ALLOWED: 'true', TRADING_PRIVATE_KEY: KEY_A })), { trading: null, fee: null });
});

test('a raw key with an uppercase 0X prefix is accepted the same as 0x', () => {
  const upper = '0X' + '11'.repeat(32);
  const { trading } = loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_PRIVATE_KEY: upper }));
  assert.equal(trading.address, new Wallet(KEY_A).address);
  const bare = loadWallets(cfg({ LIVE_SWAPS_ALLOWED: 'true', TRADING_PRIVATE_KEY: '11'.repeat(32) }));
  assert.equal(bare.trading.address, new Wallet(KEY_A).address);
});
