'use strict';
const repo = require('../db/bands');
const { createBookValuer } = require('./valueBook');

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

  // Step 0 (spec §A6): the band state can be read, then Part B's checks. The guard stays unknown
  // until this has run (spec §A5.2).
  async function init(info, { v1Table: table = null } = {}) {
    if (!info) throw new Error('bands.init needs the pool');
    await repo.countedBands(db, { modes: [...SWAP_MODES] });
    await live.init(info);
    poolInfo = info;
    v1Table = table;
    valuer.setPool(info);
    loaded = true;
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
    poolInfo: () => poolInfo,
    v1Table: () => v1Table,
  };
}

module.exports = { createBandRuntime, createLiveStub };
