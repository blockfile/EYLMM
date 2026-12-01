'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const abi = require('./abi');

test('launch and swap selectors match the live contracts', () => {
  assert.equal(abi.FACTORY.getFunction('launch').selector, '0x579ba2d5');
  assert.equal(abi.ROUTER.getFunction('swapExactIn').selector, '0x9bfaf204');
});

test('the router errors the send layer handles are decodable', () => {
  assert.equal(abi.ALL_ERRORS.getError('PoolNotInitialized').selector, '0x486aa307');
  assert.equal(abi.ALL_ERRORS.getError('TooLittleReceived').selector, '0x4e86d23a');
  assert.equal(abi.ALL_ERRORS.getError('Expired').selector, '0xf80dbaea');
});

test('every interface the console needs has its functions', () => {
  for (const [iface, fns] of [
    [abi.REGISTRY, ['get', 'isKnownHook', 'hooks']],
    [abi.FACTORY, ['launch', 'launchEnabled', 'launchFee', 'configCount', 'getConfig', 'getModuleSet', 'predictTokenAddress', 'predictSplitterAddress']],
    [abi.LENS, ['tokenView', 'buyFeeSchedule', 'seedPreview']],
    [abi.ROUTER, ['swapExactIn', 'quoteExactIn']],
    [abi.QUOTE_REGISTRY, ['isEnabled']],
    [abi.ERC20, ['balanceOf', 'allowance', 'approve', 'transfer', 'decimals', 'symbol']],
  ]) for (const fn of fns) assert.ok(iface.getFunction(fn), `missing ${fn}`);
  assert.ok(abi.FACTORY.getEvent('TokenLaunched'));
  assert.ok(abi.POOL_MANAGER.getEvent('Initialize'));
});

// Selectors from implementation-facts.md section 1.2 (every custom error a launch can revert with).
test('every factory launch error selector matches facts section 1.2', () => {
  for (const [name, selector] of [
    ['IncorrectValue', '0xd2ade556'],
    ['LaunchesPaused', '0x07b3e48e'],
    ['ConfigDisabled', '0x33eeccd9'],
    ['InvalidConfigId', '0x0de68793'],
    ['QuoteNotEnabled', '0x0cd9bd63'],
    ['EmptyString', '0xecd7b0d1'],
    ['SupplyOutOfRange', '0xaa2570f9'],
    ['SupplyNotWholeCoins', '0x69e2ab2c'],
    ['FirstBuySlippage', '0xccaf07eb'],
    ['InvalidFeeRoute', '0x7249c41a'],
    ['InvalidFeeRecipient', '0x768dc598'],
    ['InvalidRecipients', '0xbabd62da'],
    ['FailedDeployment', '0xb06ebf3d'],
    ['PermitFailed', '0xb78cb0dd'],
    ['SafeERC20FailedOperation', '0x5274afe7'],
    ['LaunchFeeTransferFailed', '0x3c2285ca'],
    ['SeedLiquidityZero', '0xea094f2b'],
    ['SeedLiquidityAboveTickCap', '0x7cdceab0'],
    ['InvalidStartTick', '0x3eeac6dd'],
    ['TickOutOfRange', '0x257a22de'],
    ['UnknownModuleSet', '0xb7f3391b'],
    ['ModuleMismatch', '0x2965c3e7'],
    ['ReentrancyGuardReentrantCall', '0x3ee5aeb5'],
    ['InsufficientBalance', '0xcf479181'],
    ['ZeroAddress', '0xd92e233d'],
  ]) assert.equal(abi.ALL_ERRORS.getError(name).selector, selector, name);
});

test('PoolManager and ERC-20 error selectors match facts sections 1.3 and 1.8', () => {
  assert.equal(abi.ALL_ERRORS.getError('WrappedError').selector, '0x90bfb865');
  assert.equal(abi.ALL_ERRORS.getError('HookCallFailed').selector, '0xa9e35b2f');
  assert.equal(abi.ERC20.getError('ERC20InsufficientAllowance').selector, '0xfb8f41b2');
  assert.equal(abi.ERC20.getError('ERC20InsufficientBalance').selector, '0xe450d38c');
});

// Hook anti-snipe reads, facts section 1.6.
test('hook anti-snipe read selectors match facts section 1.6', () => {
  assert.equal(abi.HOOK.getFunction('poolKey').selector, '0xca266dfe');
  assert.equal(abi.HOOK.getFunction('poolConfig').selector, '0x0885f732');
  assert.equal(abi.HOOK.getFunction('currentBuyFeeRate').selector, '0x3e75c024');
  assert.equal(abi.HOOK.getFunction('currentFeeRate').selector, '0xa795c647');
});

test('the Initialize event topic matches facts section 1.3', () => {
  assert.equal(abi.POOL_MANAGER.getEvent('Initialize').topicHash, '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438');
});
