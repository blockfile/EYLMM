'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideCandle } = require('./candleSignal');
const { candleCases, encode } = require('../../test/helpers/candleCorpus');
const GOLDEN = require('../../test/fixtures/candleSignal.golden.json');

// Modes off changes nothing (Module B plan, Task 6). test/fixtures/candleSignal.golden.json holds
// decideCandle's answers to the 400 fixed cases of test/helpers/candleCorpus.js as written at
// 965c7c2, before Module B. They must stay byte for byte, with moduleB left out, null, or neutral
// (NORMAL, both factors 1, no trade-from time).
const NEUTRAL = Object.freeze({ mode: 'normal', group: null, causes: Object.freeze([]), buyFactor: 1, sellFactor: 1, tradeFromSec: null });

test('modes off or neutral: decideCandle answers the 400 fixed cases byte for byte as before Module B', () => {
  const cases = candleCases();
  assert.equal(cases.length, 400);
  assert.equal(GOLDEN.length, 400);
  cases.forEach((c, i) => {
    const want = JSON.stringify(GOLDEN[i]);
    assert.equal(encode(decideCandle(c)), want, `case ${i}, moduleB left out`);
    assert.equal(encode(decideCandle({ ...c, moduleB: null })), want, `case ${i}, moduleB null`);
    assert.equal(encode(decideCandle({ ...c, moduleB: NEUTRAL })), want, `case ${i}, moduleB neutral`);
  });
});

test('the fixed cases reach buys, sells, 20 kinds of wait and the depth cap', () => {
  assert.deepEqual([...new Set(GOLDEN.map((r) => r.action))].sort(), ['buy', 'sell', 'wait']);
  const waits = new Set(GOLDEN.filter((r) => r.action === 'wait').map((r) => r.reason));
  assert.ok(waits.size >= 20, [...waits].join(', '));
  assert.ok(GOLDEN.some((r) => r.depthCapQuote !== undefined));
});

test('in every mode, with any factor or trade-from time, Module B never adds a trade nor grows one', () => {
  const variants = [];
  for (const mode of ['emergency', 'risk', 'sell_off', 'warmup', 'high', 'low', 'normal']) {
    for (const [buyFactor, sellFactor] of [[0, 0], [0, 1], [1, 0], [0.5, 0.5], [1, 1], [2, 2], [NaN, -1]]) {
      for (const tradeFromSec of [null, 97 * 60, 99 * 60, 100 * 60]) variants.push({ mode, group: null, causes: [], buyFactor, sellFactor, tradeFromSec });
    }
  }
  candleCases().forEach((c, i) => {
    const off = decideCandle(c);
    for (const b of variants) {
      const on = decideCandle({ ...c, moduleB: b });
      if (on.action === 'wait') continue;
      assert.equal(on.action, off.action, `case ${i}: ${JSON.stringify(b)}`);
      assert.ok(on.sizeQuote <= off.sizeQuote, `case ${i}: ${on.sizeQuote} > ${off.sizeQuote} with ${JSON.stringify(b)}`);
      // A shrunk trade carries the trade it shrank, which the tick checks first (Task 8).
      if (on.sizeQuote < off.sizeQuote) assert.deepEqual(on.full, { sizeQuote: off.sizeQuote, reason: off.reason }, `case ${i}: ${JSON.stringify(b)}`);
      else assert.equal(on.full, undefined, `case ${i}: ${JSON.stringify(b)}`);
    }
  });
});
