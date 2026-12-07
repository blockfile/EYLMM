'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AbiCoder, MaxUint256, Wallet, ZeroAddress } = require('ethers');
const { ERC20, HOOK, ROUTER, SPLITTER, TOKEN } = require('../montra/abi');
const { PERMIT2, UNIVERSAL_ROUTER, MAX_UINT160, encodeExactIn, buildExecute } = require('../montra/universal');
const { buildBuy, buildSell, buildApprove, buildTransfer, buildHypeTransfer } = require('../montra/trade');
const { buildAllowlist, guardAllowlist, deferredAllowlist, NotAllowedError } = require('./allowlist');
const { SendError } = require('./sender');
const { W, TRADING_KEY, FEE_KEY, liveWorld } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const fee = new Wallet(FEE_KEY);
const hype = liveWorld({ quote: 'native' }).poolInfo();
const erc = liveWorld({ quote: 'erc20' }).poolInfo();
const ROUTE = [
  { intermediateCurrency: W.kntq, fee: 0x800000, tickSpacing: 200, hooks: W.hook, hookData: '0x' },
  { intermediateCurrency: ZeroAddress, fee: 3000, tickSpacing: 60, hooks: ZeroAddress, hookData: '0x' },
];
const list = (poolInfo, over = {}) => buildAllowlist({
  poolInfo, tradingAddress: trading.address, feeAddress: fee.address, ownerAddress: W.owner, splitter: W.splitter, gasRoute: null, ...over,
});
const refused = (allowlist, from, tx, pattern) => assert.throws(() => allowlist.check(from, tx), (err) => {
  assert.ok(err instanceof NotAllowedError, err && err.message);
  assert.ok(err instanceof SendError, 'a SendError, so runStep records it refused');
  assert.equal(err.maybeSent, false);
  if (pattern) assert.match(err.message, pattern);
  return true;
});
const call = (to, iface, fn, args, value = 0n) => ({ to, data: iface.encodeFunctionData(fn, args), value });
const swapArgs = (poolInfo, over = {}) => ({
  router: W.router, key: poolInfo.key, quoteIsCurrency0: poolInfo.quoteIsCurrency0, quote: poolInfo.quote,
  amountIn: 1000n, minOut: 1n, recipient: trading.address, deadline: 2_000_000_000n, ...over,
});

// ---- what the agent sends is allowed ----

test('the trading wallet may swap this pool both ways, to itself, with HYPE value only on a HYPE buy', () => {
  const a = list(hype);
  a.check(trading.address, buildBuy(swapArgs(hype)));
  a.check(trading.address, buildSell(swapArgs(hype)));
  const e = list(erc);
  e.check(trading.address, buildBuy(swapArgs(erc)));
  e.check(trading.address, buildSell(swapArgs(erc)));
});

test('the trading wallet may approve LaunchRouter, run the splitter and the token, and pay OWNER_ADDRESS', () => {
  const a = list(erc);
  a.check(trading.address, buildApprove({ token: W.quote, spender: W.router, amount: MaxUint256 }));
  a.check(trading.address, buildApprove({ token: W.token, spender: W.router, amount: 5n }));
  a.check(trading.address, call(W.splitter, SPLITTER, 'distribute', []));
  a.check(trading.address, call(W.splitter, SPLITTER, 'collect', [trading.address, 7n]));
  a.check(trading.address, call(W.token, TOKEN, 'distribute', []));
  a.check(trading.address, buildTransfer({ token: W.quote, to: W.owner, amount: 9n }));
  a.check(trading.address, buildHypeTransfer({ to: W.owner, amount: 9n }));
});

test('the fee wallet may claim this pool to itself and pay the trading wallet or OWNER_ADDRESS', () => {
  const a = list(erc);
  a.check(fee.address, call(W.hook, HOOK, 'claim', [erc.poolId, fee.address]));
  a.check(fee.address, buildTransfer({ token: W.quote, to: trading.address, amount: 1n }));
  a.check(fee.address, buildTransfer({ token: W.quote, to: W.owner, amount: 1n }));
  a.check(fee.address, buildHypeTransfer({ to: trading.address, amount: 1n }));
  a.check(fee.address, buildHypeTransfer({ to: W.owner, amount: 1n }));
});

test('with a gas route, the trading wallet may approve Permit2 and run exactly that route', () => {
  const a = list(erc, { gasRoute: ROUTE });
  a.check(trading.address, buildApprove({ token: W.quote, spender: W.permit2, amount: MaxUint256 }));
  a.check(trading.address, call(W.permit2, PERMIT2, 'approve', [W.quote, W.universalRouter, MAX_UINT160, 2_000_000_000]));
  const swapInput = encodeExactIn({ currencyIn: W.quote, path: ROUTE, amountIn: 10n, minOut: 1n, currencyOut: ZeroAddress });
  a.check(trading.address, buildExecute({ universalRouter: W.universalRouter, swapInput, deadline: 2_000_000_000n }));
});

// ---- one test per forbidden call ----

test('forbidden: updateRecipient, from either wallet', () => {
  const a = list(erc);
  const tx = call(W.hook, HOOK, 'updateRecipient', [erc.poolId, W.stranger]);
  refused(a, fee.address, tx, /updateRecipient/);
  refused(a, trading.address, tx, /updateRecipient/);
});

test('forbidden: rotate on the splitter', () => {
  refused(list(erc), trading.address, call(W.splitter, SPLITTER, 'rotate', [W.stranger]), /rotate/);
});

test('forbidden: lowering or locking the fee (lowerTotalFee, lockFee, lowerProtocolFee)', () => {
  const a = list(erc);
  refused(a, fee.address, call(W.hook, HOOK, 'lowerTotalFee', [erc.poolId, 1000]), /lowerTotalFee/);
  refused(a, fee.address, call(W.hook, HOOK, 'lockFee', [erc.poolId]), /lockFee/);
  refused(a, fee.address, call(W.hook, HOOK, 'lowerProtocolFee', [erc.poolId, 0]), /lowerProtocolFee/);
  refused(a, trading.address, call(W.hook, HOOK, 'lowerTotalFee', [erc.poolId, 1000]), /lowerTotalFee/);
});

test('forbidden: a transfer to a stranger, in the quote or in HYPE, from either wallet', () => {
  const a = list(erc);
  refused(a, trading.address, buildTransfer({ token: W.quote, to: W.stranger, amount: 1n }), /OWNER_ADDRESS/);
  refused(a, fee.address, buildTransfer({ token: W.quote, to: W.stranger, amount: 1n }), /trading wallet or OWNER_ADDRESS/);
  refused(a, trading.address, buildHypeTransfer({ to: W.stranger, amount: 1n }), /OWNER_ADDRESS/);
  refused(a, fee.address, buildHypeTransfer({ to: W.stranger, amount: 1n }), /OWNER_ADDRESS/);
  refused(a, trading.address, buildTransfer({ token: W.token, to: W.stranger, amount: 1n }), /token/);
});

test('forbidden: an unknown selector, and any contract not on the list', () => {
  const a = list(erc);
  refused(a, trading.address, { to: W.router, data: '0xdeadbeef', value: 0n }, /only swapExactIn/);
  refused(a, trading.address, { to: W.splitter, data: '0xdeadbeef00', value: 0n }, /FeeSplitter/);
  refused(a, trading.address, { to: W.stranger, data: '0xa9059cbb', value: 0n }, /may not call/);
  refused(a, fee.address, call(W.router, ROUTER, 'quoteExactIn', [Object.values(erc.key), true, 1n]), /may not call/);
});

test('forbidden: the fee wallet swapping, either way', () => {
  const a = list(erc);
  refused(a, fee.address, buildBuy(swapArgs(erc, { recipient: fee.address })), /fee wallet may not call/);
  refused(a, fee.address, buildSell(swapArgs(erc, { recipient: fee.address })), /fee wallet may not call/);
});

// ---- the arguments are checked, not only the selector ----

test('a swap must be this pool, to the trading wallet, with the right value', () => {
  const a = list(hype);
  refused(a, trading.address, buildBuy(swapArgs(hype, { recipient: W.stranger })), /recipient/);
  refused(a, trading.address, buildBuy(swapArgs(hype, { key: { ...hype.key, tickSpacing: 60 } })), /pool/);
  refused(a, trading.address, { ...buildBuy(swapArgs(hype)), value: 1n }, /value/);
  refused(a, trading.address, { ...buildSell(swapArgs(hype)), value: 1000n }, /value/);
});

test('approvals only to LaunchRouter, collect only to the trading wallet, claim only this pool to the fee wallet', () => {
  const a = list(erc);
  refused(a, trading.address, buildApprove({ token: W.quote, spender: W.stranger }), /LaunchRouter/);
  refused(a, trading.address, buildApprove({ token: W.quote, spender: W.permit2 }), /LaunchRouter/); // no gas route
  refused(a, trading.address, call(W.splitter, SPLITTER, 'collect', [W.stranger, 0n]), /trading wallet/);
  refused(a, fee.address, call(W.hook, HOOK, 'claim', [erc.poolId, W.stranger]), /this pool/);
  refused(a, fee.address, call(W.hook, HOOK, 'claim', ['0x' + '11'.repeat(32), fee.address]), /this pool/);
});

test('the gas route is refused without one configured, and any other route with one', () => {
  const swapInput = encodeExactIn({ currencyIn: W.quote, path: ROUTE, amountIn: 10n, minOut: 1n, currencyOut: ZeroAddress });
  const exec = buildExecute({ universalRouter: W.universalRouter, swapInput, deadline: 2_000_000_000n });
  refused(list(erc), trading.address, exec, /may not call/);
  const other = encodeExactIn({ currencyIn: W.quote, path: [ROUTE[1]], amountIn: 10n, minOut: 1n, currencyOut: ZeroAddress });
  refused(list(erc, { gasRoute: ROUTE }), trading.address, buildExecute({ universalRouter: W.universalRouter, swapInput: other, deadline: 1n }), /configured route/);
  const toToken = encodeExactIn({ currencyIn: W.quote, path: ROUTE, amountIn: 10n, minOut: 1n, currencyOut: W.token });
  refused(list(erc, { gasRoute: ROUTE }), trading.address, buildExecute({ universalRouter: W.universalRouter, swapInput: toToken, deadline: 1n }), /HYPE/);
  refused(list(erc, { gasRoute: ROUTE }), trading.address, call(W.permit2, PERMIT2, 'approve', [W.token, W.universalRouter, 1n, 1]), /Permit2/);
});

test('an array is refused with the plain-object message, not "no contract creation"', () => {
  const a = list(erc);
  refused(a, trading.address, [buildSell(swapArgs(erc))], /a transaction must be a plain { to, data, value } object/);
});

test('every refusal starts with its Contract.function label', () => {
  const a = list(erc);
  const dirty = (d) => d.slice(0, 10) + 'ff' + d.slice(12); // a bit set in the address word's padding
  const badData = (to, fn, iface) => ({ to, data: dirty(iface.encodeFunctionData(fn, [W.router, 5n])), value: 0n });
  refused(a, trading.address, { to: W.token, data: ERC20.encodeFunctionData('approve', [W.stranger, 5n]), value: 0n }, /^not on the send allowlist: token\.approve: only to LaunchRouter/);
  refused(a, trading.address, { to: W.quote, data: ERC20.encodeFunctionData('approve', [W.stranger, 5n]), value: 0n }, /^not on the send allowlist: quote\.approve: only to LaunchRouter/);
  refused(a, trading.address, { to: W.quote, data: ERC20.encodeFunctionData('transfer', [W.stranger, 5n]), value: 0n }, /^not on the send allowlist: quote\.transfer: from the trading wallet, only to OWNER_ADDRESS/);
  refused(a, fee.address, { to: W.quote, data: ERC20.encodeFunctionData('transfer', [W.stranger, 5n]), value: 0n }, /^not on the send allowlist: quote\.transfer: from the fee wallet, only to the trading wallet or OWNER_ADDRESS/);
  refused(a, trading.address, buildBuy(swapArgs(erc, { recipient: W.stranger })), /^not on the send allowlist: LaunchRouter\.swapExactIn: the recipient/);
  refused(a, trading.address, buildBuy(swapArgs(erc, { key: { ...erc.key, fee: 1 } })), /^not on the send allowlist: LaunchRouter\.swapExactIn: not this token's pool/);
  refused(a, trading.address, { ...buildBuy(swapArgs(erc)), value: 5n }, /^not on the send allowlist: LaunchRouter\.swapExactIn: value must equal/);
  refused(a, trading.address, badData(W.token, 'approve', ERC20), /^not on the send allowlist: token\.approve: /);
  refused(a, trading.address, badData(W.quote, 'approve', ERC20), /^not on the send allowlist: quote\.approve: /);
  refused(a, trading.address, badData(W.quote, 'transfer', ERC20), /^not on the send allowlist: quote\.transfer: /);
  refused(a, fee.address, badData(W.quote, 'transfer', ERC20), /^not on the send allowlist: quote\.transfer: /);
});

test('a wallet that is neither ours, and a contract creation, are refused', () => {
  const a = list(erc);
  refused(a, W.stranger, buildSell(swapArgs(erc)), /neither/);
  refused(a, trading.address, { to: null, data: '0x60', value: 0n }, /creation/);
});

// ---- the guard: checked before signing ----

function spySender() {
  const calls = [];
  return { calls, send: async (args) => { calls.push(['send', args]); return { hash: '0xok' }; }, resend: async (args) => { calls.push(['resend', args]); return { hash: '0xok' }; } };
}

test('guardAllowlist refuses before the sender is reached, so nothing is ever signed', async () => {
  const inner = spySender();
  const guarded = guardAllowlist(inner, list(erc));
  await assert.rejects(guarded.send({ wallet: fee, tx: call(W.hook, HOOK, 'updateRecipient', [erc.poolId, W.stranger]) }), NotAllowedError);
  await assert.rejects(guarded.send({ wallet: trading, tx: () => buildSell(swapArgs(erc)) }), NotAllowedError);
  assert.equal(inner.calls.length, 0);
  await guarded.send({ wallet: trading, tx: { ...buildSell(swapArgs(erc)), gasLimit: 1n } });
  assert.equal(inner.calls.length, 1);
});

test('guardAllowlist checks the stored signed bytes of a resend too', async () => {
  const inner = spySender();
  const guarded = guardAllowlist(inner, list(erc));
  const sign = (wallet, tx) => wallet.signTransaction({ type: 2, chainId: 99901, nonce: 0, gasLimit: 100000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, ...tx });
  const bad = await sign(fee, call(W.hook, HOOK, 'updateRecipient', [erc.poolId, W.stranger]));
  await assert.rejects(guarded.resend({ address: fee.address, raw: bad, hash: '0x1', nonce: 0 }), NotAllowedError);
  const good = await sign(trading, buildSell(swapArgs(erc)));
  await assert.rejects(guarded.resend({ address: fee.address, raw: good, hash: '0x1', nonce: 0 }), /not signed by this wallet/);
  assert.equal(inner.calls.length, 0);
  await guarded.resend({ address: trading.address, raw: good, hash: '0x1', nonce: 0 });
  assert.deepEqual(inner.calls.map((c) => c[0]), ['resend']);
});

test('the coder used for the route check reads what encodeExactIn writes', () => {
  // A guard against a silent ABI drift between universal.js and the allowlist.
  const input = encodeExactIn({ currencyIn: W.quote, path: ROUTE, amountIn: 10n, minOut: 1n, currencyOut: ZeroAddress });
  const [actions] = AbiCoder.defaultAbiCoder().decode(['bytes', 'bytes[]'], input);
  assert.equal(actions, '0x070c0f');
  assert.equal(UNIVERSAL_ROUTER.getFunction('execute').inputs.length, 3);
  assert.ok(ERC20.getFunction('transfer'));
});

test('check is total: malformed input is a NotAllowedError, never a plain error', () => {
  const a = list(erc);
  const good = buildSell(swapArgs(erc));
  refused(a, trading.address, { ...good, to: '0x' + 'aB'.repeat(20) }); // bad checksum
  refused(a, trading.address, { to: '0x', data: '0x', value: 0n });
  refused(a, trading.address, { ...good, value: 1.5 });
  const dirty = buildApprove({ token: W.quote, spender: W.router, amount: 1n });
  dirty.data = dirty.data.slice(0, 10) + 'ff' + dirty.data.slice(12);
  refused(a, trading.address, dirty);
});

// Final review item 16: agent.js builds its live send contexts before the pool is known, so they
// get a deferred allowlist: it refuses everything until the agent sets the real one, once.
test('item 16: a deferred allowlist refuses every transaction until set, then checks as the real one; it is never swapped', () => {
  const later = deferredAllowlist();
  const sell = buildSell(swapArgs(erc));
  refused(later, trading.address, sell, /not built yet/);
  assert.equal(later.isSet(), false);
  const real = list(erc);
  later.set(real);
  assert.equal(later.isSet(), true);
  assert.equal(later.allows(trading.address, sell), true);
  refused(later, fee.address, call(W.hook, HOOK, 'updateRecipient', [erc.poolId, W.stranger]), /claim/);
  later.set(real); // the same list again: harmless (both contexts share one)
  assert.throws(() => later.set(list(hype)), /already set/);
  assert.throws(() => deferredAllowlist().set({}), /needs an allowlist/);
});

// ---- Task 6: exact calldata, a frozen tx, and the test gaps ----

const UNDEC = /undecodable or not canonical/;

test('trailing bytes after the arguments are refused on every allowed call', () => {
  const a = list(erc, { gasRoute: ROUTE });
  const swapInput = encodeExactIn({ currencyIn: W.quote, path: ROUTE, amountIn: 10n, minOut: 1n, currencyOut: ZeroAddress });
  const txs = [
    [trading.address, buildBuy(swapArgs(erc))],
    [trading.address, buildApprove({ token: W.quote, spender: W.router, amount: 1n })],
    [trading.address, buildTransfer({ token: W.quote, to: W.owner, amount: 1n })],
    [trading.address, buildApprove({ token: W.token, spender: W.router, amount: 1n })],
    [fee.address, buildTransfer({ token: W.quote, to: trading.address, amount: 1n })],
    [trading.address, call(W.splitter, SPLITTER, 'collect', [trading.address, 7n])],
    [trading.address, call(W.permit2, PERMIT2, 'approve', [W.quote, W.universalRouter, 1n, 1])],
    [trading.address, buildExecute({ universalRouter: W.universalRouter, swapInput, deadline: 2_000_000_000n })],
    [fee.address, call(W.hook, HOOK, 'claim', [erc.poolId, fee.address])],
  ];
  for (const [from, tx] of txs) {
    a.check(from, tx);
    refused(a, from, { ...tx, data: `${tx.data}00` }, UNDEC);
    refused(a, from, { ...tx, data: `${tx.data}${'ab'.repeat(32)}` }, UNDEC);
  }
  // selector-only calls with no arguments take no trailing bytes either
  refused(a, trading.address, { ...call(W.token, TOKEN, 'distribute', []), data: `${call(W.token, TOKEN, 'distribute', []).data}00` }, UNDEC);
  refused(a, trading.address, { ...call(W.splitter, SPLITTER, 'distribute', []), data: `${call(W.splitter, SPLITTER, 'distribute', []).data}00` }, UNDEC);
});

test('a non-canonical encoding (dirty padding, shifted offsets) is refused, at the top level and inside the route', () => {
  const a = list(erc, { gasRoute: ROUTE });
  const good = buildApprove({ token: W.quote, spender: W.router, amount: 1n });
  // the address word's high bytes are not zero: decodable by lenient coders only
  refused(a, trading.address, { ...good, data: good.data.slice(0, 10) + '01' + good.data.slice(12) }, UNDEC);
  // inner: the settle params with a trailing word
  const coder = AbiCoder.defaultAbiCoder();
  const input = encodeExactIn({ currencyIn: W.quote, path: ROUTE, amountIn: 10n, minOut: 1n, currencyOut: ZeroAddress });
  const [actions, params] = coder.decode(['bytes', 'bytes[]'], input);
  const padded = [params[0], `${params[1]}${'00'.repeat(32)}`, params[2]];
  const inner = coder.encode(['bytes', 'bytes[]'], [actions, padded]);
  refused(a, trading.address, buildExecute({ universalRouter: W.universalRouter, swapInput: inner, deadline: 1n }), /swap input is undecodable or not canonical/);
  const padded0 = [`${params[0]}${'00'.repeat(32)}`, params[1], params[2]];
  const inner0 = coder.encode(['bytes', 'bytes[]'], [actions, padded0]);
  refused(a, trading.address, buildExecute({ universalRouter: W.universalRouter, swapInput: inner0, deadline: 1n }), /swap input is undecodable or not canonical/);
  // the inner command bytes with trailing bytes after the encoding
  const outer = buildExecute({ universalRouter: W.universalRouter, swapInput: input, deadline: 1n });
  a.check(trading.address, outer);
  const ok = UNIVERSAL_ROUTER.decodeFunctionData('execute', outer.data);
  const trailingInner = `${ok[1][0]}00`;
  refused(a, trading.address, { ...outer, data: UNIVERSAL_ROUTER.encodeFunctionData('execute', [ok[0], [trailingInner], 1n]) }, /swap input is undecodable or not canonical/);
});

test('value on a non-payable call is refused, from either wallet', () => {
  const a = list(erc, { gasRoute: ROUTE });
  const calls = [
    [trading.address, buildApprove({ token: W.quote, spender: W.router, amount: 1n })],
    [trading.address, buildTransfer({ token: W.quote, to: W.owner, amount: 1n })],
    [trading.address, call(W.token, TOKEN, 'distribute', [])],
    [trading.address, call(W.splitter, SPLITTER, 'distribute', [])],
    [trading.address, call(W.permit2, PERMIT2, 'approve', [W.quote, W.universalRouter, 1n, 1])],
    [fee.address, call(W.hook, HOOK, 'claim', [erc.poolId, fee.address])],
  ];
  for (const [from, tx] of calls) {
    a.check(from, tx);
    refused(a, from, { ...tx, value: 1n }, /HYPE sent/);
  }
  const swapInput = encodeExactIn({ currencyIn: W.quote, path: ROUTE, amountIn: 10n, minOut: 1n, currencyOut: ZeroAddress });
  refused(a, trading.address, { ...buildExecute({ universalRouter: W.universalRouter, swapInput, deadline: 1n }), value: 1n }, /HYPE sent/);
  refused(a, trading.address, { ...buildSell(swapArgs(erc)), value: 1n }, /value/);
});

test('a native send carries no calldata, and zero-value HYPE is refused', () => {
  const a = list(erc);
  a.check(trading.address, buildHypeTransfer({ to: W.owner, amount: 1n }));
  for (const data of ['0x00', '0x12345678', '0x' + '00'.repeat(32)]) {
    refused(a, trading.address, { to: W.owner, data, value: 1n });
    refused(a, fee.address, { to: W.owner, data, value: 1n });
  }
  refused(a, trading.address, buildHypeTransfer({ to: W.owner, amount: 0n }), /OWNER_ADDRESS/);
  refused(a, fee.address, buildHypeTransfer({ to: trading.address, amount: 0n }), /trading wallet or OWNER_ADDRESS/);
  refused(a, fee.address, buildHypeTransfer({ to: W.owner, amount: 0n }), /trading wallet or OWNER_ADDRESS/);
  refused(a, trading.address, { to: W.owner, value: 0n }, /OWNER_ADDRESS/);
  refused(a, trading.address, { to: W.owner, data: '0x', value: -1n });
});

test('addresses may be lowercase or checksummed, and a wrong checksum is refused', () => {
  const a = list(erc);
  const tx = buildTransfer({ token: W.quote, to: W.owner, amount: 1n });
  a.check(trading.address.toLowerCase(), { ...tx, to: tx.to.toLowerCase() });
  a.check(trading.address, { ...tx, to: tx.to.toLowerCase() });
  const swap = buildSell(swapArgs(erc));
  a.check(trading.address.toLowerCase(), { ...swap, to: swap.to.toLowerCase() });
  const flip = (x) => x.replace(/[a-f]/i, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  refused(a, flip(trading.address), tx);
  // the owner may be given in any case when the list is built
  const lower = list(erc, { ownerAddress: W.owner.toLowerCase() });
  lower.check(trading.address, tx);
});

test('guardAllowlist hands the sender a frozen copy: changing the original after the check changes nothing sent', async () => {
  const inner = spySender();
  const guarded = guardAllowlist(inner, list(erc));
  const tx = { ...buildSell(swapArgs(erc)), gasLimit: 1n };
  const args = { wallet: trading, tx, kind: 'trade' };
  await guarded.send(args);
  const sent = inner.calls[0][1];
  assert.equal(Object.isFrozen(sent.tx), true);
  assert.notEqual(sent.tx, tx);
  assert.equal(sent.kind, 'trade');
  const to = tx.to;
  tx.to = W.stranger;
  tx.data = '0xdeadbeef';
  assert.equal(sent.tx.to, to);
  assert.notEqual(sent.tx.data, '0xdeadbeef');
  assert.throws(() => { 'use strict'; sent.tx.to = W.stranger; }, TypeError);
});

test('an extra Universal Router command, input or action is refused', () => {
  const a = list(erc, { gasRoute: ROUTE });
  const coder = AbiCoder.defaultAbiCoder();
  const input = encodeExactIn({ currencyIn: W.quote, path: ROUTE, amountIn: 10n, minOut: 1n, currencyOut: ZeroAddress });
  const [actions, params] = coder.decode(['bytes', 'bytes[]'], input);
  const exec = (commands, inputs) => ({ to: W.universalRouter, data: UNIVERSAL_ROUTER.encodeFunctionData('execute', [commands, inputs, 2_000_000_000n]), value: 0n });
  a.check(trading.address, exec('0x10', [input]));
  refused(a, trading.address, exec('0x1010', [input, input]), /only one V4_SWAP command/);
  refused(a, trading.address, exec('0x10', [input, input]), /only one V4_SWAP command/);
  refused(a, trading.address, exec('0x90', [input]), /only one V4_SWAP command/);
  refused(a, trading.address, exec('0x', []), /only one V4_SWAP command/);
  const four = coder.encode(['bytes', 'bytes[]'], ['0x070c0f0f', [...params, params[2]]]);
  refused(a, trading.address, exec('0x10', [four]), /only SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL/);
  const fourParams = coder.encode(['bytes', 'bytes[]'], [actions, [...params, params[2]]]);
  refused(a, trading.address, exec('0x10', [fourParams]), /only SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL/);
  const fourActions = coder.encode(['bytes', 'bytes[]'], ['0x070c0f0f', params]);
  refused(a, trading.address, exec('0x10', [fourActions]), /only SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL/);
});

test('a dirty word in a masked uint or bool is refused at the top level', () => {
  const a = list(erc, { gasRoute: ROUTE });
  const approve = call(W.permit2, PERMIT2, 'approve', [W.quote, W.universalRouter, 5n, 7]);
  a.check(trading.address, approve);
  const hex = approve.data;
  // word 3 is the uint160 amount, word 4 the uint48 expiration: set a bit above their width
  const dirty = (word) => hex.slice(0, 10 + 64 * word) + 'ff' + hex.slice(10 + 64 * word + 2);
  refused(a, trading.address, { ...approve, data: dirty(2) }, UNDEC);
  refused(a, trading.address, { ...approve, data: dirty(3) }, UNDEC);
  const swap = buildBuy(swapArgs(erc));
  // zeroForOne is a bool inside the swap tuple: find its word by encoding both values
  const words = (d) => d.slice(10).match(/.{64}/g);
  const w = words(swap.data);
  // The same arguments bought and sold differ only in zeroForOne: diff the words to find it.
  const sellWords = words(buildSell(swapArgs(erc)).data);
  const differing = w.map((x, i) => (x === sellWords[i] ? -1 : i)).filter((i) => i >= 0);
  assert.equal(differing.length, 1, 'exactly one word differs between a buy and a sell');
  const k = differing[0];
  const mutated = w.slice();
  mutated[k] = '0'.repeat(63) + '2';
  refused(a, trading.address, { ...swap, data: swap.data.slice(0, 10) + mutated.join('') }, UNDEC);
});

test('the guard requires a plain object tx and signs exactly the snapshot it checked', async () => {
  const inner = spySender();
  const guarded = guardAllowlist(inner, list(erc));
  for (const tx of [null, undefined, 'hello', 42, [], [buildSell(swapArgs(erc))]]) {
    await assert.rejects(guarded.send({ wallet: trading, tx }), (err) => err instanceof NotAllowedError && /plain { to, data, value } object/.test(err.message));
  }
  assert.equal(inner.calls.length, 0);
  // a tx whose `to` is the router on the first read and a stranger after
  const good = { ...buildSell(swapArgs(erc)), gasLimit: 1n };
  let reads = 0;
  const shifty = { data: good.data, value: good.value, gasLimit: 1n, get to() { reads += 1; return reads === 1 ? good.to : W.stranger; } };
  await guarded.send({ wallet: trading, tx: shifty });
  assert.equal(inner.calls.length, 1);
  const sent = inner.calls[0][1].tx;
  assert.equal(sent.to, good.to);
  assert.equal(Object.isFrozen(sent), true);
});

test('the gas route refusals start with UniversalRouter.execute', () => {
  const a = list(erc, { gasRoute: ROUTE });
  const noRoute = list(erc);
  const bad = { to: W.universalRouter, data: UNIVERSAL_ROUTER.encodeFunctionData('execute', ['0x10', ['0x'], 2_000_000_000n]), value: 0n };
  refused(a, trading.address, bad, /^not on the send allowlist: UniversalRouter\.execute: /);
  refused(noRoute, trading.address, bad, /./);
});

// ---- the burn (src/burn): one rule, the trading wallet's token.burn(amount) ----

test('the burn rule is there only with live burns on (`burn`: BURN_PCT above 0 and LIVE_BURNS_ALLOWED): without it token.burn is refused as before', () => {
  const before = /^not on the send allowlist: token: only approve\(LaunchRouter\) and distribute\(\) \(got token\.burn\)$/;
  for (const pool of [hype, erc]) {
    for (const off of [list(pool), list(pool, { burn: false })]) {
      refused(off, trading.address, call(W.token, TOKEN, 'burn', [1n]), before);
      refused(off, trading.address, call(W.token, TOKEN, 'burn', [MaxUint256]), before);
      assert.equal(off.allows(trading.address, call(W.token, TOKEN, 'burn', [1n])), false);
      // The token's other rules are as they were.
      off.check(trading.address, call(W.token, TOKEN, 'distribute', []));
      off.check(trading.address, buildApprove({ token: W.token, spender: W.router, amount: 5n }));
      refused(off, trading.address, call(W.token, TOKEN, 'transfer', [W.owner, 1n]), /^not on the send allowlist: token: only approve\(LaunchRouter\) and distribute\(\) \(got token\.transfer\)$/);
    }
    assert.equal(list(pool, { burn: true }).allows(trading.address, call(W.token, TOKEN, 'burn', [1n])), true);
  }
});

test('the burn: the trading wallet may call burn(amount) on this pool\'s token, any amount above 0, with no HYPE', () => {
  for (const pool of [hype, erc]) {
    const a = list(pool, { burn: true });
    a.check(trading.address, call(W.token, TOKEN, 'burn', [1n]));
    a.check(trading.address, call(W.token, TOKEN, 'burn', [10n ** 24n]));
    a.check(trading.address, call(W.token.toLowerCase(), TOKEN, 'burn', [MaxUint256]));
  }
});

test('the burn: refused from the fee wallet (the dev wallet) and any other wallet, at 0, with HYPE, or on any other contract', () => {
  const a = list(erc, { burn: true });
  refused(a, fee.address, call(W.token, TOKEN, 'burn', [1n]), /^not on the send allowlist: the fee wallet may not call 0x[0-9a-fA-F]{40} \(token\.burn\)$/);
  refused(a, W.stranger, call(W.token, TOKEN, 'burn', [1n]), /neither the trading wallet nor the fee wallet/);
  refused(a, W.owner, call(W.token, TOKEN, 'burn', [1n]), /neither the trading wallet nor the fee wallet/);
  refused(a, trading.address, call(W.token, TOKEN, 'burn', [0n]), /^not on the send allowlist: token\.burn: only an amount above 0$/);
  refused(a, trading.address, call(W.token, TOKEN, 'burn', [1n], 1n), /HYPE sent/);
  refused(a, trading.address, call(W.quote, TOKEN, 'burn', [1n]), /^not on the send allowlist: quote: only approve and transfer \(got token\.burn\)$/);
  refused(a, trading.address, call(W.splitter, TOKEN, 'burn', [1n]), /^not on the send allowlist: FeeSplitter: /);
  refused(a, trading.address, call(W.router, TOKEN, 'burn', [1n]), /^not on the send allowlist: LaunchRouter: only swapExactIn/);
  refused(a, trading.address, call(W.hook, TOKEN, 'burn', [1n]), /may not call/);
  refused(a, trading.address, call(W.stranger, TOKEN, 'burn', [1n]), /may not call/);
  // A wallet that is the fee wallet only (no trading wallet in this process) may not burn either.
  refused(list(erc, { tradingAddress: null, burn: true }), fee.address, call(W.token, TOKEN, 'burn', [1n]), /fee wallet may not call/);
});

test('the burn: undecodable or non-canonical burn calldata is refused', () => {
  const a = list(hype, { burn: true });
  const good = call(W.token, TOKEN, 'burn', [5n]);
  a.check(trading.address, good);
  refused(a, trading.address, { ...good, data: `${good.data}00` }, /^not on the send allowlist: token\.burn: undecodable or not canonical$/);
  refused(a, trading.address, { ...good, data: `${good.data}${'ab'.repeat(32)}` }, UNDEC);
  refused(a, trading.address, { ...good, data: good.data.slice(0, 10) }, UNDEC);
  refused(a, trading.address, { ...good, data: good.data.slice(0, -2) }, UNDEC);
});

test('the burn opens no other token call: transfer, transferFrom, claimRewards, pushRewards and initialize stay refused', () => {
  const a = list(erc, { burn: true });
  const only = /^not on the send allowlist: token: only approve\(LaunchRouter\), distribute\(\) and burn\(amount\) \(got token\.(\w+)\)$/;
  refused(a, trading.address, call(W.token, TOKEN, 'transfer', [ZeroAddress, 1n]), only);
  refused(a, trading.address, call(W.token, TOKEN, 'transfer', [W.owner, 1n]), only);
  refused(a, trading.address, call(W.token, TOKEN, 'transferFrom', [trading.address, ZeroAddress, 1n]), only);
  refused(a, trading.address, call(W.token, TOKEN, 'claimRewards()', []), only);
  refused(a, trading.address, call(W.token, TOKEN, 'pushRewards', [[trading.address]]), only);
  refused(a, trading.address, call(W.token, TOKEN, 'initializePool', ['0x' + '11'.repeat(32), [1, 1, 1n]]), only);
  refused(a, trading.address, { to: W.token, data: '0xdeadbeef', value: 0n }, /^not on the send allowlist: token: only approve\(LaunchRouter\), distribute\(\) and burn\(amount\) \(got selector 0xdeadbeef\)$/);
});
