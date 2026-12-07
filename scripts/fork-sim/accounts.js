'use strict';
// The test wallets (README.md, "accounts.js"): an owner (creator) wallet, a fee wallet, a bot
// wallet and N outside traders. Every key is made here at runtime with Wallet.createRandom(): no
// real key, no anvil default account (those are EIP-7702-delegated to sweepers on real chains).
// The keys are kept in out/wallets.json (gitignored) so the other scripts and ELYMM's sim env can
// use the same wallets; they are worthless anywhere but on the fork.
//
// Before a wallet is used, its code is cleared with anvil_setCode(address, "0x") and its balance
// set with anvil_setBalance, on the fork only (safety.js checks the node first).
//
//   node scripts/fork-sim/accounts.js [--traders 6] [--new] [--fee-is-owner]
//     --new           make new keys even if out/wallets.json has some
//     --fee-is-owner  the fee wallet is the owner wallet (the real plan: TFG's one wallet launches,
//                     takes the fees and is the cold reserve)
const { parseArgs } = require('node:util');
const { Wallet, formatEther, parseEther, toQuantity } = require('ethers');
const { FILES, readJson, writeJson } = require('./config');
const { connectFork, forkSigner, ForkGuardError } = require('./safety');
const { forkUrlFromArgs } = require('./fork');

// HYPE each wallet starts with on the fork. The bot's mirrors the real plan's 10-20 HYPE budget.
const BALANCES = Object.freeze({ owner: '25', fee: '2', bot: '20', trader: '100' });
const DEFAULT_TRADERS = 6;

const fresh = (label) => {
  const w = Wallet.createRandom();
  return { label, address: w.address, privateKey: w.privateKey };
};

// New wallets. Pure: no network.
function createWallets({ traders = DEFAULT_TRADERS, feeIsOwner = false } = {}) {
  if (!(Number.isInteger(traders) && traders >= 1 && traders <= 50)) throw new Error('--traders must be 1 to 50');
  const owner = fresh('owner');
  return {
    createdAt: new Date().toISOString(),
    note: 'Throwaway keys made by scripts/fork-sim/accounts.js for the local fork only. Worthless and never to be funded on a real chain.',
    feeIsOwner,
    owner,
    fee: feeIsOwner ? { ...owner, label: 'fee (= owner)' } : fresh('fee'),
    bot: fresh('bot'),
    traders: Array.from({ length: traders }, (_, i) => fresh(`trader${i + 1}`)),
  };
}

// Every wallet once, with the HYPE it starts with.
function walletList(wallets, balances = BALANCES) {
  const list = [
    { ...wallets.owner, role: 'owner', hype: balances.owner },
    ...(wallets.feeIsOwner ? [] : [{ ...wallets.fee, role: 'fee', hype: balances.fee }]),
    { ...wallets.bot, role: 'bot', hype: balances.bot },
    ...wallets.traders.map((t) => ({ ...t, role: 'trader', hype: balances.trader })),
  ];
  const seen = new Set();
  for (const w of list) {
    const a = w.address.toLowerCase();
    if (seen.has(a)) throw new Error(`wallet ${w.address} is listed twice`);
    seen.add(a);
  }
  return list;
}

// Clear each wallet's code and set its balance, on the fork. Returns what the fork then shows.
async function fundWallets(provider, wallets, balances = BALANCES) {
  const out = [];
  for (const w of walletList(wallets, balances)) {
    forkSigner(provider, w.privateKey); // refuses a non-fork provider and the owner's real wallets
    await provider.send('anvil_setCode', [w.address, '0x']);
    await provider.send('anvil_setBalance', [w.address, toQuantity(parseEther(w.hype))]);
    const [code, balance] = await Promise.all([provider.getCode(w.address), provider.getBalance(w.address)]);
    if (code !== '0x') throw new Error(`${w.label} ${w.address} still has code after anvil_setCode`);
    if (balance !== parseEther(w.hype)) throw new Error(`${w.label} ${w.address} holds ${formatEther(balance)} HYPE, not ${w.hype}`);
    out.push({ label: w.label, role: w.role, address: w.address, hype: formatEther(balance) });
  }
  return out;
}

function loadWallets() {
  const w = readJson(FILES.wallets);
  if (!w.owner || !w.fee || !w.bot || !Array.isArray(w.traders)) throw new Error('out/wallets.json is not a wallets file; run accounts.js --new');
  return w;
}

// Signers for every role, on a ForkProvider.
function signersFor(provider, wallets) {
  return {
    owner: forkSigner(provider, wallets.owner.privateKey),
    fee: forkSigner(provider, wallets.fee.privateKey),
    bot: forkSigner(provider, wallets.bot.privateKey),
    traders: wallets.traders.map((t) => forkSigner(provider, t.privateKey)),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      traders: { type: 'string', default: String(DEFAULT_TRADERS) },
      new: { type: 'boolean', default: false },
      'fee-is-owner': { type: 'boolean', default: false },
      rpc: { type: 'string' },
    },
  });
  const provider = await connectFork(forkUrlFromArgs(values.rpc));
  try {
    let wallets = values.new ? null : readJson(FILES.wallets, { required: false });
    if (wallets && (values['fee-is-owner'] !== Boolean(wallets.feeIsOwner) || Number(values.traders) !== wallets.traders.length)) {
      console.log('accounts: out/wallets.json has a different layout: making new wallets');
      wallets = null;
    }
    if (!wallets) {
      wallets = createWallets({ traders: Number(values.traders), feeIsOwner: values['fee-is-owner'] });
      writeJson(FILES.wallets, wallets);
      console.log('accounts: made new wallets (out/wallets.json)');
    } else {
      console.log('accounts: reusing the wallets in out/wallets.json');
    }
    const funded = await fundWallets(provider, wallets);
    for (const w of funded) console.log(`accounts: ${w.label.padEnd(14)} ${w.address}  ${w.hype} HYPE, code cleared`);
  } finally {
    provider.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof ForkGuardError ? err.message : err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { createWallets, fundWallets, loadWallets, signersFor, walletList, BALANCES };
