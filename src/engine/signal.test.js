'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideSignal } = require('./signal');
const { STATE_TABLE } = require('./states');
const { NEUTRAL_SUGGEST } = require('../intel/merge');
const { STATE_ORDER } = require('./states');
const { loadConfig } = require('../config');
const { baselineParams, strategyOf } = require('../strategy/params');

const ENGINE = { refHalflifeMin: 30, edgeBps: 50, targetTokenPct: 50, minTradeQuote: '1', slippageBps: 50, deadlineSec: 60 };
const LIMITS = { maxTradePct: 5, maxTradeQuote: null, maxImpactBps: 100, maxWindowMoveBps: 300, maxVolumeSharePct: 20, maxNetBuyPct24h: 20, oppositeSideGapSec: 600, minTradeGapSec: 60, maxTradesPerHour: 20, maxDailyLossPct: 5, maxDrawdownPct: 15 };
const eff = (state = 'calm', suggest = {}) => ({ state, source: 'rules', reasons: [], suggest: { ...NEUTRAL_SUGGEST, ...suggest }, intelId: null });
// totalFee 10000 pips (1%): c = 0.02; EDGE_BPS 50: t = 0.025 in calm. Capital 1000 at 5% = 50 max.
const sig = (o = {}) => decideSignal({ mid: 0.95, ref: 1, totalFee: 10000, capitalQuote: 1000, tokenValueShare: 0.5, effective: eff(), engine: ENGINE, limits: LIMITS, ...o });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test('d, the cost floor and the threshold follow spec 5.1; a dip beyond t buys', () => {
  const s = sig();
  close(s.d, -0.05);
  close(s.t, 0.025);
  assert.equal(s.action, 'buy');
  assert.equal(s.sizeQuote, 50);
  assert.equal(s.state, 'calm');
});

test('inside the band it waits', () => {
  assert.equal(sig({ mid: 0.98 }).reason, 'inside_band');
  assert.equal(sig({ mid: 1.02 }).action, 'wait');
});

test('a rise beyond t sells', () => {
  const s = sig({ mid: 1.05 });
  assert.equal(s.action, 'sell');
  assert.equal(s.sizeQuote, 50);
});

test('size scales with |d| / 2t below a full step', () => {
  close(sig({ mid: 0.9625 }).sizeQuote, 37.5);
});

test('holding more than the target makes buying harder', () => {
  assert.equal(sig({ mid: 0.97, tokenValueShare: 0.75 }).action, 'wait');
  assert.equal(sig({ mid: 0.96, tokenValueShare: 0.75 }).action, 'buy');
  assert.equal(sig({ mid: 0.97 }).action, 'buy', 'at target the same dip buys');
});

test('holding less than the target makes selling harder', () => {
  assert.equal(sig({ mid: 1.03, tokenValueShare: 0.25 }).action, 'wait');
  assert.equal(sig({ mid: 1.03 }).action, 'sell');
});

test('the state multiplies the threshold and the size', () => {
  assert.equal(sig({ mid: 0.96, effective: eff('volatile') }).action, 'wait');
  const s = sig({ mid: 0.9, effective: eff('volatile') });
  assert.equal(s.action, 'buy');
  close(s.t, 0.05);
  close(s.sizeQuote, 25);
});

test('trending_down never buys, and Claude can switch sells off', () => {
  assert.equal(sig({ mid: 0.9, effective: eff('trending_down') }).reason, 'buys_off');
  assert.equal(sig({ mid: 1.1, effective: eff('calm', { allow_sells: false }) }).reason, 'sells_off');
});

test('manipulated and unknown wait whatever the deviation', () => {
  assert.equal(sig({ mid: 0.5, effective: eff('manipulated') }).reason, 'state_manipulated');
  assert.equal(sig({ mid: 0.5, effective: eff('unknown') }).reason, 'state_unknown');
});

test("Claude's suggest raises the threshold and shrinks the size", () => {
  assert.equal(sig({ mid: 0.96, effective: eff('calm', { threshold_mult: 2 }) }).action, 'wait');
  close(sig({ mid: 0.9, effective: eff('calm', { size_mult: 0.5 }) }).sizeQuote, 25);
});

test('MAX_TRADE_QUOTE caps the size, and a size below MIN_TRADE_QUOTE waits', () => {
  assert.equal(sig({ limits: { ...LIMITS, maxTradeQuote: 20 } }).sizeQuote, 20);
  assert.equal(sig({ mid: 0.9625, engine: { ...ENGINE, minTradeQuote: '40' } }).reason, 'below_min_trade');
});

test('no price or no capital waits', () => {
  assert.equal(sig({ mid: 0 }).reason, 'no_price');
  assert.equal(sig({ ref: null }).reason, 'no_price');
  assert.equal(sig({ capitalQuote: 0 }).reason, 'no_capital');
});

test('ref may be the state.ref object', () => {
  assert.equal(sig({ ref: { value: 1, blockTime: 0 } }).action, 'buy');
});

// ---- stage 2: the strategy version (spec 3.1) ----

// ENGINE's knobs and stage 1's table, as a strategy view; `learned` changes some of it.
const STAGE1 = { edgeBps: 50, targetTokenPct: 50, sizeScale: 1, table: STATE_TABLE };
const learned = (o = {}) => ({ ...STAGE1, ...o });

test('the baseline version decides exactly as stage 1 over a grid of markets, states, inventories and suggests', () => {
  const config = loadConfig({ MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5' });
  const strategy = strategyOf(baselineParams(config));
  let trades = 0;
  for (const mid of [0.8, 0.9, 0.95, 0.97, 0.99, 1, 1.01, 1.03, 1.05, 1.1, 1.2]) {
    for (const state of [...STATE_ORDER, 'sideways']) {
      for (const tokenValueShare of [0, 0.25, 0.5, 0.75, 1]) {
        for (const suggest of [{}, { threshold_mult: 2, size_mult: 0.5 }, { allow_buys: false }, { allow_sells: false }]) {
          const args = { mid, ref: 1, totalFee: 10000, capitalQuote: 1000, tokenValueShare, effective: eff(state, suggest), engine: config.engine, limits: LIMITS };
          const stage1 = decideSignal(args);
          assert.deepEqual(decideSignal({ ...args, strategy }), stage1, JSON.stringify({ mid, state, tokenValueShare, suggest }));
          if (stage1.action !== 'wait') trades += 1;
        }
      }
    }
  }
  assert.ok(trades > 100, `the grid reaches buys and sells (${trades})`);
});

test('a strategy\'s edgeBps and targetTokenPct replace the environment\'s', () => {
  assert.equal(sig({ mid: 0.97 }).action, 'buy', 'ENGINE: t = 2% + 50 bps');
  const s = sig({ mid: 0.97, strategy: learned({ edgeBps: 150 }) });
  assert.equal(s.reason, 'inside_band');
  close(s.t, 0.035);
  // A 25% target at a 50% share is a skew of 0.25: buying gets harder, as holding 75% at 50 does.
  assert.equal(sig({ mid: 0.97, strategy: learned({ targetTokenPct: 25 }) }).reason, 'inside_band');
  assert.equal(sig({ mid: 0.96, strategy: learned({ targetTokenPct: 25 }) }).action, 'buy');
  assert.equal(sig({ mid: 0.97, engine: { ...ENGINE, edgeBps: 150 }, strategy: STAGE1 }).action, 'buy', 'with a strategy, engine.edgeBps is not read');
});

test('sizeScale multiplies the size and can only shrink it', () => {
  close(sig({ strategy: learned({ sizeScale: 0.5 }) }).sizeQuote, 25);
  close(sig({ mid: 0.9625, strategy: learned({ sizeScale: 0.5 }) }).sizeQuote, 18.75);
  assert.equal(sig({ strategy: learned({ sizeScale: 2 }) }).sizeQuote, 50, 'above 1 counts as 1');
  assert.equal(sig({ strategy: learned({ sizeScale: undefined }) }).reason, 'below_min_trade', 'not a number: no trade');
  assert.equal(sig({ strategy: learned({ sizeScale: 0.01 }) }).reason, 'below_min_trade', '0.5 quote is under MIN_TRADE_QUOTE');
});

test('a strategy\'s table sets the learnable rows; manipulated and unknown never trade, whatever it says', () => {
  const table = {
    ...STATE_TABLE,
    calm: { thresholdMult: 1, sizeMult: 0.25, allowBuys: true, allowSells: false },
    trending_down: { thresholdMult: 1.5, sizeMult: 0.5, allowBuys: true, allowSells: true },
    manipulated: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true },
    unknown: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true },
  };
  const down = sig({ mid: 0.9, effective: eff('trending_down'), strategy: learned({ table }) });
  assert.equal(down.action, 'buy', 'stage 1 never buys in trending_down');
  close(down.t, 0.0375);
  close(down.sizeQuote, 25);
  close(sig({ strategy: learned({ table }) }).sizeQuote, 12.5);
  assert.equal(sig({ mid: 1.1, strategy: learned({ table }) }).reason, 'sells_off');
  assert.equal(sig({ mid: 0.5, effective: eff('manipulated'), strategy: learned({ table }) }).reason, 'state_manipulated');
  assert.equal(sig({ mid: 0.5, effective: eff('unknown'), strategy: learned({ table }) }).reason, 'state_unknown');
  const noThin = { ...table };
  delete noThin.thin;
  assert.equal(sig({ mid: 0.5, effective: eff('thin'), strategy: learned({ table: noThin }) }).reason, 'state_thin', 'a row the table lacks never trades');
});

// ---- cleanup task 2 ----
test('a null effective waits state_unknown instead of throwing', () => {
  const s = sig({ effective: null });
  assert.equal(s.action, 'wait');
  assert.equal(s.reason, 'state_unknown');
});

test('a sell capped by MAX_TRADE_QUOTE takes the state multiplier and size_mult', () => {
  const s = sig({ mid: 1.1, limits: { ...LIMITS, maxTradeQuote: 20 }, effective: eff('trending_up', { size_mult: 0.5 }) });
  assert.equal(s.action, 'sell');
  close(s.sizeQuote, 20 * STATE_TABLE.trending_up.sizeMult * 0.5);
});

test('a NaN token share never trades', () => {
  assert.equal(sig({ tokenValueShare: NaN }).reason, 'inside_band');
  assert.equal(sig({ mid: 0.9, tokenValueShare: NaN }).reason, 'inside_band');
});

test('zero fee and zero edge with mid equal to ref waits inside_band', () => {
  const s = sig({ mid: 1, totalFee: 0, strategy: learned({ edgeBps: 0 }) });
  assert.equal(s.t, 0);
  assert.equal(s.reason, 'inside_band');
});

// ---- Support mode (support spec 4.1, 4.2) ----
// The overlay at the spec's defaults. A 1% pool: the band is one fee plus 10 bps, 1.1%. The token
// share is at support mode's 60% target unless a test says otherwise, so the skew is 0.
const SUPPORT = Object.freeze({ bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });
const sup = (o = {}) => sig({ support: SUPPORT, tokenValueShare: 0.6, ...o });

test('support mode: on a 1% pool the band is one fee plus 10 bps (1.1%), against 2.5% without it', () => {
  close(sig({ mid: 0.985 }).t, 0.025);
  assert.equal(sig({ mid: 0.985 }).reason, 'inside_band');
  const s = sup({ mid: 0.985 });
  close(s.t, 0.011);
  assert.equal(s.action, 'buy');
  assert.equal(s.reason, 'd -1.50% beyond t 1.10%, skew 0.00, support mode');
  close(s.sizeQuote, 50 * (0.015 / 0.022));
});

test('support mode: the band never drops below one pool fee, whatever SUPPORT_BAND_FEE_MULT says', () => {
  close(sup({ support: { ...SUPPORT, bandFeeMult: 0.5 }, mid: 0.98 }).t, 0.011);
  close(sup({ support: { ...SUPPORT, bandFeeMult: 2, edgeBps: 0 }, mid: 0.98 }).t, 0.02);
  close(sup({ support: { ...SUPPORT, edgeBps: -50 }, mid: 0.98 }).t, 0.01, 'a negative edge cannot put the band under one fee');
});

test('support mode: a sale needs SUPPORT_SELL_MULT times the band, and is sized and reported on that threshold', () => {
  assert.equal(sup({ mid: 1.015 }).reason, 'inside_band', '1.5% is under 1.5 x 1.1%');
  const s = sup({ mid: 1.02 });
  assert.equal(s.action, 'sell');
  close(s.t, 0.0165);
  close(s.sizeQuote, 50 * (0.02 / 0.033));
  assert.match(s.reason, /beyond t 1\.65%, skew 0\.00, support mode$/);
  close(sup({ mid: 0.98 }).sizeQuote, 50 * (0.02 / 0.022));
});

test('support mode: the inventory target is SUPPORT_TARGET_TOKEN_PCT in the skew term', () => {
  // Half in the token: the skew is -0.1 against 60%, so a sale needs 1.2 x 1.65% = 1.98%.
  assert.equal(sup({ mid: 1.019, tokenValueShare: 0.5 }).reason, 'inside_band');
  assert.equal(sup({ mid: 1.02, tokenValueShare: 0.5 }).action, 'sell');
  // 70% in the token: the skew is +0.1, so a buy needs 1.2 x 1.1% = 1.32%.
  assert.equal(sup({ mid: 0.987, tokenValueShare: 0.7 }).reason, 'inside_band');
  assert.equal(sup({ mid: 0.986, tokenValueShare: 0.7 }).action, 'buy');
});

test('support mode: trending_down buys on 1.5x the band at half size; manipulated and unknown still never trade', () => {
  const down = eff('trending_down');
  assert.equal(sig({ mid: 0.95, effective: down }).reason, 'buys_off', 'today trending_down never buys');
  const s = sup({ mid: 0.95, effective: down });
  assert.equal(s.action, 'buy');
  close(s.t, 0.0165);
  close(s.sizeQuote, 25);
  assert.equal(sup({ mid: 1.05, effective: down }).action, 'sell');
  for (const st of ['manipulated', 'unknown']) assert.equal(sup({ mid: 0.5, effective: eff(st) }).reason, `state_${st}`);
});

test('support mode keeps the active version\'s other rows, and Claude\'s suggest can still only make it more careful', () => {
  const table = { ...STATE_TABLE, volatile: { thresholdMult: 3, sizeMult: 0.25, allowBuys: true, allowSells: false } };
  const strategy = { edgeBps: 50, targetTokenPct: 50, sizeScale: 1, table };
  const v = sup({ mid: 0.95, effective: eff('volatile'), strategy });
  assert.equal(v.action, 'buy');
  close(v.t, 0.033);
  close(v.sizeQuote, 50 * (0.05 / 0.066) * 0.25);
  assert.equal(sup({ mid: 1.1, effective: eff('volatile'), strategy }).reason, 'sells_off');
  const careful = sup({ mid: 0.95, effective: eff('calm', { threshold_mult: 2, size_mult: 0.5, allow_buys: false }) });
  close(careful.t, 0.022);
  assert.equal(careful.reason, 'buys_off');
});

test('support mode: the sell multiplier never drops below 1', () => {
  assert.equal(sup({ support: { ...SUPPORT, sellMult: 0.5 }, mid: 1.008 }).reason, 'inside_band', '0.8% is under the floored 1.1%');
});

test('support mode: a malformed overlay never trades below one fee and never buys on a rise', () => {
  for (const bad of [{ edgeBps: -50 }, { edgeBps: -1e6 }, { bandFeeMult: 0 }, { bandFeeMult: -3 }, { sellMult: -2 }]) {
    const o = { ...SUPPORT, ...bad };
    assert.ok(sup({ support: o, mid: 1.05 }).action !== 'buy', JSON.stringify(bad));
    assert.ok(sup({ support: o, mid: 1.005 }).action === 'wait', JSON.stringify(bad));
    assert.ok(sup({ support: o, mid: 0.995 }).action === 'wait', JSON.stringify(bad));
    assert.ok(sup({ support: o, mid: 0.9 }).t >= 0.01 - 1e-12, JSON.stringify(bad));
  }
  for (const bad of [{ bandFeeMult: NaN }, { edgeBps: NaN }, { bandFeeMult: undefined }, { edgeBps: undefined }, { targetTokenPct: undefined }]) {
    assert.equal(sup({ support: { ...SUPPORT, ...bad }, mid: 0.9 }).action, 'wait', JSON.stringify(bad));
    assert.equal(sup({ support: { ...SUPPORT, ...bad }, mid: 1.1 }).action, 'wait', JSON.stringify(bad));
  }
  for (const bad of [{ sellMult: NaN }, { sellMult: undefined }]) assert.equal(sup({ support: { ...SUPPORT, ...bad }, mid: 1.1 }).action, 'wait', JSON.stringify(bad));
});

test('support mode: a refused or too small sale reports the sell threshold', () => {
  const table = { ...STATE_TABLE, volatile: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: false } };
  const off = sup({ mid: 1.1, effective: eff('volatile'), strategy: { edgeBps: 50, targetTokenPct: 50, sizeScale: 1, table } });
  assert.equal(off.reason, 'sells_off');
  close(off.t, 0.0165);
  const small = sup({ mid: 1.0166, capitalQuote: 1 });
  assert.equal(small.reason, 'below_min_trade');
  close(small.t, 0.0165);
});
