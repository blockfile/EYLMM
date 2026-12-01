'use strict';
const fs = require('node:fs');
const { Wallet } = require('ethers');

// Only agent.js calls this; server.js never holds a key. A key is read only when a live switch
// could use it (spec 6.1: in paper mode none is read). A keystore wins over a raw key.
// Error messages name the env variable and never carry key material.
function loadOne(config, { keystoreName, keyName, keystore, privateKey }) {
  if (keystore) {
    const pass = config.keys.keystorePassphrase;
    if (pass === null) throw new Error(`KEYSTORE_PASSPHRASE: required to decrypt ${keystoreName}`);
    let json;
    try { json = fs.readFileSync(keystore, 'utf8'); } catch (err) { throw new Error(`${keystoreName}: cannot read ${keystore} (${err.code || 'error'})`); }
    try { return Wallet.fromEncryptedJsonSync(json, pass); } catch { throw new Error(`${keystoreName}: could not decrypt ${keystore} with KEYSTORE_PASSPHRASE`); }
  }
  if (privateKey) {
    try { return new Wallet(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`); } catch { throw new Error(`${keyName}: not a valid private key`); }
  }
  throw new Error(`${keystoreName} or ${keyName}: required`);
}

function loadWallets(config) {
  const { live, funding, keys } = config;
  const needTrading = live.swapsAllowed || (live.fundingAllowed && funding.mode !== 'off');
  const needFee = live.fundingAllowed && funding.mode === 'recipient';
  const trading = needTrading
    ? loadOne(config, { keystoreName: 'TRADING_KEYSTORE', keyName: 'TRADING_PRIVATE_KEY', keystore: keys.tradingKeystore, privateKey: keys.tradingPrivateKey })
    : null;
  const fee = needFee
    ? loadOne(config, { keystoreName: 'FEE_KEYSTORE', keyName: 'FEE_PRIVATE_KEY', keystore: keys.feeKeystore, privateKey: keys.feePrivateKey })
    : null;
  if (trading && fee && trading.address === fee.address) {
    throw new Error('FEE_KEYSTORE or FEE_PRIVATE_KEY: the fee wallet must not be the trading wallet');
  }
  return { trading, fee };
}

module.exports = { loadWallets };
