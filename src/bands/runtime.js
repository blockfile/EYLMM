'use strict';
const repo = require('../db/bands');
const { getState, patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { swapAtOrBefore } = require('../db/swaps');
const { markSelfCross, markCrossChecked, uncheckedFills } = require('../db/trades');
const { tickAtSqrt } = require('../market/v4math');
const { crossedBands } = require('./selfCross');
const { createBookValuer } = require('./valueBook');
const { createBandStep } = require('./step');
const { removalPatch, REMOVAL_ALERT_MS } = require('./state');

// The band runtime (stage 3 spec §A1.3, §A6): what the tick calls. It reads no key and builds no
// send context. Part B's live work goes through `live`; Part A's is createLiveStub().

function createLiveStub() {
  return {
    allowed: false,
    init: async () => ({ ok: true }),
    settle: async () => ({ moved: false }), // Part B: book band posts whose sends rows settled
    valueBook: async () => null, // Part B: live holdings, fees and idle balances
    submit: async () => { throw new Error('live bands are not built'); },
    housekeeping: async () => {}, // Part B: the band wallet's Elysium gas
    removalPossible: () => false,
  };
}

// A guard band (Shared shapes): the fields bandCross reads, as stored. A tick that is not a whole
// number is passed on as it is, and bandCross reads that band as unknown (fail closed).
const pick = (b) => ({ id: b.id, mode: b.mode, status: b.status, tickLower: b.tickLower, tickUpper: b.tickUpper });
const SWAP_MODES = Object.freeze(['paper', 'live']);

function createBandRuntime({ config, db, readRpc, now, log, live = createLiveStub() }) {
  let poolInfo = null;
  let v1Table = null;
  let loaded = false;
  const valuer = createBookValuer({ config, db, now, log, live });
  const stepper = createBandStep({ config, db, readRpc, now, log });
  const checkWarnedAt = new Map(); // a stored fill whose check keeps failing → when it was last warned about

  // Step 0 (spec §A6): the band state can be read, then Part B's checks. The guard stays unknown
  // until this has run (spec §A5.2).
  async function init(info, { v1Table: table = null } = {}) {
    if (!info) throw new Error('bands.init needs the pool');
    await repo.countedBands(db, { modes: [...SWAP_MODES] });
    await live.init(info);
    poolInfo = info;
    v1Table = table;
    valuer.setPool(info);
    stepper.setPool(info, table);
    loaded = true;
  }

  // A self-cross (spec §A5.8): every band of the mode removed (removeDue) and held until bands_on, the
  // trade marked, the event. The hold and the removal are written first: a trade that cannot be
  // marked (a failed write) must not cost them, since the fill is never checked again. The removal
  // never takes the place of a due one bands_on cannot lift (removalPatch, Task 14 fix round 1): that
  // one removes every band too, and a bands_on would drop it with the self-cross's.
  async function selfCross({ mode, tradeId, txHash, start, end, bandIds, nowMs }) {
    const at = new Date(nowMs);
    const state = await getState(db, config);
    await patchState(db, {
      'bands.hold': { reason: 'self_cross', at, by: 'agent' },
      ...removalPatch(state, 'self_cross', at, false),
    });
    if (tradeId !== null) await markSelfCross(db, tradeId, { bandIds, at });
    await emitEvent(db, 'band_self_cross', { mode, tradeId, txHash: txHash ?? null, startTick: tickAtSqrt(BigInt(start)), endTick: tickAtSqrt(BigInt(end)), bandIds });
    log.error(`self-cross: a ${mode} swap crossed own band(s) #${bandIds.join(', #')}; every band is removed and held until bands_on`);
  }

  // Step 12b (spec §A5.8, Plan ruling 17): a paper fill's stored path against the bands of its mode
  // live at its time. Bands decided at this tick's 12a are not live yet; bands:check re-checks them.
  // A fill with no stored path cannot be checked: it is answered `unchecked`, with a warning, never
  // as a clear one. Once the check has run (a cross acted on, or nothing found, or no path), the
  // trade is marked crossChecked, so it is checked once (Task 13 fix round 1); a throw leaves it
  // for the next tick. A fill read back that already carries its `selfCross` was acted on: its
  // check mark is what failed, so it is only marked checked, and the hold, the removal and the
  // event are not raised again (a bands_on given meanwhile stands; Task 13 fix round 2). What failed
  // may have been its band_self_cross event, which is not sent again: so an error names the trade and
  // its bands for the operator (final review, T13).
  async function detectFill({ mode, trade, nowMs }) {
    if (!trade || trade.status !== 'filled') return { crossed: [] };
    const checked = async (out) => {
      if (trade.id !== null && trade.id !== undefined) await markCrossChecked(db, trade.id);
      return out;
    };
    if (trade.selfCross) {
      const bandIds = [...(trade.selfCross.bandIds || [])];
      log.error(`self-cross: ${mode} trade #${trade.id} was marked crossing own band(s) #${bandIds.join(', #')} on an earlier check that did not finish; every band was removed and held until bands_on then, and its band_self_cross event may not have gone out`);
      return checked({ crossed: bandIds });
    }
    if (!trade.startSqrtPriceX96 || !trade.endSqrtPriceX96) {
      log.warn(`trade #${trade.id} has no stored price path (${trade.pathError || 'no reason recorded'}), so it cannot be checked for a self-cross`);
      return checked({ crossed: [], unchecked: true });
    }
    const bands = await repo.bandsLiveAt(db, { mode, atSec: trade.blockTime });
    const crossed = crossedBands({ startSqrtX96: trade.startSqrtPriceX96, endSqrtX96: trade.endSqrtPriceX96, bands });
    if (crossed.length) await selfCross({ mode, tradeId: trade.id, txHash: trade.txHash, start: trade.startSqrtPriceX96, end: trade.endSqrtPriceX96, bandIds: crossed, nowMs });
    return checked({ crossed });
  }

  // The fills of `mode` stored for a check that has not run (crossChecked false): a step 12 whose
  // booking threw, or a crash, before its detection. Each is checked now, oldest first, booked or
  // not (Task 13 fix round 1). A fill whose check throws is left for the next tick and never holds
  // up the ones after it; while it keeps failing it is warned about at most every 5 min (Task 13 fix
  // round 2). → { checked, failed }.
  async function detectUnchecked({ mode, nowMs }) {
    let checked = 0;
    let failed = 0;
    for (const trade of await uncheckedFills(db, mode)) {
      try {
        await detectFill({ mode, trade, nowMs });
        checkWarnedAt.delete(trade.id);
        checked += 1;
      } catch (err) {
        failed += 1;
        const last = checkWarnedAt.get(trade.id);
        if (last === undefined || nowMs - last >= REMOVAL_ALERT_MS) {
          checkWarnedAt.set(trade.id, nowMs);
          log.warn(`checking trade #${trade.id} for a self-cross failed: ${err.message}; tried again every tick, and warned about at most every 5 min`);
        }
      }
    }
    return { checked, failed };
  }

  // Step 4 (spec §A5.8): each new `ours` swap's path, from the swap before it to its own price. With a
  // trading key it is checked against live bands (Part B gives it some) and acted on; marked ours
  // through OURS_ADDRESS (no key) it is checked against the paper bands and reported only (N8).
  async function detectSwaps({ swaps, tradingKey, nowMs }) {
    const out = [];
    for (const s of swaps.filter((x) => x.ours)) {
      const prev = await swapAtOrBefore(db, { blockNumber: s.blockNumber, logIndex: s.logIndex - 1 });
      if (!prev) continue;
      const mode = tradingKey ? 'live' : 'paper';
      const bandIds = crossedBands({ startSqrtX96: prev.sqrtPriceX96, endSqrtX96: s.sqrtPriceX96, bands: await repo.bandsLiveAt(db, { mode, atSec: s.blockTime }) });
      if (!bandIds.length) continue;
      if (tradingKey) await selfCross({ mode, tradeId: null, txHash: s.txHash, start: prev.sqrtPriceX96, end: s.sqrtPriceX96, bandIds, nowMs });
      else log.warn(`an OURS_ADDRESS swap (${s.txHash}) crossed paper band(s) #${bandIds.join(', #')}: reported only`);
      out.push({ txHash: s.txHash, logIndex: s.logIndex, bandIds, acted: Boolean(tradingKey) });
    }
    return out;
  }

  // The guard for a swap in `swapMode` (spec §A5.2): every counted band of that row and every
  // live-mode band, read on every call (never cached across step 12a). Unknown when the runtime has
  // not loaded, the swap mode is neither paper nor live (it would name no row, and count no band of
  // any), the collection cannot be read, or a counted band is unknown.
  async function guardFor(swapMode) {
    if (!loaded) return { known: false, why: 'the band runtime has not loaded its state yet', bands: [] };
    if (!SWAP_MODES.includes(swapMode)) return { known: false, why: `unknown swap mode ${String(swapMode)}`, bands: [] };
    let rows;
    try {
      rows = await repo.countedBands(db, { modes: [...new Set([swapMode, 'live'])] });
    } catch (err) {
      return { known: false, why: `own bands could not be read: ${err.message}`, bands: [] };
    }
    const unknown = rows.find((b) => b.status === 'unknown');
    if (unknown) return { known: false, why: `own band #${unknown.id} is unknown`, bands: rows.map(pick) };
    return { known: true, why: null, bands: rows.map(pick) };
  }

  // Live bands that contain the tick (spec §A6 step 10): left out of liquidity_change. Paper bands are
  // not in the pool, so this is 0 in Part A.
  async function ownActiveLiquidity(read) {
    let sum = 0n;
    for (const b of await repo.liveBandsAtTick(db, read.tick)) sum += BigInt(b.liquidity);
    return sum;
  }

  return {
    init,
    loaded: () => loaded,
    settle: ({ nowMs }) => live.settle({ nowMs }),
    housekeeping: () => live.housekeeping(),
    guardFor,
    ownActiveLiquidity,
    valueBook: (args) => valuer.valueBook(args),
    // Step 9's liquidation quote failed on a row with a paper band book (final review M6): the book is
    // unvalued under the 600 s rule. Part A has no live book, so another mode is left as it is.
    bookUnvalued: async ({ mode, why, state, nowMs }) => (mode === 'paper' ? valuer.markUnvalued({ why, state, nowMs }) : undefined),
    step: (args) => stepper.step(args),
    removeNow: (args) => stepper.removeNow(args),
    detectFill,
    detectUnchecked,
    detectSwaps,
    poolInfo: () => poolInfo,
    v1Table: () => v1Table,
  };
}

module.exports = { createBandRuntime, createLiveStub };
