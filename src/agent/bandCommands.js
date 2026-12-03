'use strict';
const { reasonError } = require('./commandShared');
const { bandsStateOf } = require('../bands/state');

// The band commands (stage 3 spec §A10.4), validated and planned for commands.js: bands_on and
// bands_off (POST /api/operator/bands), bands_remove_all (POST /api/operator/bands/remove-all). They
// apply under a kill. A plan that removes the bands names the removal in `bandRemoval`, and
// applyCommands asks the tick to post it at once (Plan ruling 12). The removal is persisted in
// state.bands.removeDue first (the tick's removeNow does not write it), so it is done whatever
// happens next.

const BAND_TYPES = Object.freeze(['bands_on', 'bands_off', 'bands_remove_all']);
// The removals bands_on lifts (Task 14 amendment): bands_off's, and those of the holds it clears
// (bands_remove_all, a self-cross; 'hold' is removalTrigger's name for a hold with no reason). One
// still due is cleared with them, or the bands would be removed after the operator turned them back
// on. Every other removal (a pause's, a kill's, a market state's, an unvalued book's, a cap of 0, an
// unusable pool's) is not bands_on's to drop.
const LIFTED_BY_BANDS_ON = Object.freeze(['bands_off', 'bands_remove_all', 'self_cross', 'hold']);
const bad = (message) => ({ ok: false, status: 400, code: 'bad_request', message });
const extraKey = (b, keys) => Object.keys(b).find((k) => !keys.includes(k));

function validateBandCommand(type, b) {
  if (type === 'bands_on') {
    const extra = extraKey(b, ['on']);
    if (extra) return bad(`unknown field "${extra}"`);
    if (b.on !== undefined && b.on !== true) return bad('on: true turns paper bands on');
    return { ok: true, body: {} };
  }
  const extra = extraKey(b, type === 'bands_off' ? ['on', 'reason'] : ['reason']);
  if (extra) return bad(`unknown field "${extra}"`);
  if (type === 'bands_off' && b.on !== undefined && b.on !== false) return bad('on: false turns paper bands off');
  const why = reasonError(b.reason);
  if (why) return bad(why);
  return { ok: true, body: { reason: b.reason.trim() } };
}

// A removal due (spec §A9): why, when, and whether the capital goes back once nothing is counted.
const removalDue = (reason, at, returnCapital) => ({ reason, at, alertedAt: null, returnCapital });

// What a command that removes every band writes to removeDue: its own removal, unless one bands_on
// cannot lift is already due. That one stays (it removes every band too), so a bands_on after this
// command cannot drop it along with this command's. → a state patch.
function removalPatch(state, reason, at, returnCapital) {
  const { removeDue } = bandsStateOf(state);
  if (removeDue && !LIFTED_BY_BANDS_ON.includes(removeDue.reason)) return {};
  return { 'bands.removeDue': removalDue(reason, at, returnCapital) };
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
    if (bs.removeDue && LIFTED_BY_BANDS_ON.includes(bs.removeDue.reason)) {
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
