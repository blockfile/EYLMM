'use strict';

// The fixed band settings' constants and the checks on the pool (stage 3 spec §A2, §A3.1). The
// BAND_* values themselves are config.bands, validated in src/config.js with their cross-key bounds.

const TICK_SPACING = 200; // the key's tickSpacing on every Montra pool (facts §1.2): read and checked
const EDGE_TICK = 887200; // the usable range's edge at spacing 200
const LP_STAGES = Object.freeze(['Below', 'Crossed', 'Graduated', 'LpCrossed', 'LpActive']); // docs 1480-1486
const ZERO_POLICY = /^0x0{40}$/i;

const lpStageName = (n) => (Number.isInteger(n) && n >= 0 && n < LP_STAGES.length ? LP_STAGES[n] : null);

// Whether bands may sit in this pool: its spacing is 200, it is not sealed, and no liquidity policy
// is named (spec §A2; facts §2.1). Without a read only the spacing is checked. → { ok, why }.
function poolCheck(read, poolInfo) {
  const spacing = Number(poolInfo && poolInfo.key && poolInfo.key.tickSpacing);
  if (spacing !== TICK_SPACING) return { ok: false, why: 'pool_tick_spacing' };
  if (!read) return { ok: true, why: null };
  if (read.liquiditySealed === true) return { ok: false, why: 'pool_sealed' };
  if (read.liquidityPolicy !== undefined && read.liquidityPolicy !== null && !ZERO_POLICY.test(String(read.liquidityPolicy))) return { ok: false, why: 'pool_policy' };
  return { ok: true, why: null };
}

// GET /api/bands' `settings` (spec §A10.1): the fixed settings, the cap in force and its ceiling.
function settingsView(config, limits) {
  const b = config.bands;
  return {
    count: b.count, sides: b.sides, widthSpacings: b.widthSpacings, gapSpacings: b.gapSpacings, guardSpacings: b.guardSpacings,
    behindGuardSpacings: b.behindGuardSpacings, recentreSpacings: b.recentreSpacings, minRecentreSec: b.minRecentreSec,
    paperLatencySec: b.paperLatencySec, maxPct: limits && Number.isFinite(limits.bandsMaxPct) ? limits.bandsMaxPct : null,
    maxPctCeiling: config.ceilings.bandsMaxPct,
  };
}

module.exports = { TICK_SPACING, EDGE_TICK, LP_STAGES, lpStageName, poolCheck, settingsView };
