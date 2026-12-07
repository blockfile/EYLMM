'use strict';
const { TOKEN } = require('../montra/abi');
const { callView } = require('../montra/call');
const { sameAddress } = require('../montra/address');
const { readBalances } = require('../market/pool');
const { runStep } = require('../send/steps');
const { SendError } = require('../send/sender');
const { nextSeq } = require('../db/counters');
const { emitEvent } = require('../db/events');
const { getState, activePauses } = require('../db/state');
const { createSendsRepo } = require('../db/sends');
const { hasPendingTrade, hasUnbookedTrade } = require('../db/trades');
const { insertBurn, settleBurn, openBurns, blockingBurn, lastBurn, uncostedBurns, markCostBooked, burnTotals } = require('../db/burns');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { outstandingRaw, burnAmountRaw } = require('./math');
const { judgeBurn } = require('./receipt');
const { bpsOf, withBurnCost } = require('./book');
const { BarredError } = require('../exec/live');
const { strip } = require('../agent/strip');

// The live burn (src/agent/tick.js step 12b): what the live fills owe (src/burn/book.js stamps it on
// each trade) is burned with token.burn(amount) from the trading wallet, never any other wallet (the
// send allowlist has that one rule, and the dev wallet, the token's creator(), is refused here too).
// Each burn is a runStep of its own on the send ledger, cycle_id `burn:<id>`, leg and step 'burn',
// and a row of `burns`. What it burned is read from its receipt's Transfer to the zero address,
// never from a balance. At most one at a time: a burn whose outcome is unknown, or one that failed
// and no operator has reviewed, stops the next. The burn step sends nothing unless BURN_PCT is above
// 0, LIVE_BURNS_ALLOWED is true and the agent trades live.

const LEG = 'burn';
const keyOf = (id) => ({ cycleId: `burn:${id}`, leg: LEG, step: LEG });
// A dry run's stand-in only: a live send's gas limit is the node's estimate plus 30% (runStep).
const BURN_GAS_CAP = 200_000n;
const REVERTED = 'the burn was mined and reverted: nothing was burned';
const isReverted = (err) => err instanceof SendError && err.action === 'reverted';
// A burn's send ledger row that holds no bytes that could still go out: none (nothing was signed),
// a dry run, or one refused or dropped. Any other row may yet land, through recovery's re-send.
const neverRan = (row) => !row || Boolean(row.dry_run) || row.status === 'refused' || row.status === 'dropped';
const COSTS_KEEP = 50; // the live row keeps the ids of the burns whose cost it booked last

function createBurnStep({ db, config, log, readRpc, ctx, tradingAddress }) {
  const bps = bpsOf(config);
  const liveAllowed = Boolean(config.burn && config.burn.liveAllowed);
  const everyMs = (config.burn ? config.burn.everySec : 60) * 1000;
  const repo = createSendsRepo(db);
  let poolInfo = null;
  let creator = null; // the token's creator(): it never changes, so it is read once
  let noted = null; // the last reason a burn waited, so a wait is logged once, not every tick

  // init() gives it the pool once, as it does the other modules.
  const setPool = (info) => { poolInfo = info; };

  function note(key, level, message) {
    if (noted === key) return;
    noted = key;
    log[level](message);
  }

  // Events are not the record (the burns row is): one that fails is logged.
  async function emit(type, burn) {
    try {
      await emitEvent(db, type, strip(burn));
    } catch (err) {
      log.warn(`burn #${burn.id}: its ${type} event was not sent: ${err.message}`);
    }
  }

  // A burn's outcome, once known, written only from 'sent' (so once), then its event.
  async function finish(burn, patch) {
    const done = await settleBurn(db, burn.id, patch);
    if (!done) return null;
    if (done.status === 'confirmed') {
      log.info(`burn #${done.id}: burned ${done.burnedRaw} raw token (${done.txHash})`);
      await emit('burn_confirmed', done);
    } else if (done.status === 'failed') {
      noted = `failed:${done.id}`; // said here, so the wait it causes is not said again
      log.error(`burn #${done.id} failed: ${done.error}; no burn is sent until an operator has reviewed it (burns.reviewedAt)`);
      await emit('burn_failed', done);
    } else {
      log.warn(`burn #${done.id} was ${done.status}: ${done.error}`);
      await emit('burn_failed', done);
    }
    return done;
  }

  // A mined burn's verdict, from its receipt (judgeBurn): confirmed, or failed with what it shows.
  function verdict(burn, hash, receipt, nowMs) {
    const v = judgeBurn({ receipt, token: poolInfo.token, from: burn.from, intendedRaw: burn.amountRaw });
    return { status: v.status, burnedRaw: v.burnedRaw, error: v.error, txHash: hash, settledAt: new Date(nowMs) };
  }

  // Every live burn still 'sent', from its row in the send ledger, which recover() settles first
  // (step 2): mined is judged from its receipt, reverted is failed, refused or dropped moved nothing,
  // and no row at all means nothing was ever signed (the ledger row is written before a broadcast).
  // A row still signed or sent may yet land: the burn stays in flight. Reads only.
  async function settle(nowMs) {
    for (const burn of await openBurns(db)) {
      const row = await repo.findSend(keyOf(burn.id));
      const at = new Date(nowMs);
      if (neverRan(row)) {
        const status = row && row.status === 'dropped' ? 'dropped' : 'refused';
        const why = !row ? 'its send was never signed: it never went out' : row.dry_run ? 'its send was a dry run: it never went out' : `its send was ${row.status}: it never ran`;
        await finish(burn, { status, burnedRaw: 0n, txHash: (row && row.hash) || null, settledAt: at, error: why });
      } else if (row.status === 'reverted') {
        await finish(burn, { status: 'failed', burnedRaw: 0n, txHash: row.hash, settledAt: at, error: REVERTED });
      } else if (row.status === 'mined') {
        const receipt = await readRpc.call('eth_getTransactionReceipt', [row.hash]);
        if (receipt) await finish(burn, verdict(burn, row.hash, receipt, nowMs));
      }
    }
  }

  // What each live burn burned comes off the live row's P&L once, at the row's average cost
  // (withBurnCost): a confirmed burn, or a failed one once an operator has reviewed it (its burnedRaw
  // is then what the chain showed). The row keeps the ids it booked (burnsBooked) in the same save,
  // and the burn is marked costBooked after, so a crash between the two never books one twice. With
  // no live row yet, nothing is booked: a later tick does it.
  async function bookCosts() {
    for (const burn of await uncostedBurns(db)) {
      const p = strip(await getPortfolio(db, 'live'));
      if (!p) return;
      const booked = Array.isArray(p.burnsBooked) ? p.burnsBooked : [];
      if (!booked.includes(burn.id)) {
        await savePortfolio(db, 'live', { ...withBurnCost(p, burn.burnedRaw, poolInfo.tokenDecimals), burnsBooked: [...booked, burn.id].slice(-COSTS_KEEP) });
      }
      await markCostBooked(db, burn.id);
    }
  }

  // The dev wallet never burns: a trading wallet that is the token's creator() is refused, said
  // once. A creator() that cannot be read is no answer: no burn this time. → true when it may not.
  async function devWallet() {
    if (creator === null) {
      try {
        const [c] = await callView(readRpc, { to: poolInfo.token, iface: TOKEN, fn: 'creator' });
        creator = String(c);
      } catch (err) {
        note('creator_unread', 'warn', `burn: the token's creator() could not be read (${err.message}); no burn until it is`);
        return true;
      }
    }
    if (!sameAddress(creator, tradingAddress)) return false;
    note('dev_wallet', 'error', `burn: the trading wallet ${tradingAddress} is the token's creator() (the dev wallet): ELYMM never burns from the dev wallet; use another trading wallet. Nothing is burned and the owed keeps adding up`);
    return true;
  }

  // One live burn of `amount`: its row first ('sent': in flight), then the send, then its verdict.
  async function send(amount, nowMs) {
    const id = await nextSeq(db, 'burns');
    const burn = await insertBurn(db, { id, mode: 'live', status: 'sent', amountRaw: amount, cycleId: keyOf(id).cycleId, from: tradingAddress.toLowerCase(), at: new Date(nowMs) });
    await emit('burn_sent', burn);
    let r;
    try {
      r = await runStep(ctx, {
        ...keyOf(id), kind: 'transfer', cap: BURN_GAS_CAP,
        build: async () => ({ to: poolInfo.token, data: TOKEN.encodeFunctionData('burn', [amount]), value: 0n }),
      });
    } catch (err) {
      if (isReverted(err)) return finish(burn, { status: 'failed', burnedRaw: 0n, txHash: err.hash || null, settledAt: new Date(nowMs), error: REVERTED });
      if (err && err.maybeSent) {
        // It may still land: in flight until step 2 and settle() know.
        if (err.hash) await settleBurn(db, id, { txHash: err.hash });
        log.warn(`burn #${id} may still land: ${err.message}; no other burn is sent until it settles`);
        return burn;
      }
      // Refused before it ran: closed only once the ledger holds no bytes of it (neverRan). A row
      // still signed or sent (its 'refused' write failed, say) holds bytes recovery may yet
      // broadcast, and a row that cannot be read is no answer: the burn stays in flight, so no other
      // burn is sent, and settle() decides from the ledger on a later tick.
      const row = await repo.findSend(keyOf(id)).catch(() => undefined);
      let done = burn;
      if (row !== undefined && neverRan(row)) done = await finish(burn, { status: 'refused', burnedRaw: 0n, txHash: err.hash || null, settledAt: new Date(nowMs), error: err.message });
      else log.warn(`burn #${id} was refused (${err.message}), but its send ledger row ${row ? `is still ${row.status}` : 'could not be read'}: in flight until it settles`);
      if (err instanceof SendError && err.code === 'barred') throw new BarredError(err.message);
      return done;
    }
    if (!r.receipt) {
      await settleBurn(db, id, { txHash: r.hash });
      return burn;
    }
    return finish(burn, verdict(burn, r.hash, r.receipt, nowMs));
  }

  // The step, once a tick. Burns already sent are settled first, whatever BURN_PCT and the mode
  // say now (their outcome is the chain's), and what burns burned is booked on the live row's P&L.
  // `ready`: the tick's own gates (a market read, nothing unsettled, no pause, kill or rollback due,
  // not stopping, and no trade or money moved this tick). `beforeSend()` renews the lock: false when
  // the agent is stopping. → the burn it sent, or null.
  async function run({ mode, nowMs, ready, beforeSend }) {
    if (!poolInfo) return null;
    await settle(nowMs);
    await bookCosts();
    if (!(bps > 0) || !ready || mode !== 'live' || !liveAllowed) return null;
    // Only ever the trading wallet's own live context: no dry run, no other wallet.
    if (!ctx || ctx.dryRun || !ctx.wallet || !sameAddress(ctx.wallet.address, tradingAddress)) return null;
    // The state again: step 12's checks may have paused or killed the agent since the tick read it.
    const state = await getState(db, config);
    if (activePauses(state, nowMs).length) return null;
    const last = await lastBurn(db, 'live');
    if (last && nowMs - new Date(last.at).getTime() < everyMs) return null;
    const blocking = await blockingBurn(db);
    if (blocking) {
      if (blocking.status === 'failed') note(`failed:${blocking.id}`, 'error', `burn: #${blocking.id} failed (${blocking.error}); no burn is sent until an operator has reviewed it (burns.reviewedAt)`);
      return null;
    }
    if (await hasPendingTrade(db, 'live') || await hasUnbookedTrade(db, 'live')) return null;
    let outstanding;
    try {
      outstanding = outstandingRaw(await burnTotals(db, 'live'));
    } catch (err) {
      note('counts', 'error', `burn: ${err.message}`);
      return null;
    }
    if (outstanding === 0n) return null;
    if (await devWallet()) return null;
    const balances = await readBalances(readRpc, poolInfo, tradingAddress);
    // Above the reserve, or no burn (a reserve that cannot be compared is not above it).
    if (!(balances.hypeRaw > config.gas.reserveHype)) {
      note('gas', 'warn', `burn: the trading wallet's HYPE (${balances.hypeRaw} wei) is not above GAS_RESERVE_HYPE; no burn until it is`);
      return null;
    }
    const amount = burnAmountRaw({ outstandingRaw: outstanding, balanceRaw: balances.tokenRaw });
    if (amount === 0n) return null;
    if (!(await beforeSend())) return null;
    noted = null;
    return send(amount, nowMs);
  }

  return { setPool, run, settle };
}

module.exports = { createBurnStep, keyOf, BURN_GAS_CAP };
