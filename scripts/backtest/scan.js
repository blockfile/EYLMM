'use strict';
// The backtest's log scans, made to ride out Montra's refusals: scanLogs (src/learn/rpc.js), carried on
// from the first block not yet read when the RPC refuses, the refused range cut in half. Reads go through
// the read-only client (chain.js) only.
//
// Montra refuses a log query in more ways than the client retries (measured 2026-12-10): its busy answer,
// a wait-type refusal ('limit', 'busy', 'nodes', 'budget') that outlasted the client's own retries, and
// -32603 "Elysium's nodes cannot be reached right now; try again shortly" with no data, which the client
// does not take for a rate limit, so it is named here by its words. That last one is mostly a timeout: a
// query past about 12 s gets it, and below about block 11.4M a 100,000-block query takes 8 s on average
// (10 of 116 refused; asked again, most answered; one range refused at 100,000 blocks twice while both its
// halves answered). So a refused range is cut, and only one refused at MIN_SPAN_BLOCKS is waited for.
const { scanLogs, MAX_BLOCKS_INDEXED } = require('../../src/learn/rpc');
const { RpcError, isBusyAnswer, isRateLimit } = require('../../src/rpc/client');
const { hostOnly } = require('../../src/redact');

// The waits before asking again a range refused at MIN_SPAN_BLOCKS: the first, then one more per try (6
// tries in all).
const GROUP_WAIT_MS = [30_000, 60_000, 60_000, 60_000, 60_000];
const NODES_UNREACHABLE = /nodes cannot be reached/i;
const isWaitAnswer = (err) => isBusyAnswer(err) || isRateLimit(err) || (err instanceof RpcError && NODES_UNREACHABLE.test(String(err.message || '')));
// The smallest range a refused scan is cut to: three halvings of 100,000 blocks.
const MIN_SPAN_BLOCKS = 12_500;
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// scanLogs over [fromBlock, toBlock] (oldest first, or newest first with `descending`), ranges of at most
// maxBlocks, onRange(logs, range) after each range read (true stops the scan). When the RPC refuses with a
// wait answer, the scan carries on from the first block it has not read (scanLogs reads its ranges in
// order, each next to the last), so no range is read twice: at once in half-size ranges, the rest of the
// scan too, down to MIN_SPAN_BLOCKS; a range refused at that size is asked again after each wait in
// GROUP_WAIT_MS, the waits starting again from the first once a range has been read since the last of
// them. Any other error throws at once, and so does the refusal past the waits. `topics` is the filter's
// topics, or a function returning them, asked before each scan (a caller may narrow the filter as it finds
// what it looks for). `label` starts each line given to `log`: one a cut, one a wait.
async function scanPatiently(chain, { address, topics, fromBlock, toBlock, descending = false, maxBlocks = MAX_BLOCKS_INDEXED, onRange, label, log = () => {}, sleep = sleepMs }) {
  let edge = descending ? toBlock : fromBlock; // the first block not yet read
  let span = maxBlocks;
  let waits = 0;
  let waitedAt = null; // the edge at the last wait
  for (;;) {
    if (descending ? edge < fromBlock : edge > toBlock) return;
    try {
      await scanLogs(chain, {
        address, topics: typeof topics === 'function' ? topics() : topics, maxBlocks: span, descending,
        fromBlock: descending ? fromBlock : edge, toBlock: descending ? edge : toBlock,
        onRange: (logs, range) => {
          edge = descending ? range.from - 1 : range.to + 1;
          return onRange(logs, range);
        },
      });
      return;
    } catch (err) {
      if (!isWaitAnswer(err)) throw err;
      const refused = `${label}: the RPC refused (${hostOnly(String(err.message).split('\n')[0])})`;
      if (span > MIN_SPAN_BLOCKS) {
        span = Math.max(MIN_SPAN_BLOCKS, Math.floor(span / 2));
        log(`${refused}, asking for ${span} blocks at a time`);
        continue;
      }
      if (waitedAt !== edge) { waits = 0; waitedAt = edge; }
      if (waits >= GROUP_WAIT_MS.length) throw err;
      const wait = GROUP_WAIT_MS[waits];
      waits += 1;
      log(`${refused}, asking again in ${wait / 1000} s (try ${waits + 1} of ${GROUP_WAIT_MS.length + 1})`);
      await sleep(wait);
    }
  }
}

module.exports = { GROUP_WAIT_MS, isWaitAnswer, MIN_SPAN_BLOCKS, scanPatiently };
