'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { explainRefusal, decodeRevert } = require('./errors');
const { RpcError } = require('../rpc/client');
const { ALL_ERRORS } = require('./abi');

const refusal = (data) => new RpcError({ code: -32005, message: 'refused', data });

test('rate and capacity refusals wait retryAfter seconds', () => {
  for (const montra of ['limit', 'busy', 'nodes', 'in-flight', 'budget', 'paused']) {
    const r = explainRefusal(refusal({ montra, retryAfter: 7 }));
    assert.equal(r.action, 'wait', montra);
    assert.equal(r.retryAfterSec, 7);
  }
  assert.equal(explainRefusal(refusal({ montra: 'busy' })).retryAfterSec, 5);
  assert.equal(explainRefusal(new RpcError({ code: 429, data: { retryAfter: 3 } })).action, 'wait');
});

test('nonce refusals', () => {
  assert.deepEqual(pick(explainRefusal(refusal({ montra: 'nonce-low', next: 12 }))), { action: 'use-next', next: 12 });
  assert.deepEqual(pick(explainRefusal(refusal({ montra: 'nonce-high', next: '0x0c' }))), { action: 'use-next', next: 12 });
  assert.equal(explainRefusal(refusal({ montra: 'nonce-pending' })).action, 'never-resend');
  assert.deepEqual(pick(explainRefusal(refusal({ montra: 'nonce-blocked', next: 4 }))), { action: 'resign-next', next: 4 });
});

test('not-posted means reconcile before anything else', () => {
  assert.equal(explainRefusal(refusal({ montra: 'not-posted' })).action, 'reconcile');
});

test('a bare -32003 (sending switched off, docs 2218) is a definitive refusal, not unknown', () => {
  for (const data of [undefined, null, {}, { other: 1 }]) {
    const r = explainRefusal(new RpcError({ code: -32003, message: 'sending is off', data }));
    assert.equal(r.action, 'off', JSON.stringify(data));
    assert.equal(r.code, 'off');
  }
  // -32003 with data.montra is still read by its code: scope stays permanent.
  assert.equal(explainRefusal(new RpcError({ code: -32003, data: { montra: 'scope' } })).action, 'permanent');
  // Other codes with no data stay unknown (maybe posted).
  assert.equal(explainRefusal(new RpcError({ code: -32603, message: 'internal error' })).action, 'unknown');
});

test('fee-low carries the fee needed', () => {
  const r = explainRefusal(refusal({ montra: 'fee-low', need: '0x77359400' }));
  assert.equal(r.action, 'raise-fee');
  assert.equal(r.need, 2_000_000_000n);
});

test('funds, permanent and barred', () => {
  assert.equal(explainRefusal(refusal({ montra: 'funds' })).action, 'funds');
  for (const montra of ['scope', 'invalid', 'contract-sender', 'guard', 'gas-limit', 'gas-low']) assert.equal(explainRefusal(refusal({ montra })).action, 'permanent');
  assert.match(explainRefusal(refusal({ montra: 'gas-low' })).message, /gas limit/i);
  assert.equal(explainRefusal(refusal({ montra: 'barred' })).action, 'barred');
});

test('a simulated revert is decoded by selector', () => {
  const data = ALL_ERRORS.encodeErrorResult('TooLittleReceived', ALL_ERRORS.getError('TooLittleReceived').inputs.map(defaultFor));
  const r = explainRefusal(new RpcError({ code: 3, message: 'execution reverted', data }));
  assert.equal(r.action, 'revert');
  assert.equal(r.revert.name, 'TooLittleReceived');
  assert.match(r.message, /minimum/i);
  assert.equal(decodeRevert('0xdeadbeef'), null);
});

test('a send refusal whose data is revert bytes (facts 5.1, "carries no code") is decoded by selector', () => {
  const r = explainRefusal(new RpcError({ code: -32000, message: 'reverted', data: '0x486aa307' }));
  assert.equal(r.action, 'revert');
  assert.equal(r.revert.name, 'PoolNotInitialized');
});

test('a malformed nonce is never turned into a usable next nonce', () => {
  for (const data of [
    { montra: 'nonce-low', next: 'abc' },
    { montra: 'nonce-high', next: 1.5 },
    { montra: 'nonce-low' },
    { montra: 'nonce-blocked', next: '-1' },
  ]) {
    const r = explainRefusal(refusal(data));
    assert.equal(r.action, 'permanent', JSON.stringify(data));
    assert.match(r.message, /without a usable next nonce/);
    assert.equal(r.next, undefined);
  }
});

test('a malformed fee need is never turned into a fee', () => {
  for (const data of [{ montra: 'fee-low', need: '1e9' }, { montra: 'fee-low' }, { montra: 'fee-low', need: 0 }]) {
    const r = explainRefusal(refusal(data));
    assert.equal(r.action, 'permanent', JSON.stringify(data));
    assert.equal(r.need, undefined);
  }
});

test('a decimal-string next nonce is accepted', () => {
  assert.deepEqual(pick(explainRefusal(refusal({ montra: 'nonce-low', next: '12' }))), { action: 'use-next', next: 12 });
});

test('explainRefusal never throws, whatever it is given', () => {
  assert.equal(explainRefusal(undefined).action, 'unknown');
  assert.equal(explainRefusal(null).action, 'unknown');
  assert.equal(explainRefusal(new Error('x')).action, 'unknown');
  assert.equal(explainRefusal(new Error('x')).message, 'x');
});

function pick({ action, next }) { return { action, next }; }
function defaultFor(input) {
  if (input.type.startsWith('uint') || input.type.startsWith('int')) return 1n;
  if (input.type === 'address') return '0x0000000000000000000000000000000000000001';
  if (input.type === 'bool') return true;
  if (input.type.startsWith('bytes')) return '0x' + '00'.repeat(Number(input.type.slice(5)) || 0);
  return '';
}

test('decodeRevert unwraps UnexpectedRevert layers to the inner error', () => {
  const inner = ALL_ERRORS.encodeErrorResult('PoolNotInitialized', []);
  const wrapped = ALL_ERRORS.encodeErrorResult('UnexpectedRevert', [inner]);
  const r = decodeRevert(wrapped);
  assert.equal(r.name, 'PoolNotInitialized');
  assert.equal(explainRefusal(new RpcError({ code: 3, message: 'execution reverted', data: wrapped })).revert.name, 'PoolNotInitialized');
});

test('decodeRevert unwraps UnexpectedRevertBytes and WrappedError, and keeps the wrapper when the inner bytes are unknown', () => {
  const inner = ALL_ERRORS.encodeErrorResult('PoolNotInitialized', []);
  const viaBytes = ALL_ERRORS.encodeErrorResult('UnexpectedRevertBytes', [inner]);
  assert.equal(decodeRevert(viaBytes).name, 'PoolNotInitialized');
  const wrappedErr = ALL_ERRORS.encodeErrorResult('WrappedError', ['0x0000000000000000000000000000000000000001', '0x12345678', inner, '0x']);
  assert.equal(decodeRevert(wrappedErr).name, 'PoolNotInitialized');
  const opaque = ALL_ERRORS.encodeErrorResult('UnexpectedRevert', ['0xdeadbeef']);
  assert.equal(decodeRevert(opaque).name, 'UnexpectedRevert');
});
