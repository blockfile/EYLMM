'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { riskCtx, NOW_MS, BLOCK_TIME, E18 } = require('../../test/helpers/riskCtx');
const { insertTrade } = require('../db/trades');
const { priceMoveBps } = require('../market/price');
const { checkProposal } = require('./checkContext');

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => { await db.collection('trades').deleteMany({}); });

const SUPPORT = Object.freeze({ bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });
let nextDecision = 1;
const trade = (o) => ({ mode: 'paper', decisionId: (nextDecision += 1), side: 'buy', status: 'filled', blockNumber: 1, blockTime: BLOCK_TIME - 600, amountInRaw: String(E18), amountOutRaw: '0', quoteRaw: String(E18), tokenRaw: '0', price: 1, expectedOutRaw: '0', minOutRaw: '0', slippageBps: 0, impactBps: 0, feeRaw: '0', gasWei: '0', txHash: null, at: new Date(), ...o });

// checkProposal on the riskCtx's proposal, with `action` and `impactBps` overridden; the guard's result.
async function guard(action, impactBps) {
  const c = riskCtx({ proposal: { action, impactBps } });
  const results = await checkProposal({
    db, config: { gas: { reserveHype: c.gasReserveHype } }, poolInfo: { quoteDecimals: 18, quoteIsNative: true }, mode: 'paper',
    read: c.poolRead, readAt: NOW_MS, now: () => NOW_MS, proposal: c.proposal, limits: c.limits, state: c.state, effective: c.effective,
    capitalQuote: c.capitalQuote, portfolio: { peakCapitalQuote: 100, dayStartCapitalQuote: 100 }, balances: c.balances, stateTable: undefined, support: SUPPORT,
  });
  return results.results.find((r) => r.code === 'frontrun_guard');
}

test('checkProposal measures the proposal\'s own side for frontrun_guard (M1)', async () => {
  // buys in the hour: 70 bps of slippage = 140.49 bps of move; a 10 bps buy adds 20.01 -> 160.50 > 160
  await insertTrade(db, trade({ side: 'buy', impactBps: 70 }));
  const buy = await guard('buy', 10);
  assert.equal(buy.ok, false, 'buy history at the limit blocks a buy');
  assert.match(buy.detail, /price move over 60 min would be 160\.50 bps > 160\.00/);
  assert.equal((await guard('sell', 10)).ok, true, 'a sell does not see the buys');
});

test('checkProposal: a buy proposal with only sell history passes', async () => {
  await insertTrade(db, trade({ side: 'sell', impactBps: 70 }));
  const r = await guard('buy', 10);
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, new RegExp(`^${priceMoveBps(10).toFixed(2)} of 160\.00`));
  assert.equal((await guard('sell', 10)).ok, false, 'a sell sees the sell history');
});
