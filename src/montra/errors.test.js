'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { explainRefusal, decodeRevert, isRevert } = require('./errors');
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

test('a malformed nonce is never turned into a usable next nonce: the account\'s nonce is read again instead', () => {
  for (const data of [
    { montra: 'nonce-low', next: 'abc' },
    { montra: 'nonce-high', next: 1.5 },
    { montra: 'nonce-low' },
    { montra: 'nonce-blocked', next: '-1' },
  ]) {
    const r = explainRefusal(refusal(data));
    assert.equal(r.action, 'reread-nonce', JSON.stringify(data));
    assert.match(r.message, /without a usable next nonce/);
    assert.equal(r.next, undefined);
  }
});

// Rehearsal 2026-12-08: anvil refused a claim signed at a nonce the owner had used by hand with
// -32003 "Transaction rejected: nonce too low", which was read as "sending switched off".
const ADDR = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';

test('a nonce refusal is re-signed only at the sequencer\'s own next nonce: -32000 with geth\'s "state: N", as Montra passes it on', () => {
  for (const message of [`nonce too low: address ${ADDR}, tx: 18 state: 19`, `nonce too high: address ${ADDR}, tx: 20 state: 19`]) {
    const r = explainRefusal(new RpcError({ code: -32000, message }));
    assert.deepEqual({ action: r.action, next: r.next }, { action: 'use-next', next: 19 }, message);
  }
});

test('any other nonce refusal under -32000 or -32003 (anvil\'s, another wording, another code\'s next nonce) is never re-signed, never \'off\' or \'permanent\': the nonce is read again', () => {
  for (const [code, message, want] of [
    [-32003, 'Transaction rejected: nonce too low', 'nonce-low'],
    [-32003, 'Transaction rejected: Nonce too high', 'nonce-high'],
    [-32003, 'nonce too high', 'nonce-high'],
    [-32003, `nonce too low: address ${ADDR}, tx: 18 state: 19`, 'nonce-low'],
    [-32003, `Transaction rejected: nonce too high: address ${ADDR}, tx: 20 state: 19`, 'nonce-high'],
    [-32003, 'nonce too low: next nonce 19, tx nonce 18', 'nonce-low'],
    [-32000, 'nonce too low', 'nonce-low'],
    [-32000, 'nonce too low: next nonce 19, tx nonce 18', 'nonce-low'],
  ]) {
    const r = explainRefusal(new RpcError({ code, message }));
    assert.deepEqual({ action: r.action, code: r.code, next: r.next }, { action: 'reread-nonce', code: want, next: undefined }, `${code} ${message}`);
    assert.match(r.message, /without a usable next nonce/);
  }
});

test('a nonce refusal under any other code may have been sent: unknown, as before, never re-signed or refused', () => {
  for (const [code, message] of [
    [-32603, `nonce too low: address ${ADDR}, tx: 1 state: 2`],
    [-32603, 'nonce too low'],
    [-32603, 'Nonce too low'],
    [-32005, 'nonce too low: next nonce 2, tx nonce 1'],
    [-32000, 'Transaction rejected: nonce too low'], // anvil's words under geth's code: neither's answer
  ]) {
    assert.equal(explainRefusal(new RpcError({ code, message })).action, 'unknown', `${code} ${message}`);
  }
});

test('anvil\'s other refusals (-32003, "Transaction rejected: " and the sequencer\'s words) are read as the sequencer\'s, never "sending switched off"', () => {
  const funds = explainRefusal(new RpcError({ code: -32003, message: 'Transaction rejected: Insufficient funds for gas * price + value' }));
  assert.deepEqual({ action: funds.action, code: funds.code }, { action: 'funds', code: 'funds' });
  const gas = explainRefusal(new RpcError({ code: -32003, message: 'Transaction rejected: intrinsic gas too low' }));
  assert.deepEqual({ action: gas.action, code: gas.code }, { action: 'permanent', code: 'gas-low' });
  const fee = explainRefusal(new RpcError({ code: -32003, message: 'Transaction rejected: max fee per gas less than block base fee' }));
  assert.deepEqual({ action: fee.action, code: fee.code }, { action: 'permanent', code: 'fee-low' });
  // Any other -32003 with no data.montra is still Montra's "sending switched off".
  for (const message of ['sending is switched off', 'Transaction rejected: something else']) {
    assert.equal(explainRefusal(new RpcError({ code: -32003, message })).action, 'off', message);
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

// The sequencer's own words (geth's), as the Montra RPC passes them on since its docs of 2026-12-03.
const sequencer = (message) => new RpcError({ code: -32000, message });

test('the sequencer\'s own refusals (-32000, no data.montra) are read by their message', () => {
  const low = explainRefusal(sequencer('nonce too low: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 0 state: 3'));
  assert.deepEqual({ action: low.action, code: low.code, next: low.next }, { action: 'use-next', code: 'nonce-low', next: 3 });
  const high = explainRefusal(sequencer('nonce too high: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 9 state: 7'));
  assert.deepEqual({ action: high.action, code: high.code, next: high.next }, { action: 'use-next', code: 'nonce-high', next: 7 });
  const bare = explainRefusal(sequencer('nonce too low'));
  assert.equal(bare.action, 'reread-nonce');
  assert.match(bare.message, /without a usable next nonce/);
  assert.equal(bare.next, undefined);
  const fee = explainRefusal(sequencer('max fee per gas less than block base fee: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, maxFeePerGas: 1000000000, baseFee: 1500000000'));
  assert.equal(fee.action, 'raise-fee');
  assert.equal(fee.need, 3_000_000_000n);
  assert.equal(explainRefusal(sequencer('insufficient funds for gas * price + value: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A have 0 want 21000000000000')).action, 'funds');
  const gas = explainRefusal(sequencer('intrinsic gas too low: have 20000, want 21000'));
  assert.deepEqual({ action: gas.action, code: gas.code }, { action: 'permanent', code: 'gas-low' });
  assert.equal(explainRefusal(sequencer('already known')).action, 'reconcile');
});

test('an RPC that does not send (read-only, public-rpc, -32601, or its own words) is off: nothing was sent', () => {
  for (const err of [
    refusal({ montra: 'public-rpc' }),
    refusal({ montra: 'read-only' }),
    new RpcError({ code: -32601, message: 'the method eth_sendRawTransaction does not exist/is not available' }),
    new RpcError({ code: -32000, message: 'this RPC no longer sends transactions' }),
  ]) {
    const r = explainRefusal(err);
    assert.equal(r.action, 'off', err.message);
    assert.match(r.message, /MONTRA_RPC_URL/);
  }
});

test('an answer that may have been taken stays unknown, whatever it is called', () => {
  for (const err of [
    refusal({ montra: 'unsure' }),
    refusal({ montra: 'not-taken' }),
    new RpcError({ code: -32005, message: 'sends are refused for 30 s after five unsure answers' }),
    sequencer('no answer in time; last error: nonce too low: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 0 state: 3'),
  ]) {
    assert.equal(explainRefusal(err).action, 'unknown', err.message);
  }
});

test('a provider\'s rate limit on a send (Conduit\'s -32017, QuickNode\'s -32007) waits: nothing was sent', () => {
  for (const err of [
    new RpcError({ code: -32017, message: 'Rate Limit Exceeded. Please get an api key at https://app.conduit.xyz/nodes' }),
    new RpcError({ code: -32007, message: '50/second request limit reached' }),
  ]) {
    const r = explainRefusal(err);
    assert.equal(r.action, 'wait', err.message);
    assert.equal(r.code, 'provider-limit');
    assert.equal(r.retryAfterSec, 2);
  }
});

test('isRevert is the node\'s own revert answer (code 3, a decoded revert, "execution reverted"), and nothing else', () => {
  assert.equal(isRevert(new RpcError({ code: 3, message: 'execution reverted', data: '0x' })), true);
  const decoded = new RpcError({ code: -32000, message: 'reverted' });
  decoded.revert = { name: 'PoolNotInitialized' };
  assert.equal(isRevert(decoded), true, 'a revert callView decoded');
  assert.equal(isRevert(new RpcError({ code: -32000, message: 'execution reverted' })), true, 'a revert with no data');
  // No answer from the node, or not a revert: never "reverted".
  assert.equal(isRevert(new RpcError({ code: 503, message: 'HTTP 503 from RPC' })), false);
  assert.equal(isRevert(new RpcError({ code: 429, message: 'rate limited (HTTP 429)' })), false);
  assert.equal(isRevert(new RpcError({ code: -32000, message: 'header not found' })), false);
  assert.equal(isRevert(new RpcError({ code: -32000, message: 'reverted' })), false, 'a word in the message is not enough');
  assert.equal(isRevert(Object.assign(new Error('execution reverted'), { code: 3 })), false, 'not an RPC answer');
  assert.equal(isRevert(undefined), false);
  assert.equal(isRevert(null), false);
});
