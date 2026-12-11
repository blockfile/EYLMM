'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { stepEpisode, restore, STATES, VERDICTS } = require('./moduleA');

// The trigger and the episode (Module A plan, Task 5; V2.0 9.2, 9.6, 9.7, 16.4). m('hh:mm') is the
// minute that closes at hh:mm on 2026-12-01; a step evaluates it at T = its end. The closes run from
// two days before 09:00. PRICE is V2.0 16.4's day: the 24 h high 150 at 09:00, 105 at 11:10, the
// low 96 at 11:28, 101 after, 100 from 17:10.
const DAY = Date.parse('2026-12-01T00:00:00Z') / 60000;
const m = (hhmm) => { const [h, mm] = hhmm.split(':').map(Number); return DAY + h * 60 + mm - 1; };
const FIRST = m('09:00') - 2 * 1440;
const S = Object.freeze({
  on: true, minAgeH: 24, fullAgeDays: 7, triggerMinPct: 30, severePct: 50, severeApprovalMin: 120, candidateMaxH: 6, reentryNewLowPct: 10,
  reentryCooldownH: 6, scorePass: 80, youngPass: 85, healthWaitMin: 60, timeframeWaitMin: 65, floorMissWait: false, costFloorK: 1,
  ownSellMaxPct: 10, exitSliceFlowPct: 50, ceilingPct: 25, ceilingMaxQuote: 10, positionCeilingPct: 100, tranche1Pct: 25, tranche2Pct: 25,
});
const CALM = Object.freeze({ paused: false, antiSnipe: false, manipulated: false });
const scores = (h, tf, s5Held = true, s6Held = true) => ({ health: { total: h }, timeframe: { total: tf, s5Held, s6Held } });
function PRICE(j) {
  if (j < m('09:00')) return 120;
  if (j === m('09:00')) return 150;
  if (j < m('11:10')) return 110;
  if (j === m('11:10')) return 105;
  if (j < m('11:28')) return 100;
  if (j === m('11:28')) return 96;
  if (j < m('17:10')) return 101;
  return 100;
}
// With the gates failing, the step gets no closes, as assess's unscored minute (Task 6) gives it.
function step(stored, hhmm, { price = PRICE, scores: sc = scores(85, 80), mid, ownShare = 0, flags = CALM, ageSec = 20 * 86400, settings = S, gatesOk = true } = {}) {
  const M = m(hhmm);
  const closes = [];
  if (gatesOk) for (let j = FIRST; j <= M; j += 1) closes.push(price(j));
  return stepEpisode({
    stored, T: (M + 1) * 60, M, closes, firstMinute: gatesOk ? FIRST : M, coverMinute: gatesOk ? FIRST : M + 1, gatesOk, scores: sc,
    mid: mid === undefined ? (gatesOk ? closes[closes.length - 1] : null) : mid, ownShare, flags, ageSec, settings,
  });
}
const secOf = (hhmm) => (m(hhmm) + 1) * 60;

test('V2.0 16.4: candidate 1 at 11:10 is rejected for its floor miss; 11:28 opens nothing; candidate 2 at 17:10 is ELIGIBLE', () => {
  const one = step(restore(null), '11:10', { scores: scores(70, 30, false, false) });
  assert.deepEqual([one.trigger.high, one.trigger.highMinute, one.trigger.close, one.trigger.d.toFixed(2), one.trigger.opened, one.trigger.reasons], [150, m('09:00'), 105, '0.30', true, []]);
  assert.deepEqual(one.change, { from: 'candidate', to: 'rejected', reason: 'floor_miss' });
  assert.deepEqual([one.verdict, one.episode.id, one.episode.endReason, one.episode.severe], ['rejected', 1, 'floor_miss', false]);
  assert.deepEqual(one.next, { episodeCount: 1, episode: null, lastEnded: { id: 1, endedSec: secOf('11:10'), endMinute: m('11:10'), low: 105, triggerMinute: m('11:10'), lowFinal: true } });
  const two = step(one.next, '11:28');
  assert.deepEqual([two.verdict, two.trigger.opened, two.trigger.reasons, two.trigger.dmax.toFixed(2)], ['none', false, ['reentry_blocked'], '0.36'], '96 is not 10% under 105 (94.5)');
  const three = step(two.next, '17:10');
  assert.deepEqual([three.verdict, three.episode.id, three.episode.severe, three.trigger.d.toFixed(3), three.episode.dmax.toFixed(2)], ['eligible', 2, false, '0.333', '0.36']);
  assert.deepEqual(three.change, { from: 'candidate', to: 'eligible', reason: null });
  assert.deepEqual([three.blocks, three.vetoes, three.mark, three.young, three.episode.eligibleSec], [[], [], 80, false, secOf('17:10')]);
});

test('A_FLOOR_MISS_WAIT true: candidate 1 waits, is scored each minute, and expires at 17:10, 6 h after its trigger (V2.0 16.4)', () => {
  const wait = { ...S, floorMissWait: true };
  const one = step(restore(null), '11:10', { scores: scores(70, 30, false, false), settings: wait });
  assert.deepEqual([one.verdict, one.change, one.blocks], ['wait', { from: 'candidate', to: 'wait', reason: null }, ['s5_failed', 's6_failed']]);
  const mid = step(one.next, '14:00', { scores: scores(70, 30, false, false), settings: wait });
  assert.deepEqual([mid.verdict, mid.change, mid.trigger, mid.episode.low], ['wait', null, null, 96]);
  const end = step(mid.next, '17:10', { settings: wait });
  assert.deepEqual([end.verdict, end.change, end.trigger], ['expired', { from: 'wait', to: 'expired', reason: 'window_over' }, null]);
  assert.deepEqual(end.next.lastEnded, { id: 1, endedSec: secOf('17:10'), endMinute: m('17:10'), low: 96, triggerMinute: m('11:10'), lowFinal: true });
});

test('an episode that expires with no data keeps a provisional low; the next minute with data re-reads it, so re-entry measures from the true low (V2.0 9.2)', () => {
  const wait = { ...S, floorMissWait: true };
  const price = (j) => (j === m('16:00') ? 80 : j > m('17:10') ? 85 : PRICE(j));
  const one = step(restore(null), '11:10', { price, scores: scores(70, 30, false, false), settings: wait });
  const mid = step(one.next, '14:00', { price, scores: scores(70, 30, false, false), settings: wait });
  const end = step(mid.next, '17:10', { price, settings: wait, gatesOk: false, scores: null });
  assert.deepEqual([end.verdict, end.change.reason], ['expired', 'window_over']);
  assert.deepEqual(end.next.lastEnded, { id: 1, endedSec: secOf('17:10'), endMinute: m('17:10'), low: 96, triggerMinute: m('11:10'), lowFinal: false }, 'the 16:00 close of 80 was never read');
  const after = step(end.next, '17:20', { price, settings: wait });
  assert.deepEqual([after.verdict, after.trigger.reasons], ['none', ['reentry_blocked']], '85 is 10% under 96, but not under 80');
  assert.deepEqual([after.next.lastEnded.low, after.next.lastEnded.lowFinal], [80, true]);
});

test('the trigger: D 29.9% opens nothing, 30% opens a candidate; Dmax 50% is not severe, 50.1% is (V2.0 9.2)', () => {
  const fall = (close, low = close) => (j) => (j < m('09:00') ? 90 : j === m('09:00') ? 100 : j === m('10:00') ? low : close);
  const at = (price) => step(restore(null), '10:30', { price });
  const a = at(fall(70.1));
  assert.deepEqual([a.verdict, a.trigger.reasons, a.trigger.d.toFixed(3)], ['none', ['drawdown_under_trigger'], '0.299']);
  assert.deepEqual([at(fall(70)).verdict, at(fall(70)).episode.id], ['eligible', 1]);
  const c = at(fall(60, 50));
  assert.deepEqual([c.verdict, c.episode.severe, c.trigger.dmax], ['eligible', false, 0.5]);
  const d = at(fall(60, 49.9));
  assert.deepEqual([d.verdict, d.episode.severe, d.episode.severeSec, d.change], ['severe', true, secOf('10:30'), { from: 'candidate', to: 'severe', reason: null }]);
});

test('no candidate on a flat pool (quiet minutes carry the close) or after one 13% dump (V2.0 16.2, 16.3)', () => {
  const flat = step(restore(null), '12:00', { price: () => 100 });
  assert.deepEqual([flat.verdict, flat.trigger.d, flat.trigger.highMinute, flat.trigger.reasons], ['none', 0, m('12:00'), ['drawdown_under_trigger']]);
  const dump = step(restore(null), '12:00', { price: (j) => (j < m('11:00') ? 100 : 87) });
  assert.deepEqual([dump.verdict, dump.trigger.d.toFixed(2), dump.trigger.reasons], ['none', '0.13', ['drawdown_under_trigger']]);
});

test('our own sells: over A_OWN_SELL_MAX_PCT of the sells since the high, no candidate, and a block on an open one (V2.0 9.2 rule 5, 9.6)', () => {
  assert.deepEqual(step(restore(null), '11:10', { ownShare: 0.11 }).trigger.reasons, ['own_sells']);
  const open = step(restore(null), '11:10', { ownShare: 0.1 });
  assert.equal(open.verdict, 'eligible', '10% is at most 10%');
  const later = step(open.next, '11:12', { ownShare: 0.11 });
  assert.deepEqual([later.verdict, later.blocks, later.change], ['wait', ['own_sells'], { from: 'eligible', to: 'wait', reason: null }]);
});

test('the marks: 80 and 80 pass; 79 waits; a Timeframe of 64 is a floor miss; 60 and 65 sit on the floors and wait (V2.0 9.6)', () => {
  const verdict = (h, tf) => { const r = step(restore(null), '11:10', { scores: scores(h, tf) }); return [r.verdict, r.episode.endReason]; };
  assert.deepEqual(verdict(80, 80), ['eligible', null]);
  assert.deepEqual(verdict(79, 80), ['wait', null]);
  assert.deepEqual(verdict(80, 64), ['rejected', 'floor_miss']);
  assert.deepEqual(verdict(59, 90), ['rejected', 'floor_miss']);
  assert.deepEqual(verdict(60, 65), ['wait', null]);
});

test('a second decline inside an open episode: the episode low follows it, and Dmax past 50% makes it SEVERE for good (V2.0 9.2)', () => {
  const price = (j) => (j < m('09:00') ? 90 : j === m('09:00') ? 100 : j < m('10:00') ? 70 : j < m('10:30') ? 49 : 60);
  const one = step(restore(null), '09:59', { price });
  assert.deepEqual([one.verdict, one.episode.low], ['eligible', 70]);
  const two = step(one.next, '10:10', { price });
  assert.deepEqual([two.verdict, two.episode.low, two.episode.severe, two.change], ['severe', 49, true, { from: 'eligible', to: 'severe', reason: null }]);
  const three = step(two.next, '10:40', { price });
  assert.deepEqual([three.verdict, three.episode.low, three.episode.severe, three.episode.severeSec], ['severe', 49, true, secOf('10:10')]);
});

test('re-entry: a close 10% under the ended episode\'s low, or 6 h since it ended (V2.0 9.2)', () => {
  const ended = step(restore(null), '11:10', { scores: scores(70, 30, false, false) }).next;
  const after = (c) => (j) => (j <= m('11:10') ? PRICE(j) : c);
  assert.deepEqual(step(ended, '13:10', { price: after(94.6) }).trigger.reasons, ['reentry_blocked']);
  const lower = step(ended, '13:10', { price: after(94.5) });
  assert.deepEqual([lower.verdict, lower.episode.id], ['eligible', 2]);
  assert.deepEqual(step(ended, '17:09', { price: after(101) }).trigger.reasons, ['reentry_blocked']);
  assert.equal(step(ended, '17:10', { price: after(101) }).verdict, 'eligible');
});

test('a severe episode with no approval is rejected 120 minutes after the flag, not at 119; the clock runs without data (V2.0 9.2, 9.6)', () => {
  const price = (j) => (j < m('09:00') ? 90 : j === m('09:00') ? 100 : 45);
  const one = step(restore(null), '10:00', { price });
  assert.deepEqual([one.verdict, one.episode.severeSec], ['severe', secOf('10:00')]);
  assert.equal(step(one.next, '11:59', { price }).verdict, 'severe');
  const late = step(one.next, '12:00', { price });
  assert.deepEqual([late.verdict, late.change, late.next.episode], ['rejected', { from: 'severe', to: 'rejected', reason: 'severe_timeout' }, null]);
  const blind = step(one.next, '12:00', { price, gatesOk: false, scores: null });
  assert.deepEqual([blind.verdict, blind.change.reason, blind.trigger], ['rejected', 'severe_timeout', null]);
});

test('young tokens: no trigger under A_MIN_AGE_H; A_YOUNG_PASS from 24 h; A_SCORE_PASS from A_FULL_AGE_DAYS (V2.0 9.7)', () => {
  const H = 3600;
  for (const ageSec of [2 * H, 24 * H - 60, null]) {
    const r = step(restore(null), '11:10', { ageSec });
    assert.deepEqual([r.verdict, r.trigger.reasons, r.young, r.mark], ['none', ['too_young'], true, 85], String(ageSec));
  }
  const day = step(restore(null), '11:10', { ageSec: 24 * H });
  assert.deepEqual([day.verdict, day.young, day.mark], ['wait', true, 85], 'Timeframe 80 is under the young mark');
  // V2.0 14.1: at 3 days, a Timeframe of 76 of 90 points is 84.4, under the young mark of 85: WAIT.
  const three = step(restore(null), '11:10', { ageSec: 3 * 86400, scores: scores(90, (76 * 100) / 90) });
  assert.deepEqual([three.verdict, three.mark, three.young], ['wait', 85, true]);
  assert.equal(step(restore(null), '11:10', { ageSec: 3 * 86400, scores: scores(90, 84.96) }).verdict, 'wait', 'shown as 85.0, compared unrounded (V2.0 9.7)');
  assert.equal(step(restore(null), '11:10', { ageSec: 3 * 86400, scores: scores(76, 90) }).verdict, 'wait', 'a Health of 76 is under the young mark too');
  assert.equal(step(restore(null), '11:10', { ageSec: 3 * 86400, scores: scores(85, 88.9) }).verdict, 'eligible');
  const full = step(restore(null), '11:10', { ageSec: 7 * 86400 });
  assert.deepEqual([full.verdict, full.young, full.mark], ['eligible', false, 80]);
});

test('a pause holds the state, the anti-snipe fee blocks, a manipulated market vetoes, and failed gates hold it (V2.0 9.2, 9.6)', () => {
  const open = step(restore(null), '11:10');
  const paused = step(open.next, '11:11', { flags: { ...CALM, paused: true }, scores: scores(10, 10) });
  assert.deepEqual([paused.verdict, paused.blocks, paused.change], ['eligible', ['paused'], null]);
  assert.deepEqual(step(restore(null), '11:10', { flags: { ...CALM, paused: true } }).trigger.reasons, ['paused']);
  const snipe = step(open.next, '11:11', { flags: { ...CALM, antiSnipe: true } });
  assert.deepEqual([snipe.verdict, snipe.blocks], ['wait', ['anti_snipe']]);
  const veto = step(open.next, '11:11', { flags: { ...CALM, manipulated: true } });
  assert.deepEqual([veto.verdict, veto.vetoes, veto.change], ['rejected', ['manipulated'], { from: 'eligible', to: 'rejected', reason: 'manipulated' }]);
  const blind = step(open.next, '11:11', { gatesOk: false, scores: null });
  assert.deepEqual([blind.verdict, blind.change, blind.trigger, blind.next.episode.state], ['eligible', null, null, 'eligible']);
  assert.ok(VERDICTS.includes('none') && STATES.every((s) => VERDICTS.includes(s)));
});

test('restore: a stored episode survives a restart as it was; anything else starts clean', () => {
  const open = step(restore(null), '11:10').next;
  assert.deepEqual(restore(JSON.parse(JSON.stringify(open))), open);
  assert.deepEqual(restore(null), { episodeCount: 0, episode: null, lastEnded: null });
  assert.deepEqual(restore({ episodeCount: 'x', episode: { id: 1, state: 'open' }, lastEnded: 7 }), { episodeCount: 0, episode: null, lastEnded: null });
  assert.equal(restore({ episodeCount: 0, episode: open.episode }).episodeCount, 1, 'never below a stored id');
  assert.equal(restore({ episode: { ...open.episode, state: 'rejected' } }).episode, null, 'an ended episode is not open');
  assert.deepEqual(restore({ lastEnded: { id: 3, endedSec: 600, endMinute: 9, low: 1.5 } }).lastEnded, { id: 3, endedSec: 600, endMinute: 9, low: 1.5, triggerMinute: 9, lowFinal: true }, 'the two newer fields default');
});
