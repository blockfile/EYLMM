'use strict';
const { TOKEN } = require('../montra/abi');
const { callView } = require('../montra/call');
const { sameAddress } = require('../montra/address');
const { burnTotals } = require('../db/burns');
const { hasPendingTrade, hasUnbookedTrade } = require('../db/trades');
const { bpsOf } = require('./book');

// The burn's start checks, for src/agent/tick.js init() (beside spec 5.2's fee-recipient rule). Each
// refuses the start, before anything is written or sent, rather than let a live trade owe a burn the
// agent would never send, or let one wallet burn what another wallet's trades owe. The burn step
// (./step.js) keeps its own checks as a second guard.

// The dev wallet never trades with BURN_PCT above 0: the burn step never burns from the token's
// creator(), so every live trade from it would owe a burn that never goes out. Checked whenever this
// process could trade live (a trading key and LIVE_SWAPS_ALLOWED), whatever LIVE_BURNS_ALLOWED says
// (an owed kept while it is off is burned once it is on). A creator() that cannot be read is no
// answer: the start is refused until it reads.
async function checkDevWallet({ readRpc, config, poolInfo, tradingAddress }) {
  if (!tradingAddress || !config.live.swapsAllowed || !(bpsOf(config) > 0)) return;
  let creator;
  try {
    [creator] = await callView(readRpc, { to: poolInfo.token, iface: TOKEN, fn: 'creator' });
  } catch (err) {
    throw new Error(`the token's creator() could not be read (${err.message}): with BURN_PCT above 0 and LIVE_SWAPS_ALLOWED=true, ELYMM starts only once it can tell the trading wallet is not the dev wallet`);
  }
  if (sameAddress(creator, tradingAddress)) {
    throw new Error(`the trading wallet ${tradingAddress} is the token's creator() (the dev wallet): ELYMM never trades from the dev wallet with BURN_PCT above 0, as it never burns from it; use another trading wallet`);
  }
}

// The live owed is the wallet's whose trades owe it, and the burn step burns from the wallet it runs
// with. So a start with another trading wallet than the last start's (state.info.tradingAddress), or
// with none, is refused while the live burns have not burned all they owe (what is in flight may yet
// come back refused), or, with BURN_PCT above 0, while a live trade is still to be booked (it would
// owe at its booking). Checked whatever BURN_PCT and the switches say now, and before init() writes
// this start's wallet: the stored wallet is then always the one the live owed is for. Counts that
// cannot be read refuse the start too (burnTotals throws).
async function checkWalletChange({ db, config, storedInfo, tradingAddress }) {
  if (!storedInfo) return; // a new database: nothing has traded on it
  const last = storedInfo.tradingAddress || null;
  const next = tradingAddress || null;
  if (last === next || sameAddress(last, next)) return;
  const { owedRaw, burnedRaw } = await burnTotals(db, 'live');
  let why = null;
  if (owedRaw > burnedRaw) why = `${owedRaw - burnedRaw} raw token owed is not burned yet`;
  else if (bpsOf(config) > 0 && (await hasPendingTrade(db, 'live') || await hasUnbookedTrade(db, 'live'))) why = 'a live trade of it is not booked yet';
  if (!why) return;
  throw new Error(`this start's trading wallet ${next || '(none)'} is not ${last || '(none)'}, the wallet the live burns are owed for: ${why}. ELYMM never burns one wallet's owed from another: start with ${last || 'that wallet'} again until GET /api/burns?mode=live shows nothing owed, or use a new MONGODB_DB`);
}

// Every start check of the burn, in order. Throws the first refusal. `storedInfo` is the stored
// state's `info` (the last start's), read before this start writes its own.
async function checkBurnStart({ db, readRpc, config, poolInfo, tradingAddress, storedInfo }) {
  await checkDevWallet({ readRpc, config, poolInfo, tradingAddress });
  await checkWalletChange({ db, config, storedInfo, tradingAddress });
}

module.exports = { checkBurnStart };
