'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('./checks');
const { riskCtx, ago, NOW_MS, BLOCK_TIME, E18 } = require('../../test/helpers/riskCtx');

const ok = (r, code) => {
  assert.equal(r.code, code);
  assert.equal(r.ok, true, r.detail);
};
const blocked = (r, code) => {
  assert.equal(r.code, code);
  assert.equal(r.ok, false, `expected ${code} to block`);
  assert.equal(typeof r.detail, 'string');
};
const sell = (o = {}) => ({ action: 'sell', ...o });
const pauses = (o) => ({ pauses: { operator: null, daily_loss: null, barred: null, claude: null, ...o } });

test('ORDER is the spec 5.2 order and every code has a function', () => {
  assert.deepEqual([...C.ORDER], ['paused', 'stale_data', 'anti_snipe', 'opposite_side_gap', 'min_trade_gap', 'trades_per_hour', 'trade_size', 'price_impact', 'window_move', 'volume_share', 'net_buy', 'balance', 'daily_loss', 'drawdown', 'state', 'band_in_range']);
  for (const code of C.ORDER) assert.equal(typeof C[code], 'function', code);
});

// paused
test('paused: passes with no pause, no kill and no Claude pause', () => {
  ok(C.paused(riskCtx()), 'paused');
});
test('paused: an operator pause, a kill, a daily-loss pause or a Claude pause blocks', () => {
  blocked(C.paused(riskCtx({ state: pauses({ operator: { reason: 'maintenance', at: new Date(NOW_MS), until: null } }) })), 'paused');
  blocked(C.paused(riskCtx({ state: { kill: { reason: 'drawdown', at: new Date(NOW_MS), by: 'agent' } } })), 'paused');
  blocked(C.paused(riskCtx({ state: pauses({ daily_loss: { reason: 'loss', at: new Date(NOW_MS), until: new Date(NOW_MS + 3600000) } }) })), 'paused');
  blocked(C.paused(riskCtx({ effective: { suggest: { pause_minutes: 15 } } })), 'paused');
});
test('paused: a pause whose until has passed no longer blocks', () => {
  ok(C.paused(riskCtx({ state: pauses({ barred: { reason: 'barred', at: new Date(NOW_MS - 7200000), until: new Date(NOW_MS - 3600000) } }) })), 'paused');
});

// stale_data
test('stale_data: a snapshot exactly 30 s old passes, 30.001 s blocks, none blocks', () => {
  ok(C.stale_data(riskCtx({ snapshotAt: new Date(NOW_MS - 30000) })), 'stale_data');
  blocked(C.stale_data(riskCtx({ snapshotAt: new Date(NOW_MS - 30001) })), 'stale_data');
  blocked(C.stale_data(riskCtx({ snapshotAt: null })), 'stale_data');
});
test('stale_data: a quote from another block than the latest read blocks', () => {
  blocked(C.stale_data(riskCtx({ proposal: { blockNumber: 4999 } })), 'stale_data');
});

// anti_snipe
test('anti_snipe: a buy passes once the window is over (until == block time, fees equal)', () => {
  ok(C.anti_snipe(riskCtx({ poolRead: { buyFee: 10000, totalFee: 10000, earlyBuyFeeUntil: BLOCK_TIME } })), 'anti_snipe');
});
test('anti_snipe: a buy fee one pip above the total blocks a buy', () => {
  blocked(C.anti_snipe(riskCtx({ poolRead: { buyFee: 10001 } })), 'anti_snipe');
});
test('anti_snipe: a buy cannot slip in on an equal fee reading while the window is still open', () => {
  blocked(C.anti_snipe(riskCtx({ poolRead: { buyFee: 10000, earlyBuyFeeUntil: BLOCK_TIME + 1 } })), 'anti_snipe');
});
test('anti_snipe: a missing fee reading blocks a buy; a sell inside the window passes', () => {
  blocked(C.anti_snipe(riskCtx({ poolRead: { buyFee: undefined } })), 'anti_snipe');
  ok(C.anti_snipe(riskCtx({ proposal: sell(), poolRead: { buyFee: 500000, earlyBuyFeeUntil: BLOCK_TIME + 900 } })), 'anti_snipe');
});

// opposite_side_gap
test('opposite_side_gap: a buy passes when the last sell landed exactly 600 s ago on chain', () => {
  ok(C.opposite_side_gap(riskCtx({ lastSellAt: ago(600) })), 'opposite_side_gap');
  ok(C.opposite_side_gap(riskCtx()), 'opposite_side_gap');
});
test('opposite_side_gap: 599 s blocks either way round, and a pending opposite trade blocks', () => {
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(599) })), 'opposite_side_gap');
  blocked(C.opposite_side_gap(riskCtx({ proposal: sell(), lastBuyAt: ago(599) })), 'opposite_side_gap');
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(0) })), 'opposite_side_gap');
});
test('opposite_side_gap: lowering or corrupting the limit cannot shorten the 600 s floor', () => {
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(599), limits: { oppositeSideGapSec: 60 } })), 'opposite_side_gap');
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(599), limits: { oppositeSideGapSec: NaN } })), 'opposite_side_gap');
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(599), limits: { oppositeSideGapSec: -1 } })), 'opposite_side_gap');
});
test('opposite_side_gap: a wall clock running ahead cannot open the gap; the chain clock decides', () => {
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(300), now: NOW_MS + 3_600_000 })), 'opposite_side_gap');
});
test('opposite_side_gap: a raised limit is honoured, a same-side trade is not its concern, no chain time blocks', () => {
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(1000), limits: { oppositeSideGapSec: 1200 } })), 'opposite_side_gap');
  ok(C.opposite_side_gap(riskCtx({ lastBuyAt: ago(1) })), 'opposite_side_gap');
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(5000), poolRead: { blockTime: undefined } })), 'opposite_side_gap');
});

// min_trade_gap
test('min_trade_gap: 60 s after any trade passes, 59 s blocks', () => {
  ok(C.min_trade_gap(riskCtx({ lastTradeAt: ago(60) })), 'min_trade_gap');
  ok(C.min_trade_gap(riskCtx()), 'min_trade_gap');
  blocked(C.min_trade_gap(riskCtx({ lastTradeAt: ago(59) })), 'min_trade_gap');
});

// trades_per_hour
test('trades_per_hour: 19 passes, 20 blocks, unknown blocks', () => {
  ok(C.trades_per_hour(riskCtx({ tradesLastHour: 19 })), 'trades_per_hour');
  blocked(C.trades_per_hour(riskCtx({ tradesLastHour: 20 })), 'trades_per_hour');
  blocked(C.trades_per_hour(riskCtx({ tradesLastHour: undefined })), 'trades_per_hour');
});

// trade_size
test('trade_size: exactly 5% of capital passes, a hair more blocks', () => {
  ok(C.trade_size(riskCtx({ proposal: { amountInQuote: 5 } })), 'trade_size');
  blocked(C.trade_size(riskCtx({ proposal: { amountInQuote: 5.0001 } })), 'trade_size');
});
test('trade_size: MAX_TRADE_QUOTE caps below the percentage; no capital blocks', () => {
  ok(C.trade_size(riskCtx({ proposal: { amountInQuote: 2 }, limits: { maxTradeQuote: 2 } })), 'trade_size');
  blocked(C.trade_size(riskCtx({ proposal: { amountInQuote: 3 }, limits: { maxTradeQuote: 2 } })), 'trade_size');
  blocked(C.trade_size(riskCtx({ capitalQuote: 0 })), 'trade_size');
});
test('trade_size: a pass names the cap that applies, MAX_TRADE_QUOTE when it is the lower', () => {
  const detail = (limits) => C.trade_size(riskCtx({ proposal: { amountInQuote: 1 }, limits })).detail;
  assert.equal(detail({ maxTradeQuote: null }), '1 of max 5');
  assert.equal(detail({ maxTradeQuote: 2 }), '1 of max 2 (MAX_TRADE_QUOTE)');
  assert.equal(detail({ maxTradeQuote: '2' }), '1 of max 2 (MAX_TRADE_QUOTE)');
  assert.equal(detail({ maxTradeQuote: 5 }), '1 of max 5');
  assert.equal(detail({ maxTradeQuote: 50 }), '1 of max 5');
});

// price_impact
test('price_impact: 100 bps passes, 100.01 blocks, unknown blocks', () => {
  ok(C.price_impact(riskCtx({ proposal: { impactBps: 100 } })), 'price_impact');
  blocked(C.price_impact(riskCtx({ proposal: { impactBps: 100.01 } })), 'price_impact');
  blocked(C.price_impact(riskCtx({ proposal: { impactBps: NaN } })), 'price_impact');
});

// window_move
test('window_move: 200 + 100 = 300 passes; 200 + 100.01 blocks', () => {
  ok(C.window_move(riskCtx({ ourImpact60mBps: 200, proposal: { impactBps: 100 } })), 'window_move');
  blocked(C.window_move(riskCtx({ ourImpact60mBps: 200, proposal: { impactBps: 100.01 } })), 'window_move');
});
test('window_move: small trades add up; at 300 even a 0.01 bps trade is blocked', () => {
  blocked(C.window_move(riskCtx({ ourImpact60mBps: 300, proposal: { impactBps: 0.01 } })), 'window_move');
});
test('window_move: a negative impact cannot offset the hour, and unknown history blocks', () => {
  blocked(C.window_move(riskCtx({ ourImpact60mBps: 310, proposal: { impactBps: -20 } })), 'window_move');
  blocked(C.window_move(riskCtx({ ourImpact60mBps: NaN })), 'window_move');
});

// volume_share
test('volume_share: exactly 20% of the hour including this trade passes; a hair more blocks', () => {
  ok(C.volume_share(riskCtx({ poolVol60mQuote: 400, ourVol60mQuote: 0, proposal: { amountInQuote: 100 } })), 'volume_share');
  blocked(C.volume_share(riskCtx({ poolVol60mQuote: 400, ourVol60mQuote: 0, proposal: { amountInQuote: 100.01 } })), 'volume_share');
});
test('volume_share: splitting into small trades does not help; our earlier volume counts', () => {
  blocked(C.volume_share(riskCtx({ poolVol60mQuote: 400, ourVol60mQuote: 90, proposal: { amountInQuote: 15 } })), 'volume_share');
});
test('volume_share: a pool with no other volume blocks any trade', () => {
  blocked(C.volume_share(riskCtx({ poolVol60mQuote: 0, ourVol60mQuote: 0, proposal: { amountInQuote: 0.01 } })), 'volume_share');
});
test('volume_share: a negative or unknown volume cannot shrink the share', () => {
  blocked(C.volume_share(riskCtx({ poolVol60mQuote: 400, ourVol60mQuote: -1000, proposal: { amountInQuote: 100 } })), 'volume_share');
  blocked(C.volume_share(riskCtx({ poolVol60mQuote: NaN })), 'volume_share');
});
test('volume_share: an inventory unwind sale is capped by its slices and floor, not by a quiet pool; only a sale, only on a true flag', () => {
  const quiet = { poolVol60mQuote: 0, ourVol60mQuote: 0 };
  const r = C.volume_share(riskCtx({ ...quiet, unwindSell: true, proposal: sell({ amountInQuote: 0.01 }) }));
  ok(r, 'volume_share');
  assert.match(r.detail, /inventory unwind/);
  blocked(C.volume_share(riskCtx({ ...quiet, unwindSell: true, proposal: { action: 'buy', amountInQuote: 0.01 } })), 'volume_share');
  blocked(C.volume_share(riskCtx({ ...quiet, unwindSell: 'true', proposal: sell({ amountInQuote: 0.01 }) })), 'volume_share');
  blocked(C.volume_share(riskCtx({ ...quiet, proposal: sell({ amountInQuote: 0.01 }) })), 'volume_share');
});

// net_buy
test('net_buy: a buy landing exactly on 20% of capital passes; 0.001 more blocks', () => {
  ok(C.net_buy(riskCtx({ capitalQuote: 1000, netBuy24hQuote: 150, proposal: { amountInQuote: 50 } })), 'net_buy');
  blocked(C.net_buy(riskCtx({ capitalQuote: 1000, netBuy24hQuote: 150, proposal: { amountInQuote: 50.001 } })), 'net_buy');
});
test('net_buy: at the cap even a tiny buy is blocked', () => {
  blocked(C.net_buy(riskCtx({ capitalQuote: 1000, netBuy24hQuote: 200, proposal: { amountInQuote: 0.0001 } })), 'net_buy');
});
test('net_buy: unknown history or no capital blocks a buy; a sell passes even far over the cap', () => {
  blocked(C.net_buy(riskCtx({ netBuy24hQuote: NaN })), 'net_buy');
  blocked(C.net_buy(riskCtx({ capitalQuote: 0 })), 'net_buy');
  ok(C.net_buy(riskCtx({ netBuy24hQuote: 10000, proposal: sell() })), 'net_buy');
});

// balance
test('balance: a native-quote buy passes while the gas reserve stays untouched, and blocks one wei into it', () => {
  ok(C.balance(riskCtx({ balances: { quoteRaw: E18 + 5n * 10n ** 16n } })), 'balance');
  blocked(C.balance(riskCtx({ balances: { quoteRaw: E18 + 5n * 10n ** 16n - 1n } })), 'balance');
});
test('balance: an ERC-20 quote buy needs the quote and HYPE for gas', () => {
  ok(C.balance(riskCtx({ quoteIsNative: false, balances: { quoteRaw: E18, hypeRaw: 5n * 10n ** 16n } })), 'balance');
  blocked(C.balance(riskCtx({ quoteIsNative: false, balances: { quoteRaw: E18, hypeRaw: 5n * 10n ** 16n - 1n } })), 'balance');
  blocked(C.balance(riskCtx({ quoteIsNative: false, balances: { quoteRaw: E18 - 1n } })), 'balance');
});
test('balance: a sell needs the tokens and HYPE for gas', () => {
  ok(C.balance(riskCtx({ proposal: sell({ amountInRaw: 1000n * E18 }), balances: { tokenRaw: 1000n * E18 } })), 'balance');
  blocked(C.balance(riskCtx({ proposal: sell({ amountInRaw: 1000n * E18 }), balances: { tokenRaw: 1000n * E18 - 1n } })), 'balance');
  blocked(C.balance(riskCtx({ proposal: sell(), balances: { quoteRaw: 0n } })), 'balance');
});

// daily_loss
test('daily_loss: -4.99% passes', () => {
  ok(C.daily_loss(riskCtx({ dayStartCapitalQuote: 100, capitalQuote: 95.01 })), 'daily_loss');
});
test('daily_loss: -5% blocks and pauses until 00:00 UTC', () => {
  const r = C.daily_loss(riskCtx({ dayStartCapitalQuote: 100, capitalQuote: 95 }));
  blocked(r, 'daily_loss');
  assert.deepEqual(r.effect, { pause: 'daily_loss', until: new Date(Date.UTC(2026, 11, 2)) });
});

// drawdown
test('drawdown: just above peak x 0.85 passes', () => {
  ok(C.drawdown(riskCtx({ peakCapitalQuote: 100, capitalQuote: 85.01 })), 'drawdown');
});
test('drawdown: at peak x 0.85 blocks and sets kill', () => {
  const r = C.drawdown(riskCtx({ peakCapitalQuote: 100, capitalQuote: 85 }));
  blocked(r, 'drawdown');
  assert.deepEqual(r.effect, { kill: true });
});

// state
test('state: a calm buy passes, and a trending_down sell passes', () => {
  ok(C.state(riskCtx()), 'state');
  ok(C.state(riskCtx({ proposal: sell(), effective: { state: 'trending_down' } })), 'state');
});
test('state: manipulated and unknown block; a buy in trending_down blocks; a side Claude switched off blocks', () => {
  blocked(C.state(riskCtx({ effective: { state: 'manipulated' } })), 'state');
  blocked(C.state(riskCtx({ proposal: sell(), effective: { state: 'unknown' } })), 'state');
  blocked(C.state(riskCtx({ effective: { state: 'trending_down' } })), 'state');
  blocked(C.state(riskCtx({ proposal: sell(), effective: { suggest: { allow_sells: false } } })), 'state');
});

test('state: with a strategy table, its rows decide which sides are on; manipulated and unknown still block', () => {
  const table = {
    calm: { thresholdMult: 1, sizeMult: 1, allowBuys: false, allowSells: true },
    trending_down: { thresholdMult: 1.5, sizeMult: 0.5, allowBuys: true, allowSells: true },
    manipulated: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true },
  };
  ok(C.state(riskCtx({ effective: { state: 'trending_down' }, stateTable: table })), 'state');
  blocked(C.state(riskCtx({ stateTable: table })), 'state');
  ok(C.state(riskCtx({ proposal: sell(), stateTable: table })), 'state');
  blocked(C.state(riskCtx({ effective: { state: 'manipulated' }, stateTable: table })), 'state');
  blocked(C.state(riskCtx({ effective: { state: 'thin' }, stateTable: table })), 'state');
  blocked(C.state(riskCtx({ effective: { state: 'trending_down', suggest: { allow_buys: false } }, stateTable: table })), 'state');
});

// band_in_range
test('band_in_range: stage 1 passes; the hook point blocks when a band covers the tick', () => {
  ok(C.band_in_range(riskCtx()), 'band_in_range');
  blocked(C.band_in_range(riskCtx({ bandInRange: true })), 'band_in_range');
});

// Fix round 1: malformed inputs block (the brief's rule: missing, NaN or malformed blocks)
const withState = (v) => Object.assign(riskCtx(), { state: v });

test('paused: a missing or non-object state blocks', () => {
  for (const v of [undefined, null, 'calm', 0, []]) blocked(C.paused(withState(v)), 'paused');
});

test('daily_loss: a missing, NaN, non-number or non-positive day-start blocks; only null means no day-start yet', () => {
  for (const v of [undefined, NaN, '100', true, 0, -5]) blocked(C.daily_loss(riskCtx({ dayStartCapitalQuote: v, capitalQuote: 95 })), 'daily_loss');
  ok(C.daily_loss(riskCtx({ dayStartCapitalQuote: null, capitalQuote: 95 })), 'daily_loss');
});

test('balance: a missing or empty gas reserve blocks; a bigint or decimal-string reserve is read', () => {
  blocked(C.balance(riskCtx({ gasReserveHype: undefined })), 'balance');
  blocked(C.balance(riskCtx({ gasReserveHype: '' })), 'balance');
  ok(C.balance(riskCtx({ gasReserveHype: 0n })), 'balance');
  ok(C.balance(riskCtx({ gasReserveHype: '50000000000000000' })), 'balance');
});

test('balance: a missing or non-boolean quoteIsNative blocks, even when quote and HYPE are one balance', () => {
  const same = { quoteRaw: 10n * E18, hypeRaw: 10n * E18 };
  blocked(C.balance(riskCtx({ quoteIsNative: undefined, balances: same, proposal: { amountInRaw: 10n * E18 } })), 'balance');
  blocked(C.balance(riskCtx({ quoteIsNative: 'true', balances: same, proposal: { amountInRaw: 10n * E18 } })), 'balance');
});

test('gap checks: a missing last-trade time blocks; null means no trade yet; 0, false and text are not times', () => {
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: undefined })), 'opposite_side_gap');
  blocked(C.min_trade_gap(riskCtx({ lastTradeAt: undefined })), 'min_trade_gap');
  for (const v of [0, false, 'yesterday']) {
    blocked(C.opposite_side_gap(riskCtx({ lastSellAt: v })), 'opposite_side_gap');
    blocked(C.min_trade_gap(riskCtx({ lastTradeAt: v })), 'min_trade_gap');
  }
  ok(C.min_trade_gap(riskCtx({ lastTradeAt: null })), 'min_trade_gap');
  ok(C.opposite_side_gap(riskCtx({ lastSellAt: null })), 'opposite_side_gap');
});

test('history counters: a blank, boolean or array value blocks; it is not zero', () => {
  for (const v of [' ', false, true, []]) {
    blocked(C.net_buy(riskCtx({ netBuy24hQuote: v })), 'net_buy');
    blocked(C.volume_share(riskCtx({ ourVol60mQuote: v })), 'volume_share');
    blocked(C.window_move(riskCtx({ ourImpact60mBps: v })), 'window_move');
    blocked(C.trades_per_hour(riskCtx({ tradesLastHour: v })), 'trades_per_hour');
  }
  ok(C.trades_per_hour(riskCtx({ tradesLastHour: '19' })), 'trades_per_hour');
});

// Fix round 2: a missing anti-snipe end time is unknown, not "window over"
test('anti_snipe: a buy with earlyBuyFeeUntil undefined or null blocks; a sell with it undefined passes', () => {
  blocked(C.anti_snipe(riskCtx({ poolRead: { earlyBuyFeeUntil: undefined } })), 'anti_snipe');
  blocked(C.anti_snipe(riskCtx({ poolRead: { earlyBuyFeeUntil: null } })), 'anti_snipe');
  ok(C.anti_snipe(riskCtx({ proposal: sell(), poolRead: { earlyBuyFeeUntil: undefined } })), 'anti_snipe');
});

// ---- cleanup task 2: fail closed ----
test('gap checks: a unix-seconds value or a Date before 1973 is an unknown time, not a 1970 epoch-ms time', () => {
  for (const v of [1_800_000_000, new Date(1_800_000_000)]) {
    const a = C.opposite_side_gap(riskCtx({ lastSellAt: v }));
    blocked(a, 'opposite_side_gap');
    assert.match(a.detail, /time unknown/);
    const b = C.min_trade_gap(riskCtx({ lastTradeAt: v }));
    blocked(b, 'min_trade_gap');
    assert.match(b.detail, /time unknown/);
  }
});
test('trade_size: an undefined MAX_TRADE_QUOTE blocks; null means no cap', () => {
  blocked(C.trade_size(riskCtx({ limits: { maxTradeQuote: undefined } })), 'trade_size');
  ok(C.trade_size(riskCtx({ limits: { maxTradeQuote: null } })), 'trade_size');
});
test('stale_data: a snapshot dated in the future blocks', () => {
  const r = C.stale_data(riskCtx({ snapshotAt: new Date(NOW_MS + 60_000) }));
  blocked(r, 'stale_data');
  assert.match(r.detail, /future/);
});
test('trades_per_hour and net_buy: a negative count or amount blocks', () => {
  blocked(C.trades_per_hour(riskCtx({ tradesLastHour: -5 })), 'trades_per_hour');
  blocked(C.net_buy(riskCtx({ proposal: { amountInQuote: -1 } })), 'net_buy');
});
test('daily_loss: with no time it blocks and writes no pause, breached or not', () => {
  const breached = C.daily_loss(riskCtx({ capitalQuote: 90, dayStartCapitalQuote: 100, now: undefined }));
  blocked(breached, 'daily_loss');
  assert.equal(breached.effect, undefined);
  const fine = C.daily_loss(riskCtx({ capitalQuote: 100, dayStartCapitalQuote: 100, now: undefined }));
  blocked(fine, 'daily_loss');
  assert.equal(fine.effect, undefined);
});
test('paused: a NaN or missing pause_minutes in a suggest blocks; 0 passes', () => {
  blocked(C.paused(riskCtx({ effective: { suggest: { pause_minutes: NaN } } })), 'paused');
  blocked(C.paused(riskCtx({ effective: { suggest: { pause_minutes: undefined } } })), 'paused');
  ok(C.paused(riskCtx({ effective: { suggest: { pause_minutes: 0 } } })), 'paused');
});

// ---- frontrun_guard (support spec 4.3) ----
const SUPPORT = Object.freeze({ bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });

const { priceMoveBps } = require('../market/price');

test('frontrun_guard: the same side\'s price move over 60 min plus this trade\'s, at most 80% of a round trip\'s fees (160 bps on a 1% pool)', () => {
  // this trade: 20 bps of slippage = 40.04 bps of move
  const own = priceMoveBps(20);
  ok(C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: 160 - own })), 'frontrun_guard'); // exactly at the limit
  const r = C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: 161 - own }));
  blocked(r, 'frontrun_guard');
  assert.match(r.detail, /price move/);
  assert.match(r.detail, /161\.00 bps > 160\.00/);
  ok(C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: 319 - own, poolRead: { totalFee: 20000 } })), 'frontrun_guard'); // a 2% pool: 320 bps
  ok(C.frontrun_guard(riskCtx({ support: { ...SUPPORT, frontrunPct: 100 }, sideMove60mBps: 199 - own })), 'frontrun_guard');
});

test('frontrun_guard: slippage that sums to 80 bps is about 160.6 bps of move and blocks on a 1% pool at 80%', () => {
  // history: 79 bps of slippage in one trade (its move, 158.62); this trade: 1 bp. The old rule summed 80 <= 160.
  const history = priceMoveBps(79);
  const r = C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: history, proposal: { impactBps: 1 } }));
  blocked(r, 'frontrun_guard');
  assert.match(r.detail, /160\.62 bps > 160\.00/);
  // just under: 78 bps then 1 bp = 156.61 + 2.0001 = 158.61
  const under = C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: priceMoveBps(78), proposal: { impactBps: 1 } }));
  ok(under, 'frontrun_guard');
  assert.match(under.detail, /^158\.61 of 160\.00 bps of price move/);
});

test('frontrun_guard: an unknown fee, setting, trade impact or same-side history blocks; a negative impact never offsets', () => {
  for (const over of [
    { poolRead: { totalFee: undefined } }, { poolRead: { totalFee: null } }, { sideMove60mBps: NaN }, { sideMove60mBps: undefined },
    { proposal: { impactBps: null } }, { support: { ...SUPPORT, frontrunPct: undefined } }, { support: null },
  ]) blocked(C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: 0, ...over })), 'frontrun_guard');
  ok(C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: -500, proposal: { impactBps: 79 } })), 'frontrun_guard'); // 158.62 of move
  blocked(C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: -500, proposal: { impactBps: 81 } })), 'frontrun_guard'); // 81 bps is 168.6 of move
});

test('frontrun_guard: the block message names the real cause (M3)', () => {
  const why = (over) => C.frontrun_guard(riskCtx({ support: SUPPORT, sideMove60mBps: 0, ...over })).detail;
  assert.match(why({ poolRead: { totalFee: undefined } }), /fee unknown/);
  assert.match(why({ poolRead: { totalFee: -1 } }), /fee unknown/);
  assert.match(why({ sideMove60mBps: NaN }), /impact history unknown/);
  assert.match(why({ proposal: { impactBps: null } }), /trade impact unknown/);
  assert.match(why({ support: null }), /frontrun setting missing/);
  assert.match(why({ support: { ...SUPPORT, frontrunPct: 0 } }), /frontrun setting missing/);
  assert.match(why({ sideMove60mBps: 500 }), /price move over 60 min would be 540\.04 bps > 160\.00/);
});

// The candle strategy's floor under the gap (config.minOppositeGapSec, carried by the context).
test('opposite_side_gap: the context\'s floor replaces the 600 s one, and a limit under it cannot shorten it', () => {
  ok(C.opposite_side_gap(riskCtx({ lastSellAt: ago(300), minOppositeGapSec: 180, limits: { oppositeSideGapSec: 300 } })), 'opposite_side_gap');
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(299), minOppositeGapSec: 180, limits: { oppositeSideGapSec: 300 } })), 'opposite_side_gap');
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(179), minOppositeGapSec: 180, limits: { oppositeSideGapSec: 1 } })), 'opposite_side_gap');
  ok(C.opposite_side_gap(riskCtx({ lastSellAt: ago(180), minOppositeGapSec: 180, limits: { oppositeSideGapSec: 1 } })), 'opposite_side_gap');
});
test('opposite_side_gap: a floor that is not a whole number of seconds of at least 1 is the 600 s', () => {
  for (const bad of [0, -5, 1.5, NaN, '180', null, undefined]) {
    blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(599), minOppositeGapSec: bad, limits: { oppositeSideGapSec: 1 } })), 'opposite_side_gap');
  }
});

// OUTSIDE_TRADES_BETWEEN (2026-12-08): past the gap, someone else must also have traded since our
// last trade of the other side, so the agent never trades both sides with nobody in between.
test('opposite_side_gap: past the gap, a buy needs OUTSIDE_TRADES_BETWEEN outside swaps since our last sell, a sell since our last buy', () => {
  const r = C.opposite_side_gap(riskCtx({ lastSellAt: ago(600), outsideTradesBetween: 1, outsideSwapsSinceOpposite: 1 }));
  ok(r, 'opposite_side_gap');
  assert.equal(r.detail, 'last sell 600 s ago, 1 outside trade since');
  const none = C.opposite_side_gap(riskCtx({ lastSellAt: ago(600), outsideSwapsSinceOpposite: 0 }));
  blocked(none, 'opposite_side_gap');
  assert.equal(none.detail, '0 outside trades since the last sell, 1 needed');
  const sold = C.opposite_side_gap(riskCtx({ proposal: sell(), lastBuyAt: ago(5000), outsideSwapsSinceOpposite: 0 }));
  blocked(sold, 'opposite_side_gap');
  assert.equal(sold.detail, '0 outside trades since the last buy, 1 needed');
  ok(C.opposite_side_gap(riskCtx({ proposal: sell(), lastBuyAt: ago(600), outsideSwapsSinceOpposite: 1 })), 'opposite_side_gap');
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(600), outsideTradesBetween: 3, outsideSwapsSinceOpposite: 2 })), 'opposite_side_gap');
  const three = C.opposite_side_gap(riskCtx({ lastSellAt: ago(600), outsideTradesBetween: 3, outsideSwapsSinceOpposite: 4 }));
  ok(three, 'opposite_side_gap');
  assert.equal(three.detail, 'last sell 600 s ago, 4 outside trades since');
});

test('opposite_side_gap: with no opposite trade yet the outside-trade rule passes; the time gap decides first, as before', () => {
  ok(C.opposite_side_gap(riskCtx({ lastSellAt: null, outsideSwapsSinceOpposite: null })), 'opposite_side_gap');
  ok(C.opposite_side_gap(riskCtx({ lastBuyAt: ago(1), outsideSwapsSinceOpposite: 0 })), 'opposite_side_gap', 'a same-side trade is not its concern');
  const early = C.opposite_side_gap(riskCtx({ lastSellAt: ago(599), outsideSwapsSinceOpposite: 5 }));
  blocked(early, 'opposite_side_gap');
  assert.equal(early.detail, 'last sell 599 s ago < 600 s');
  blocked(C.opposite_side_gap(riskCtx({ lastSellAt: ago(0), outsideSwapsSinceOpposite: 5 })), 'opposite_side_gap', 'a pending opposite trade still blocks');
});

test('opposite_side_gap: an unknown or malformed outside count, or OUTSIDE_TRADES_BETWEEN, fails closed', () => {
  for (const v of [undefined, null, NaN, -1, 1.5, '1', true, [1]]) {
    const r = C.opposite_side_gap(riskCtx({ lastSellAt: ago(600), outsideSwapsSinceOpposite: v }));
    blocked(r, 'opposite_side_gap');
    assert.equal(r.detail, 'outside trades since the last sell unknown', String(v));
  }
  for (const v of [undefined, null, 0, -1, 1.5, NaN, '1']) {
    const r = C.opposite_side_gap(riskCtx({ lastSellAt: ago(600), outsideTradesBetween: v, outsideSwapsSinceOpposite: 5 }));
    blocked(r, 'opposite_side_gap');
    assert.equal(r.detail, 'OUTSIDE_TRADES_BETWEEN unknown', String(v));
  }
});

// state, with Module B (Module B plan, Task 6; V2.0 8.3)
test('state: a side Module B\'s mode has off blocks, naming the mode; without moduleB nothing changes', () => {
  const B = (mode, buyFactor, sellFactor) => ({ mode, group: null, causes: [], buyFactor, sellFactor, tradeFromSec: null });
  const low = C.state(riskCtx({ moduleB: B('low', 0, 0) }));
  blocked(low, 'state');
  assert.equal(low.detail, 'buys are off (module B low)');
  ok(C.state(riskCtx({ moduleB: B('warmup', 0.5, 0.5) })), 'state');
  ok(C.state(riskCtx({ proposal: sell(), moduleB: B('high', 0, 1) })), 'state');
  const high = C.state(riskCtx({ proposal: sell(), moduleB: B('high', 0, 0) }));
  assert.equal(high.detail, 'sells are off (module B high)');
  for (const f of [NaN, '1', null, undefined, -1, 0]) blocked(C.state(riskCtx({ moduleB: B('normal', f, 1) })), 'state');
  assert.equal(C.state(riskCtx({ moduleB: B('nonsense', 0, 0) })).detail, 'buys are off (module B unknown)');
  assert.equal(C.state(riskCtx({ moduleB: 'x' })).detail, 'buys are off (module B unknown)');
  assert.deepEqual(C.state(riskCtx({ moduleB: null })), C.state(riskCtx()));
  assert.deepEqual(C.state(riskCtx({ moduleB: undefined })), C.state(riskCtx()));
  assert.equal(C.state(riskCtx({ moduleB: B('normal', 1, 1), effective: { state: 'manipulated' } })).detail, 'state manipulated', 'the existing tests come first');
});
