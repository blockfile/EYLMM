'use strict';
const { bad, onlyKeys, reasonError } = require('./commandShared');
const { bandsStateOf, liftedByBandsOn, removalDue, removalPatch, LIFTED_BY_BANDS_ON } = require('../bands/state');

// The band commands (stage 3 spec §A10.4), validated and planned for commands.js: bands_on and
// bands_off (POST /api/operator/bands), bands_remove_all (POST /api/operator/bands/remove-all). They
// apply under a kill. A plan that removes the bands names the removal in `bandRemoval`, and
// applyCommands asks the tick to post it at once (Plan ruling 12). The removal is persisted in
// state.bands.removeDue first (the tick's removeNow does not write it), so it is done whatever
// happens next.

const BAND_TYPES = Object.freeze(['bands_on', 'bands_off', 'bands_remove_all']);
// What bands_on lifts (LIFTED_BY_BANDS_ON), the removal due a command writes (removalPatch: never in
// place of one bands_on cannot lift) and its shape (removalDue) live in src/bands/state.js, which the
// band step and a self-cross share (Task 14 fix round 1).

function validateBandCommand(type, b) {
  if (type === 'bands_on') {
    const extra = onlyKeys(b, ['on']);
    if (extra) return bad(`unknown field "${extra}"`);
    if (b.on !== undefined && b.on !== true) return bad('on: true turns paper bands on');
    return { ok: true, body: {} };
  }
  const extra = onlyKeys(b, type === 'bands_off' ? ['on', 'reason'] : ['reason']);
  if (extra) return bad(`unknown field "${extra}"`);
  if (type === 'bands_off' && b.on !== undefined && b.on !== false) return bad('on: false turns paper bands off');
  const why = reasonError(b.reason);
  if (why) return bad(why);
  return { ok: true, body: { reason: b.reason.trim() } };
}

// What a band command does to the state. bands_on sets the switch, clears any hold and a removal
// still due that it lifts (all listed in `cleared`); bands_off switches bands off and removes them,
// returning the capital; bands_remove_all removes them, keeps the capital, and holds placements until
// bands_on.
function planBandCommand(type, body, { state, at, by }) {
  const bs = bandsStateOf(state);
  if (type === 'bands_on') {
    const patch = { 'switches.bands': true, 'bands.hold': null };
    const cleared = [];
    if (!bs.on) cleared.push('bands_off');
    if (bs.hold) cleared.push(bs.hold.reason || 'hold');
    if (liftedByBandsOn(bs.removeDue)) {
      patch['bands.removeDue'] = null;
      if (!cleared.includes(bs.removeDue.reason)) cleared.push(bs.removeDue.reason);
    }
    return { patch, result: { cleared } };
  }
  if (type === 'bands_off') {
    return { patch: { 'switches.bands': false, ...removalPatch(state, 'bands_off', at, true) }, result: {}, bandRemoval: 'bands_off' };
  }
  return {
    patch: { 'bands.hold': { reason: 'bands_remove_all', at, by }, ...removalPatch(state, 'bands_remove_all', at, false) },
    result: {}, bandRemoval: 'bands_remove_all',
  };
}

module.exports = { BAND_TYPES, LIFTED_BY_BANDS_ON, validateBandCommand, planBandCommand, removalDue, removalPatch };
