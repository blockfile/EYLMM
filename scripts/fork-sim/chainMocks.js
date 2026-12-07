'use strict';
// What the fork needs to behave like Elysium (README.md, "What fork.js changes on the fork").
//
// Elysium is an Arbitrum-style rollup. Its precompiles live in the node, not in contract code: a
// fork asks the public RPC for the code at 0x64 (ArbSys) and 0x6c (ArbGasInfo) and gets 0xfe, the
// INVALID opcode, so any call to them on the fork would revert with all its gas spent.
//
// Checked on the fork on 2026-12-08 (README.md, "Findings"): no Montra contract calls any
// precompile. The bytecode of the factory (and its implementation), hook, token and splitter
// masters, router, lens, PoolManager, quoter, Universal Router, Permit2, quote registry, registry,
// protocol vault, fee market and both fillers holds no PUSH4 of an ArbSys, ArbGasInfo or
// NodeInterface selector, and call traces of a launch (both fee routes), launchBlock(), a buy, a
// sell, a burn, a claim, a splitter distribute and a collect make no call below 0x10000. ELYMM
// calls none either. So nothing here is needed to launch or trade; the ArbSys stand-in only keeps
// an eth_call to ArbSys answering on the fork as it does on Elysium.
//
// Not mocked: NodeInterface (0xc8) is virtual on Elysium too (no code; the node answers it inside
// eth_call/eth_estimateGas only), and ArbGasInfo (0x6c), which nothing calls.
//
// Known difference that a mock cannot fix: on Elysium `block.number` is HyperEVM's block number
// (docs 1413), so token.launchBlock() reads HyperEVM's height there but the fork's own height here.
// Nothing should read launchBlock(); take the launch block from the TokenLaunched receipt.
const { AbiCoder, id } = require('ethers');
const { CHAIN_ID } = require('./config');

const ARBSYS = '0x0000000000000000000000000000000000000064';
// arbOSVersion() as Elysium answered it on 2026-11-27 (montra research, building blocks note).
const ARB_OS_VERSION = 116;

const OP = {
  LT: 0x10, EQ: 0x14, SHR: 0x1c, CALLDATALOAD: 0x35, CALLDATASIZE: 0x36, CODECOPY: 0x39,
  BLOCKHASH: 0x40, NUMBER: 0x43, CHAINID: 0x46, MSTORE: 0x52, JUMP: 0x56, JUMPI: 0x57,
  JUMPDEST: 0x5b, PUSH1: 0x60, PUSH2: 0x61, PUSH4: 0x63, DUP1: 0x80, RETURN: 0xf3, REVERT: 0xfd,
};

// A two-pass assembler for the few lines below. A line is an opcode name, [PUSHn, value],
// [PUSHn, '@label'] (that label's offset), ['label', name] (a JUMPDEST), or ['data', name, hex].
function assemble(program) {
  const size = (line) => {
    if (typeof line === 'string') return 1;
    if (line[0] === 'label') return 1;
    if (line[0] === 'data') return (line[2].length - 2) / 2;
    return 1 + Number(line[0].slice(4));
  };
  const labels = new Map();
  let pc = 0;
  for (const line of program) {
    if (Array.isArray(line) && (line[0] === 'label' || line[0] === 'data')) {
      if (labels.has(line[1])) throw new Error(`assemble: label ${line[1]} twice`);
      labels.set(line[1], pc);
    }
    pc += size(line);
  }
  const byte = (n) => n.toString(16).padStart(2, '0');
  let hex = '';
  for (const line of program) {
    if (typeof line === 'string') {
      if (!(line in OP)) throw new Error(`assemble: unknown opcode ${line}`);
      hex += byte(OP[line]);
    } else if (line[0] === 'label') {
      hex += byte(OP.JUMPDEST);
    } else if (line[0] === 'data') {
      hex += line[2].slice(2);
    } else {
      const [kind, arg] = line;
      if (!(kind in OP)) throw new Error(`assemble: unknown opcode ${kind}`);
      const width = Number(kind.slice(4));
      let value = arg;
      if (typeof arg === 'string' && arg.startsWith('@')) {
        if (!labels.has(arg.slice(1))) throw new Error(`assemble: unknown label ${arg}`);
        value = labels.get(arg.slice(1));
      }
      const v = BigInt(value);
      if (v < 0n || v >= 1n << BigInt(8 * width)) throw new Error(`assemble: ${value} does not fit ${kind}`);
      hex += byte(OP[kind]) + v.toString(16).padStart(2 * width, '0');
    }
  }
  return `0x${hex}`;
}

const selector = (sig) => BigInt(id(sig).slice(0, 10));

// Error("...") as revert data.
const errorData = (message) => `0x08c379a0${AbiCoder.defaultAbiCoder().encode(['string'], [message]).slice(2)}`;

// ArbSys: arbBlockNumber() is block.number (on the fork its own height, which is what ArbSys answers
// on Elysium too: the L2 height), arbChainID() the chain id, arbBlockHash(n) blockhash(n),
// arbOSVersion() Elysium's. Anything else (withdrawEth among them) reverts with "ArbSys mock
// (fork-sim): function not supported", so a bot that tried to withdraw on the fork fails loudly.
function arbSysCode() {
  const unsupported = errorData('ArbSys mock (fork-sim): function not supported');
  const unsupportedLength = (unsupported.length - 2) / 2;
  const answer = (...ops) => [...ops, ['PUSH2', '@return'], 'JUMP'];
  return assemble([
    // Under 4 bytes of calldata (a plain transfer included) is unsupported too.
    ['PUSH1', 4], 'CALLDATASIZE', 'LT', ['PUSH2', '@unsupported'], 'JUMPI',
    ['PUSH1', 0], 'CALLDATALOAD', ['PUSH1', 0xe0], 'SHR',
    'DUP1', ['PUSH4', selector('arbBlockNumber()')], 'EQ', ['PUSH2', '@blockNumber'], 'JUMPI',
    'DUP1', ['PUSH4', selector('arbChainID()')], 'EQ', ['PUSH2', '@chainId'], 'JUMPI',
    'DUP1', ['PUSH4', selector('arbOSVersion()')], 'EQ', ['PUSH2', '@osVersion'], 'JUMPI',
    'DUP1', ['PUSH4', selector('arbBlockHash(uint256)')], 'EQ', ['PUSH2', '@blockHash'], 'JUMPI',
    ['label', 'unsupported'],
    ['PUSH2', unsupportedLength], ['PUSH2', '@revertData'], ['PUSH1', 0], 'CODECOPY',
    ['PUSH2', unsupportedLength], ['PUSH1', 0], 'REVERT',
    ['label', 'blockNumber'], ...answer('NUMBER'),
    ['label', 'chainId'], ...answer('CHAINID'),
    ['label', 'osVersion'], ...answer(['PUSH1', ARB_OS_VERSION]),
    ['label', 'blockHash'], ...answer(['PUSH1', 4], 'CALLDATALOAD', 'BLOCKHASH'),
    ['label', 'return'], ['PUSH1', 0], 'MSTORE', ['PUSH1', 32], ['PUSH1', 0], 'RETURN',
    ['data', 'revertData', unsupported],
  ]);
}

const MOCKS = [{ name: 'ArbSys', address: ARBSYS, code: arbSysCode }];

// Put each mock in place and check that it answers. `provider` is a ForkProvider (safety.js).
async function installChainMocks(provider) {
  for (const m of MOCKS) await provider.send('anvil_setCode', [m.address, m.code()]);
  const coder = AbiCoder.defaultAbiCoder();
  const call = (sig, args = '0x') => provider.send('eth_call', [{ to: ARBSYS, data: `${id(sig).slice(0, 10)}${args.slice(2)}` }, 'latest']);
  const uint = async (sig) => Number(coder.decode(['uint256'], await call(sig))[0]);
  const head = await provider.getBlockNumber();
  const n = await uint('arbBlockNumber()');
  // eth_call runs on the latest block, or on the one being built.
  if (!(n >= head && n <= head + 2)) throw new Error(`ArbSys mock: arbBlockNumber() answered ${n}, the head is ${head}`);
  const chain = await uint('arbChainID()');
  if (chain !== CHAIN_ID) throw new Error(`ArbSys mock: arbChainID() answered ${chain}`);
  const os = await uint('arbOSVersion()');
  if (os !== ARB_OS_VERSION) throw new Error(`ArbSys mock: arbOSVersion() answered ${os}`);
  let refused = false;
  try { await call('withdrawEth(address)', coder.encode(['address'], [ARBSYS])); } catch { refused = true; }
  if (!refused) throw new Error('ArbSys mock: withdrawEth did not revert');
  return MOCKS.map((m) => ({ name: m.name, address: m.address, checked: { arbBlockNumber: n, head, arbChainID: chain, arbOSVersion: os, withdrawEthReverts: true } }));
}

module.exports = { installChainMocks, assemble, arbSysCode, ARBSYS, ARB_OS_VERSION };
