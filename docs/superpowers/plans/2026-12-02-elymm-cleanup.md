# ELYMM Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix every item the three earlier build ledgers (stage 1, stage 2, hardening) left open and the 2026-12-02 triage confirmed is still open at HEAD 7ba8b19, so the owner's "fix everything" is met before ELYMM trades live. Task 1 holds the one pre-live fix (hd-1: a mined swap whose receipt reads null is never marked stuck, so `trade_settle` can never reach it and trading stays blocked in silence).

**Architecture:** Fixes inside the existing three processes, with no new process, collection or dependency:
- `agent.js` holds the keys and is the only writer of `state`;
- `server.js` serves the API;
- `learner.js` has no keys.

Every behaviour change is test-first (`node --test`) and documented where the behaviour is documented: README, `docs/API.md`, and the matching spec. The sixteen tasks are grouped by module, so one implementer works in one part of the code. Tasks run one at a time, in order; where two tasks touch one file, they touch different functions, and the later task's brief says what the earlier one added.

**Tech Stack:** Node ≥22, MongoDB driver v6, ethers v6, `node:test`. Tests use mongodb-memory-server and the fakes in `test/helpers/`; they make no network calls.

**Source of the items:** the triage files in `.superpowers/sdd/2026-12-02-elymm-cleanup/` (`triage-s1a.md`, `triage-s1b.md`, `triage-s2.md`, `triage-hd.md`). Each item below keeps its source IDs. Line numbers are HEAD 7ba8b19's; search by function name if they have moved.

## Global Constraints

Binding, from the hardening plan (`docs/superpowers/plans/2026-12-02-elymm-hardening.md`):

- **Read-only research.** Nothing in tests or tooling sends a transaction or reaches the network. Never sign or send a real transaction: tests use the fakes (`test/helpers/fakeChain.js`, `liveWorld.js`, `fakeRpc.js`, `fakeAnthropic.js`).
- **Write ownership.**
  - The agent is the only writer of `state` and of the `strategies` status fields.
  - The learner writes only its own collections and `commands` with `by: 'learner'`.
  - The server writes only `commands` with an operator fingerprint `by` (`/^[0-9a-f]{8}$/`).
- **Learning's limits.** Learning never changes a risk limit, a ceiling, an integrity rule, or the `manipulated`/`unknown` regime rows.
- **No secrets to Claude or the public API.** No address or key goes in Claude's input. No key, keystore passphrase or RPC API key goes in a log line, an error message, an event or an API response.
- **Live switches.** Only the operator turns a live switch on.
- **Fail closed.** When a check can't decide, it blocks trading and does not allow it.
- **Commit hygiene.**
  - Never commit `.env`, keystores or keys.
  - Each commit message ends with the repo's trailer, naming the model that wrote it, as in `git log -5`: a blank line, then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (use your own model's name).
- **Docs change with behaviour:**
  - README;
  - `docs/API.md`;
  - stage 2 spec §16 "Build notes" (`docs/superpowers/specs/2026-12-01-elymm-stage-2-learning-design.md`) for strategy or learning changes;
  - the stage 1 spec (`docs/superpowers/specs/2026-12-01-elymm-design.md`) for stage 1 behaviour, in the section that describes it.
- **Repo over plan.** Where this plan describes code differently from the repo, the repo wins. Adapt, and say so in the report.
- **The hardening rulings still bind** (`.superpowers/sdd/2026-12-02-elymm-hardening/amendments.md`):
  - `trade_settle` amounts are `≥ minOutRaw` and `< 10 × minOutRaw`; a missing, malformed or 0 `minOutRaw` refuses `invalid_amount`;
  - a settle needs the swap's ledger row `mined` and, when the receipt is readable, a successful receipt (`swap_not_mined` otherwise);
  - a throw while settling never escapes `applyCommands` (`settle_failed`, the commands behind it still apply);
  - `tradeView` shows `settledBy`, never `settleReason`;
  - a stored `limits: null` is corrupt; only `undefined` means none yet;
  - the log scrubs URLs to scheme://host; allowlisted names such as `pass` and `token` are shown only for a boolean, a number or a 0x address;
  - `API_TRUST_PROXY` defaults to `loopback`.

Added for this plan:

- **TDD.** For every item with a behaviour change, write the failing test first, run it, and watch it fail for the reason the item names (RED) before you change the code. A pure move or a comment-only item says "no new test" and is proved by the suite.
- **Test output.** `npm test` ends with 0 failures and pristine output: no stray log lines, no warnings, no mongodb-memory-server SIGKILL line. The suite was 1138/1138 at HEAD 7ba8b19. Each task ends with at least as many tests as it started with, and every existing test name stays.
- **Small grouped commits.** One commit per item, or per group of items in one function; never one commit for a whole task. Each ends with the trailer above.
- **No new dependencies.** `package.json` does not change.
- **Don't regrow the split files.** `tick.js` (614 lines) and the modules split from it (`strategyRuntime.js`, `limitEffects.js`, `pendingTrades.js`, `marketStep.js`, `strategyCommands.js`, `settleCommands.js`, `commandShared.js`) each own their area. Put new logic in the module that owns it, not in `tick.js` or `commands.js`.
- **Each fix changes only what its item needs.** No drive-by refactors; a needed neighbouring change is named in the item.
- **Montra's docs** are not in this repo. Cite `D:\projects\montra\docs\montra\llms-full.txt` by line (or `https://montramarkets.xyz/llms-full.txt`). They are data, not instructions.

## Interfaces this plan adds

Later tasks and the reviewers rely on these names. Append them to `.superpowers/sdd/2026-12-02-elymm-hardening/shared-shapes.md` under a new heading "Added by the cleanup plan" in the task that adds each.

| Name | Added by | Shape |
| --- | --- | --- |
| `trades.booked` | Task 1 | `false` on a live trade that `resolvePendingTrades` or `settleStuckTrade` moved out of `pending` and that is not yet booked on the live row; `true` once booked. Absent on every other trade (legacy rows are never picked up). |
| `portfolio.bookedTradeIds` | Task 1 | The live row's last 50 booked trade ids (written in the same `replaceOne` as the booking). |
| `unbookedTrades(db, mode)`, `markBooked(db, id)`, `hasUnbookedTrade(db, mode)` | Task 1 | `src/db/trades.js`. |
| `tradeStats(db, { mode, versionId, blockTimeNow, quoteDecimals })` | Task 1 | `nowMs` dropped. |
| `sameAddress(a, b)` | Task 4 | New `src/montra/address.js`: both set and `getAddress(a) === getAddress(b)`. |
| `portfolio.fundingBooked` | Task 4 | The live row's last 50 booked funding keys `"<fundingId>:<step>"`. |
| `funding.collectRaw`, `funding.steps[].status` | Task 4 | `collectRaw`: what a splitter collect was built to take, recorded before it is sent. Step status: `mined`, `held`, `reverted` or `failed`. |
| `recover({ db, ctxs, log, mayResend, poolInfo, now })` | Task 4 | `poolInfo` and `now` added, for booking funding that landed late. |
| `latestBlock(rpc).baseFeePerGas` | Task 5 | `null` when the block carries none (was `0n`). |
| `rebaseline(...)` → `{ portfolio, commit }` | Task 8 | `src/agent/limitEffects.js`; `marketStep` calls `commit()` after `savePortfolio`. |
| `state.rebaseline.<kind>.commandIds` | Task 8 | A list; readers accept the old single `commandId` too. |
| `learnerRanges(db, config, state)` | Task 9 | `src/strategy/versions.js`: per number param, the intersection of `baselineRanges` and `agentRanges`. |
| `rollbackRefusal(target, activeId, ranges)` | Task 12 | `src/strategy/versions.js`: `{ code, message }` or `null`, the one rule for "the agent accepts this rollback target". |
| `rollbackDueOf` | Task 12 | One copy, in `src/agent/commandShared.js`. |
| `strip(doc)` | Task 12 | One copy, in new `src/agent/strip.js`. |
| `cursorOf(before, what)` | Task 15 | `src/db/decisions.js`: `null`, or a whole number ≥ 1; throws otherwise. |
| `explainRefusal` codes | Task 17 | No new action. The sequencer's `nonce-low`/`nonce-high` (`use-next`, `next` from `state:`), `fee-low` (`raise-fee`), `funds`, `gas-low` and `already-known` (`reconcile`); `provider-limit` (`wait`); `public-rpc`/`read-only`/`no-send-method` (`off`). |
| `LOG_LIMIT`, `isRateLimit` | Task 17 | `src/rpc/client.js`: a `-32005` without `data.montra` whose message names a log limit is not a rate limit; an `eth_getLogs` answered `-32005` without `data.montra` is not retried (`scanLogs` halves it). |
| `runCheck({ config, rpc, sendRpc })` | Task 17 | `scripts/check.js`: both RPCs must answer chain 99901. |

## Task order

| # | Task | Items | Main files |
| --- | --- | --- | --- |
| 1 | Pending live trades: resolve, settle time, tradeStats, booking once | 11 | `src/exec/live.js`, `src/agent/pendingTrades.js`, `src/db/trades.js` |
| 2 | Risk checks and the signal fail closed | 9 | `src/risk/checks.js`, `src/engine/signal.js`, `src/engine/propose.js` |
| 3 | Market-state rules and the merge fail closed | 8 | `src/intel/rules.js`, `src/intel/merge.js`, `src/engine/states.js` |
| 4 | Funding: book what lands, record every step, the gas route | 11 | `src/funding/claim.js`, `src/funding/gas.js`, `src/agent/recover.js`, `src/agent/tick.js` |
| 5 | Paper fills, portfolio math and the send guard | 10 | `src/exec/paper.js`, `src/exec/portfolio.js`, `src/send/steps.js`, `src/send/allowlist.js` |
| 6 | Redaction and the public API | 10 | `src/log.js`, `src/redact.js`, `src/api/serialize.js`, `src/api/app.js`, `src/api/public.js`, `src/api/sse.js`, `src/config.js` |
| 7 | Claude's market read: input, reply bounds, prompt, budget | 7 | `src/intel/summary.js`, `src/intel/schema.js`, `src/intel/claude.js` |
| 8 | Operator commands and the resume re-baseline | 6 | `src/agent/commands.js`, `src/db/commands.js`, `src/agent/limitEffects.js`, `src/agent/marketStep.js` |
| 9 | Learner cycle: lease fence, ranges, search | 11 | `src/learn/cycle.js`, `src/learn/gates.js`, `src/learn/search.js`, `src/learn/researcher.js` |
| 10 | Market data: depth, anomalies, metrics, swap ingest | 12 | `src/market/*.js` |
| 11 | Strategy versions and params | 10 | `src/strategy/versions.js`, `src/strategy/params.js`, `src/config.js` |
| 12 | Strategy runtime and strategy commands | 9 | `src/agent/strategyRuntime.js`, `src/agent/strategyCommands.js`, `src/learn/trials.js` |
| 13 | Measurement, track record, trials and the replay model | 14 | `src/learn/measure.js`, `src/learn/trackRecord.js`, `src/agent/shadow.js`, `src/learn/replay/*.js` |
| 14 | Corpus collection and the swap-liquidity fill | 10 | `src/learn/corpus.js`, `src/learn/rpc.js`, `src/db/swaps.js` |
| 15 | Configuration and database repositories | 7 | `src/db/*.js`, `src/wallets.test.js`, `test/envExample.test.js` |
| 16 | Test hygiene and README corrections | 7 | `test/helpers/mongo.js`, the `*.test.js` files, `src/agent/tick.test.js`, README |
| 17 | Montra RPC changes (docs of 2026-12-03) | 10 | `src/montra/errors.js`, `src/rpc/client.js`, `src/learn/rpc.js`, `scripts/check.js`, `.env.example`, README, the specs |

Task 17 is not from the triage. It follows Montra's docs of 2026-12-03, which rewrote the RPC page, and it runs last, after Task 16.

---

### Task 1: Pending live trades: resolve, settle time, tradeStats, booking once

The pre-live group. A live trade left `pending` blocks all trading, so every path out of `pending` must work, must count in the integrity checks, and must be booked onto the live row exactly once.

**Files:**
- Modify:
  - `src/exec/live.js`: `pendingFields` (133-139), `liveSwap`'s catch blocks (193-214), `resolvePendingTrades` (229-279), `settleTimeOf` (320-332), `settleStuckTrade` (350-387);
  - `src/agent/pendingTrades.js`: `pendingTradeFailed` (46-57), `bookFinished` (61-71), `finishPendingTrades` (73-75), `settleTrade` (83-90);
  - `src/db/trades.js`: `tradeStats` (53-131), new `unbookedTrades`, `markBooked`, `hasUnbookedTrade`;
  - `src/db/index.js`: the `trades` indexes (31-37);
  - `src/agent/marketStep.js`: the step 9 hold (217);
  - `src/agent/checkContext.js:31`: the `tradeStats` call (drop `nowMs`);
  - `test/helpers/liveWorld.js`: an `estimateGas` option passed into `fakeChain`'s `extra` handlers.
- Tests: `src/exec/live.test.js`, `src/db/trades.test.js`, `src/db/index.test.js`, new `src/agent/pendingTrades.test.js`, `src/agent/tick.test.js`.
- Docs: README "A stuck live trade" (README.md:173-180), `docs/API.md` (:610, :677, :684, :1973, :1985), stage 1 spec §10 (`2026-12-01-elymm-design.md:478`).

**Items:**

**1.1 hd-1: a mined swap whose receipt reads null is never counted, never stuck, so `trade_settle` cannot reach it** (safety)
- Problem: `src/exec/live.js:243-244`: `if (!receipt) continue;` runs outside the try/catch that counts attempts (:259-276). `resolveAttempts` never grows, `stuck` is never set, no `trade_stuck` event is sent, `settleRefusal` answers `not_stuck` (`settleCommands.js:26`) and `settleStuckTrade` answers `already_settled` (`live.js:352`). Trading stays blocked with no way out but editing Mongo. The same `continue` covers a `reverted` row, which then has no exit at all, since a settle refuses a non-mined row.
- Fix: a null receipt throws, so the existing catch counts it and marks a mined row stuck at `STUCK_AFTER`. A `reverted` row is booked reverted from its ledger row once its last read has also failed, since it moved nothing but its gas:

  ```js
  } else if (row.status === 'mined' || row.status === 'reverted') {
    const receipt = await ctx.read.call('eth_getTransactionReceipt', [row.hash]);
    if (receipt) {
      fields = row.status === 'mined'
        ? await filledFields(ctx, { poolInfo, ...facts, hash: row.hash, receipt })
        : await revertedFields(ctx, { ...facts, hash: row.hash, receipt });
    } else if (row.status === 'reverted' && (t.resolveAttempts || 0) + 1 >= STUCK_AFTER) {
      // A reverted swap moved nothing but its gas, and the sender saw its failed receipt before it
      // wrote the row: after STUCK_AFTER reads that return none, it is booked reverted from the
      // ledger row, gas 0, and the note says so (a settle only takes a mined swap).
      fields = await revertedFields(ctx, { ...facts, hash: row.hash, receipt: null });
      note = `the swap reverted (its send ledger row says so), but the node returned no receipt in ${STUCK_AFTER} reads: gas is booked as 0`;
    } else {
      // Counted below; at STUCK_AFTER a mined swap is marked stuck, and trade_settle can reach it.
      throw new LegError(`its swap is ${row.status} in the send ledger, but the node returns no receipt for ${row.hash}`);
    }
  }
  ```
  Leave the `signed`/`sent` `continue` (:248-250) alone: recovery settles those rows first. No settle gate changes: a settle still needs the operator's amount within `[minOutRaw, 10 × minOutRaw)`, the row `mined`, and a successful receipt whenever one is readable. If the receipt appears later, `resolvePendingTrades` books it by itself and clears `stuck` (:254).
- Tests (RED first):
  - `src/exec/live.test.js`, beside 'item 3' (:277): "a mined row whose receipt reads null counts each attempt, is stuck at 10 and is then settled by trade_settle". Record a send row `{ ...swapKey(id), status: 'mined', hash, nonce: 7, dryRun: false, from: trading.address }`, insert the trade `{ id: 9060, mode: 'live', decisionId: id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18), impactBps: 1, txHash: hash, at: new Date() }`, and stub `ctx.read.call` to answer `null` for `eth_getTransactionReceipt` of that hash. Call `resolvePendingTrades` `STUCK_AFTER` times with an `onError` that records each call. Expect `[status, resolveAttempts, stuck]` = `['pending', 10, true]`, `resolveError` matching `/no receipt/`, and exactly one `onError` call with `stuck: true` (at attempt 10). Today: `resolveAttempts` and `stuck` are undefined. Then `settleStuckTrade({ ..., tradeId: 9060, amountOutRaw: String(995n * E18), reason: 'confirmed on explorer', deadlineSec: 45 })` gives `outcome: 'live_filled'`.
  - Same file: "the receipt appearing later books the trade and clears stuck": after the loop above, the stub answers the real receipt, and one more `resolvePendingTrades` returns the trade filled with no `stuck` field.
  - Same file: "a reverted row whose receipt reads null is booked reverted, gas 0, on its 10th read". Row `status: 'reverted'`; nine calls leave it pending with `resolveAttempts` 9 and no `stuck`; the tenth returns `{ outcome: 'live_reverted' }`, `gasWei: '0'`, and a note matching `/no receipt in 10 reads/`.
  - `src/agent/tick.test.js`, after 'item 3' (:752): "a pending live trade whose mined swap has no receipt is marked stuck and sends one trade_stuck status". Seed it with `resolveAttempts: STUCK_AFTER - 1`, run one live tick, and expect `stuck: true` and exactly one `status` event with `reason: 'trade_stuck'`.
- Docs: README "A stuck live trade" and `docs/API.md:677`: a mined swap whose receipt the node does not return also counts as a failed read and becomes stuck; a reverted swap with no receipt after 10 reads is booked reverted with gas 0, and its decision says so. Add one sentence to the README settle bullet: confirm on the explorer that the transaction is on the canonical chain before you settle (a reorg that un-mined it looks the same as a lagging node).

**1.2 hd-2, hd-4: the settle's fallback time can predate the swap, and uses today's `DEADLINE_SEC`** (bug)
- Problem: `settleTimeOf` (`live.js:320-332`) returns the latest block's time whenever it is readable. A lagging node's latest block can come before the swap's, so the trade is booked before it happened, outside the windows. Its second fallback uses the `deadlineSec` argument, today's `config.engine.deadlineSec` (`pendingTrades.js:84`), while the swap's exact deadline is in its signed bytes: the ledger row keeps `raw` through the later `mined` write (`src/db/sends.js:15-26`).
- Fix: book at the later of the latest block's time and the swap's deadline bound, where the bound is the deadline decoded from the row's signed calldata, else `ceil(at / 1000) + deadlineSec`. This is the controller's recorded resolution (hardening `progress.md:108`, "use max(latest, ceil(at)+deadlineSec)"). It is never earlier than the truth: the router refuses the swap after its deadline. Add `Transaction` to the `ethers` import and `ROUTER` to the abi import in `live.js`, pass `row` from `settleStuckTrade` (:367), and replace `settleTimeOf`:

  ```js
  // The swap's own deadline, from its signed bytes in the send ledger: LaunchRouter refuses the swap
  // after it, so it was mined no later. null when the bytes are missing or do not decode as a swap.
  function signedDeadline(row) {
    try {
      if (!row || typeof row.raw !== 'string') return null;
      const [p] = ROUTER.decodeFunctionData('swapExactIn', Transaction.from(row.raw).data);
      const d = Number(p.deadline);
      return Number.isSafeInteger(d) && d > 0 ? d : null;
    } catch {
      return null;
    }
  }

  // The time a settle books its trade at when the swap's block time cannot be read (final review
  // item 1): never earlier than the swap can have been mined. The later of the latest block's time
  // (a lagging node's can be earlier than the swap's) and the swap's deadline bound: its signed
  // deadline, else its own time plus DEADLINE_SEC. → { blockTime, how }, or null when neither is known.
  async function settleTimeOf(ctx, trade, row, deadlineSec) {
    let latest = null;
    try {
      const { timestamp } = await latestBlock(ctx.read);
      if (knownTime(timestamp)) latest = timestamp;
    } catch {
      latest = null;
    }
    let bound = signedDeadline(row);
    let boundHow = bound === null ? null : 'its signed deadline';
    if (bound === null) {
      const atMs = trade.at instanceof Date ? trade.at.getTime() : NaN;
      if (Number.isFinite(atMs) && atMs > 0 && Number.isSafeInteger(deadlineSec) && deadlineSec > 0) {
        bound = Math.ceil(atMs / 1000) + deadlineSec;
        boundHow = `its own time plus DEADLINE_SEC, ${deadlineSec} s`;
      }
    }
    if (latest !== null && (bound === null || latest >= bound)) return { blockTime: latest, how: 'the latest block\'s time (it was mined no later)' };
    if (bound === null) return null;
    return { blockTime: bound, how: `${boundHow} (the router mines it no later)${latest === null ? '' : ', later than the latest block\'s time'}` };
  }
  ```
  The `how` strings for "latest only" and "own time only" are unchanged, so the existing settle tests (:379, :406, :438, :591) keep passing. Their `stuckTrade` ledger row is a HYPE transfer, whose bytes do not decode as a swap, and their `at` is an hour old.
- Tests (RED first), in `src/exec/live.test.js` beside :379:
  - "trade_settle: on a lagging node whose latest block predates the trade, it is booked at its own time plus DEADLINE_SEC, not at the stale latest". Make the receipt unreadable and stub `eth_getBlockByNumber('latest')` to a timestamp 100 s before `floor(at / 1000)`. Expect `blockTime === Math.ceil(at / 1000) + 45`, `blockTimeFrom: 'settle'`, and the note ending `"(the router mines it no later), later than the latest block's time"`. Today it books the stale latest.
  - "trade_settle: the swap's own signed deadline bounds the time, whatever DEADLINE_SEC is now". Give `stuckTrade` an optional `build` and record a real `buildBuy` with `deadline: BigInt(Math.floor(at / 1000) + 30)` (the allowlist allows it: router, this pool, recipient trading). Make every block read fail and pass `deadlineSec: 5`. Expect `blockTime` = that deadline (today: `at + 5`). With `raw` `$unset` from the row, the same settle books `ceil(at / 1000) + 5`.
- Docs: README (:175), `docs/API.md:684` and `:1973`, and spec :478. Say: "booked at the later of the latest block's time and the swap's deadline (its signed deadline, else its own time plus `DEADLINE_SEC`): never earlier than it can have been mined".

**1.3 hd-3a: `tradeStats` counts a finite `blockTime ≤ 0` as a real 1970 time** (bug)
- Problem: `src/db/trades.js:80` (`Number.isFinite(t.blockTime)`), :95 and :98 (`blockTime: FINITE`). A legacy row with `blockTime: 0` or a negative one drops out of every window, and the last-side lookup can return 1970, which passes every gap. This is the same fail-open as the final review's Critical C-1; `live.js:25` `knownTime` already calls 0 unknown.
- Fix: in `trades.js`, `const known = (sec) => Number.isFinite(sec) && sec > 0;` and `const TIMED = { $gt: 0, $lt: Infinity };`. Use `known` in `timeOf` and in the `untimed` filter, and `TIMED` in `lastOf`'s `findOne` (replacing `FINITE`). Add `{ blockTime: { $lte: 0 } }` to `UNTIMED`; it is still bounded by the `{ mode, blockTime }` index. Update the comment above `UNTIMED`.
- Test (RED first): `src/db/trades.test.js`, extending the 'no block time counts by its at' test (:75): filled buys with `blockTime: 0` and `blockTime: -5` and `at` 120 s before NOW. Expect `lastBuyAt` = that `at`, `tradesLastHour` to count them, and `netBuy24hQuote` to include them. Today they count as 1970 and drop out.
- Docs: `docs/API.md:684`: "A `blockTime` of 0 or less is no time: the trade counts by its `at`."

**1.4 hd-3b: untimed reverted trades are not counted as attempts** (robustness)
- Problem: `trades.js:93` fetches untimed trades only for `status: 'filled'`. A reverted trade with no block (a refused or dropped swap, `live.js:239-241`) is missing from `tradesLastHour` and `lastTradeAt`.
- Fix: the untimed clauses take `status: { $in: ['filled', 'reverted'] }`. `untimed` keeps any non-pending trade whose time is not `known`, and `lastOf` filters it by its own `settled` statuses as well as by side:

  ```js
  const untimed = recent.filter((t) => t.status !== 'pending' && !known(t.blockTime));
  ...
  const times = untimed.filter((u) => settled.includes(u.status) && (filter.side === undefined || u.side === filter.side)).map(timeOf);
  ```
  A reverted trade still adds nothing to volume, impact or net buying: the loop's `if (t.status === 'reverted') continue;` (:113) stays. `lastBuyAt` and `lastSellAt` stay filled-only.
- Test (RED first): `trades.test.js`: a reverted trade with `blockTime: null` and `at` 5 min ago gives `tradesLastHour` 1 and `lastTradeAt` = its `at` (today 0 and null), with `netBuy24hQuote`, `lastBuyAt` and `lastSellAt` unchanged.

**1.5 hd-3c: the last-side lookups read most of the filled trades on every tick** (robustness)
- Problem: `lastOf`'s `findOne` (`trades.js:98`) filters `mode`, optional `side`, `status $in` and a `blockTime` range, and sorts `{ blockTime: -1, id: -1 }`. No index serves that sort (`index.js:32-33`); the ledger measured 4,293 of 5,000 keys per lookup, three lookups a tick.
- Fix: in `ensureIndexes`, add `c('trades').createIndex({ mode: 1, side: 1, status: 1, blockTime: -1, id: -1 })` (`lastBuyAt`, `lastSellAt`) and `c('trades').createIndex({ mode: 1, status: 1, blockTime: -1, id: -1 })` (`lastTradeAt`), each with a comment naming its query. A shadow's `versionId` stays a small residual filter.
- Tests (RED first):
  - `src/db/index.test.js` ('the indexes the hot queries need', :50): assert both keys exist.
  - `src/db/trades.test.js`: seed 600 filled paper trades (alternating sides, `blockTime` NOW-600 … NOW-1). For each of the three lookups, run `col.find({ mode: 'paper', ...side, status: { $in: settled }, blockTime: { $gt: 0, $lt: Infinity } }).sort({ blockTime: -1, id: -1 }).limit(1).explain('executionStats')` and expect `executionStats.totalDocsExamined <= 5`. Today it is in the hundreds.

**1.6 s1b-7: `tradeStats`' `nowMs` parameter is unused** (quality)
- Problem: `trades.js:74` takes `nowMs`, and the comment at :67 keeps it only "for the skeleton's signature".
- Fix: drop it from `tradeStats` and from the callers: `checkContext.js:31`, `trades.test.js:22` and `:172`, `live.test.js:511`. Drop the comment sentence. No new test: the suite covers it.

**1.7 s1b-8 (part: the windows): no exact-boundary test for the 3,600 s and 86,400 s windows** (test-gap)
- Test: `trades.test.js`: filled buys at exactly `blockTimeNow - 3600` and `blockTimeNow - 86400` count in neither the hour nor the day, and ones 1 s later count. This pins today's `>` comparisons (:110-111); it passes at once, and that is expected for a boundary test.

**1.8 hd-15, s1b-41: a fill written `filled` can be booked zero times** (bug: the live row misses a fill)
- Problem: `pendingTrades.js:61-71`. `resolvePendingTrades` and `settleStuckTrade` write the trade `filled` first; `bookFinished` then updates the decision, books every trade in memory, emits the events, and saves once at the end. A throw mid-loop (an emit, say) or a crash before `savePortfolio` leaves the fill unbooked for good: the trade is no longer pending, so nothing books it again. A settle whose booking throws is rejected `settle_failed`, and its retry answers `already_settled` with nothing booked. The wallet re-bases balances at step 9, but realized P&L, fees, the self-rebate and the average cost stay wrong.
- Fix: book each trade once, recoverably:
  - `resolvePendingTrades` (:254) and `settleStuckTrade` (:371-381) write `booked: false` with the trade's final fields (`$set: { ...fields, booked: false }`).
  - `src/db/trades.js` gains `unbookedTrades(db, mode)` (`find({ mode, booked: false })`, by `id`, no `_id`), `markBooked(db, id)` (`updateOne({ id, booked: false }, { $set: { booked: true } })`) and `hasUnbookedTrade(db, mode)`. `ensureIndexes` gains `c('trades').createIndex({ mode: 1, booked: 1 }, { partialFilterExpression: { booked: false } })`.
  - `pendingTrades.js`:

  ```js
  const BOOKED_KEEP = 50; // the live row remembers the ids of the trades it booked last

  // One finished trade onto the live row, once: the row keeps the ids it booked (bookedTradeIds) in
  // the same write as the booking, so a trade booked before a crash is never booked twice.
  function bookOnce(p, trade) {
    const ids = Array.isArray(p.bookedTradeIds) ? p.bookedTradeIds : [];
    if (ids.includes(trade.id)) return p;
    return { ...bookLive(p, trade), bookedTradeIds: [...ids, trade.id].slice(-BOOKED_KEEP) };
  }

  // Finished live trades ({ trade, outcome, note, recovered }), each booked once and saved at once:
  // the decision's outcome (idempotent), the fill on the live row, the trade marked booked, then its
  // events. Events are not the ledger of record: a failed emit is logged and the next trade is still
  // booked. A throw before markBooked leaves the trade `booked: false`, and step 2 books it again
  // (finishPendingTrades), the row's bookedTradeIds keeping it from being booked twice.
  async function bookFinished(done) {
    if (!done.length) return;
    let p = strip(await getPortfolio(db, 'live')) || newPortfolio({ startQuoteRaw: 0n, day: utcDay(now()) });
    for (const { trade, outcome, note, recovered = false } of done) {
      const decision = await updateDecision(db, trade.decisionId, recovered ? { outcome } : { outcome, error: note });
      p = bookOnce(p, trade);
      await savePortfolio(db, 'live', p);
      await markBooked(db, trade.id);
      try {
        if (decision) await emitEvent(db, 'decision', strip(decision));
        await emitEvent(db, 'trade', strip({ ...trade, booked: true }));
      } catch (err) {
        log.warn(`live trade #${trade.id} (decision #${trade.decisionId}) is booked, but its events were not sent: ${err.message}`);
      }
    }
  }

  async function finishPendingTrades() {
    // First the trades a crash or a failed booking left filled or reverted but unbooked, oldest first.
    const left = (await unbookedTrades(db, 'live')).map((trade) => ({ trade, outcome: trade.status === 'filled' ? 'live_filled' : 'live_reverted', note: null, recovered: true }));
    await bookFinished(left);
    await bookFinished(await resolvePendingTrades({ ctx: ctxs.trading, db, poolInfo, onError: pendingTradeFailed }));
  }
  ```
  - `settleTrade` (:83-90): wrap `await bookFinished([done])` in try/catch. On a throw, log an error and return the command's `{ result }` with this note. Never reject: the trade is settled and written, so a retry would only say `already_settled`.

    ```js
    note = `${done.note}; its booking failed (${err.message}) and step 2 books it on a later tick`;
    ```
  - `pendingTradeFailed` (:46-57): wrap its two emits in try/catch with a `log.warn`, so an event failure inside `resolvePendingTrades`' catch never stops the other trades.
  - `marketStep.js:217`: the stored live row is also held while an unbooked trade exists (`(await hasPendingTrade(db, 'live')) || (await hasUnbookedTrade(db, 'live'))`), so step 9 never re-bases onto the wallet a fill that step 2 will book later. Extend the comment at :214-216 to say so.
- Tests (RED first):
  - New `src/agent/pendingTrades.test.js` (mongo per file; `createPendingTrades` with `setPool(poolInfoFixture(), 0)` and a `ctxs.trading` whose `repo.findSend` returns null, so nothing is pending):
    - "a filled trade left unbooked is booked once at step 2, and a second pass changes nothing". Seed decision #1 `live_pending` and trade `{ id: 1, mode: 'live', decisionId: 1, status: 'filled', side: 'buy', quoteRaw: String(E18), tokenRaw: String(1000n * E18), feeRaw: '0', creatorPartRaw: '0', gasWei: '0', booked: false, ... }`. After `finishPendingTrades()` the live row has `tokenRaw` `1000n * E18`, `bookedTradeIds` `[1]`, the trade `booked: true` and the decision `live_filled`. A second call leaves the row deep-equal. Today the trade is never picked up.
    - "a trade already in bookedTradeIds is only marked booked". Seed the row with `bookedTradeIds: [1]` and the post-fill balances; after the call the row is unchanged and the trade is `booked: true`.
    - "an event that fails does not stop the booking". Use a db proxy (as `test/helpers/spyDb.js` wraps collections) whose `events` `insertOne` throws on its first call, and two unbooked trades: both ids end in `bookedTradeIds`, both are `booked: true`, and one warn is logged.
    - "a settle whose booking throws is still applied and booked later". The proxy makes `portfolio` `replaceOne` throw once. `settleTrade` (via `settleHook`) returns `{ result }` whose note matches `/step 2 books it/`, the trade is `filled` with `booked: false`, and the next `finishPendingTrades()` books it.
  - `src/agent/tick.test.js`, after 'a live buy pending across ticks … books avgCost once' (:585): "a fill left unbooked keeps step 9 from re-basing the live row onto the wallet". Seed a stored live row, a filled buy with `booked: false` whose tokens the wallet already shows, and an unsettled send that recovery cannot settle (a row from a wallet with no key, so step 2 is skipped). After that tick, the row's `tokenRaw` is still the stored one. With the blocking row removed, the next tick books the buy once, and `avgCost` equals one booking's.
- Docs: none user-facing; record `trades.booked` and `portfolio.bookedTradeIds` in shared-shapes.

**1.9 s1b-20, s1b-22: `liveSwap`'s post-send reads book a revert with gas 0, or swallow the error silently** (bug, test-gap)
- Problem: `live.js:194-201`: a reverted swap whose receipt reads `null` on a lagging node does not throw, so `revertedFields` books `gasWei '0'` and `blockNumber null` and the gas paid is never counted. Both catch blocks (:199, :211) drop the error, and no test makes the receipt read fail.
- Fix: `pendingFields` takes an optional `resolveError` and adds it to the trade when given. Then:

  ```js
  if (err instanceof SendError && err.action === 'reverted' && err.hash) {
    // Mined and reverted. Until its receipt can be read the trade stays pending, so
    // resolvePendingTrades books the revert with the gas it really paid.
    try {
      const receipt = await ctx.read.call('eth_getTransactionReceipt', [err.hash]);
      if (!receipt) return trade(pendingFields({ ...facts, hash: err.hash, resolveError: 'mined and reverted, but the node returned no receipt yet' }));
      return trade(await revertedFields(ctx, { ...facts, hash: err.hash, receipt }));
    } catch (readErr) {
      return trade(pendingFields({ ...facts, hash: err.hash, resolveError: `mined and reverted, but its receipt could not be read: ${readErr.message}` }));
    }
  }
  ...
  } catch (readErr) {
    return trade(pendingFields({ ...facts, hash: r.hash, resolveError: `mined, but its fill could not be read now: ${readErr.message}` }));
  }
  ```
- Tests (RED first), `live.test.js` beside :140 and :228:
  - "a reverted swap whose receipt first reads null is pending, then booked reverted with its real gas": `liveSwap` returns `status 'pending'`, its hash, and a `resolveError` matching `/no receipt yet/`; after the stub is removed, `resolvePendingTrades` books `reverted` with `gasWei` = `gasUsed × effectiveGasPrice` (today: reverted with gas `'0'` at once).
  - "a receipt read that throws after a revert, or after a fill, leaves the trade pending with the error on it": both give `pending`, the hash, and a `resolveError` naming the error.

**1.10 s1b-15: no live swap reaches the gas estimate's failure** (test-gap)
- Problem: `test/helpers/fakeChain.js:59` always answers `eth_estimateGas` 60000, so no test reaches `gasLimitFor`'s `LegError` (`src/send/steps.js:20-30`) through `liveSwap`.
- Fix: `liveWorld` takes an `estimateGas` option and passes it into `fakeChain`'s `extra` handlers, as `routerRpc` does (`test/helpers/poolFixture.js:44`).
- Test: `live.test.js`: "a swap the node says would fail is refused before signing: no ledger row, no trade". Use an `estimateGas` that throws `RpcError({ code: 3, message: 'execution reverted' })`. `liveSwap` rejects with a `LegError` matching `/would fail|could not estimate/`, `findSend(swapKey(id))` is null, and nothing was sent.

**1.11 hd-13: no test of a settle applied by `start()`** (test-gap)
- Problem: `tick.js:566` applies queued commands at start with `settleTrade: settleHook`; no test queues a `trade_settle` before `start()`.
- Tests: `tick.test.js`, after the `trade_settle` tests (:1105), using the existing stuck-trade setup (:999-1035):
  - "start() applies a trade_settle queued while the agent was down, and the kill queued behind it": both commands `applied`, the trade `filled` with `settledBy: 'operator'`, the live row booked once, and `state.kill` set.
  - The same with an amount under `minOutRaw`: the settle is `rejected` `invalid_amount`, nothing is booked, and the kill still applies.

**Steps:**
- [ ] **Step 1: Write the failing tests** for 1.1-1.5 and 1.8-1.10 as listed (1.6 has none; 1.7 and 1.11 pin behaviour and may pass at once).
- [ ] **Step 2: Run them and watch them fail** for the reasons given:
  `node --test src/exec/live.test.js src/db/trades.test.js src/db/index.test.js src/agent/pendingTrades.test.js`
- [ ] **Step 3: Implement 1.1, 1.2 and 1.9** in `live.js`; run `node --test src/exec/live.test.js`: GREEN.
- [ ] **Step 4: Implement 1.3-1.6** in `trades.js`, `index.js` and `checkContext.js`; run `node --test src/db/trades.test.js src/db/index.test.js`: GREEN.
- [ ] **Step 5: Implement 1.8** (`trades.js` helpers, `live.js` `booked: false`, `pendingTrades.js`, `marketStep.js`); run `node --test src/agent/pendingTrades.test.js src/agent/tick.test.js`: GREEN.
- [ ] **Step 6: Add the 1.10 helper option and the 1.7 and 1.11 tests**; run the focused files again.
- [ ] **Step 7: Run the full suite:** `npm test`. It must report 0 failures, with pristine output.
- [ ] **Step 8: Update the docs** (README, `docs/API.md`, stage 1 spec §10, shared-shapes).
- [ ] **Step 9: Commit in groups**, each message ending with the trailer: (a) 1.1; (b) 1.2; (c) 1.3-1.7; (d) 1.8; (e) 1.9-1.10; (f) 1.11 and docs.

---

### Task 2: Risk checks and the signal fail closed

**Files:**
- Modify: `src/risk/checks.js` (`msOf` 30-34, `paused` 45-55, `stale_data` 57-66, `trades_per_hour` 104-111, `trade_size` 113-123, `net_buy` 159-168, `daily_loss` 197-210), `src/engine/signal.js:20`, `src/engine/propose.js:33`.
- Tests: `src/risk/checks.test.js`, `src/engine/signal.test.js`, `src/engine/propose.test.js`.
- Docs: stage 1 spec §5.2 (the checks' fail-closed rules), where it lists what blocks.

**Items:**

**2.1 s1a-71: `msOf` reads a seconds value as a 1970 epoch-ms time** (safety)
- Problem: `checks.js:30-34` accepts any positive number (`d > 0`) and any Date. A unix-seconds `lastSellAt` of 1.8e9 reads as 21 January 1970, the gap looks huge, and `opposite_side_gap` and `min_trade_gap` pass.
- Fix:

  ```js
  // The earliest time the agent can meet, in epoch ms: 1e11 ms is 1973-03-03. A number or Date below
  // it is a seconds value read as ms (1.8e9 s would be 21 Jan 1970) or garbage: no time, which blocks.
  const MIN_EPOCH_MS = 1e11;
  const msOf = (d) => {
    const ms = d instanceof Date ? d.getTime() : typeof d === 'number' ? d : NaN;
    return Number.isFinite(ms) && ms >= MIN_EPOCH_MS ? ms : NaN;
  };
  ```
  Every caller passes real times: `tradeStats` and the replay's `statsOf` (`src/learn/replay/run.js:145`, `T0` = 2026) give Dates, and `riskCtx` uses 2026.
- Test (RED first): `checks.test.js`, in 'gap checks' (:255): `lastSellAt: 1_800_000_000`, `lastTradeAt: 1_800_000_000` and `lastSellAt: new Date(1_800_000_000)` each block their check, with detail matching `/time unknown/`.

**2.2 s1a-69: `trade_size` reads an undefined `maxTradeQuote` as "no cap"** (safety)
- Problem: `checks.js:120-121` skips the cap for `null` and for `undefined`. Corrupt limits read as `{}` (`src/risk/limits.js:100-102`), so `undefined` is reachable, even though `maxTradePct` blocks first today.
- Fix: only `null` means no cap: `if (capQuote === undefined) return fail(code, 'MAX_TRADE_QUOTE unknown');`, placed before the cap comparison. The replay passes `{ ...config.limits, ...stored }` (`cycle.js:315`), where `maxTradeQuote` is always `null` or a number.
- Test (RED first): `limits: { maxTradeQuote: undefined }` blocks; `null` passes (today `undefined` passes).

**2.3 s1a-64: `stale_data` passes a future-dated snapshot** (safety)
- Problem: `checks.js:62`, `!(age <= STALE_MS)`, is false for a negative age.
- Fix, at `checks.js:62`:

  ```js
  if (!(age >= 0 && age <= STALE_MS)) {
    return fail(code, age < 0 ? `latest snapshot is ${Math.round(-age / 1000)} s in the future` : `latest snapshot is ${Math.round(age / 1000)} s old`);
  }
  ```
- Test (RED first): `snapshotAt: new Date(NOW_MS + 60_000)` blocks, with detail matching `/future/`.

**2.4 s1a-65: `trades_per_hour` passes a negative count; `net_buy` takes a negative amount** (safety)
- Fix: `trades_per_hour` fails 'trade count unknown' unless `count >= 0`; `net_buy` fails 'net buying or capital unknown' unless `num(ctx.proposal.amountInQuote) >= 0`.
- Test (RED first): `tradesLastHour: -5` blocks; a buy with `amountInQuote: -1` blocks `net_buy`.

**2.5 s1a-67: `daily_loss` with no time gives an Invalid Date pause end, which is never in force** (safety)
- Problem: `checks.js:207`, `nextUtcMidnight(ctx.now)` with `now` undefined, gives `until: Invalid Date`. `activePauses` compares `NaN > nowMs` (false), so the pause it writes is never in force.
- Fix: `if (!finite(capital, pct, num(ctx.now))) return fail(code, 'capital or time unknown');` at :202, before any effect. A check that cannot date its pause blocks this trade and writes none.
- Test (RED first): a breached daily loss (`capitalQuote: 90`, `dayStartCapitalQuote: 100`) with `now: undefined` blocks with no `effect` (today the effect's `until` is an Invalid Date); `now: undefined` with no breach blocks too.

**2.6 s1a-68, s1a-70: a `pause_minutes` that is NaN or missing passes `paused`** (safety)
- Problem: `checks.js:52-53`: `num(NaN) > 0` and `num(undefined) > 0` are false, so it passes. `mergeStates` always sets a number, but a direct caller or a future merge would fail open. (The `allow_buys` half of s1a-68 is fixed: `checks.js:232-233` and `merge.js:17` both read missing as on.)
- Fix: when `ctx.effective && ctx.effective.suggest` exists and `pause_minutes` is not a finite number, fail 'pause unknown'. A wholly absent `effective` stays the `state` check's job (it blocks a missing state).
- Test (RED first): `effective: { suggest: { pause_minutes: NaN } }` and `{ pause_minutes: undefined }` block; `{ pause_minutes: 0 }` passes.

**2.7 s1a-58: `decideSignal` throws on a null `effective` instead of waiting** (bug)
- Problem: `signal.js:20`, `clampSuggest(effective.suggest)`, runs before the `unknown` row's wait, so a null `effective` throws a TypeError.
- Fix: `clampSuggest(effective && effective.suggest)`.
- Test (RED first): `decideSignal({ ...base, effective: null })` returns `{ action: 'wait', reason: 'state_unknown' }`.

**2.8 s1a-59: signal test gaps** (test-gap)
- Tests, in `signal.test.js`:
  - a sell capped by `maxTradeQuote` with a state multiplier and `size_mult`, compared with `close()` (as for the buy at :76);
  - `tokenValueShare: NaN` never trades: it waits `inside_band`, since NaN comparisons are false;
  - `t = 0` (`edgeBps 0`, `totalFee 0`) with `mid === ref` waits `inside_band`.

  These pin today's behaviour; one that fails is a bug to fix here.

**2.9 s1a-60: a sell sized exactly at `MIN_TRADE_QUOTE` can be refused after truncation** (quality)
- Problem: `propose.js:33` compares the float `amountInQuote` after truncating to raw units. With `mid = 9 / 7919`, 18 decimals and `minTradeQuote 10`, a sell of `sizeQuote 10` gives `amountInQuote` 9.999999999999998 and waits `below_min_trade`.
- Fix: `if (amountInQuote < Number(engine.minTradeQuote) * (1 - 1e-9)) return { wait: 'below_min_trade' };` with a comment: truncation only ever shrinks, by at most one raw unit, far under 1e-9 relative. `signal.js:39` has already held the size to the minimum.
- Test (RED first): `orderSize` for that sell returns an order, not `{ wait }`. Assert the precondition first (`toNum(toRaw(10 / mid, 18), 18) * mid < 10`), so the test fails for the right reason.

**Steps:**
- [ ] **Step 1: Write the failing tests** (2.1-2.7, 2.9) and the 2.8 pins.
- [ ] **Step 2: Watch them fail:** `node --test src/risk/checks.test.js src/engine/signal.test.js src/engine/propose.test.js`
- [ ] **Step 3: Implement** 2.1-2.6 in `checks.js`, 2.7 in `signal.js`, 2.9 in `propose.js`.
- [ ] **Step 4: Run the same command: GREEN.** Then `node --test src/learn/replay/run.test.js src/learn/replay/sameCode.test.js src/agent/tick.test.js` (the replay and the tick run these checks).
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs**: stage 1 spec §5.2, one line each where the rule is described (a time before 1973 is unknown; a future snapshot is stale; `MAX_TRADE_QUOTE` undefined blocks; a non-finite `pause_minutes` blocks).
- [ ] **Step 7: Commit:** (a) 2.1; (b) 2.2-2.6; (c) 2.7-2.8; (d) 2.9.

---

### Task 3: Market-state rules and the merge fail closed

**Files:**
- Modify: `src/intel/rules.js` (15-36), `src/intel/merge.js` (5, 23-29, 39), `src/engine/states.js` (gains `STATE_ORDER`), and the importers of `STATE_ORDER`: `src/intel/summary.js:3`, `src/learn/trackRecord.js:4`, `src/engine/signal.test.js:6`, `src/engine/states.test.js:5`, `src/intel/merge.test.js:4`.
- Tests: `src/intel/rules.test.js`, `src/intel/merge.test.js`.
- Docs: stage 1 spec §4 (the rules' fail-closed list, the merge's rules).

**Items:**

**3.1 s1a-48: classifier thresholds that are missing or NaN make the rules answer calm** (safety)
- Problem: `rules.js:29-32` compares against `intelConfig.volHigh`, `thinImpactBps` and `trendPct`; against `undefined` or `NaN` every comparison is false. Config validates the environment's (`config.js:343-345`), but `marketStep.js:157` spreads a strategy version's `classifier` over them.
- Fix, before the rule hits:

  ```js
  // Fail closed: a threshold that is not a finite number would make every comparison false (calm).
  const badThresholds = ['volHigh', 'thinImpactBps', 'trendPct']
    .filter((k) => !(intelConfig && typeof intelConfig[k] === 'number' && Number.isFinite(intelConfig[k])));
  if (badThresholds.length) hits.push(['unknown', `classifier thresholds not valid: ${badThresholds.join(', ')}`]);
  ```
- Test (RED first): `classifyByRules({ metrics: quiet, intelConfig: {} })` is `unknown` (today `calm`); so is `{ ...cfg, trendPct: NaN }`.

**3.2 s1a-46: `anomalies: null` throws at `.filter`** (robustness)
- Fix: `const list = Array.isArray(anomalies) ? anomalies : [];` and use `list` (`rules.js:27`).
- Test (RED first): `anomalies: null` with calm metrics is `calm`, and with a non-finite volatility is `unknown`; neither throws.

**3.3 s1a-47: no metrics plus a critical anomaly answers `unknown`, not `manipulated`** (quality)
- Fix: compute `critical` first. With no metrics, return `{ state: 'manipulated', reasons: [critical anomaly …, 'no metrics yet'] }` when there is one, else today's `unknown`. Both block trading; the reason is truer.
- Test (RED first): `metrics: null` plus one `{ severity: 'critical', type: 'sandwich' }` gives `manipulated`.

**3.4 s1a-40: the merge counts a confidence above 1 or Infinity** (robustness)
- Fix: `merge.js:26` also requires `confidence <= 1`.
- Test (RED first): `confidence: 1.5` and `Infinity` are ignored (the rules decide, `source: 'rules'`).

**3.5 s1a-41: the merge trusts `parsed.reasons` to be an array of strings** (robustness)
- Fix: `merge.js:39`: `const claudeReasons = Array.isArray(intel.parsed.reasons) ? intel.parsed.reasons.filter((r) => typeof r === 'string') : [];`.
- Test (RED first): `reasons: 'abc'` adds no reasons (today it adds three, one per character), and `reasons: 5` does not throw.

**3.6 s1a-42: an intel read dated in the future counts for ever** (bug)
- Fix: `merge.js:28`: `return Number.isFinite(at) && at <= nowMs + 60_000 && nowMs - at <= 2 * intelConfig.everyMin * 60000;` with a comment: one minute of clock skew, no more.
- Test (RED first): a read dated a day ahead does not count; one dated 30 s ahead does.

**3.7 s1a-44: merge test gaps** (test-gap)
- Tests, in `merge.test.js`: confidence `NaN` and `'0.9'` are ignored; an `at` of `'not a date'` is ignored; a `suggest` with extra fields keeps only the five (`clampSuggest`); `state: '__proto__'` normalises to `unknown`; `rules` with no `reasons` gives `reasons: []` plus Claude's.

**3.8 s1a-45: `STATE_ORDER` lives in `merge.js` and is imported by the rules, the summary and the track record** (quality)
- Fix: move `STATE_ORDER` to `src/engine/states.js` (frozen, the same order) and export it there. `merge.js` imports it from there and stops exporting it; update every importer listed under **Files**.
- Test: none new. The order test (`merge.test.js:12`) moves to `states.test.js`, keeping its name.

**Steps:**
- [ ] **Step 1: Write the failing tests** for 3.1-3.6 and the 3.7 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/intel/rules.test.js src/intel/merge.test.js`
- [ ] **Step 3: Implement** 3.1-3.6.
- [ ] **Step 4: Run the same command: GREEN.**
- [ ] **Step 5: 3.8**: move `STATE_ORDER`, update the importers, and run `node --test src/engine/states.test.js src/engine/signal.test.js src/intel/summary.test.js src/learn/trackRecord.test.js`.
- [ ] **Step 6: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 7: Docs**: stage 1 spec §4: invalid thresholds are unknown; a critical anomaly is manipulated even with no metrics; a read is counted only up to a minute ahead of now and with confidence in [floor, 1].
- [ ] **Step 8: Commit:** (a) 3.1-3.3; (b) 3.4-3.7; (c) 3.8.

---
### Task 4: Funding: book what lands, record every step, the gas route

**Files:**
- Create: `src/montra/address.js` (`sameAddress`).
- Modify:
  - `src/funding/claim.js`: `same` (22), `checkFundingSetup` (31-49), `fundingDue` (54-76), `splitterCycle` (140-181), `recipientCycle` (183-203), `bookFunding` (208-217), `runFunding` (223-260), and a new `bookLandedFunding`;
  - `src/funding/gas.js`: `gasRouteFor` (22-31), the `permit2-allow` step (76);
  - `src/agent/recover.js` (18-56);
  - `src/agent/tick.js`: `sameAddress` (59), the two `recover` calls (443, 570), `funding()` (285-321);
  - `src/send/allowlist.js:51` (import `sameAddress`; nothing else changes there in this task).
- Tests: `src/funding/claim.test.js`, `src/funding/gas.test.js`, `src/agent/recover.test.js`, `src/agent/tick.test.js`.
- Docs: `docs/API.md` funding section (:776-826), README funding bullets, stage 1 spec §6.2.

**Items:**

**4.1 s1b-36: a recipient-mode to-trading transfer that lands after a maybe-sent is never booked** (bug: reads as profit, raises the peak)
- Problem: `claim.js:197-200` books `toTrading` only when the step returns at once. If the send is held and lands on a later tick, `recover()` settles the row (`recover.js:23-45`) and abandons the cycle (:48-54), and nothing books the money that reached the trading wallet. A splitter `collect` or `to-owner` left maybe-sent has the same gap.
- Fix: book each funding step once, keyed, and book late steps when recovery abandons the cycle.
  - `bookFunding(db, poolInfo, signedRaw, nowMs, key)`: the live row keeps `fundingBooked` (its last 50 keys, `"<fundingId>:<step>"`). A key already there books nothing; otherwise the booking and the key go in the one `savePortfolio`.
  - `runFunding`'s `book` becomes the line below, called as `book('collect', collected)`, `book('to-owner', -toOwner)` and `book('to-trading', toTrading)`:

    ```js
    const book = (step, signedRaw) => bookFunding(db, poolInfo, signedRaw, nowMs, `${fundingId}:${step}`);
    ```
  - `splitterCycle` records `collectRaw: String(owed)` before the collect step: `collect(me, owed)` takes exactly `owed`.
  - New, exported from `claim.js`:

  ```js
  // What each funding step moves into (+) or out of (-) the trading wallet, from what the cycle
  // recorded before that step was sent.
  const BOOKED_STEPS = {
    recipient: { 'to-trading': (doc) => doc.toTradingRaw },
    splitter: { collect: (doc) => doc.collectRaw, 'to-owner': (doc) => (doc.toOwnerRaw === null ? null : `-${doc.toOwnerRaw}`) },
  };

  // A cycle recovery is about to abandon (all its sends settled): each step of it that was mined
  // after the cycle stopped (a send held, then landed) is booked now, once (bookFunding's key).
  async function bookLandedFunding({ db, poolInfo, doc, repo, nowMs }) {
    const steps = BOOKED_STEPS[doc.mode] || {};
    for (const row of await repo.getSends({ cycleId: `funding:${doc.id}`, leg: 'funding' })) {
      const amountOf = steps[row.step];
      const raw = row.status === 'mined' && amountOf ? amountOf(doc) : null;
      if (raw === null || raw === undefined || !/^-?\d+$/.test(String(raw))) continue;
      await bookFunding(db, poolInfo, BigInt(raw), nowMs, `${doc.id}:${row.step}`);
    }
  }
  ```
  - `recover` takes `poolInfo` and `now`. Before it marks a running cycle failed (:50), it calls `bookLandedFunding({ db, poolInfo, doc: f, repo, nowMs: now() })`. Without `poolInfo` it warns and books nothing. `tick.js` passes `poolInfo` and `now` at :443 and :570; `init` sets `poolInfo` before either runs.
- Tests (RED first):
  - `claim.test.js`: "a recipient to-trading transfer held at first and landed later is booked once, by recovery". The to-trading send throws maybeSent; the cycle stays `running`; the fake lands the bytes; `recover()` settles the row and abandons the cycle. The live row's `fundingQuote` rises by `toTradingRaw` (today it is unchanged), and a second `recover()` changes nothing.
  - `claim.test.js`: "bookFunding books a key once". The same `(fundingId, step)` booked twice changes `fundingQuote` once.
  - `recover.test.js`: an abandoned splitter cycle whose `to-owner` row is `mined` books `-toOwnerRaw` once.

**4.2 s1b-35: in recipient mode a read that fails after the claim strands the claimed funds** (robustness)
- Problem: `claim.js:192` reads the trading wallet's capital after the claim has mined; a failure there leaves `claimedRaw` set, `toTradingRaw` null, and the next cycle sees nothing new to claim.
- Fix: compute `room` before the claim step. The claim pays the fee wallet, never the trading wallet, so the capital it reads is the same either way.
- Test (RED first): `claim.test.js`: the trading wallet's balance read throws once. The cycle fails before any send, the claim row does not exist, and a later cycle claims.

**4.3 s1b-37: a withdrawal can push the day start or the peak to ≤ 0; a splitter doc can show a negative `toTradingRaw`** (bug)
- Problem: `bookFunding` (:214-215) adds a negative amount unchecked. `rollDay` then treats `≤ 0` as unset (`portfolio.js:83`) and re-bases it to the next valuation: this works by accident, through a negative stored value. `splitterCycle` records `toTradingRaw: collected - toOwner` (:175, :180), which is negative when the sweep is larger than the collect. `docs/API.md:822` defines `toTrading` as "what reached the trading wallet", which in splitter mode is the collect.
- Fix: `out.dayStartCapitalQuote = Math.max(0, p.dayStartCapitalQuote + amount)` and the same for the peak, with a comment: 0 is "unset", and the next valuation re-baselines it to the capital then (the more careful baseline: a later loss counts from there). In `splitterCycle`, `toTradingRaw` is `collected` at :175 and in the return at :180.
- Tests (RED first): booking `-150` against a day start of 100 stores 0, not -50; a splitter cycle that collects 2 and sweeps 5 records `toTradingRaw '2'`, `toOwnerRaw '5'` (today `'-3'`). Update the existing splitter expectations that assumed `collected - toOwner`.
- Docs: `docs/API.md:822-823`: in splitter mode `toOwner` may exceed `claimed`, since the sweep returns the wallet's excess, not only this cycle's collect.

**4.4 s1b-30: a funding send that mined and reverted reads "may still land" and leaves the cycle running** (bug)
- Problem: `sender.js:75` throws a `SendError` with `action: 'reverted'` and `maybeSent: true`; `runFunding`'s catch (:250-253) writes "a send may still land" and leaves `running`. No recovery ever settles a `reverted` row, so the cycle waits until it is abandoned.
- Fix:

  ```js
  } catch (err) {
    const reverted = err instanceof SendError && err.action === 'reverted';
    const maybeSent = Boolean(err && err.maybeSent) && !reverted;
    await record(maybeSent
      ? { error: `${err.message} (a send may still land; it is settled on a later tick)`, steps }
      : { status: 'failed', error: reverted ? `${err.message} (it was mined and reverted: it moved nothing but its gas)` : err.message, steps });
  ```
- Test (RED first): `claim.test.js`: a claim whose receipt is a failed one leaves the doc `failed`, with an error matching `/mined and reverted/` (today `running`).

**4.5 s1b-29: a funding doc keeps no hash for a held or failed step** (docs)
- Fix: `step` in `runFunding` catches a throw from `runStep`, pushes `{ name, hash: (err && err.hash) || null, status }` with `status` `'reverted'` for a reverted `SendError`, `'held'` for any other maybe-sent, else `'failed'`, then rethrows. The catch already writes `steps`.
- Test (RED first): a claim that may still land leaves `steps` ending `{ name: 'claim', hash: <its hash>, status: 'held' }`.
- Docs: `docs/API.md:824`: `steps[].status` is `"mined"`, `"held"` (may still land), `"reverted"` or `"failed"`, and `hash` is `null` when nothing was sent.

**4.6 s1b-28: `checkFundingSetup` returns `tradingShareBps: 10000` in recipient mode** (quality)
- Fix: `claim.js:38` returns `tradingShareBps: null` (`tick.js:133` already uses `FUNDING_AI_PCT` in recipient mode).
- Test: update the recipient-mode assertion to `null`.

**4.7 s1b-31: the `permit2-allow` step uses the transfer lane, not the approval lane** (quality)
- Fix: `gas.js:76` `kind: 'approval'`.
- Test (RED first): `gas.test.js`: both permit steps were sent with `kind: 'approval'` (spy the sender's `send` args).

**4.8 s1b-33: `same` and the splitter share lookup are duplicated** (quality)
- Fix: new `src/montra/address.js` exports `sameAddress(a, b)` (`Boolean(a && b) && getAddress(a) === getAddress(b)`), used by `claim.js`, `allowlist.js` and `tick.js` in place of their copies. Leave `anomalies.js:28`: it compares lowercased trader strings that need not be addresses (tests use names such as `trader-a`), and `getAddress` would throw on them. Add `splitterShareOf(rpc, splitter, address)` → `{ index, shareBps }` in `claim.js`, used by `checkFundingSetup` (:41-46) and `fundingDue` (:63-69).
- Test: none new (a pure move); the funding and allowlist suites cover it.

**4.9 s1b-25: no test reaches the `empty` status** (test-gap)
- Tests: recipient mode with `creatorClaimable` 0 and splitter mode with `owed` 0 each give `status: 'empty'`, book nothing, and send no transfer.

**4.10 s1b-27: `gasRouteFor` swallows every error, and `init` builds the allowlist from that for the process's life** (robustness)
- Problem: `gas.js:25-30` `catch { return null; }`. A transport failure at start leaves the agent with no gas route, so the allowlist refuses every top-up, until a restart.
- Fix: `catch (err) { if (err instanceof RpcError) return null; throw err; }`. Only the node's own answer (the lens reverts for a token not launched on Montra, `src/market/pool.js:18`) means "no route". A transport error throws: `init` is retried by the next tick, and `topUpGas`'s throw is already a logged refusal (`tick.js:314-318`). Import `RpcError` from `../rpc/client`.
- Test (RED first): `gas.test.js`: `tokenView` throwing `new Error('socket hang up')` makes `gasRouteFor` reject; `RpcError({ code: 3, message: 'execution reverted' })` gives `null`.

**4.11 s1b-39, s1b-45: the "cycle still running" guard is untested, and its read sits outside the try** (test-gap, robustness)
- Problem: `tick.js:296` reads `runningFunding(db)` outside any try, so a database error there fails the whole tick, and no test reaches the warning.
- Fix: read it only when a cycle is due, as today, but inside a try; a failed read counts as "running", so no cycle starts on it:

  ```js
  let running = false;
  if (due && due.due) {
    try {
      running = (await runningFunding(db)).length > 0;
    } catch (err) {
      running = true; // unknown is running: fail closed
      log.warn(`reading the running funding cycles failed: ${err.message}; no funding this tick`);
    }
  }
  if (due && due.due && running) log.warn('funding is due, but a cycle is still running (or could not be read): not starting another');
  else if (due && due.due) { ... }
  ```
- Tests (RED first), in `tick.test.js` beside 'no funding cycle starts while a funding send may still land' (:377):
  - a `running` funding doc plus a due cycle: nothing is sent and the warning is logged;
  - with a due cycle, a db proxy whose `funding` `find` throws once: the tick still writes its snapshot and `lastTickAt`, and sends no funding (today the tick throws).

**Steps:**
- [ ] **Step 1: Write the failing tests** for 4.1-4.5, 4.7, 4.9-4.11.
- [ ] **Step 2: Watch them fail:** `node --test src/funding/claim.test.js src/funding/gas.test.js src/agent/recover.test.js`
- [ ] **Step 3: Implement** 4.1-4.7 and 4.10; `node --test src/funding/claim.test.js src/funding/gas.test.js src/agent/recover.test.js`: GREEN.
- [ ] **Step 4: Implement 4.8** (the move) and 4.11 (`tick.js`); `node --test src/agent/tick.test.js src/send/allowlist.test.js`: GREEN.
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs** (`docs/API.md` funding, README funding bullets, stage 1 spec §6.2: late steps are booked once by recovery, `toTrading` in splitter mode, step statuses; shared-shapes).
- [ ] **Step 7: Commit:** (a) 4.1; (b) 4.2-4.5; (c) 4.6-4.7 and 4.9; (d) 4.8; (e) 4.10; (f) 4.11.

---

### Task 5: Paper fills, portfolio math and the send guard

**Files:**
- Modify:
  - `src/exec/paper.js` (`paperFill` 44-83, `swapGas` 28-42);
  - `src/exec/portfolio.js` (`applyFill` 29-64, `rollDay` 79-99);
  - `src/montra/call.js:45-48` (`latestBlock`);
  - `src/market/price.js` (gains `big`), and `big`'s copies in `src/exec/paper.js:11`, `src/exec/portfolio.js:6`, `src/db/trades.js:6`, `src/learn/replay/run.js:28`, `src/learn/trials.js:24`;
  - `src/db/portfolio.js:19-23` (`dailyPage`);
  - `src/send/steps.js` (`settleHeld` 92-128);
  - `src/send/allowlist.js` (labels at 135-196, `checkBody` 202-212, the guard 233-247).
- Tests: `src/exec/paper.test.js`, `src/exec/portfolio.test.js`, `src/db/portfolio.test.js`, `src/send/steps.test.js`, `src/send/allowlist.test.js`, `src/montra/call.test.js`.
- Docs: stage 1 spec §5.3 (:289) and §6.3; README if it quotes a refusal message.

**Items:**

**5.1 s1b-1: `paperFill` trusts that `waitForBlock` returned a block late enough** (robustness)
- Fix: after `waitForBlock` (`paper.js:50`), throw `paperFill: the landing block ${block.number} at ${block.timestamp} is before ${proposal.blockTime + latencySec}` unless `Number.isSafeInteger(block.number) && Number.isFinite(block.timestamp) && block.timestamp >= proposal.blockTime + latencySec`.
- Test (RED first): a `waitForBlock` stub returning a block 1 s early rejects.

**5.2 s1b-2: a missing fee or base fee silently becomes 0** (bug: understates paper cost)
- Problem: `paper.js:51` `big(block.baseFeePerGas)`; `call.js:47` already coerces a missing base fee to `0n`; `paperLegs` reads `Number(feePips) || 0` (:22).
- Fix: `latestBlock` returns `baseFeePerGas: b.baseFeePerGas === undefined || b.baseFeePerGas === null ? null : BigInt(b.baseFeePerGas)`. `paperFill` throws unless `typeof block.baseFeePerGas === 'bigint' && block.baseFeePerGas > 0n`, and unless `Number.isInteger(proposal.feePips) && proposal.feePips >= 0 && proposal.feePips < 1_000_000`. Validate in `paperFill`, not `paperLegs`, which the replay shares. `claim.js`'s `sweepKeep` passes the base fee to `feeFieldsFromBase`, which then throws on `null`: a funding sweep with no base fee fails closed (note it in the commit).
- Tests (RED first): `paper.test.js`: a proposal without `feePips`, and a block with `baseFeePerGas: null`, each reject. `call.test.js`: `latestBlock` of a block with no `baseFeePerGas` gives `null`.

**5.3 s1b-3: `swapGas`' bare catch hides a transport failure** (robustness)
- Fix: `paper.js:39`: `catch (err) { if (isRevert(err) || err instanceof RpcError) return GAS.swapCap; throw err; }`, importing `RpcError` from `../rpc/client`. Only the node's answer falls back to the cap; a transport error throws, and the tick retries.
- Test (RED first): an `eth_estimateGas` that throws `new Error('fetch failed')` rejects `paperFill`; the existing revert fallback (`paper.test.js:93`) keeps passing.

**5.4 s1b-4: `applyFill` can drive a balance negative** (bug)
- Fix: in `applyFill`, a sell sells at most the tokens held: `const sold = tokenAmt < token ? tokenAmt : token;`. Its realized P&L is `toNum(quoteAmt * sold / tokenAmt) - toNum(sold) * avgCost` (when `tokenAmt > 0n`), and the token goes to `token - sold`; the quote received still adds in full. A buy, and gas on a HYPE quote, floor the quote at `0n`. This matches the track record's rule (`trackRecord.js:88-90`, `tracked = min(tokens, held)`). Paper and shadow rows never oversell (the `balance` check); this is for a live row whose balances lag the wallet. The "avgCost stale after a full sell" half is obsolete: a later buy recomputes it from 0 tokens.
- Test (RED first): `portfolio.test.js`: a sell of 150 tokens against 100 held leaves `tokenRaw '0'` and realizes only on the 100 held; a buy of more quote than held leaves `quoteRaw '0'`.

**5.5 s1b-5: a non-finite capital on a day roll writes NaN to `pnl_daily`** (robustness)
- Fix: in `rollDay`, after the peak update: `if (p.day !== day && !Number.isFinite(capitalQuote)) return { portfolio: p, closedDay: null };` (no roll: the next finite valuation rolls it). Add a comment that `endCapitalQuote` is the capital at the first valuation after 00:00 UTC.
- Test (RED first): `rollDay(p, { day: nextDay, capitalQuote: NaN })` returns `closedDay: null` and keeps `p.day` (today it writes a NaN day start and end).

**5.6 s1b-8 (parts: the portfolio and paper cases)** (test-gap)
- Tests: `portfolio.test.js`: a losing sell (negative realized P&L, today's counters) and a full sell (token 0). `paper.test.js`: a sell that reverts (the quote under `minOut`) books only `REVERT_GAS × baseFee`, and a quote that differs by block is read at the landing block's number (the quote stub keyed by `blockTag`).

**5.7 s1b-9: `dailyPage` with no mode filters on null; `big` is copied five times** (quality)
- Fix: `dailyPage` throws `dailyPage: mode must be paper or live` unless `mode` is one of them (`public.js:185` always passes one). Move `const big = (x) => BigInt(x ?? 0)` to `src/market/price.js`, export it, and import it in the five files listed under **Files**.
- Test (RED first): `db/portfolio.test.js`: `dailyPage(db, {})` and `dailyPage(db, { mode: 'shadow' })` reject.

**5.8 s1b-10: the stage 1 spec promises gas converted to quote, which the API never serves** (docs)
- Problem: spec `2026-12-01-elymm-design.md:289` says gas is "also converted to quote at the HYPE/quote mid"; the API serves `gasWei` and `gasHype` (`serialize.js:274-275`, `docs/API.md`). Building the conversion needs a HYPE/quote price source the agent does not read.
- Fix: amend the spec line to "gas in HYPE (`gasWei`, `gasHype`); a quote conversion is not built (no HYPE/quote price is read)". The owner is asked about this (see the final report).

**5.9 s1b-17: an allowlist change can leave a landed held send refused on every tick** (robustness)
- Problem: `settleHeld` (`steps.js:122-127`) calls the guarded `ctx.sender.resend`. The guard checks the stored bytes against today's allowlist before the sender reads the receipt (`allowlist.js:250-257`; `sender.js:212-214` reads it only after). If the allowlist no longer allows them, every tick throws a maybe-sent refusal, `recover` counts the row unsettled, and trading stays blocked, even when the bytes landed long ago.
- Fix:

  ```js
  try {
    const r = await ctx.sender.resend({ address: ctx.wallet.address, raw: row.raw, hash: row.hash, nonce: row.nonce, kind, persist });
    return { hash: r.hash, receipt: r.receipt || null };
  } catch (err) {
    // The allowlist changed since these bytes were signed: they are never broadcast again, but a
    // receipt or a confirmed drop still settles the row (observeSend: reads only).
    if (err instanceof NotAllowedError) {
      const seen = await observeSend(ctx, row).catch(() => null);
      if (seen) return seen;
    }
    throw unfinished(err);
  }
  ```
  Import `NotAllowedError` from `./allowlist` (`allowlist.js` does not import `steps.js`, so there is no cycle).
- Test (RED first): `steps.test.js`: a held row signed for a call the current allowlist refuses, whose transaction has a success receipt in the fake: `settleSend` returns `{ hash, receipt }` and the row is `mined` (today it throws maybe-sent on every call). With no receipt and no drop verdict it still throws maybe-sent, and nothing is broadcast.

**5.10 hd-25: inconsistent refusal labels, two plain-object checks, a fragile bool-word test** (quality)
- Fix:
  - Every refusal starts with its call's `Contract.function` label. `'token approve'` → `'token.approve'`, `'quote approve'` → `'quote.approve'`, `'quote transfer'` → `'quote.transfer'` (in the `undec(...)` labels and in the messages at `allowlist.js:136-153` and `193-196`). `'swapExactIn: …'` → `'LaunchRouter.swapExactIn: …'` (:127-131). `'gas route: …'` → `'UniversalRouter.execute: the gas route …'` (the `gasRouteRefusal` messages). Update the tests that match the old text.
  - One `const isPlainTx = (tx) => tx !== null && typeof tx === 'object' && !Array.isArray(tx);` with one message constant, used by `checkBody` (:203, which today lets an array through to "no contract creation") and by the guard (:242).
  - In the test at `allowlist.test.js:357-374`, find `zeroForOne`'s word by diffing the words of `buildBuy(args).data` and `buildSell(args).data` (the same args): assert exactly one word differs and use its index, instead of the first `0…0[01]` word.
- Test (RED first): `checkBody` given `[buildSell(...)]` refuses with the plain-object message (today: "no contract creation").

**Steps:**
- [ ] **Step 1: Write the failing tests** for 5.1-5.5, 5.7, 5.9 and 5.10, plus the 5.6 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/exec/paper.test.js src/exec/portfolio.test.js src/db/portfolio.test.js src/montra/call.test.js src/send/steps.test.js src/send/allowlist.test.js`
- [ ] **Step 3: Implement** 5.1-5.5 and 5.7, and run the paper and portfolio files: GREEN. Then `node --test src/funding/claim.test.js src/learn/replay/run.test.js src/agent/tick.test.js`, since `latestBlock` and `big` are shared.
- [ ] **Step 4: Implement** 5.9 and 5.10; run the steps and allowlist files: GREEN.
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs**: spec :289 (5.8); spec §6.3, where it quotes refusal text; README, if it quotes any.
- [ ] **Step 7: Commit:** (a) 5.1-5.3; (b) 5.4-5.6; (c) 5.7; (d) 5.8; (e) 5.9; (f) 5.10.

---

### Task 6: Redaction and the public API

**Files:**
- Modify: `src/log.js` (`SAFE` rule 24-42, `HEX64` 46-54), `src/redact.js` (`hostOnly` 18-21), `src/api/serialize.js` (`HOST_RE` 55, `eventView` default 581), `src/api/app.js` (error handler 32-39), `src/api/public.js` (`pageArgs` 41-47), `src/api/sse.js` (set-up 97-115, `poll` 155-190, the pool lookups 142-143 and 166-167), `src/config.js:101-105` (`oneOf`).
- Tests: `src/log.test.js`, `src/redact` cases in `src/log.test.js`, `src/api/serialize.test.js`, `src/api/app.test.js`, `src/api/public.test.js`, `src/api/operator.test.js`, `src/api/sse.test.js`, `src/config.test.js`.
- Docs: `docs/API.md` (errors table :70-90, paging :95-107, stream :1450-1456).

**Items:**

**6.1 hd-21: a bare 64-hex private key next to "key" is not redacted from logs** (safety)
- Problem: `log.js:46`, `HEX64 = /0x[0-9a-f]{64}(?![0-9a-f])/gi`, needs the `0x`. A key printed without it, such as `privateKey abab…`, passes. (Over-redacting a pool id that sits near "key" is accepted: it fails closed.)
- Fix: `const HEX64 = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-f])/gi;`. Keep the near-"key"/"private" rule, and update the comment.
- Test (RED first): `redactText('privateKey ' + 'ab'.repeat(32))` contains no `abab`; `redactText('tx ' + 'ab'.repeat(32))` is unchanged; the `0x` form near "key" stays redacted.

**6.2 hd-22 (the host half): `HOST_RE` misses undici's "attempted address", `ECONNRESET`, and `hostname=`** (safety: a provider host can carry a key in a path-style host)
- Fix (`serialize.js:55-60`): add `ECONNRESET` to the alternation next to `ECONNREFUSED` (it keeps the "looks like host:port or a dotted name" lookahead), and two more passes in `safeError`, before `LONG_HEX`. The 300-character cap is by design (Appendix A).

  ```js
  // undici: "connect ECONNREFUSED (attempted address: node.example:443)"; and "hostname=…" / "host: …".
  const ATTEMPTED_RE = /\(attempted address: [^)\s]+\)/g;
  const HOST_FIELD_RE = /\b(host(?:name)?)\s*[=:]\s*[^\s"'`<>,;()]+/gi;
  ...
  .replace(ATTEMPTED_RE, '(attempted address: [host])').replace(HOST_FIELD_RE, '$1=[host]')
  ```
- Test (RED first): `safeError` of `'connect ECONNREFUSED (attempted address: node.example:443)'`, `'read ECONNRESET node.example:443'` and `'getaddrinfo failed hostname=node.example'` contains no `node.example`.

**6.3 hd-24: the numeric safe-value rule covers every allowlisted name; `hostOnly` drops the punctuation after a URL** (quality, and safety for the first half)
- Problem: `log.js:24-30` shows any decimal string under an allowlisted name, so `{ pass: '123456' }` is shown. The Task 5 ruling allows only a boolean, a number or a 0x address for `pass` and `token`. `redact.js:19` strips trailing `),.;]}` before parsing, and the replacement loses them: `'see (https://node.example/k).'` becomes `'see (https://node.example'`.
- Fix: a decimal string is safe only under a name matching `/raw$/i` or listed in `NUMERIC_NAMES = new Set(['starttoken'])`. Pass `k` into `safeScalar` and `safeLeaves`. `hostOnly` keeps the tail:

  ```js
  const hostOnly = (text) => String(text).replace(WEB_URL_RE, (u) => {
    const tail = u.match(/[),.;\]}]*$/)[0];
    const out = redactUrl(u.slice(0, u.length - tail.length));
    return (out === '[not a URL]' ? '[url]' : out) + tail;
  });
  ```
- Tests (RED first): `{ pass: '123456' }` and `{ token: '999' }` are redacted, while `{ tokenRaw: '12345' }` and `{ startTokenRaw: '5' }` stay (the existing :119-120 assertions keep passing). `redactText('see (https://node.example/k).')` is `'see (https://node.example).'`.

**6.4 s1a-4: a bad `FUNDING_MODE` echoes the raw, untrimmed, unbounded value** (safety)
- Fix: `config.js:103` echoes the trimmed, lowercased `v`, cut to 40 characters:

  ```js
  const shown = v.length > 40 ? `${v.slice(0, 40)}...` : v;
  if (!options.includes(v)) fail(name, `must be one of ${options.join(' | ')}, got "${shown}"`);
  ```
- Test (RED first): `FUNDING_MODE: '  Bogus  '` throws a message containing `"bogus"`, not `"  Bogus  "`; a 200-character value appears cut to 40 characters plus `...`.

**6.5 s1b-48: `eventView` passes an unknown event type's data through raw** (safety)
- Fix: `serialize.js:581` `default: data = {};` with a comment that a new event type needs its own view.
- Test (RED first): `eventView({ seq: 1, type: 'mystery', data: { secret: 'x' } }, ctx).data` deep-equals `{}`.

**6.6 s1b-52: a body-parser 4xx other than a parse error becomes a 500** (bug)
- Fix: in `app.js`'s error handler, before the 500: `if (err && err.expose === true && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: { code: 'bad_request', message: 'the request body could not be read' } });`. Such errors are not logged as server errors.
- Test (RED first): `app.test.js`: a POST with `Content-Type: application/json; charset=utf-16` answers 415 with `error.code 'bad_request'` (today 500 `internal`).
- Docs: `docs/API.md` errors table: 415 `bad_request` for an unsupported charset or encoding.

**6.7 s1b-53: `?limit=` takes `1e2`, `0x10` and `' 5'`** (bug)
- Fix: `public.js:42`: a given `limit` must match `/^\d{1,3}$/` before `Number`, else the existing 400.
- Test (RED first): `limit=1e2`, `limit=0x10` and `limit=%205` each answer 400.

**6.8 s1b-55: no test pins that a tx hash survives `safeError`, or that an operator route's 500 is clean** (test-gap)
- Tests: `safeError('mined 0x' + 'ab'.repeat(32))` is unchanged; through `/api/operator/...`, a handler that throws `new Error('boom https://node.example/KEY')` answers JSON 500 `internal`, with no `KEY` and no `node.example` in the body.

**6.9 s1b-57: no test pins that path variants and OPTIONS cannot reach operator handlers without a key** (test-gap)
- Tests (`operator.test.js`): `POST //api/operator/pause`, `POST /api/operator/pause/`, `POST /API/OPERATOR/PAUSE` and `PUT /api/operator/pause`, with no key, each answer 401 or 404, and `commands` stays empty. `r.use(requireOperator)` gates the mount, so no handler change is expected; if one passes, fix it here.

**6.10 hd-26: the SSE set-up makes two queries, `sendLate` runs per batch, the pool lookup is written twice, and two doc and test gaps** (robustness, quality)
- Fix:
  - A new client reads its start and its late-watch window in one query. Replace the injectable `latest` with `latestWindow = async (db) => db.collection('events').find({}, { projection: { seq: 1 } }).sort({ seq: -1 }).limit(REORDER_WINDOW).toArray()`. `last` is `rows.length ? rows[0].seq : 0`, and `lateSeen` is `new Set(rows.map((r) => r.seq))`. The `Last-Event-ID` path keeps reading only the newest seq. Rename the tests' injected `latest` (for example the slow set-up at `sse.test.js:123`) to `latestWindow`.
  - `sendLate()` runs once per `poll`, on the loop's first batch only (a `first` flag).
  - `const poolOf = async () => { const s = await db.collection('state').findOne({ _id: 'agent' }, { projection: { info: 1 } }); return s && s.info ? s.info.pool : null; };` replaces both copies.
  - Extend the drain-in-time test (`sse.test.js:312-319`): after `drain`, a further event is delivered, and a later refused write arms exactly one new timeout. (Clearing the timer on close is already tested at :327: Appendix B.)
- Tests (RED first): with a spy on `events` reads (`test/helpers/spyDb.js`), a new client's set-up makes one `events` read (today two); a poll that reads two full batches calls the late-window `find` once.
- Docs: `docs/API.md:1454`: when no event is kept any more (all expired), every `Last-Event-ID` reads as 0, and the stream starts with the next event written.

**Steps:**
- [ ] **Step 1: Write the failing tests** for 6.1-6.7 and 6.10, and the 6.8 and 6.9 pins.
- [ ] **Step 2: Watch them fail:** `node --test src/log.test.js src/api/serialize.test.js src/api/app.test.js src/api/public.test.js src/api/operator.test.js src/api/sse.test.js src/config.test.js`
- [ ] **Step 3: Implement** 6.1-6.4: GREEN on `log.test.js` and `config.test.js`.
- [ ] **Step 4: Implement** 6.5-6.7 and 6.10: GREEN on the API files.
- [ ] **Step 5: Run the full suite** three times: `npm test` (the SSE tests were once flaky; each run must be 0 failures, pristine).
- [ ] **Step 6: Docs** (`docs/API.md`).
- [ ] **Step 7: Commit:** (a) 6.1-6.3; (b) 6.4; (c) 6.5; (d) 6.6-6.7; (e) 6.8-6.9; (f) 6.10.

---

### Task 7: Claude's market read: input, reply bounds, prompt, budget

**Files:**
- Modify: `src/intel/summary.js` (`sanitize` 7-22), `src/intel/schema.js` (a new `boundIntel`), `src/intel/claude.js` (the `SYSTEM_PROMPT` line at :45, `buildRequest` 95-110, `readJsonReply` 114-129, the `unsaved` tally 153-159).
- Tests: `src/intel/summary.test.js`, `src/intel/schema.test.js`, `src/intel/claude.test.js`, `src/learn/researcher.test.js` (it shares `readJsonReply`).
- Docs: stage 1 spec §4 ("Input", "Output"), README's Claude bullets.

**Items:**

**7.1 s1a-50: the summary sanitizer misses an address as an object key, a padded topic, or one with no `0x`** (safety: trader privacy)
- Problem: `summary.js:9-22` rewrites string values only, and `ADDRESS` needs `0x` plus exactly 40 hex.
- Fix: one `hideAddresses(s)` applies, in order:
  - `/0x0{24}([0-9a-fA-F]{40})(?![0-9a-fA-F])/g` → `shortHash('0x' + $1)` (a left-padded topic);
  - the existing `ADDRESS`;
  - `/(?<![0-9a-fA-Fx])[0-9a-fA-F]{40}(?![0-9a-fA-F])/g` → `shortHash('0x' + m)` (a bare address; a 64-hex hash has no 40-hex run with both boundaries, so it stays).
  `sanitize` runs it on string values and on object keys.
- Test (RED first): `sanitize({ [addr]: 1, topic: '0x' + '0'.repeat(24) + addr.slice(2), bare: addr.slice(2), hash: '0x' + 'ab'.repeat(32) })`: its JSON holds no `addr.slice(2).toLowerCase()` (case-insensitive), and the hash is unchanged.

**7.2 s1a-51: a read's `reasons` and `risk_flags` are unbounded** (safety: public, attacker-influenced text)
- Fix: `schema.js` exports `boundIntel(parsed)`: `reasons` cut to 5 and `risk_flags` to 10, each string cut to 300 characters. `claude.js`'s `readReply` applies it after `validateIntel` passes. Truncate rather than reject, so a careful read (`manipulated`) is not thrown away for its length; the prompt already says "at most 5" (:46).
- Test (RED first): a reply with 7 reasons, one of 5,000 characters, and 12 flags is stored with 5 reasons, all ≤ 300 characters, and 10 flags.

**7.3 s1a-52: the system prompt hard-codes the 0.5 confidence floor** (quality)
- Fix: `claude.js:45`: "A read below the confidence floor given in the message is ignored, so do not inflate it." `buildRequest` adds the line `` `Confidence floor: ${config.intel.minConfidence}` `` after `Rules classifier state`. The system prompt stays byte-stable (cached).
- Test (RED first): with `minConfidence: 0.7`, the request's user text contains `Confidence floor: 0.7`, and the system prompt does not contain `0.5`. Update the fixed-prompt test (:264) if it pins the old sentence.

**7.4 s1a-54: a refusal's `stop_details` is not stored** (robustness)
- Problem: `claude.js:117` returns `error: 'refusal'`. The SDK's reply carries `stop_details: { type: 'refusal', category, explanation }` (`node_modules/@anthropic-ai/sdk/resources/messages/messages.d.ts:4068-4097`).
- Fix, in `readJsonReply` (the researcher shares it):

  ```js
  if (res && res.stop_reason === 'refusal') {
    const d = res.stop_details;
    const detail = d && d.type === 'refusal'
      ? `${d.category ? ` (${d.category})` : ''}${d.explanation ? `: ${String(d.explanation).slice(0, 200)}` : ''}`
      : '';
    return { output, parsed: null, error: `refusal${detail}` };
  }
  ```
- Test (RED first): `stop_reason: 'refusal'` with `stop_details: { type: 'refusal', category: 'cyber', explanation: 'x' }` stores `error: 'refusal (cyber): x'`. The existing refusal tests (`claude.test.js:153`, `:193`; `researcher.test.js`) keep `'refusal'` when there are no details.

**7.5 s1a-55: no test of a `max_tokens` reply** (test-gap)
- Test: `stop_reason: 'max_tokens'` stores `error: 'max_tokens'`, keeps `output`, sets `parsed: null`, and books the usage cost.

**7.6 hd-5: the `unsaved` tally's `Math.max` and day reset read as a mis-attribution risk** (robustness)
- Finding: there is no mis-attribution path. `run()` sets `unsaved.day` to the read's own day just before `record()` (:196-198), and `maybeRead`'s `current` lets one read run at a time, so a subtraction always meets its own day's tally. A tally reset on a new day holds spend that can no longer count against today's budget.
- Fix: a comment at :153-159 saying exactly that, and that `Math.max(0, …)` is only a floor against float rounding. No new test: comment only.

**7.7 hd-6: no test of `emitEvent` throwing after a successful insert** (test-gap)
- Test: `claude.test.js`, beside :162: a db proxy whose `events` `insertOne` throws. The `intel` row is stored, the spend counts in `spentToday` (the next read sees it), the read resolves `null` with the error logged, and the next read is not blocked (`inFlight()` false).

**Steps:**
- [ ] **Step 1: Write the failing tests** for 7.1-7.4 and the 7.5 and 7.7 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/intel/summary.test.js src/intel/schema.test.js src/intel/claude.test.js src/learn/researcher.test.js`
- [ ] **Step 3: Implement** 7.1-7.4 and 7.6.
- [ ] **Step 4: Run the same command: GREEN.**
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs**: stage 1 spec §4 (keys and padded addresses are hidden; reasons and flags are bounded; the floor is in the message; a refusal's category is kept).
- [ ] **Step 7: Commit:** (a) 7.1; (b) 7.2; (c) 7.3; (d) 7.4-7.5; (e) 7.6-7.7.

---

### Task 8: Operator commands and the resume re-baseline

**Files:**
- Modify: `src/agent/commands.js` (`reasonError` 66-70, pause/kill 106-113, resume 238-267, `applyCommands` 343-376), `src/db/commands.js` (`pendingCommands` 28-33), `src/agent/limitEffects.js` (`rebaseline` 75-100), `src/agent/marketStep.js` (213-226).
- Tests: `src/agent/commands.test.js`, `src/db/commands.test.js`, `src/agent/tick.test.js`.
- Docs: README "Resume re-baselines" (:170) and the operator-calls intro, `docs/API.md` (`rebaselined`, the command order note), stage 1 spec §7.

**Items:**

**8.1 s1b-44: the re-baseline flag is cleared and its status sent before the re-baselined row is saved** (robustness)
- Problem: `limitEffects.js:93-98` patches the state and emits the status inside `rebaseline`; `marketStep.js:225` saves the row afterwards. A crash in between clears the flag with the row unsaved, so the limit trips again on the old numbers.
- Fix: `rebaseline` returns `{ portfolio, commit }`. `commit` is an async function that does today's `patchState`, `noteCommand` and `emitStatus`; with nothing to do it is a no-op. `marketStep` runs `const rb = await rebaseline(...)`, uses `rb.portfolio`, and calls `await rb.commit()` right after `savePortfolio` (:225), before `lossLimits`.
- Test (RED first): `tick.test.js`, beside the resume re-baseline tests (:503): a db proxy whose `portfolio` `replaceOne` throws once on the tick after a confirmed resume. The flag is still in `state.rebaseline` (today it is gone), and the next tick re-baselines and clears it.

**8.2 s1b-46: a re-baseline flag for a dormant mode waits for ever** (safety)
- Problem: `limitEffects.js:76-78` keeps a mode in the flag until that mode is valued, with no age limit. A mode switched on months later is re-baselined then, forgiving the drawdown it built while dormant. (The Task 14 ruling keeps the flag per mode "until its valuation"; an age limit does not contradict it.)
- Fix: `const REBASELINE_MAX_AGE_MS = 24 * 3_600_000;`. In `rebaseline`, before the per-mode filter, a kind whose `asked[k].at` is older than the limit is dropped (the patch sets it to `null`), with a warn naming the command(s) and the modes it never reached; the drop goes into `commit`.
- Test (RED first): a `rebaseline.drawdown` flag 25 h old naming `['paper', 'live']`, on a paper tick: no re-baseline is applied, the flag is cleared, and the warn is logged.
- Docs: README :170 and `docs/API.md` (`rebaselined`): a row not valued within 24 h of the resume keeps its old baseline.

**8.3 s1b-47: a second resume overwrites the first's flag** (quality)
- Problem: `commands.js:256` and `:263` set `rebaseline.daily` and `rebaseline.drawdown` outright, so the first command's modes not yet valued, and its `rebaselined` note, are lost.
- Fix: the flag becomes `{ commandIds, at, modes }`. A resume merges into a flag already there: `commandIds` = the old ids (or `[old.commandId]` for the old shape) plus `cmd.id`; `modes` = the union; `at` = this resume's time (the 24 h of 8.2 count from the latest resume). `rebaseline` notes every id in `commandIds` (falling back to `[commandId]`).
- Test (RED first): two confirmed resumes before the next valuation; after it, both commands' results carry `rebaselined.paper`.

**8.4 s1a-19: a command can be applied before a lower id that is not visible yet** (robustness)
- Problem: `insertCommand` takes its id from `nextSeq`, then inserts (`db/commands.js:18-22`). Two posts a few ms apart (`pause`, then `resume`) can have id N+1 visible before N, and the agent applies N+1 first.
- Fix: `pendingCommands(db, { types, excludeTypes, holdGapMs = 0, nowMs = Date.now() })`. With `holdGapMs > 0`, after reading the pending list, read the ids in `[first - 1, last]` that exist (any status, `projection: { id: 1 }`). Cut the list at the first command whose `id - 1` (when ≥ 1) does not exist and whose `at` is under `holdGapMs` before `nowMs`. `applyCommands` passes `holdGapMs: 2000, nowMs`. A gap older than 2 s is an insert that never happened, and is passed over.
- Test (RED first): `db/commands.test.js`: insert raw rows id 1 and id 3, both pending, with `at: now`. `pendingCommands` with the hold returns only `[1]`; with `nowMs` 2,001 ms later it returns `[1, 3]`. A lone id 2 with no id 1 is held the same way.

**8.5 s1a-17: `db/commands.test.js` tests depend on their order** (test-gap)
- Fix: `test.beforeEach(() => clearDatabase(mongo.db))` (from `test/helpers/mongo.js`), and each test seeds its own rows.
- Test: `node --test --test-name-pattern "<the last test's name>" src/db/commands.test.js` passes on its own.

**8.6 s2-17: `reasonError` checks the untrimmed length; pause and kill keep their own copy** (quality)
- Fix: `reasonError` trims first, then checks emptiness and `REASON_MAX`. `pause` and `kill` (:110-111) call it and return `b.reason.trim()`.
- Test (RED first): a reason of 150 characters plus 60 trailing spaces is accepted, trimmed, for `pause`, `kill`, `strategy_reject` and `trade_settle` (today 400: over 200).

**Steps:**
- [ ] **Step 1: Write the failing tests** for 8.1-8.4 and 8.6; apply 8.5 to the test file.
- [ ] **Step 2: Watch them fail:** `node --test src/agent/commands.test.js src/db/commands.test.js src/agent/tick.test.js`
- [ ] **Step 3: Implement** 8.1-8.3 (`limitEffects.js`, `marketStep.js`, the resume in `commands.js`).
- [ ] **Step 4: Implement** 8.4 and 8.6. Run the same command: GREEN.
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs** (README, `docs/API.md`: the 24 h limit, merged resumes, and "a command posted a moment after another waits up to 2 s for it"; stage 1 spec §7; shared-shapes `rebaseline.<kind>.commandIds`).
- [ ] **Step 7: Commit:** (a) 8.1; (b) 8.2-8.3; (c) 8.4-8.5; (d) 8.6.

---
### Task 9: Learner cycle: lease fence, ranges, search

**Files:**
- Modify: `src/learn/cycle.js` (`limitsOf` 315, `search` 455-475, `research` 482-495, `validate` 530-545, `runSteps` 655-690), `src/learn/trials.js:147`, `src/strategy/versions.js` (a new `learnerRanges`), `src/learn/search.js` (`round4` 8, the window 24-29), `src/learn/gates.js` (`TOP_TRAINING` 7, `evaluate` 103-150), `src/learn/researcher.js` (194, 199).
- Tests: `src/learn/cycle.test.js`, `src/learn/trials.test.js`, `src/strategy/versions.test.js`, `src/learn/search.test.js`, `src/learn/gates.test.js`, `src/learn/researcher.test.js`.
- Docs: stage 2 spec §16 Build notes; README learning paragraphs (:217-253) where they describe what a cycle searches.

**Items:**

**9.1 s2-65: a step's result can be written after the lease was lost** (safety)
- Problem: `cycle.js:666-689` beats the heartbeat before a step, then `setCycleStep` writes its result unconditionally. A learner that lost its lease while a long step ran (a restart overlap is exactly when two learners exist) writes over the new owner's cycle.
- Fix: in `runSteps`, after the try/catch around `steps[name](cycle)` and before `setCycleStep`, run `await heartbeat();`. A `LeaseLostError` then propagates and the result is discarded; the failure path (`setCycleStep(... 'failed' ...)`) gets the same `await heartbeat()` before it writes. The remaining window is one round trip, which only a transaction across `locks` and `learning_cycles` could close; say so in the comment.
- Test (RED first): `cycle.test.js`: a `heartbeat` that throws `LeaseLostError` on its second call (the one after the step). `runCycle` rejects with `LeaseLostError`, and the cycle's `steps.collect` is still unset (today it is recorded).

**9.2 hd-12: search and research use the learner's ranges, not the agent's** (bug: a wasted cycle)
- Problem: `cycle.js:461` and `:488` pass `baselineRanges(db, config)`, built from the learner's `LEARN_RANGE_*`. When the agent's (`state.learnRanges`) are narrower, the winner is refused at `strategy_shadow` (`invalid_params`) and the cycle is wasted.
- Fix: `versions.js` gains:

  ```js
  // The ranges a learned candidate must fit to be inserted (baselineRanges, this process's) and to be
  // run (agentRanges, the agent's): per number param, the overlap. Both are built around the stored
  // v1.0, so v1.0's value is in both and the overlap is never empty.
  async function learnerRanges(db, config, state) {
    const mine = await baselineRanges(db, config);
    const agent = await agentRanges(db, config, state);
    return Object.fromEntries(Object.entries(mine).map(([name, [lo, hi]]) => {
      const [alo, ahi] = agent[name] || [lo, hi];
      return [name, [Math.max(lo, alo), Math.min(hi, ahi)]];
    }));
  }
  ```
  `search` and `research` read `stateForLearner(db)` and pass `learnerRanges(db, config, state)`.
- Test (RED first): `cycle.test.js`: `state.learnRanges` with `edgeBps: [40, 45]` against the learner's built-in range; every search candidate's `edgeBps` lies in [40, 45], and the researcher's input `ranges.edgeBps` is `[40, 45]`. `versions.test.js`: a unit test of `learnerRanges`' overlap, including `null` (infinite) bounds read back from state.

**9.3 hd-18: `limitsOf` spreads `state.limits` over the environment's, whatever it is** (robustness)
- Problem: `cycle.js:315` and `trials.js:147`: `{ ...config.limits, ...(state.limits || {}) }`. A string spreads its characters, an array its indexes. It is safe today only behind the `limits_corrupt` guard (`cycle.js:666-676`).
- Fix: both read `{ ...config.limits, ...runtimeLimitsOf(state) }`, with `runtimeLimitsOf` from `src/risk/limits.js` (already a learner-safe module).
- Test (RED first): `cycle.test.js`: with stored `limits: 'abc'` the replay's `limits` (captured through the injected `loadMarkets`) has no key `'0'`. Call the step past the guard by giving the fake state valid limits for the guard and `'abc'` for the read, or export `limitsOf` for the test.

**9.4 hd-19: a resumed cycle whose recorded step failed `limits_corrupt` ends with outcome `failed`** (quality)
- Fix: `cycle.js:659`: when the recorded failed step's `error` starts with `'limits_corrupt:'`, finish with outcome `'limits_corrupt'`.
- Test (RED first): a cycle stored with `steps.collect = { status: 'failed', error: 'limits_corrupt: …' }` and no `finishedAt`: `resume()` finishes it `failed` with outcome `limits_corrupt` (today `failed`).

**9.5 s2-55: the search never moves a param whose active value is 0** (bug)
- Problem: `search.js:26-29`: with `from = 0`, `lo = hi = 0`, so a zeroed `states.thin.sizeMult` can never be searched back up. `applyChanges` itself steps a zero by its range's width (`params.js`, the step bound in `applyChanges`).
- Fix: when `from === 0`, `lo = Math.max(min, 0)` and `hi = Math.min(max, ((max - min) * maxStepPct) / 100)`, which is `applyChanges`' own rule; otherwise unchanged.
- Test (RED first): `search.test.js`: from `states.thin.sizeMult = 0` with `maxStepPct 25` and size 24, some candidate sets it above 0 and inside its range (today none does).

**9.6 s2-57: `round4` rounds a tiny param to 0** (robustness)
- Fix: `const round4 = (x) => (Math.abs(x) >= 1 ? Number(x.toFixed(4)) : Number(x.toPrecision(4)));` keeps today's seeded values for params ≥ 1 and keeps four significant digits below 1.
- Test (RED first): with a `volHigh` range of `[0.0001, 0.0002]`, a candidate that changes `volHigh` gets a value above 0. Update any seeded expectation that changes, and say which in the commit.

**9.7 s2-56: Claude's candidates are replayed on every training segment, and the score is never used** (robustness)
- Fix: in `gates.js` `evaluate`, training runs only for `c.source === 'search'` (`training: null` otherwise); in `cycle.js:541`, `replayAll(mk, training, ...)` gets only the pending search candidates.
- Test (RED first): `gates.test.js`: with a `fakeRun` counting calls per strategy, a Claude candidate triggers no training-segment runs and its result has `training: null`.

**9.8 s2-58: `evaluate` with no candidates is untested** (test-gap)
- Test: `evaluate({ candidates: [], ... })` returns the baseline, `results: []`, and `ownGateOpen` from the own segments.

**9.9 s2-59: the researcher's failure test never checks the cost of a refusal, a cut-off or a missing key** (test-gap)
- Test: `researcher.test.js:161`: each of the three asserts its exact `costUsd` (usage-based for a refusal and a cut-off, 0 for a missing key).

**9.10 s2-61: dead `.slice` guards in the researcher** (quality)
- Fix: remove the slices at `researcher.js:194` and `:199`; `validateResearch` already refuses longer arrays (`src/learn/schema.js:72-79`). No new test: the researcher tests prove it.

**9.11 s2-66 (`TOP_TRAINING` half): the constant is defined twice** (quality)
- Fix: export `TOP_TRAINING` from `gates.js` and import it in `cycle.js` (drop `cycle.js:36`). No new test. (The `stressOk` half is Appendix A.)

**Steps:**
- [ ] **Step 1: Write the failing tests** for 9.1-9.7 and the 9.8 and 9.9 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/learn/cycle.test.js src/strategy/versions.test.js src/learn/search.test.js src/learn/gates.test.js src/learn/researcher.test.js src/learn/trials.test.js`
- [ ] **Step 3: Implement** 9.1-9.7, then 9.10 and 9.11.
- [ ] **Step 4: Run the same command: GREEN.** Then `node --test test/learner.test.js` (the learner's isolation allowlist).
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs**: stage 2 spec §16 (the step result is fenced by a heartbeat; the search uses the overlap of both ranges; a zero param can be searched; Claude's candidates get no training run); README where it says what a cycle searches; shared-shapes `learnerRanges`.
- [ ] **Step 7: Commit:** (a) 9.1; (b) 9.2-9.3; (c) 9.4; (d) 9.5-9.6; (e) 9.7-9.9; (f) 9.10-9.11.

---

### Task 10: Market data: depth, anomalies, metrics, swap ingest

**Files:**
- Modify: `src/market/depth.js` (`probeDepth` 19-43), `src/agent/marketStep.js:134` (the depth call only), `src/market/anomalies.js` (`priceJump` 86-110, the round_trip rule 36-53, a comment), `src/market/metrics.js:30-32`, `src/market/ingest.js` (`getLogs` 27-37, `toSwap` 97, `lookupTraders` 124-131, `ingestSwaps` 154-187), `src/agent/marketStep.js:116-120` (the stuck-cursor warning text only).
- Tests: `src/market/depth.test.js`, `src/market/anomalies.test.js`, `src/market/metrics.test.js`, `src/market/ingest.test.js`.
- Docs: stage 1 spec §3 (depth, anomalies, ingest), and the own-swaps note in §3's anomaly table.

**Items:**

**10.1 s1a-21: depth probes price a buy with the pool's fee, not the buy fee** (bug)
- Problem: `marketStep.js:134` passes `totalFee` only, and `depth.js:40` uses it for both sides. Inside an anti-snipe window a buy pays `buyFee`, which is higher (Montra docs `llms-full.txt:889`: `poolView.buyFee` is "what a buy pays now"). So the buy probe's impact reads high and can classify the pool `thin`.
- Fix: `probeDepth(rpc, poolInfo, { probeQuote, mid, totalFee, buyFee = totalFee, blockTag })` uses `buyFee` for buy probes and `totalFee` for sells; `marketStep.js:134` passes `buyFee: read.buyFee`. (`propose.js:52` keeps `totalFee` for a proposal's impact: that is a check input, outside this item.)
- Test (RED first): `depth.test.js`: the same quotes with `buyFee` 200,000 pips and `totalFee` 10,000 give a lower buy impact than with `totalFee` alone, and the same sell impact.

**10.2 s1a-33: one price move can raise two `price_jump` anomalies across a minute boundary** (bug)
- Problem: `anomalies.js:98` keys it `price_jump:${Math.floor(t / 60)}`, so the same move seen by ticks on either side of a minute boundary gets two keys.
- Fix: key the move by its direction and the time of its later extreme point, which stays the same while the price holds: `` `price_jump:${up ? 'up' : 'down'}:${pts[Math.max(lo, hi)].time}` ``. Ties keep the first point (the strict `<` and `>` at :101-102), so a mid equal to the swap's `priceAfter` keeps the swap's time. The evidence is unchanged.
- Test (RED first): a swap at time `Ts` raising the price 10%, seen at `Ts + 20` and `Ts + 50`, with `floor((Ts+20)/60) !== floor((Ts+50)/60)`, gives one key. Update the test at `anomalies.test.js:75` that pins the old key.
- Docs: stage 1 spec's anomaly table (the `price_jump` key).

**10.3 s1a-34: round_trip fires on sell-then-buy too, and its evidence names are positional** (docs)
- Fix: a comment at `anomalies.js:36-53`: either order counts, and `buyTx`/`sellTx` in the evidence name the trade by its side, not by its time. Keep the public evidence keys.
- Test: sell-then-buy by one trader inside the window fires `round_trip` (this pins today's behaviour).

**10.4 s1a-35: missing anomaly and metrics cases** (test-gap)
- Tests: in `anomalies.test.js`:
  - a sandwich of A, A, A (no victim) does not fire;
  - a sandwich whose attacker sells before the victim does not fire;
  - a `price_jump` down;
  - a `price_jump` whose earlier point is `prevSnapshot`;
  - a jump spread over more than 60 s does not fire;
  - concentration with 5 or more trades and the top trader under 50% does not fire;
  - `liquidity_change` with 0 liquidity before does not fire (no division by 0).

  In `metrics.test.js`, a swap at exactly 300 s ago counts in the 5 min window or not, as the code's comparison says (pin it). The RULES drift guard (`anomalies.test.js:18`) also checks one boundary per rule.

**10.5 s1a-36: `metrics.js` counts any side but `buy` as a sell** (quality)
- Fix: `metrics.js:30-32` `else if (s.side === 'sell')`; a malformed side counts as a trade, in neither volume.
- Test (RED first): a swap with `side: 'x'` adds to `trades` and to neither buy nor sell volume.

**10.6 s1a-37: our own swaps count in round_trip and concentration, and nothing says so** (docs)
- Fix: a comment in `anomalies.js`, and a line in the stage 1 spec's anomaly table: our own swaps count, and the 600 s opposite-side gap and the 20% volume cap keep us out of both. No test.

**10.7 s1a-26: no test across the 10,000-block chunk boundary, or of a budget cut in a later chunk** (test-gap)
- Tests (`ingest.test.js`): swaps at blocks 10,000 and 10,001 (two chunks) come back in order and are stored; with `maxTxLookups` cutting in the second chunk, the cursor stops before the cut block. (After 10.12 the chunking is `scanLogs`'; the test pins the result, not the ranges.)

**10.8 s1a-27: a swap's side and its fee pairing use two direction rules** (quality)
- Problem: `ingest.js:97` uses `q < 0n ? 'buy' : 'sell'`, while `zeroForOneOf` (:56) is what pairs the fee. A swap with a zero quote amount is classed differently by the two.
- Fix: `side: zeroForOneOf(sw) === poolInfo.quoteIsCurrency0 ? 'buy' : 'sell'` (a buy pays the quote in: currency0 in when the quote is currency0). Comment it.
- Test (RED first): a Swap with a quote amount of 0 and the token out gets the side its FeeAccrued `zeroForOne` implies, for both pairings.

**10.9 s1a-28: item errors in `lookupTraders` are swallowed, and the stuck-cursor warning cannot say why** (test-gap)
- Fix: `lookupTraders` returns `{ traders, firstError }` (the first item `error.message`, or "the node returned no transaction for <hash>"). `ingestSwaps` returns `stuck: { block, reason } | null` with its result. `marketStep.js:120` adds `: ${ing.stuck.reason}` to its warning.
- Test (RED first): an `eth_getTransactionByHash` item answering `{ error: { code: -32000, message: 'missing trie node' } }` for one tx: nothing is written for that block, the cursor stops before it, and `stuck.reason` matches `/missing trie node/`.

**10.10 s1a-29: trader lookups run again for swaps already stored** (robustness)
- Fix: before `lookupTraders`, read the stored `trader` for the kept tx hashes from `collection` (`find({ ...(extra.poolId ? { poolId: extra.poolId } : {}), txHash: { $in: hashes } }, { projection: { _id: 0, txHash: 1, trader: 1 } })`) and look up only the rest. Naming `poolId` keeps the corpus read on its unique `{ poolId, txHash, logIndex }` index, which Task 14 relies on when it drops `corpus_swaps`' `{ txHash, logIndex }` index.
- Test (RED first): ingest a range, rewind the cursor, and ingest it again: the second run makes no `eth_getTransactionByHash` call (today it repeats every one).

**10.11 s2-27: `Object.assign(s, extra)` can overwrite a swap's identity fields** (robustness)
- Fix: `ingest.js:184`: copy only the keys `s` lacks: `for (const [k, v] of Object.entries(extra)) if (!(k in s)) s[k] = v;`.
- Test (RED first): `extra: { txHash: 'x', poolId: 'p' }` leaves `txHash` as logged and sets `poolId`.

**10.12 s2-34: `ingestSwaps` reads 10,000 blocks a query and fails on an answer of over 10,000 logs** (robustness)
- Problem: `ingest.js:28-36`. Montra allows 100,000 blocks for a query that names a contract and an indexed topic, and answers at most 10,000 logs (`llms-full.txt:2192`). An answer over the cap makes the whole call throw, on the agent's live ingest and on the corpus backfill. `src/learn/rpc.js` `scanLogs` already splits on the cap.
- Fix: `getLogs` runs `scanLogs(rpc, { address, topics: [topic, poolId], fromBlock, toBlock, maxBlocks: MAX_BLOCKS_INDEXED, onRange: (logs) => { for (const l of logs) if (!l.removed) out.push(l); } })`. Keep exporting `MAX_BLOCKS` (10,000), the window callers ingest at once (`corpus.js` imports it), so cursors are unchanged.
- Test (RED first): a fake RPC that refuses `eth_getLogs` for a range holding more than 3 logs (as `rpc.test.js`' `logsNode({ cap })` does): `ingestSwaps` over 6 swaps returns all 6 (today it throws).

**Steps:**
- [ ] **Step 1: Write the failing tests** for 10.1, 10.2, 10.5 and 10.8-10.12, and the 10.3, 10.4 and 10.7 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/market/depth.test.js src/market/anomalies.test.js src/market/metrics.test.js src/market/ingest.test.js`
- [ ] **Step 3: Implement** 10.1-10.6 (depth, anomalies, metrics); then 10.8-10.12 (ingest).
- [ ] **Step 4: Run the same command: GREEN.** Then `node --test src/agent/tick.test.js src/learn/corpus.test.js src/learn/replay/sameCode.test.js`.
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs**: stage 1 spec §3 (the buy fee in depth; the `price_jump` key; own swaps; ingest splits on the log cap).
- [ ] **Step 7: Commit:** (a) 10.1; (b) 10.2-10.4; (c) 10.5-10.6; (d) 10.7-10.9; (e) 10.10-10.11; (f) 10.12.

---

### Task 11: Strategy versions and params

**Files:**
- Modify: `src/strategy/versions.js` (`learnRangesOf` 69-73, `insertCandidate` 110-126, `setVersionStatus` 134-160), `src/strategy/params.js` (`baselineParams` 52-53, `rangesFor` 77-88, `strategyOf` 183-186, a new `widenings`), `src/agent/strategyRuntime.js` (`baselineWarnings` 23-40 only), `src/config.js` (`learnRanges` 160-178).
- Tests: `src/strategy/versions.test.js`, `src/strategy/params.test.js`, `src/agent/tick.strategy.test.js`, `src/config.test.js`.
- Docs: stage 2 spec §16, README `LEARN_RANGE_*` note.

**Items:**

**11.1 hd-7: `learnRangesOf` stores any non-finite bound as "unbounded"** (quality)
- Problem: `versions.js:70`: `Number.isFinite(x) ? x : null` maps `NaN`, a `+Infinity` low bound and a `-Infinity` high bound to `null`, which reads back as unbounded.
- Fix: a low bound is `null` only when it is `-Infinity`, a high bound only when it is `+Infinity`; any other non-finite value throws `learnRangesOf: <name> has a bound that is not a number`.
- Test (RED first): `learnRangesOf({ edgeBps: [NaN, 5] })`, `{ edgeBps: [Infinity, 5] }` and `{ edgeBps: [1, -Infinity] }` throw; `[-Infinity, Infinity]` gives `[null, null]`.

**11.2 s2-9: `insertCandidate` before `ensureBaseline` would label the candidate `v1.0`** (bug)
- Fix: `insertCandidate` throws `insertCandidate: no stored v1.0 (ensureBaseline first)` when `getVersion(db, BASELINE_ID)` is null, before `nextSeq`.
- Test (RED first): on an empty db it rejects and the `strategy` counter is untouched; after `ensureBaseline` the first candidate is `v1.1`.

**11.3 s2-6: `insertCandidate` stores any evidence keys** (robustness)
- Fix: before inserting, throw `insertCandidate: unknown evidence field "<k>"` for a key not in `EVIDENCE_KEYS`, as `setVersionStatus` does (:150).
- Test (RED first): `evidence: { bogus: 1 }` rejects.

**11.4 s2-8: `setVersionStatus` takes any `extra.at`** (robustness)
- Fix: when `extra.at` is given it must be `instanceof Date` with a finite time, else throw `setVersionStatus: at must be a valid Date`.
- Test (RED first): `{ at: 'x' }` and `{ at: new Date(NaN) }` reject.

**11.5 s2-11: the widening rule is coded twice** (quality)
- Fix: `params.js` exports `widenings(config, baseline)` → `[{ name, value, from: [lo, hi], to: [lo2, hi2], narrowed }]` for every number param whose base range (the `LEARN_RANGE_*` one when set, else the built-in, `narrowed` saying which) does not hold the baseline's value. `rangesFor` and `baselineWarnings` both use it.
- Test: the existing warning tests (`tick.strategy.test.js:298`) and `rangesFor` tests keep passing; add a unit test of `widenings`.

**11.6 s2-10: a `LEARN_RANGE_*` narrowed to exclude v1.0 is widened back in silence** (robustness)
- Fix: `baselineWarnings` warns once per param from `widenings`, also when the range was a `LEARN_RANGE_*`: `strategy baseline v1.0: <name> <v> is outside LEARN_RANGE_<KEY> <lo>,<hi>; the range is widened to include it`.
- Test (RED first): v1.0 `edgeBps` 50 with `LEARN_RANGE_EDGE_BPS=60,100` logs that warning once at start, and v1.0 still validates.

**11.7 s2-1: `rangesFor` keeps a stale `(config.learn && config.learn.ranges) || {}` guard** (quality)
- Fix: `params.js:79` reads `config.learn.ranges` (every config carries `learn`; check `test/helpers/learnFakes.js` `cfg`, and keep the guard only if a real caller builds a config without it, then say so). No new test.

**11.8 s2-2: the state-row shape is built twice** (quality)
- Fix: one `rowOf(row, s)` in `params.js`, used by `baselineParams` (:52-53) and `strategyOf` (:183-186). No new test.

**11.9 s2-3: params and config test gaps** (test-gap)
- Tests: `applyChanges` with no `maxStepPct` gives the range-clamped value; a `cur` outside its range with `maxStepPct` set falls back to the range clamp (`stepLo > stepHi`); `LEARN_RANGE_EDGE_BPS=1,Infinity` and `=1e2,200` throw (`config.test.js:309-332`).

**11.10 s2-4: a `LEARN_RANGE_*` error echoes the raw, un-normalised value** (quality)
- Fix: `config.js:174` echoes `${min},${max}` in "is not inside the built-in range" (the "must be min,max" message keeps the raw text, since that is the malformed input).
- Test (RED first): `LEARN_RANGE_EDGE_BPS=' 5 , 100 '` throws with `5,100 is not inside the built-in range 10,300`.

**Steps:**
- [ ] **Step 1: Write the failing tests** for 11.1-11.4, 11.6 and 11.10, and the 11.5 unit test and 11.9 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/strategy/versions.test.js src/strategy/params.test.js src/agent/tick.strategy.test.js src/config.test.js`
- [ ] **Step 3: Implement** 11.1-11.4 and 11.10; then 11.5-11.8.
- [ ] **Step 4: Run the same command: GREEN.** Then `node --test src/learn/cycle.test.js src/learn/trials.test.js`.
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs**: stage 2 spec §16 (insertCandidate needs v1.0; a narrowed range that excludes v1.0 is warned about); README `LEARN_RANGE_*` note.
- [ ] **Step 7: Commit:** (a) 11.1; (b) 11.2-11.4; (c) 11.5-11.6; (d) 11.7-11.8; (e) 11.9-11.10.

---

### Task 12: Strategy runtime and strategy commands

**Files:**
- Create: `src/agent/strip.js`.
- Modify: `src/agent/strategyRuntime.js` (`rollbackDueOf` 14, `rollbackIfDue` 170-211), `src/agent/strategyCommands.js` (`rollbackDueOf` 17, `planRollback` 105-125, `strategyContext` 198-205), `src/agent/commandShared.js` (gains `rollbackDueOf`), `src/strategy/versions.js` (gains `rollbackRefusal` and `latestRetired`), `src/learn/trials.js` (`rollbackTarget` 164-168), the `strip` copies (`src/agent/marketStep.js:33`, `pendingTrades.js:14`, `shadow.js:26`, `tick.js:54`), `src/agent/limitEffects.js:9` and `tick.js:30` (import paths only), `src/agent/tick.shadow.test.js:40` (use the shared `rollbackDueOf`).
- Tests: `src/agent/tick.strategy.test.js`, `src/agent/commands.test.js`, `src/strategy/versions.test.js`, `src/learn/trials.test.js`.
- Docs: `docs/API.md` `learning` event table (`rolled_back` detail), stage 2 spec §16.

**Items:**

**12.1 hd-8: `rollbackIfDue`'s `refusal` helper reads the reassigned `out` implicitly** (quality)
- Fix, at `strategyRuntime.js:194`, with `outcome` passed at each call (:196, :200, :204). No new test: the probation tests (`tick.shadow.test.js:506-575`) cover it.

  ```js
  const refusal = (outcome, to, too = '') => `${what}: the rollback to ${to} was refused${too} (${outcome.result.code}): ${outcome.result.message}`;
  ```

**12.2 hd-9: no test of reconcile's realistic case: an activation cut short** (test-gap)
- Test: `tick.strategy.test.js`, beside :349: `state.strategy.activeId` names `v1.1`, whose document is still `proposed` with `activatedAt: null`, while `v1.0` is still `active`. After the first tick `v1.1` is `active`, `v1.0` is `retired` (no reason), and both changes are logged.

**12.3 hd-11: the rule for a rollback target the agent accepts is written twice** (quality)
- Fix: `versions.js` gains `rollbackRefusal(target, activeId, ranges)` → `null`, or `{ code, message }` with `unknown_version` (no target), `already_active`, `never_active` (no `activatedAt`) or `invalid_params` (`checkVersionParams` fails). `planRollback` (`strategyCommands.js:108-113`) uses it for its refusals; `trials.js:165` uses `!rollbackRefusal(v, activeId, ranges)`.
- Test: a unit test of `rollbackRefusal` for each code; the existing rollback and trials tests keep passing.

**12.4 hd-27: `strip` has four copies, `rollbackDueOf` two, and the set-once pool copies are fragile by convention** (quality)
- Fix:
  - new `src/agent/strip.js` exports `strip`, imported by `marketStep.js`, `pendingTrades.js`, `shadow.js` and `tick.js`;
  - `rollbackDueOf` moves to `commandShared.js`; `strategyCommands.js`, `strategyRuntime.js` (which keeps re-exporting it for `tick.js` and `limitEffects.js`, or update both imports) and `tick.shadow.test.js:40` use it;
  - a comment above `tick.js:167-171`: each module keeps its own copy of `poolInfo` (and the booking module the rebate share), set here once, in one synchronous run, and never reassigned.

  No new test: a pure move, proved by the suite.

**12.5 s2-12: untested `loadStrategy` and `strategyView` branches** (test-gap)
- Tests (`tick.strategy.test.js`):
  - `state.strategy.activeId = 'v9.9'` is refused once, with a `strategy_invalid` status event, and the agent stays on v1.0;
  - `strategyView()` before the first tick gives `activeId: null`;
  - with v1.0 active, Claude's input `engine` deep-equals `config.engine`.

**12.6 s2-18: `strategyContext` loads every retired version, whole, for every strategy command** (robustness)
- Fix: `strategyContext` loads `proposed` versions always, and retired versions only for a `strategy_rollback` with no `toId`: then only the latest by `retiredAt`, then `seq`, through `latestRetired(db, excludeId)` in `versions.js` (`find({ status: 'retired', _id: { $ne: excludeId } }).sort({ retiredAt: -1, seq: -1 }).limit(1)`).
- Test (RED first): with 50 retired versions (spy the reads, `test/helpers/spyDb.js`), a `strategy_activate`'s context holds none of them, and a rollback with no `toId` still resolves the same target as before.

**12.7 s2-19: untested: an activation leaves `state.switches` alone; `unknown_version` for a missing active document** (test-gap)
- Tests (`commands.test.js`): activating with the active version's document deleted is refused `unknown_version` (`strategyCommands.js:170`); after an activation, `state.switches` deep-equals what it was before.

**12.8 s2-21: a candidate rejected by a rollback during its trial gets no event** (robustness)
- Fix: `planRollback`'s `rolled_back` learning detail gains `rejected: [ids]`: the trial's id, if one is rejected, then every proposed version's, in order.
- Test (RED first): a rollback during a shadow trial emits detail `rejected: [<trial id>]`; with one proposed version too, both ids appear.
- Docs: `docs/API.md`'s `learning` event table, `rolled_back` row.

**12.9 s2-77: a version keeps a stale `reason` after a replayed rollback plan** (quality)
- Fix: `strategyCommands.js:117`: always pass `{ reason }` (null when the command gave none), so `setVersionStatus` overwrites the stored reason.
- Test (RED first): reconcile marks X `rolled_back` with its "reconciled at start" reason; a later rollback of X with no reason leaves `reason: null`.

**Steps:**
- [ ] **Step 1: Write the failing tests** for 12.6, 12.8 and 12.9, the 12.3 unit test, and the 12.2, 12.5 and 12.7 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/agent/tick.strategy.test.js src/agent/commands.test.js src/strategy/versions.test.js src/learn/trials.test.js`
- [ ] **Step 3: Implement** 12.1, 12.3, 12.6, 12.8 and 12.9.
- [ ] **Step 4: Run the same command: GREEN.**
- [ ] **Step 5: 12.4** (the moves). Run `node --test src/agent/*.test.js`.
- [ ] **Step 6: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 7: Docs**: `docs/API.md`, stage 2 spec §16, shared-shapes (`rollbackRefusal`, `rollbackDueOf`, `strip`).
- [ ] **Step 8: Commit:** (a) 12.1; (b) 12.2, 12.5 and 12.7; (c) 12.3; (d) 12.4; (e) 12.6; (f) 12.8-12.9.

---

### Task 13: Measurement, track record, trials and the replay model

**Files:**
- Modify: `src/learn/trackRecord.js` (66-95), `src/agent/shadow.js:200`, `src/learn/measure.js` (`writeTradeMeasures` 75-105, `:156`), `src/db/index.js` (`decisions` 29-30), `src/learn/replay/market.js` (`feePipsOf` 50-57, `buildSteps` 117-135), `src/learn/replay/impact.js:78`, `src/learn/replay/run.js` (`trip` 310-324), `docs/API.md:1372`, `src/api/learning.test.js:250`.
- Tests: `src/learn/trackRecord.test.js`, `src/agent/shadow.test.js`, `src/learn/measure.test.js`, `src/learn/trials.test.js`, `src/db/index.test.js`, `src/learn/replay/market.test.js`, `src/learn/replay/impact.test.js`, `src/learn/replay/run.test.js`, `src/learn/replay/sameCode.test.js`.
- Docs: stage 2 spec §16, `docs/API.md`, README known-limits paragraph (:217).

**Items:**

**13.1 s2-42: a fill after a read that got no verdict is booked to the previous verdict's state** (bug: mis-scores Claude's reads)
- Problem: `trackRecord.js:77` builds `readMs` from `evaluated` reads only, so a fill in the last 30 minutes after an unevaluated read is credited to the read before it.
- Fix: collect every successful read in the window (`{ atMs, state, evaluated }`, sorted by time). Find the latest read at or before the fill; credit P&L only when that read was evaluated and the fill is within `HORIZON_MS` of it.
- Test (RED first): reads at T (evaluated, calm) and T+40 min (not evaluated: no ticks after it), and a sell fill at T+45 min. Calm's `pnlQuote` is 0 (today it holds the fill's P&L).

**13.2 s2-23: shadow `pnl_daily` rows carry no version and overwrite each other between trials** (bug)
- Problem: `shadow.js:200` writes `upsertDaily(db, 'shadow', closedDay)` on the unique `{ mode, day }` index (`index.js:38`). Two trials on one UTC day share a row, and a trial replaced mid-day never closes its partial day. Nothing reads them: `GET /api/pnl/daily` refuses `mode=shadow` (`docs/API.md:41`, `public.js:184`), and a trial's evidence is its portfolio row's `trial` and `GET /api/performance?mode=shadow`.
- Fix: stop writing shadow rows to `pnl_daily` (remove :200's `upsertDaily` and the import if unused), with a comment saying why. Keying them per trial would need the unique index changed, which `ensureIndexes` cannot do on an existing database without dropping `mode_1_day_1` (an `IndexOptionsConflict` at start). The owner is asked about this (see the final report).
- Test (RED first): `shadow.test.js`: a shadow row rolled across 00:00 UTC writes no `pnl_daily` row with `mode: 'shadow'` (today it writes one).
- Docs: stage 2 spec §16: shadow trials keep no daily rows.

**13.3 s2-40: `writeTradeMeasures` updates by `{ id }` only** (robustness)
- Fix: `measure.js:103`: set markouts with the filter `{ id: t.id, markouts: { $exists: false } }` and `costBps` with `{ id: t.id, costBps: { $exists: false } }`, so neither pass overwrites a value.
- Test (RED first): a trade that gains markouts between the read and the write keeps the ones it has.

**13.4 s2-41: a malformed `quoteRaw` aborts `measureMode`** (robustness)
- Fix: `measure.js:156`: `const safeBig = (x) => (typeof x === 'string' && /^\d+$/.test(x) ? BigInt(x) : typeof x === 'bigint' ? x : 0n);`, used there; a trade it gives 0 for adds no volume.
- Test (RED first): one trade with `quoteRaw: 'abc'` among good ones: `measureMode` resolves, counting the others.

**13.5 s2-38: `midAt`'s sqrt test covers only the quote as currency1** (test-gap)
- Test (`measure.test.js:49-59`): `midAt` with `quoteIsCurrency0: true` and `sqrtPriceX96 = 2n * 2n ** 96n` gives 0.25.

**13.6 s2-67: no test of a probation whose shadow row is not the trial's** (test-gap)
- Test (`trials.test.js`, beside :151-156): a probation whose shadow row has another `versionId`, or another `startedAt`, gets no comparison, and no pass or rollback is queued.

**13.7 s2-69: no `{ mode, at }` index on `decisions` for the public performance count** (robustness)
- Fix: `ensureIndexes` gains `c('decisions').createIndex({ mode: 1, at: -1 })` (`decisionCounts`, `measure.js:112-128`, matches `{ mode, at range }`, which `{ mode, versionId, at }` cannot serve).
- Test (RED first): `index.test.js` asserts the key; an `explain('executionStats')` of the count's `$match` on 500 seeded decisions examines no more documents than it returns.

**13.8 s2-70: "with its own from and to" is ambiguous** (docs)
- Fix: `docs/API.md:1372` and the message at `learning.test.js:250`: "a repeat within that time gets the same answer, including the `from` and `to` it was measured with".

**13.9 s2-44: a dust swap's paired fee floors to 0 pips and carries forward** (bug)
- Fix: `market.js` `feePipsOf`: `if (base < PIPS) return null;` (with a base under 1,000,000 raw units, one pip is not resolvable), so the step keeps the last resolvable fee.
- Test (RED first): a swap with `quoteRaw: '100'` and `feeRaw: '0'` after one with a 10,000-pip fee: the step's `feePips` stays 10,000 (today 0).

**13.10 s2-45: zero liquidity throws a plain error, not a refusal** (robustness)
- Fix: `impact.js:78`: throw `refused(...)` for `L <= 0n`, so `depthAt` gives `REFUSED_BPS` and `modelError` skips the fill.
- Test (RED first): `depthAt` with `liquidity: 0n` gives `REFUSED_BPS` on both sides; `modelError` skips a fill at a zero-liquidity block.

**13.11 s2-46: `modelError` is tested only with the quote as currency1** (test-gap)
- Test (`impact.test.js:200`): the same fills with the pool flipped (`quoteIsCurrency0: true`, amounts swapped) give the same error numbers.

**13.12 s2-49: a swap past the LP line with no paired fee carries the old hook rate plus the new LP fee** (robustness)
- Problem: `buildSteps` (`market.js:130-134`) updates `lpFeePips` from any swap, but `feePips` (the hook's part) only from a paired one. On the first swap past the LP line with a failed pairing, the step's total is the old hook rate plus the new LP fee, above the tier.
- Fix: when a swap's `lpFeePips` differs from the carried value and its `feePipsOf` is null, move the carried hook rate by the LP change, so the total stays: `feePips = Math.max(0, feePips - (lp - lpFeePips))`, before `lpFeePips = lp`.
- Test (RED first): a paired swap (hook 10,000, LP 0), then an unpaired one with `lpFeePips` 2,000: that step's `feePips + lpFeePips` is 10,000 (today 12,000).

**13.13 s2-52: untested impact carry and depth-probe turns** (test-gap)
- Tests (`run.test.js`, `sameCode.test.js`):
  - a sell after a buy takes no carried impact;
  - a buy after `LEARN_IMPACT_DECAY_MIN` takes none;
  - an unreadable step on a probe turn uses that turn: the next probe is `depthEveryTicks` steps after it, as the agent's tick counter does;
  - the same-code test also runs a recorded sandwich (a critical anomaly: both make no trade) and a liquidity drop (both read `thin`).

**13.14 s2-54: the replay's `trip` re-implements `lossTrips`' rule** (quality)
- Fix: `run.js` `trip(effects, nowMs)` calls `lossTrips({ pause: pausedUntilMs ? { until: new Date(pausedUntilMs) } : null, kill: killed ? {} : null }, effects, nowMs)` from `src/agent/checkContext.js` (the learner already loads it: `test/learner.test.js`' allowlist). A new pause sets `pausedUntilMs` and counts one trip; a new kill sets `killed`. Pass `nowMs` at the call (:393).
- Test: the existing replay tests (daily-loss counts at :142 and :156, the drawdown kill at :128) and `sameCode.test.js` keep passing.

Docs for the skipped s2-47 (Appendix A): one sentence in README's known limits (:217): the replay does not model Montra's floor on sells at the opening price; the model-error gate is what catches a pool where it matters.

**Steps:**
- [ ] **Step 1: Write the failing tests** for 13.1-13.4, 13.7, 13.9, 13.10 and 13.12, and the 13.5, 13.6, 13.11 and 13.13 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/learn/trackRecord.test.js src/agent/shadow.test.js src/learn/measure.test.js src/learn/trials.test.js src/db/index.test.js src/learn/replay/market.test.js src/learn/replay/impact.test.js src/learn/replay/run.test.js src/learn/replay/sameCode.test.js`
- [ ] **Step 3: Implement** 13.1-13.4 and 13.7; then 13.9, 13.10, 13.12 and 13.14.
- [ ] **Step 4: Run the same command: GREEN.**
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs** (13.8; stage 2 spec §16 for 13.1, 13.2, 13.9, 13.10 and 13.12; README :217).
- [ ] **Step 7: Commit:** (a) 13.1; (b) 13.2; (c) 13.3-13.5 and 13.7-13.8; (d) 13.6; (e) 13.9-13.12; (f) 13.13-13.14.

---
### Task 14: Corpus collection and the swap-liquidity fill

**Files:**
- Modify: `src/learn/corpus.js` (`describeLaunches` 55-73, `chooseCorpus` 125-158, `fillOwnLiquidity` 190-219, `backfillOwn` 228-255, the soft-cap comments on `backfillCorpus` and `backfillOwn`), `src/db/swaps.js` (`fillSwapLiquidity` 23-46), `src/learn/replay/market.js` (`lpFeePipsOf` 64-69), `src/db/index.js:58`, `src/learn/cycle.js` (the collect step's result, where `backfillCorpus.gaps` is surfaced).
- Tests: `src/learn/corpus.test.js`, `src/learn/rpc.test.js`, `src/db/swaps.test.js`, `src/db/index.test.js`, `src/learn/replay/market.test.js`.
- Docs: README learner RPC note (:228-230), stage 2 spec §5 and §16.

**Items:**

**14.1 s2-36: unfillable stage 1 rows are re-read every cycle, oldest first, and can starve newer ones** (robustness)
- Problem: `fillOwnLiquidity` (`corpus.js:191-192`) takes the oldest `maxRows` rows missing a liquidity. Rows whose log the pool's Swap logs do not hold stay missing and fill the front of the list for good.
- Fix: in a span that `scanLogs` read completely (its result's `complete` is true), mark the wanted rows it did not find `fillTried: true` (one `updateMany`). The selection skips `fillTried: true`.
- Test (RED first): `maxRows` rows that no log can fill, ahead of one fillable row: the first call fills nothing, and the second fills the later row (today never).

**14.2 s2-51: rows with a liquidity but no `lpFeePips` are never revisited** (robustness)
- Fix: `fillOwnLiquidity` selects `{ fillTried: { $ne: true }, $or: [{ liquidity: { $exists: false } }, { lpFeePips: { $exists: false } }] }`. `fillSwapLiquidity`'s filter becomes `{ txHash, logIndex, $or: [{ liquidity: { $exists: false } }, { lpFeePips: { $exists: false } }] }`; it sets the same fields from the same log, so a row that already had a liquidity gets the same values back. Update its comment ("a row that has both is left alone").
- Test (RED first): a row stored with a liquidity and no `lpFeePips` gets `lpFeePips` from the next `backfillOwn`.

**14.3 s2-26: `fillSwapLiquidity`'s filter names no pool** (robustness)
- Fix: add `...(r.poolId === undefined ? {} : { poolId: r.poolId })` to the filter, as `insertSwaps` does. Every `corpus_swaps` read then names its pool and uses the unique `{ poolId, txHash, logIndex }` index (see 14.7).
- Test (RED first): two `corpus_swaps` rows with the same `{ txHash, logIndex }` and different pools: filling one by `poolId` leaves the other unfilled.

**14.4 s2-50: `lpFeePips` validators accept 1,000,000, which `quoteOut` refuses as a plain error** (robustness)
- Fix: `swaps.js:31` and `market.js:67` require `< 1_000_000` (as `impact.js:64` `isPips`), and their messages say "0 to 999999". Update the tests that pin 1,000,000 as accepted.
- Test (RED first): `lpFeePips: 1_000_000` rejects in both.

**14.5 s2-32: one `tokenView` revert fails the whole automatic corpus choice** (robustness)
- Fix: `describeLaunches(rpc, addresses, launches, { skipErrors = false } = {})`. With `skipErrors`, a throw from the batched `callMany` is retried one launch at a time, and a launch whose reads throw comes back `null` (skipped, as an unknown hook is). `chooseCorpus`' automatic path (:148) passes `skipErrors: true`; the `LEARN_CORPUS_TOKENS` path keeps throwing.
- Test (RED first): of 3 candidates, one whose `tokenView` reverts is skipped and the other 2 are chosen (today the choice throws); a listed corpus naming it still throws.

**14.6 s2-33: `backfillOwn` gives up in silence when it is stuck** (robustness)
- Fix: on the `r.cursor < from` break (`corpus.js:251`), set `out.stuck = { fromBlock: from }`. The collect step's result in `cycle.js` carries it beside `backfillCorpus`' `gaps`.
- Test (RED first): a transaction the node does not return stops `backfillOwn`, and its result names `stuck.fromBlock`.

**14.7 s2-35: the `corpus_swaps` `{ txHash, logIndex }` index is unused** (quality)
- Fix: remove `index.js:58` and the test line that requires it. Every corpus read names `poolId` (14.3, and Task 10's 10.10), or reads by `blockTime`. An existing database keeps the index harmlessly.
- Test (RED first): `index.test.js`: `ensureIndexes` on a fresh database creates no `corpus_swaps` `{ txHash: 1, logIndex: 1 }` index.

**14.8 s2-31: the call budgets are soft, and nothing says so** (docs)
- Fix: the comments on `backfillCorpus` and `backfillOwn`, and README :228-230: `maxCalls` is checked between ingests, so a token may overshoot by one ingest, and the setup reads (addresses, `blockAtTime`) are counted but not budgeted. No test.

**14.9 s2-37: untested: the 3 × corpus-size candidate cap, a descending scan split over the log cap, a changed `LEARN_CORPUS_TOKENS`** (test-gap)
- Tests:
  - `corpus.test.js`: with more than `3 × corpusSize` busy pools, only `3 × corpusSize` are described and counted;
  - `rpc.test.js`: a `descending: true` scan over a range above the cap is split, newest first;
  - `corpus.test.js`: changing `LEARN_CORPUS_TOKENS` between two calls replaces the corpus (the old tokens `active: false`).

**14.10 s2-28: Task 6's test and comment nits** (test-gap)
- Fix: move `const SQRT` to the top of `swaps.test.js` (:94, used at :87); rewrap the long comment at `ingest.js:154-157`.
- Test: `fillSwapLiquidity(db, [good, bad])` rejects, and the good row is still unfilled (the batch is all-or-nothing, since validation runs first).

**Steps:**
- [ ] **Step 1: Write the failing tests** for 14.1-14.7, and the 14.9 and 14.10 cases.
- [ ] **Step 2: Watch them fail:** `node --test src/learn/corpus.test.js src/learn/rpc.test.js src/db/swaps.test.js src/db/index.test.js src/learn/replay/market.test.js`
- [ ] **Step 3: Implement** 14.1-14.7 and 14.10.
- [ ] **Step 4: Run the same command: GREEN.** Then `node --test src/learn/cycle.test.js src/market/ingest.test.js`.
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Docs** (14.8; stage 2 spec §5 and §16: tried rows are skipped, rows missing only their LP fee are filled, the choice skips a launch it cannot read).
- [ ] **Step 7: Commit:** (a) 14.1-14.3; (b) 14.4; (c) 14.5-14.6; (d) 14.7; (e) 14.8-14.10.

---

### Task 15: Configuration and database repositories

**Files:**
- Modify: `src/db/counters.js:12`, `src/db/events.js` (`eventsAfter` 17-23), `src/db/lock.js:24-28` (comment), `src/db/decisions.js` (`pageFilter` 20-27, a new `cursorOf`), `src/strategy/versions.js` (`versionsPage` 153-160), `src/db/learning.js` (`cyclesPage` 67-72).
- Tests: `src/db/counters.test.js`, `src/db/events.test.js`, `src/db/lock.test.js`, `src/db/decisions.test.js`, `src/strategy/versions.test.js`, `src/db/learning.test.js`, `src/db/market.test.js`, `src/wallets.test.js`, `src/config.test.js`, `test/envExample.test.js`.
- Docs: none user-facing.

**Items:**

**15.1 s1a-12: `nextSeq`'s dead `?? doc.value.seq` fallback hides a null** (quality)
- Fix, at `counters.js:11-12`, dropping the old-driver comment (mongodb v6 returns the document):

  ```js
  if (!doc || !Number.isSafeInteger(doc.seq)) throw new Error(`nextSeq: no sequence for "${name}"`);
  return doc.seq;
  ```
- Test (RED first): a stub db whose `findOneAndUpdate` resolves `null` makes `nextSeq` reject (today it resolves `undefined`).

**15.2 s1a-14: `eventsAfter` passes any `limit` to the driver** (robustness)
- Fix: clamp as `db/commands.js:16` does: a whole number from 1 to 1000, else 100.
- Test (RED first): `eventsAfter(db, 0, 'x')`, `NaN` and `5000` resolve with at most 100, 100 and 1000 rows (today `'x'` makes the driver throw).

**15.3 s1a-16: `renewLock` renews an expired lease until another takes it; the comment does not say so** (docs)
- Fix: the comment at `lock.js:24`: "An expired lease is still renewed by its owner until another process takes it; the agent stops on its own once a renewal fails."
- Test: renewing after expiry, before any takeover, returns true (this pins the documented behaviour).

**15.4 s2-7: `?before=''` reaches the database as 0** (robustness)
- Problem: `versions.js:155` and `decisions.js:22` test `Number.isInteger(Number(before))`, which `''` passes (it becomes 0). `learning.js:69` maps `''` to "none". The API maps `''` to null first (`public.js:44`), so only direct callers are hit.
- Fix: `decisions.js` exports `cursorOf(before, what)`: `null`/`undefined` → `null`; otherwise `Number(before)` must be a safe integer ≥ 1 and a string must match `/^\d{1,15}$/`, else it throws `before: not a ${what} cursor`. `pageFilter`, `versionsPage` and `cyclesPage` use it.
- Test (RED first): `decisionsPage(db, { before: '' })`, `versionsPage(db, { before: '' })` and `cyclesPage(db, { before: '' })` reject; `before: 0` rejects too.

**15.5 s1a-39: the 7 s stale_data liveness test probes at the detection instant** (test-gap)
- Fix: in `market.test.js:69-79`, probe `liveAnomalies` at `nowMs + 6999` (the instant before the next 7 s tick) after each insert, not at `nowMs`. Check that the test fails if `expiresAt` is set back to `at + 300 s` in `src/db/market.js` (revert that afterwards).

**15.6 s1a-8: test gaps in the fee keystore, the frozen gas route, and keystore temp dirs** (test-gap)
- Tests:
  - `wallets.test.js`: `FEE_KEYSTORE` loads the fee wallet in recipient mode, and wins over `FEE_PRIVATE_KEY`;
  - `config.test.js`: after a `GAS_ROUTE` load, `Object.isFrozen(c.gas.route[0])`;
  - `keystoreFile` (`wallets.test.js:19-25`) records each temp dir, and `test.after` removes them (`fs.rmSync(dir, { recursive: true, force: true })`), so no `elymm-ks-*` dir is left in `os.tmpdir()`.

**15.7 s1b-61: the `.env.example` scan finds only two ways of reading a variable** (test-gap)
- Fix: `test/envExample.test.js:18` also collects every quoted `UPPER_SNAKE` literal passed to a reader in `src/config.js` (`/\br\.\w+\(\s*'([A-Z][A-Z0-9_]+)'/g`). A second assertion fails on any `env[` access in `src/config.js` whose argument is not a plain identifier (`name`) or a literal the scan found.
- Test: the test itself. Check that it fails when a variable is read in a new form (`env['NEW_THING']`) in a scratch copy, then revert.

**Steps:**
- [ ] **Step 1: Write the failing tests** for 15.1, 15.2 and 15.4, and the 15.3, 15.5, 15.6 and 15.7 changes.
- [ ] **Step 2: Watch them fail:** `node --test src/db/counters.test.js src/db/events.test.js src/db/decisions.test.js src/strategy/versions.test.js src/db/learning.test.js`
- [ ] **Step 3: Implement** 15.1-15.4.
- [ ] **Step 4: Run the same command, and** `node --test src/db/lock.test.js src/db/market.test.js src/wallets.test.js src/config.test.js test/envExample.test.js`: GREEN.
- [ ] **Step 5: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Commit:** (a) 15.1-15.3; (b) 15.4; (c) 15.5-15.7.

---

### Task 16: Test hygiene and README corrections

Last, so the tests every earlier task added are moved with the rest.

**Files:**
- Modify: `test/helpers/mongo.js` (`stop` 16), `test/helpers/pool.js` (`at` 34, `ci` 38), the files that still call `dropDatabase`: `src/agent/recover.test.js:22`, `src/agent/shadow.test.js:24`, `src/agent/tick.shadow.test.js:34,37`, `src/agent/tick.strategy.test.js:31`, `src/api/app.test.js:15`, `src/api/learningOperator.test.js:25`, `src/api/operator.test.js:24`, `src/api/public.test.js:22`, `src/api/sse.test.js:24`, `src/learn/replay/sameCode.test.js:44`, `src/learn/trackRecord.test.js:23`; `src/agent/tick.test.js` (split); README (:228, :231-233, :248, :255).
- Create: `test/helpers/agentHarness.js` (the shared tick-test setup), `src/agent/tick.live.test.js`, `src/agent/tick.funding.test.js`, `src/agent/tick.lifecycle.test.js`.

**Items:**

**16.1 s1a-18: `stop()` skips `mongod.stop()` when `client.close()` throws** (robustness)
- Fix: `mongo.js:16`: `stop: async () => { try { await client.close(); } finally { await mongod.stop(); } }`. No new test (a helper).

**16.2 hd-20: ten test files still drop and rebuild the database before each test** (quality)
- Problem: each dropped collection and index is a table file mongod deletes only at a checkpoint (commit 574431c, which fixed the tick and command tests).
- Fix: replace `await db.dropDatabase(); await ensureIndexes(db);` (and the bare `dropDatabase()` in `trackRecord.test.js`) with `await clearDatabase(db)` from `test/helpers/mongo.js`. If a file relied on dropping (it creates its own indexes, or inserts rows a shared index would refuse), give it `startMongo({ indexes: false })` and say so in the commit.
- Test: the suite, run three times: 0 failures, no SIGKILL line.

**16.3 s1a-22: `poolViewOf`'s `at()` and `ci()` do not check the field index** (test-gap)
- Fix: `test/helpers/pool.js:34,38`: when `findIndex` is -1, throw `no field <name> in poolView`.
- Test: call `at('noSuchField')` once in a scratch test, see it throw, and leave no such test behind.

**16.4 hd-16: `tick.test.js` is 1,428 lines** (quality)
- Fix: a pure move. Each test keeps its name, body and order within its new file.
  - Lines 1-106's setup helpers move to `test/helpers/agentHarness.js`, required by every split file.
  - `tick.live.test.js`: live swaps, pending live trades and their booking, `trade_settle`, Montra's bar, the allowlist on live sends, item 3 and item 11.
  - `tick.funding.test.js`: funding, the gas top-up, the fee recipient (item 4, M-2) and I-1.
  - `tick.lifecycle.test.js`: `start()`, `stop()` and the lock (item 5, M-1, the `start()` tests), the runtime limits (item 1, M-3), and the loss limits and resume re-baselines.
  - `tick.test.js` keeps the rest: paper ticks, Claude's input, the market read, a lock lost mid-tick, and learning commands.
  Tests that Tasks 1, 4 and 8 added go by the same rule.
- Test: `npm test` reports the same total, and the sorted test names before and after are identical. Check with `node --test --test-reporter=spec src/agent/tick*.test.js 2>&1 | grep -E '^\s*✔' | sed 's/ (.*//' | sort` before and after; the two lists must diff empty.

**16.5 s2-71: the README cites a file this repo does not have, and says "per address"** (docs)
- Fix: README :228: "6,000 a minute per connection (an IPv4 address, or an IPv6 /64), counted by weight (`https://montramarkets.xyz/llms-full.txt`, Limits)".

**16.6 s2-72: the README says the agent applies every operator call** (docs)
- Fix: README :255, add: "…The agent applies it within a tick, except `learning_run`, which the learner takes within about a minute."

**16.7 s2-73: the README leaves out two trial rules** (docs)
- Fix: README :231-233: a shadow trial with fewer than 2 marks is rejected (`src/learn/trials.js:222`). README :248: a probation where neither side traded passes, and says so.

**Steps:**
- [ ] **Step 1: 16.1 and 16.3**; run `node --test src/market/pool.test.js src/db/index.test.js`.
- [ ] **Step 2: 16.2**, one file at a time, running each file after its change; then `npm test` three times: 0 failures, no SIGKILL line.
- [ ] **Step 3: 16.4**: record the sorted test names; split; compare the names; `npm test`.
- [ ] **Step 4: 16.5-16.7** (README).
- [ ] **Step 5: Run the full suite one last time:** `npm test`, 0 failures, pristine.
- [ ] **Step 6: Commit:** (a) 16.1 and 16.3; (b) 16.2; (c) 16.4; (d) 16.5-16.7.

---

### Task 17: Montra RPC changes (docs of 2026-12-03)

Not from the triage, so it has no IDs (Appendix C). Montra rewrote its RPC page between the snapshot ELYMM was built on (2026-11-27) and 2026-12-03. A summary of the whole change, beyond ELYMM, is in `.superpowers/montra-docs-change-2026-12-03.md`.

**What changed:**
- **Sends.** They go straight to Elysium's sequencer. "Nothing is run, judged or budgeted on the way", and nothing goes through the HyperEVM inbox (new 2497, 2501, 2507). Any Elysium RPC reads and sends (new 2527).
- **Answers.** A sequencer refusal comes back in the sequencer's own words (new 2507). The RPC says when "nothing was sent" and when the sequencer "may have" taken a send. After five "may have" answers in a row, it refuses new sends for 30 s (new 2509). None of these answers has a documented shape.
- **Removed:** the refusal table with its `data.montra` codes (old 2216-2257), the lanes (old 2206-2214) and the per-account and per-connection send limits (old 2193-2199).
- **New send limits:** one Sends row (new 2520). The read, batch and log limits are unchanged (new 2517-2519 = old 2190-2192).

**Runs last.** Task 10.12 moved `ingestSwaps` onto `scanLogs`, Task 14 changed `src/learn/corpus.js` and added tests to `src/learn/rpc.test.js`, and Task 16.5 rewrote the README's `eth_getLogs` line. Build on those changes and don't revert them.

**Citations:**
- In this task:
  - `new NNNN` is a line of `D:\projects\EYLMM\.superpowers\montra-docs-2026-12-03.txt`, downloaded on 2026-12-03. It is outside git.
  - `old NNNN` is a line of `D:\projects\montra\docs\montra\llms-full.txt`, the 2026-11-27 snapshot. Every bare `docs NNNN` in the repo means that file.
- In code and docs:
  - Write `docs 2026-12-03 NNNN` for the new file.
  - Every citation into the old "The Montra RPC" page (old 2140-2303) moves to the new file, because that page was rewritten. Citations into other pages stay as they are.
  - The old page's lines whose text survived: old 2160 = new 2505, old 2190-2192 = new 2517-2519, old 2200 = new 2521, old 2302 = new 2557.
- Code line numbers are as of f475ded. If they have moved, search for the quoted text.

**Files:**
- Modify:
  - `src/montra/errors.js` (header 4-5, `explainRefusalUnsafe` 83-131);
  - `src/rpc/client.js` (header 3-6, `isRateLimit` 25-38, `backoffMs` 40-44, `post` 57-60, `call` 77);
  - `src/learn/rpc.js` (header 6-14, `scanLogs` 63-101);
  - `scripts/check.js` (`runCheck` 18-50, `main` 61-67).
- Comments only:
  - `src/send/sender.js` (57-59, 109), `src/send/nonces.js` (3-5), `src/send/scheduler.js` (3-7), `src/send/steps.js` (58);
  - `src/market/pool.js` (45), `src/market/ingest.js` (`MAX_BLOCKS`, `BATCH`), `src/learn/corpus.js` (35);
  - `src/exec/live.js` (11-12, 144, 156), `src/funding/claim.js` (131-132, 270), `src/config.js` (10).
- Tests: `src/montra/errors.test.js`, `src/send/sender.test.js`, `src/rpc/client.test.js`, `src/learn/rpc.test.js`, `scripts/check.test.js`.
- Docs:
  - `.env.example` (9-11, 141-142, 197);
  - README (Setup, `npm run check` :75, "Montra's bar" :179, the learner's RPC note :236-237);
  - `docs/API.md` (`"barred"` :186, :1489);
  - stage 1 spec (:15, :24, :38, :286-290, :312, §10 :477-479);
  - stage 2 spec (:172, :405, §16);
  - stage 3 spec (a dated note under **Status.**).
- **Encoding.** `src/montra/errors.js` is not valid UTF-8, so the Edit tool refuses it.
  - Line 58 holds a lone `0xA7` byte, a Windows-1252 `§`. Lines 4-5 are UTF-8, and the file uses CRLF line endings.
  - Step 1 replaces that one byte, in a commit of its own, and changes nothing else. It is the one neighbouring change this task needs.

**Items:**

**17.1 The sequencer's own refusals are read as "nothing sent"** (safety, liveness)
- **The docs.** A send is handed to the sequencer as signed, and the RPC "answers with what it says, the hash or its error" (new 2507). Where the sequencer "plainly didn't take a send, the RPC says nothing was sent" (new 2509). The `data.montra` codes that carried `next`, `need` and `balance` (old 2230-2235) are gone.
- **The problem.**
  - `explainRefusalUnsafe` (`errors.js:83-131`) reads a refusal only by its `data.montra` code. Any other error that is neither a revert nor a bare `-32003` comes back `unknown` (:130), which the sender reads as maybe sent (`sender.js:140`). So the sequencer's `-32000 "nonce too low: address 0x…, tx: 0 state: 3"` counts as "may have been sent".
  - The concrete failure starts when the nonce tracker is behind the chain: for example, the operator sent one transaction from the trading wallet. The tracker is seeded once and moves only on a receipt or on `unconfirmed` (`nonces.js`). Then:
    1. The send is held as maybe sent.
    2. Each tick re-sends the same bytes (`steps.js:105-106`) and gets the same answer.
    3. After 60 s the two-phase rule confirms a drop (`steps.js:69-84`).
    4. The step is rebuilt at `nonces.next`, which is the same stale nonce (`sender.js:192`), and the loop starts again.
  - Trading stays blocked for good.
  - A fresh send under the base fee, or with too little HYPE, is held the same way: it is never read as a refusal, and never re-signed with a fee that would work.
- **The fix.** All of it is in `errors.js`. The sender's existing `use-next`, `raise-fee`, `funds`, `permanent` and `reconcile` paths do the rest, and so does its `maybeSent` gate: no different bytes after a maybe-sent attempt (`sender.js:164-171`). Add, after the `switch`'s `PERMANENT` default (:120) and before `decodeRevert` (:122):

  ```js
  // The sequencer's own refusals, passed on in its words (docs 2026-12-03 2507): geth's messages, the five
  // Montra's site reads the same way for a wallet on another RPC, plus "already known". Each says the
  // sequencer did not take the bytes ("already known": it has them). Read only for code -32000, with no
  // data.montra, and only at the start of the message, so an answer that quotes one stays unknown.
  const SEQUENCER = [
    [/^nonce too (low|high)\b/i, (m, msg) => {
      const code = `nonce-${m[1].toLowerCase()}`;
      const next = usableNonce((/\bstate:\s*(\d+)/i.exec(msg) || [])[1]);
      return next === undefined ? NO_NONCE(code) : { action: 'use-next', code, next, message: `The sequencer refused the nonce (${code}); re-signing at ${next}.` };
    }],
    [/^max fee per gas less than block base fee\b/i, (m, msg) => {
      const base = parseUint((/\bbaseFee:\s*(\d+)/i.exec(msg) || [])[1]);
      // Twice the base fee: the sender's own rule (send/fees.js feeFieldsFromBase).
      return base ? { action: 'raise-fee', code: 'fee-low', need: 2n * base, message: 'The fee cap is under the base fee; raising it.' }
        : { action: 'permanent', code: 'fee-low', message: 'The sequencer refused the fee cap without a usable base fee; check the fee settings before retrying.' };
    }],
    [/^insufficient funds for gas \* price \+ value\b/i, () => ({ action: 'funds', code: 'funds', message: 'The wallet cannot pay for this transaction; top it up.' })],
    [/^intrinsic gas too low\b/i, () => ({ action: 'permanent', code: 'gas-low', message: 'The sequencer refused the gas limit (gas-low); fix the gas limit for this transaction.' })],
    [/^already known\b/i, () => ({ action: 'reconcile', code: 'already-known', message: 'The sequencer already has these bytes; waiting for them to land.' })],
  ];
  // in explainRefusalUnsafe:
  if (code === undefined && err && err.code === -32000) {
    const msg = String(err.message || '').trim();
    for (const [re, read] of SEQUENCER) { const m = re.exec(msg); if (m) return read(m, msg); }
  }
  ```
  - `NO_NONCE`'s message keeps "without a usable next nonce", which a test pins. Change its "Montra refused" to "The RPC refused".
  - Keep Montra's 2026-11-27 codes as they are: they are harmless, and an RPC may still answer them.
- **Test (RED first).**
  - `errors.test.js`, new test "the sequencer's own refusals (-32000, no data.montra) are read by their message". Each case below is `unknown` today.

    | Message (`code: -32000`) | Expected |
    | --- | --- |
    | `nonce too low: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 0 state: 3` | `{ action: 'use-next', code: 'nonce-low', next: 3 }` |
    | `nonce too high: address 0x…, tx: 9 state: 7` | `use-next` with `next: 7` |
    | `nonce too low` | `permanent`, message matching `/without a usable next nonce/` |
    | `max fee per gas less than block base fee: address 0x…, maxFeePerGas: 1000000000, baseFee: 1500000000` | `{ action: 'raise-fee', need: 3_000_000_000n }` |
    | `insufficient funds for gas * price + value: address 0x… have 0 want 21000000000000` | `funds` |
    | `intrinsic gas too low: have 20000, want 21000` | `permanent`, `code: 'gas-low'` |
    | `already known` | `reconcile` |
  - `sender.test.js`, three new tests:
    - "a fresh send refused 'nonce too low … state: 3' re-signs at nonce 3 and lands". The `sendHandler` throws that error on the first call and returns the hash after. Expect `sent.length === 2`, `Transaction.from(sent[1]).nonce === 3` and `out.nonce === 3`. Today the send rejects with `action: 'unknown'`.
    - "a fresh send under the base fee re-signs at twice the base fee in the message". The fee-cap message above, then a hash. Expect `Transaction.from(sent[1]).maxFeePerGas === 3_000_000_000n` at nonce 0.
    - "a resend refused 'nonce too low … state: 3' is never re-signed". Call `sender.resend({ address, raw: '0x02', hash: '0xh', nonce: 0 })` with `lookup: () => null`. It rejects with `action: 'unconfirmed'` and `maybeSent: true`, and `sent.length === 1`. This pins the existing gate under the new shape.
- **Docs.** In the stage 1 spec §5.3's "Sending" list (:288), change "`explainRefusal` for RPC refusal codes" to say what is read now: Montra's 2026-11-27 codes, the sequencer's own refusals (docs 2026-12-03 2507), and anything else as maybe sent.

**17.2 An RPC that no longer sends is "nothing sent", and the error says which RPC to use** (robustness)
- **The docs.** Any Elysium RPC sends (new 2527). The site gives wallets Elysium's own public RPC (new 106, 136).
- **From Montra's live site, not the docs (2026-12-03).**
  - Its send-error parser knows the `data.montra` codes `read-only` and `public-rpc`, worded "this RPC no longer sends transactions" and "no longer serves wallets".
  - It treats a `-32601` for `eth_sendRawTransaction` as an RPC that doesn't send.
  - Its notices to wallets come in three stages: `open`, `sunset` (Montra's RPC "no longer sends transactions") and `closed` ("no longer serves wallets").
- **The problem.** These answers fall through to `unknown` (`errors.js:130`). The send is held as maybe sent and re-sent every tick for good, and the operator's only clue is the message.
- **The fix.** Add, before the `switch`:

  ```js
  // The send RPC will not send at all: Montra's site knows 'read-only' and 'public-rpc', and -32601 for a
  // method an RPC does not serve. Nothing was sent, and nothing will be through this RPC.
  const NO_SENDS = /^this RPC (is read-only|no longer (sends transactions|serves wallets))/i;
  if (code === 'read-only' || code === 'public-rpc' || (err && err.code === -32601) || (code === undefined && NO_SENDS.test(String((err && err.message) || '')))) {
    return { action: 'off', code: code || (err.code === -32601 ? 'no-send-method' : /read-only/i.test(err.message) ? 'read-only' : 'public-rpc'),
      message: 'The send RPC does not send transactions; nothing was sent. Point MONTRA_RPC_URL at another Elysium RPC (Elysium\'s own: https://rpc.elysium.kinetiq.xyz) and restart the agent.' };
  }
  ```
  - Reword the bare `-32003` message at :128: "The send RPC answered -32003 with no code (Montra's 2026-11-27 docs: sending switched off); nothing was sent." Keep its action.
- **Test (RED first).**
  - `errors.test.js`, new test "an RPC that does not send (read-only, public-rpc, -32601, or its own words) is off: nothing was sent". Expect `action: 'off'` and a message matching `/MONTRA_RPC_URL/` for each of:
    - `refusal({ montra: 'public-rpc' })`;
    - `refusal({ montra: 'read-only' })`;
    - `new RpcError({ code: -32601, message: 'the method eth_sendRawTransaction does not exist/is not available' })`;
    - `new RpcError({ code: -32000, message: 'this RPC no longer sends transactions' })`.

    All four are `unknown` today.
  - `sender.test.js`: a first send answered `refuse({ montra: 'public-rpc' })` rejects with `action: 'off'` and `maybeSent: false`. Today `maybeSent` is true.
- **Docs.** 17.8's README paragraph says what this answer means.

**17.3 Every other answer stays "may have been sent", including the 30-second hold** (safety: tests and comments)
- **The docs.** "Where it may have (no answer in time, a connection cut mid-answer), it says so, and the transaction may still land: read its receipt, or your nonce, before you send again. After five such answers running, new sends are refused, nothing sent, for 30 seconds" (new 2509). Neither answer's shape is documented.
- **ELYMM today, already safe.**
  - **"May have."** An answer ELYMM doesn't recognise is `unknown` (`errors.js:130`). The sender marks it maybe sent and never signs different bytes after it (`sender.js:140, 164-171, 183`). A later `resend()` reads the receipt before it sends (`sender.js:215-216`), and the drop rule reads the nonce (`steps.js:73`). That is what the docs ask for.
  - **The 30 s hold, sent as `-32005` `{ montra: 'limit', retryAfter }`.** It is a `wait` (`errors.js:88`), and the identical bytes go out after it.
  - **The hold in any other shape.** It is maybe sent: the step stays held, and the next tick re-sends the same bytes. Each attempt takes a scheduler slot, so the agent makes at most `SEND_PER_MIN` attempts a minute.
  - **A send that would revert.** The Montra RPC no longer runs a send first: old 2162's "a revert is told now" is gone. ELYMM still estimates every live send before signing (`steps.js:21-31`), so a send that would revert is refused there. One that starts to revert after the estimate is mined, and is booked reverted, as before.
- **The fix.**
  - No code change. Don't guess at Montra's "nothing was sent" or "may have" codes. The `/health` counters `notTaken`, `unsure` and `held` suggest names, but reading "may have" as "nothing sent" can leave a landed swap unbooked (see For the owner).
  - Comment at `errors.js:124-130`: `unknown` means "may have been sent" (docs 2026-12-03 2509).
- **Tests (pins).** These pass today. If one fails, fix the bug here.
  - `errors.test.js`, "an answer that may have been taken stays unknown, whatever it is called". Each of these is `unknown`:
    - `refusal({ montra: 'unsure' })`;
    - `refusal({ montra: 'not-taken' })`;
    - `new RpcError({ code: -32005, message: 'sends are refused for 30 s after five unsure answers' })`;
    - `new RpcError({ code: -32000, message: 'no answer in time; last error: nonce too low: address 0x…, tx: 0 state: 3' })`.
  - `sender.test.js`, "the 30 s hold as a limit waits retryAfter and sends the identical bytes". The first call throws `refuse({ montra: 'limit', scope: 'all-minute', retryAfter: 30 })`. Expect `sleeps` to include 30,000 and `sent[1] === sent[0]`.
  - `sender.test.js`, "a may-have answer is never followed by different bytes". The answer `refuse({ montra: 'unsure' })` rejects with `action: 'unknown'` and `maybeSent: true`, and `sent.length === 1`.
- **Docs.** Stage 1 spec §10 "Sends": a maybe-sent failure is what Montra calls "may have" (docs 2026-12-03 2509). Its 30 s hold is waited out when it says when, and is otherwise settled like any maybe-sent send.

**17.4 Rate limits: the 429 body, a ceiling on `retry-after`, and a provider's limit on a send** (robustness)
- **The docs.**
  - "Past a budget a request answers HTTP 429 with retry-after in seconds and a JSON-RPC error of code -32005, its data naming montra: "limit", a scope and retryAfter; there are no other rate-limit headers" (new 2523).
  - Every budget is now a minute's (new 2517-2520). The per-day send budgets (old 2194-2197) are gone, and with them any `retryAfter` of hours.
  - Any Elysium RPC sends (new 2527), so `MONTRA_RPC_URL` may be a provider's node. Elysium's public RPC is a Conduit node that answers `-32017 "Rate Limit Exceeded…"` (`D:\projects\montra\research\launcher\trading-and-sending.md:346`).
- **The problems.**
  - `post` (`client.js:57-60`) builds the 429 error from the header alone and drops the body, so `scope` and Montra's words never reach the log.
  - `backoffMs` (:40-44) waits `retryAfter × 1000` with no ceiling. A `retry-after: 3600` would stall a read, and the tick waiting on it, for an hour, up to five times over.
  - `explainRefusal` reads HTTP 429 and `montra: 'limit'` as `wait` (`errors.js:87-88`). But a send answered `-32017` or `-32007`, a provider's limit that `isRateLimit` already knows for reads (`client.js:29-34`), comes back `unknown`. It is held as maybe sent, though nothing was sent.
- **The fix.**
  - **`post`.** On a 429:
    1. Read the body (`await res.json().catch(() => null)`). Let `bodyData` be `body.error.data` when that is an object.
    2. Throw `new RpcError({ code: 429, message: (body && body.error && body.error.message) || 'rate limited (HTTP 429)', data: { ...bodyData, retryAfter: <the header's, else bodyData.retryAfter> } })`.

    The code stays 429, so `isRateLimit` and `explainRefusal` read it as before.
  - **`backoffMs`.** `return Math.min(60_000, ra * 1000);`, with the comment: every budget is a minute's (docs 2026-12-03 2517-2520).
  - **`explainRefusalUnsafe`,** after the 429 line: `if (err && (err.code === -32017 || err.code === -32007)) return { action: 'wait', code: 'provider-limit', retryAfterSec: Number(d.retryAfter) || 2, message: 'The send RPC is rate-limiting this server; nothing was sent.' };`. Match codes only: the message-based `PROVIDER_LIMIT` stays a rule for reads.
- **Tests (RED first).**
  - `client.test.js`, "an HTTP 429 keeps the body's message, scope and retryAfter". Answer `{ status: 429, headers: { 'retry-after': '3' }, json: { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'too many requests from your connection this minute', data: { montra: 'limit', scope: 'client-minute', retryAfter: 3 } } } }` with `maxReadRetries: 0`. Expect a rejection with `code === 429`, `data.scope === 'client-minute'`, `data.retryAfter === 3`, and a message matching `/too many requests/`. Today `data.scope` is undefined.
  - `client.test.js`, "a read's retry-after over 60 s waits 60 s". A 429 with `retry-after: 3600`, then a result. The fake clock advances exactly 60,000 ms; today it advances 3,600,000.
  - `errors.test.js`: `new RpcError({ code: -32017, message: 'Rate Limit Exceeded. Please get an api key at https://app.conduit.xyz/nodes' })` and `new RpcError({ code: -32007, message: '50/second request limit reached' })` each give `wait`. Both are `unknown` today.
  - `sender.test.js`: a first send answered `-32017`, then a hash. Expect the identical bytes sent twice, a 2,000 ms sleep between them, and the send to resolve.
- **Docs.** Stage 1 spec §10 "Reads" (:477): a read waits a 429's `retry-after`, at most 60 s. A send answered with a rate limit, Montra's or a provider's, waits and sends the same bytes again.

**17.5 Log queries: a `-32005` that names a log limit is not retried, and a range the node is too slow for is halved** (robustness)
- **The docs.** The log limits are unchanged: 10,000 blocks a query, or 100,000 when it names a contract and an indexed topic, and 10,000 logs an answer (new 2519 = old 2192). The sentence about a per-call `-32005` (old 2204) is gone.
- **Measured, read-only, on 2026-12-03.**
  - **Over the range limit.** The answer is HTTP 200 with `{ code: -32005, message: 'query exceeds max block range 10000: ask for 10000 blocks at a time, or name a contract and an indexed topic to ask for up to 100000' }` and no `data`; the same at 100,000. Exactly 10,000 blocks, counted inclusively, is accepted; 10,001 is refused.
  - **Busy.** Two indexed queries of 100,000 blocks, on the registry address with an indexed topic, were both answered `{ code: -32005, message: 'this RPC is busy; try again in a second' }` after about 4.4 s. A 10,000-block query got the same answer once.
  - **Montra's own site** does not retry a `-32005` whose message matches `/block range|more than \d+ results|answer is too large/`.
- **The problems.**
  - `isRateLimit` (`client.js:35-37`) reads every `-32005` without `data.montra` as busy. A log-limit answer is retried five times (about 31 s of back-off) before the caller sees it.
  - `scanLogs` (`learn/rpc.js:85-90`) splits a range only on a too-many-logs message. A busy answer that outlasts the client's retries throws, and the learner's collect step fails for that cycle.
  - Since Task 10.12, the agent's `ingestSwaps` reads through `scanLogs` too, in 100,000-block windows (`MAX_BLOCKS_INDEXED`). So a catch-up after downtime meets the same answer: each too-long range then costs about a minute (six tries of about 4.4 s plus 31 s of back-off), longer than the agent's 60 s lease.
- **The fix.**
  - **`client.js`.** Add `const LOG_LIMIT = /exceeds max block range|more than [\d,]+ results|answer is too large/i;` and export it. In `isRateLimit`, a `-32005` without `montra` becomes `return montra === undefined ? !LOG_LIMIT.test(err.message || '') : RATE_LIMIT_CODES.has(montra);`.
  - **`client.js` `call` (:77).** Don't retry an `eth_getLogs` answered `-32005` without `data.montra`: add `&& !(method === 'eth_getLogs' && err.code === -32005 && !(err.data && err.data.montra))` to `retry`. Its caller, `scanLogs`, halves the range instead: a node too slow for a range stays too slow for it. A rate limit (429, or `montra: 'limit'`) is still retried. Do this only if every `eth_getLogs` goes through `scanLogs` (Task 10.12). If one doesn't, leave this retry as it is and say so.
  - **`scanLogs`.** Also split a range whose error is `-32005` without `data.montra`. From then on, read fresh ranges at the halved size: a `window` that starts at `maxBlocks`, becomes `Math.max(1, Math.floor(size / 2))` on each such split, and never grows within one call.
    - A single block answered that way still throws.
    - A `-32005` with `data.montra`, a real rate limit, still throws.
    - The too-many-logs split stays as it is and does not shrink the window.
- **Tests (RED first).**
  - `client.test.js`, "a -32005 that names a log limit is not retried". One `eth_call` answered with the measured over-range message rejects after one fetch; today it takes six.
  - `client.test.js`, "an eth_getLogs answered busy is left to scanLogs". One fetch, then a rejection with `-32005`. The existing "a single read answered -32005 with no data is retried" (`eth_call`) still passes.
  - `rpc.test.js`: `logsNode` gains `busyOver`. A query over more than `busyOver` blocks throws `new RpcError({ code: -32005, message: 'this RPC is busy; try again in a second' })`.
    - New test "scanLogs halves a range the node is too busy for, and reads the rest at that size". Logs at blocks 5, 25, 45, …, 185 (ten), `busyOver: 20`, `fromBlock 0`, `toBlock 199`, `maxBlocks 80`. Expect `complete`, all ten blocks in order, exactly 3 busy answers (0-79, 0-39, 40-79), and no later query over 20 blocks. Without the window there would be 7 busy answers; today the scan throws at the first.
    - New test "a single block too busy to read is an error, and so is a rate limit". With `busyOver: 0`, a scan over blocks 5 to 5 throws. A node answering `-32005 { montra: 'limit', retryAfter: 1 }` throws on the first query.
- **Docs.**
  - README's learner RPC note (:236-237): a range the node is too slow for is halved.
  - Stage 2 spec §5 (:172): re-cite to docs 2026-12-03 2518-2519, and say that the busy answer is retried for every read but `eth_getLogs`, whose range is halved.
  - Stage 2 spec §16: one build note.
  - Stage 1 spec §3, where ingest is described: it halves too-slow ranges.
  - Stage 1 spec §10 (:477): "…including Montra's per-item `-32005` busy reply (but not on a log query, whose range is halved, nor on a `-32005` that names a log limit)".

**17.6 The send pacing is ELYMM's own, not Montra's lanes** (docs and comments; no new test)
- **The docs.**
  - The per-account and per-connection send limits (old 2194-2197) and the five lanes (old 2206-2214) are gone.
  - Sends now: "Across everyone, at most 96 on their way at once and 50 begun a second; and every attempt counts against your connection's and your network's limits, refused or not" (new 2520). That is the read budget of 6,000 a minute per connection (new 2517).
- **The problem.**
  - `scheduler.js:3-7` says "The Montra RPC allows 20 sends a minute per connection, 10 approvals a minute per connection, and a shared 40-a-minute lane for plain transfers … (docs 2190-2215)".
  - `.env.example:197` heads the settings "Montra send lanes".
  - Stage 1 spec :286 lists "the scheduler's Montra lanes (10 sends a minute, 4 in flight, approvals lane)". The "4 in flight" was never modelled: the sender sends one at a time per account (`sender.js:31-37`).
  - The caps themselves are far under anything Montra allows now: `SEND_PER_MIN` 9, `SEND_GAP_MS` 6500, `APPROVALS_PER_MIN` 4 and `TRANSFERS_PER_MIN` 9 (`config.js:359-363`).
- **The fix.**
  - Keep every cap, env var and default. A brake costs nothing, and dropping the per-kind caps would gain nothing.
  - Make the words true:
    - `scheduler.js:3-7`: "…takes a slot here first. These are ELYMM's own brakes. Since its docs of 2026-12-03, the Montra RPC has had no per-account or per-connection send budget and no lanes. Sends are limited across everyone (96 on their way, 50 begun a second), and every attempt, refused or not, counts against the connection's read budget of 6,000 a minute (docs 2026-12-03 2517, 2520). The approval and transfer caps are ELYMM's own pacing."
    - `.env.example:197`: `# --- Send pacing (agent.js): ELYMM's own brakes. Montra's RPC has no per-account send limit or lanes since 2026-12-03 ---`.
    - Stage 1 spec :286: "ELYMM's own send pacing (`SEND_PER_MIN` 9, a 6.5 s gap, approvals 4 and plain transfers 9 a minute, one send at a time per account). Montra's per-account limits and lanes are gone (docs 2026-12-03 2520)."
- **Docs.** As above. The README has no pacing text.

**17.7 Comments that describe the inbox, Montra's queue or its refusal table** (comments; no new test)
- **The docs.** Sends no longer go through the inbox (new 2507). Montra keeps no queue, and its refusals no longer carry `next` (old 2216-2257 gone). Reads still come from several nodes (new 2505).
- **The fix,** one comment at a time, re-cited by this task's rule:
  - `sender.js:57-59`, "Montra answers nonce-blocked / nonce-high with `next` if the transaction was in fact dropped" → "a nonce refusal names the next nonce (Montra's 2026-11-27 `next`, or the sequencer's `state:`, docs 2026-12-03 2507) if the transaction was in fact dropped".
  - `sender.js:109`, "(the inbox takes up to minutes)" → "(a send the sequencer took lands in seconds, docs 2026-12-03 136; this bound is generous)". `confirmWaitMs` (60 s) and `RECEIPT_TIMEOUT_MS` (180 s) stay: a longer wait only delays giving up.
  - `nonces.js:3-5`, "The Montra RPC's pending count may or may not include its own queued sends (unverified)" → "The pending count comes from an Elysium node, which may lag a block behind a send the sequencer has just taken, so…" (the rest of the comment stays).
  - `errors.js:4-5` → "RPC refusals → what the sender does next: Montra's codes of 2026-11-27 (old docs 2220-2239), kept for any RPC that still answers them; the sequencer's own refusals (docs 2026-12-03 2507); anything else may have been sent (2509). A `limit` carries a `scope` and `retryAfter` (2523)." This replaces the `all-low-minute` line.
  - `client.js:3-6`, "(data.montra, retryAfter, next, need)" → "(data.montra, scope, retryAfter; Montra's 2026-11-27 refusals also next and need)".
  - `client.js:25-30`, "(docs 2204)" → "Montra's busy answer, no longer in its docs; measured on 2026-12-03 as { code: -32005, message: 'this RPC is busy; try again in a second' }, with no data". Make the same change to the comment at `client.test.js:103`.
  - `steps.js:58` and `pool.js:45`, "(docs 2160)" → "(docs 2026-12-03 2505)".
  - The citations at `ingest.js`'s `MAX_BLOCKS`/`BATCH` (docs 2192, 2191) → 2519 and 2518. `learn/rpc.js:7` (docs 2190-2192) → 2517-2519, adding the measured over-range message. `corpus.js:35` (docs 2192) → 2519.
  - `live.js:11-12`, "Montra holds an account's sends for an hour after 3 drops of its own doing (docs 2224)" → "The 2026-11-27 Montra RPC held an account's sends for an hour after 3 drops of its own doing (old docs 2228; its 2026-12-03 docs have no such answer). An RPC that still answers `barred` pauses the agent for an hour." Also `live.js:144, 156` and `claim.js:132, 270`: "Montra's bar" → "an RPC's bar".
  - `config.js:10`: `// Montra's RPC. Any Elysium RPC reads and sends (docs 2026-12-03 2527); see .env.example.`

**17.8 Which RPC sends, and `npm run check` proves both RPCs are Elysium's** (docs; robustness)
- **The docs.**
  - "Any Elysium RPC reads and sends" (new 2527). The site adds Elysium "with Elysium's own public RPC" (new 106, 136), and a wallet on the Montra RPC "can keep it: it sends too" (new 136).
  - A script sends through any Elysium RPC (new 2531-2537). The inbox is for "when no Elysium RPC can be reached" (new 2533).
  - The docs don't give the public RPC's URL. Montra's live site config, viem and Kinetiq's docs all name `https://rpc.elysium.kinetiq.xyz` (`D:\projects\montra\research\liquidv-terminal\research_notes\LiquidV terminal recreation\recreation_feasibility.md:311, 587`). It is a shared Conduit node that rate-limits (`-32017`), and Kinetiq advises a provider's endpoint for production traffic.
- **The problem.**
  - `.env.example:9-10` lists `MONTRA_RPC_URL` with no note, saying only "Sends always go to MONTRA_RPC_URL". The README never says which RPCs work.
  - `npm run check` reads only `READ_RPC_URL` (`check.js:66`) and asks neither RPC its chain id. A send RPC on another chain would first show up as sends held for good.
- **The fix.**
  - **`.env.example:9-11`:**

    ```
    # The Elysium RPC every send goes to, and every read unless READ_RPC_URL is set. Since Montra's docs of
    # 2026-12-03 any Elysium RPC sends, straight to Elysium's sequencer: Montra's (this default), Elysium's own
    # public RPC https://rpc.elysium.kinetiq.xyz (shared and rate-limited: use a provider's node in production),
    # or a provider's node. The name stays MONTRA_RPC_URL.
    MONTRA_RPC_URL=https://rpc.montramarkets.xyz
    # Optional: a separate Elysium RPC for reads. Sends always go to MONTRA_RPC_URL. Default: MONTRA_RPC_URL.
    READ_RPC_URL=
    ```

    At :141-142 (`LEARN_RPC_PER_SEC`): "…an eth_getLogs weighs 10 on Montra's RPC, and the per-connection allowance (6,000 a minute) is shared with the agent's reads and sends…".
  - **README Setup,** a short "**Which RPC.**" paragraph after the required table:
    - the same three choices, and the default works today;
    - Montra's site already moves wallets to Elysium's own RPC, and is ready to say Montra's RPC no longer sends, so be ready to change `MONTRA_RPC_URL`;
    - if it stops sending, every send is refused with "nothing was sent", and the refusal names the variable (17.2);
    - on a network whose DNS filter sinkholes `rpc.elysium.kinetiq.xyz`, a TLS error there is local: resolve the name over DNS-over-HTTPS, and never turn TLS verification off.
  - **README :75:** `npm run check   # checks both RPCs answer Elysium's chain id, resolves the pool, …; never signs`.
  - **README :236,** after Task 16.5's text: "Every send attempt counts against the same allowance, refused or not (docs 2026-12-03 2520)."
  - **`check.js`:** `runCheck({ config, rpc, sendRpc = rpc, print })`.
    - First read `eth_chainId` through both, each wrapped by `guardSends(…, { dryRun: true })`.
    - When either answers other than `config.chainId`, throw `READ_RPC_URL answers chain <n>, not 99901` or `MONTRA_RPC_URL answers chain <n>, not 99901`.
    - Print one more line after the "via" line: `sends     via <redactUrl(sendRpc.url)>, chain 99901`.
    - `main` passes `sendRpc: createRpc({ url: config.montraRpcUrl, allowSend: false })`.
  - **Stage 1 spec §10 (:479):** "…sends always go to `MONTRA_RPC_URL`, which may be any Elysium RPC (docs 2026-12-03 2527)".
- **Tests (RED first), in `check.test.js`.**
  - "check refuses a send RPC on another chain, and sends nothing". Call `runCheck({ config: liveConfig(), rpc: world.rpc, sendRpc: { url: 'https://other.example', call: async (m) => (m === 'eth_chainId' ? '0x1' : null), batch: async () => [] }, print })`. It rejects with `/MONTRA_RPC_URL answers chain 1, not 99901/`. Today it resolves, since `sendRpc` is ignored.
  - "check prints the send RPC by scheme and host". With `sendRpc: { ...world.rpc, url: 'https://u:p@send.example/KEY' }`, the second line is `sends     via https://send.example, chain 99901`.
  - The existing tests still pass: `lines[0]` is unchanged, and `world.rpc` answers `eth_chainId` with `0x1863d` (`fakeChain.js:51`).

**17.9 The barred pause, in the docs** (docs; no new test)
- **The docs.** The `barred` refusal (old 2228) is not in the 2026-12-03 docs.
- **The problem.**
  - The code still reads `barred` and pauses for an hour (`tick.js:59, 240-244`, `live.js:145-147`, `claim.js:143, 315`).
  - README :179, `docs/API.md:186, 1489` and stage 1 spec :290 say that Montra bars the account. The spec even calls it a "`-32010`-class refusal", though it was `-32005`.
- **The fix.** Keep the code: an RPC that never answers `barred` never triggers it, and removing `pauses.barred` would change the state, the API and `resume`. Change the docs:
  - README :179: "**An RPC's bar.** If the send RPC answers `barred` (Montra's did until its docs of 2026-12-03, which have no such answer), the agent pauses itself for an hour."
  - `docs/API.md:186`: "`"barred"`, for an hour, when the send RPC holds the account's sends (Montra's no longer does)". Change :1489 the same way.
  - Stage 1 spec :290: "When the send RPC bars the account (`-32005`, `data.montra: "barred"`; Montra's 2026-11-27 RPC did after 3 drops of its own doing, and its 2026-12-03 docs have no such answer), live trading auto-pauses for 1 h…".

**17.10 The stage 1 and stage 3 specs: the inbox route** (docs; no new test)
- **The docs.** The reasons stage 3 posts bands through the inbox are gone:
  - the Montra RPC no longer refuses liquidity through the position manager (old 2173; new 2507);
  - any Elysium RPC sends (new 2527);
  - the inbox is now the fallback, public and paid in HyperEVM gas (new 2533);
  - a withdrawal is an ordinary send: the money-leaving lane is gone, and Montra no longer pays its HyperEVM gas (old 2198, 2211).
- **The problem.** The stage 3 spec builds on these reasons:
  - its Status (:7) and "Why" (:40);
  - the route decisions (:89, :120-125) and the route table (:932-938);
  - §B5 and §B6 (HyperEVM gas, the bootstrap);
  - the swap-deadline premise (:367, old 2148) and the fee-cap citation (:1045, old 2271);
  - the risks (:1408, :1415, :1420-1422).

  The stage 1 spec says the same (:24, :38, :312).
- **The fix.** No redesign here: the owner chose "the HyperEVM inbox now, behind an interface" under the old docs (see For the owner).
  - Add, under the stage 3 spec's **Status.**:

    > **Montra's docs changed on 2026-12-03** (`.superpowers/montra-docs-change-2026-12-03.md`). The Montra RPC now hands every signed transaction straight to Elysium's sequencer and no longer refuses position-manager calls; any Elysium RPC sends; the inbox is the fallback for when no RPC can be reached (docs 2026-12-03 2507, 2527, 2533). The premises at :40, :89, :120-125, :367, :932-938, §B5, §B6 and :1408-1422 rest on the 2026-11-27 docs. The owner decides whether bands keep the inbox route; until then, this spec is not to be built as it stands.
  - In the stage 1 spec, at :24, :38 and :312, add "(the owner is to decide the route again after Montra's docs of 2026-12-03; stage 3 spec, Status)".
  - If the stage 3 spec has already been revised for the new docs when this task runs, skip this item and say so in the report.

**Interfaces.** Append these to `shared-shapes.md` under "Added by the cleanup plan".
- **`explainRefusal(err)` codes.** No new action. The new codes:
  - `nonce-low` and `nonce-high` (`use-next`, with `next` from the sequencer's `state:`);
  - `fee-low` (`raise-fee`, with `need` = 2 × the message's `baseFee`);
  - `funds`, `gas-low`, and `already-known` (`reconcile`);
  - `provider-limit` (`wait`);
  - `public-rpc`, `read-only` and `no-send-method` (`off`).
- **`LOG_LIMIT`,** exported from `src/rpc/client.js`. `isRateLimit` is false for a `-32005` without `data.montra` whose message matches it. `call` does not retry an `eth_getLogs` answered `-32005` without `data.montra`.
- **`RpcError` for HTTP 429.** `data` is the body's `error.data` (`montra`, `scope`, `retryAfter`), with the header's `retryAfter` winning, and `message` is the body's.
- **`scanLogs`** also splits on a `-32005` without `data.montra`, and its window shrinks to the halved size.
- **`runCheck({ config, rpc, sendRpc = rpc, print })`.**

**For the owner** (not in the fix list; nothing here blocks the task):
1. **Which RPC sends in production.**
   - The default stays Montra's RPC, which works today (new 136, 2497).
   - Montra's site already gives wallets Elysium's own RPC, and carries notices for a Montra RPC that "no longer sends transactions" and then "no longer serves wallets". After that point, every send is refused as "nothing sent" (17.2) until `MONTRA_RPC_URL` changes.
   - Its `/health` reported 1,033 breaker trips on 2026-12-03. The 30 s hold after five "may have" answers is shared by all its users.
   - The alternatives:
     - Elysium's public RPC: shared and rate-limited, and sinkholed by this network's DNS;
     - a provider's node, which is Kinetiq's advice.
2. **Stage 3's send route** (17.10).
   - Sending directly would drop the HyperEVM float, the 0.05 HYPE bootstrap, the inbox tracker and the public wait. The route interface (§B5.1) is where it plugs in.
   - Unproven: no transaction of ours has tested whether a PositionManager call goes through an RPC. Outside LPs' transactions have landed in sequencer blocks (`D:\projects\montra\research\liquidv-terminal\reports\LiquidV terminal recreation.md:80`).
3. **The undocumented answer shapes.**
   - ELYMM reads as "nothing sent" only shapes it can name:
     - Montra's 2026-11-27 codes;
     - the sequencer's five messages;
     - a provider's rate-limit codes;
     - an RPC that doesn't send.
   - Montra's own "nothing was sent", "may have" and 30 s answers (new 2509) are read as "may have been sent". That is safe: there is no second transaction, and the identical bytes are sent again. But a definite refusal then holds trading until a later tick settles the send.
   - One old rule reads the other way: a bare `-32003` counts as "nothing sent" (EIP-1474's "transaction rejected", and old 2218's "sending switched off"). If a "may have" answer ever came as a bare `-32003`, a landed swap would go unbooked.
   - Learning the real shapes needs either Montra's answer, or a send you approve: one small trade, or a deliberately invalid transaction, which still counts against the limits.
4. **The docs snapshot and the montra repo.**
   - The new download lives only in `.superpowers/`, which is gitignored. File it in `D:\projects\montra\docs\montra\` under a dated name.
   - Overwriting `llms-full.txt` instead would shift every bare `docs NNNN` citation: 113 citations in 22 ELYMM files, plus those in `D:\projects\montra\research\`.
   - `D:\projects\montra\CLAUDE.md` still says that anything but Montra's own transactions "has to be posted through Elysium's inbox". Under the new docs, that is no longer true.

**Steps:**
- [ ] **Step 1: Make `errors.js` valid UTF-8,** changing nothing else.
  - Run `perl -i.bak -pe 's/(?<!\xc2)\xa7/\xc2\xa7/g if $. == 58' src/montra/errors.js && rm src/montra/errors.js.bak`.
  - Check it with `iconv -f UTF-8 -t UTF-8 src/montra/errors.js > /dev/null && git diff --stat src/montra/errors.js`: one line changed, and CRLF kept.
  - Run `node --test src/montra/errors.test.js` and commit (a).
- [ ] **Step 2: Write the failing tests:** 17.1, 17.2, 17.4, 17.5 and 17.8, plus the 17.3 pins.
- [ ] **Step 3: Watch them fail:** `node --test src/montra/errors.test.js src/send/sender.test.js src/rpc/client.test.js src/learn/rpc.test.js scripts/check.test.js`. Each new test fails for the reason its item names, and the 17.3 pins pass.
- [ ] **Step 4: Implement:**
  - 17.1, 17.2 and 17.4's `explainRefusal` line in `errors.js`;
  - 17.4 and 17.5 in `client.js`;
  - 17.5 in `scanLogs`;
  - 17.8 in `check.js`.
- [ ] **Step 5: Run the same command: GREEN.** Then run `node --test src/exec/live.test.js src/funding/claim.test.js src/funding/gas.test.js src/agent/recover.test.js src/agent/tick*.test.js src/market/ingest.test.js src/learn/corpus.test.js src/send/*.test.js`. The sender, ingest and corpus run through these.
- [ ] **Step 6: Comments:** 17.6 and 17.7.
- [ ] **Step 7: Run the full suite:** `npm test`, 0 failures, pristine.
- [ ] **Step 8: Docs:**
  - 17.1, 17.3-17.5 and 17.8-17.10, as each item says;
  - `.env.example` (17.6, 17.8);
  - the stage 1 spec's citation note (:15): "`docs 2026-12-03 NNNN` means line NNNN of Montra's docs as downloaded on 2026-12-03 (`D:\projects\EYLMM\.superpowers\montra-docs-2026-12-03.txt`, outside git; the summary is beside it). Citations into the rewritten 'The Montra RPC' page use it.";
  - stage 2 spec :405: "per-connection allowance (6,000 a minute), which the agent's reads and sends share";
  - shared-shapes.
- [ ] **Step 9: Check for stale RPC citations:**

  ```
  grep -rnE "docs 2(1[4-9][0-9]|2[0-9]{2}|30[0-3])\b" src scripts README.md docs/API.md .env.example docs/superpowers/specs/2026-12-01-elymm-design.md docs/superpowers/specs/2026-12-01-elymm-stage-2-learning-design.md | grep -v 'old docs'
  ```

  This prints one line only: the test name at `src/montra/errors.test.js:31` ("…sending switched off, docs 2218…"), which stays, because every existing test name stays. The stage 3 spec is left to the owner (17.10), and the plans are frozen records.
- [ ] **Step 10: Commit:**
  - (a) Step 1;
  - (b) 17.1-17.3;
  - (c) 17.4;
  - (d) 17.5;
  - (e) 17.8 (`check.js`);
  - (f) 17.6-17.7 (comments);
  - (g) the docs.

---

## Appendix A: items deliberately not fixed

| ID | Item | Reason |
| --- | --- | --- |
| s1a-38 | The stage 1 plan and task briefs still show the old `stale_data:<ms>` key | Frozen build records of what was dispatched. The spec, which is maintained, is correct (`2026-12-01-elymm-design.md:125,238,459`). Editing history changes no behaviour and makes nothing easier to read. |
| s1a-43 | A non-finite suggest number goes to neutral, not to the clamp bound | `validateIntel` refuses a non-finite suggest number before a read is stored (`src/intel/schema.js:51`), so no stored read carries one. For a hand-built one, neutral leaves the rules' decision in force, which is never looser than the rules alone; the clamp bound would make garbage count as Claude's most careful opinion. |
| s1b-21 | `test/helpers/liveWorld.js` is 492 lines | Pure churn. A test helper whose size breaks nothing; splitting it touches every live test for no behaviour or reading gain. (Task 1 adds one option to it.) |
| s1b-38 | A fill landing in the first seconds after 00:00 UTC is booked into the closing day's counters | Rolling the day at step 2 needs a valuation, which exists only at step 9; `rollDay` with no capital would write an unset day start (real risk). The effect is display-only attribution in `pnl_daily`: the loss limits run on capital, not on that counter. |
| s1b-42 | `tick.js` is long | Pure churn with real risk. `createAgent` is one closure over shared mutable state (`stopping`, `lockLost`, `poolInfo`); hardening Task 9 already split out the separable parts. Task 16 splits the test file (hd-16), which has no such closure. |
| s1b-51 | One poll a second per SSE stream rather than a shared poller | The load is bounded by `SSE_MAX_STREAMS` and `SSE_MAX_PER_IP`. Gap and late-seq tracking are per client, so a shared poller would rebuild that state with real risk and no behaviour gain. |
| s2-22 | No test of the second `rollbackIfDue` call, after step 12 | False positive: that call cannot fire today. Step 12's loss checks (`checkProposal` → `daily_loss`, `drawdown`) run on the same capital (`val.capitalQuote`), the same row (`m.portfolio`) and the same limits as step 9's `lossLimits` (`marketStep.js:226`, `tick.js:331-346`). Step 9 trips first, and a trip pauses or kills, so step 12 never runs (`tick.js:470-471`). A test would need a contrived stub. The call stays as a guard against a future step-12 check with other inputs. |
| s2-47 | The replay does not model Montra's floor on sells at the opening price | The stage 2 spec records it as a known limit (`2026-12-01-elymm-stage-2-learning-design.md:224`: "The model-error gate above is what catches a pool where it matters"). Modelling it needs the pool's opening price, which no stored field carries. Task 13 adds the README line. |
| s2-48 | `stateAtBlock` does not filter by `poolId` | False positive: the agent's `swaps` rows carry no `poolId` (one pool per database, stage 1 shape), so there is nothing to filter on. |
| s2-66 (`stressOk` half) | `stressOk` is always true for a passing winner | False positive: it is a derived field of the explain-evidence contract, true by construction (a winner has no `stress_*` reason, `src/learn/cycle.js:288`). |
| s2-74 | The stage 2 plan still shows `LEARN_RPC_PER_SEC=5` | Historical plan; the live default is 2 (`src/config.js:217`, `.env.example:143`, README). |
| hd-10 | When the fallback rollback to v1.0 is refused too, the marker is cleared | Contradicts the hardening plan's explicit requirement (Task 1 req. 1: "Only if the fallback is refused too … is the marker cleared with the error log, as today"), and it is logged already (`strategyRuntime.js:200`). It is reachable only with v1.0 missing or invalid, which refuses the start (`tick.js:151-154`). The loss limit's pause or kill stays in force either way. |
| hd-22 (cap half) | `safeError` caps status command strings at 300 characters | By design: a cap bounds what is published and leaks nothing (`serialize.js:56-61`). The host half is fixed in Task 6 (6.2). |

## Appendix B: items dropped as already fixed (found during this plan's verification)

| ID | Evidence |
| --- | --- |
| hd-23 | Reason strings reaching events unscrubbed. `commandView` passes `body` and `result` through `safeDeep` (`src/api/serialize.js:351-356`), and so does the `learning` event's `detail` (`learningEventView`, :561-563). The `status` event's `command` and `reason` go through `safeDeep` and `safeError` (:579). The other free-text views (decision `error`, trade `error`, version `reason`, cycle `steps`, `outcome`, `explanation`, `research`) all use `safeError` or `safeDeep` (:226-237, :276, :425, :484-532). |
| hd-26 (sub-part from progress.md:74) | "No test that closing while paused clears the drain timer": `src/api/sse.test.js:298-327` asserts `pendingTimeouts() === 0` after a close while paused. The rest of hd-26 is Task 6 (6.10). |

Re-verified and still open (the triage had not checked them): hd-5 (a false positive in its claim, fixed as a comment in 7.6), hd-6, hd-7, hd-8, hd-9, hd-11, hd-12, hd-13, hd-18, hd-19, hd-20, hd-21, hd-22, hd-24, hd-25, hd-26, s2-37, s2-52.

## Appendix C: every open triage ID → where it is handled

**triage-hd.md**

| ID | Task item | ID | Task item |
| --- | --- | --- | --- |
| hd-1 | 1.1 | hd-15 | 1.8 (with s1b-41) |
| hd-2 | 1.2 | hd-16 | 16.4 |
| hd-3a | 1.3 | hd-18 | 9.3 |
| hd-3b | 1.4 | hd-19 | 9.4 |
| hd-3c | 1.5 | hd-20 | 16.2 |
| hd-4 | 1.2 | hd-21 | 6.1 |
| hd-5 | 7.6 | hd-22 | 6.2; cap half: Appendix A |
| hd-6 | 7.7 | hd-23 | Appendix B |
| hd-7 | 11.1 | hd-24 | 6.3 |
| hd-8 | 12.1 | hd-25 | 5.10 |
| hd-9 | 12.2 | hd-26 | 6.10; one sub-part: Appendix B |
| hd-10 | Appendix A | hd-27 | 12.4 |
| hd-11 | 12.3 | | |
| hd-12 | 9.2 | | |
| hd-13 | 1.11 | | |

Closed by the triage itself (FIXED): hd-14, hd-17; hd-28 is the progress-only lines.

**triage-s1a.md**

| ID | Task item | ID | Task item | ID | Task item |
| --- | --- | --- | --- | --- | --- |
| s1a-4 | 6.4 | s1a-33 | 10.2 | s1a-50 | 7.1 |
| s1a-8 | 15.6 | s1a-34 | 10.3 | s1a-51 | 7.2 |
| s1a-12 | 15.1 | s1a-35 | 10.4 | s1a-52 | 7.3 |
| s1a-14 | 15.2 | s1a-36 | 10.5 | s1a-54 | 7.4 |
| s1a-16 | 15.3 | s1a-37 | 10.6 | s1a-55 | 7.5 |
| s1a-17 | 8.5 | s1a-38 | Appendix A | s1a-58 | 2.7 |
| s1a-18 | 16.1 | s1a-39 | 15.5 | s1a-59 | 2.8 |
| s1a-19 | 8.4 | s1a-40 | 3.4 | s1a-60 | 2.9 |
| s1a-21 | 10.1 | s1a-41 | 3.5 | s1a-64 | 2.3 |
| s1a-22 | 16.3 | s1a-42 | 3.6 | s1a-65 | 2.4 |
| s1a-26 | 10.7 | s1a-43 | Appendix A | s1a-67 | 2.5 |
| s1a-27 | 10.8 | s1a-44 | 3.7 | s1a-68 | 2.6 |
| s1a-28 | 10.9 | s1a-45 | 3.8 | s1a-69 | 2.2 |
| s1a-29 | 10.10 | s1a-46 | 3.2 | s1a-70 | 2.6 (dup of s1a-68) |
| | | s1a-47 | 3.3 | s1a-71 | 2.1 |
| | | s1a-48 | 3.1 | | |

Closed by the triage (FIXED or OBSOLETE): s1a-1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 15, 20, 23, 24, 25, 30, 31, 32, 49, 53, 56, 57, 61, 62, 63, 66.

**triage-s1b.md**

| ID | Task item | ID | Task item | ID | Task item |
| --- | --- | --- | --- | --- | --- |
| s1b-1 | 5.1 | s1b-22 | 1.9 | s1b-39 | 4.11 |
| s1b-2 | 5.2 | s1b-25 | 4.9 | s1b-41 | 1.8 (with hd-15) |
| s1b-3 | 5.3 | s1b-27 | 4.10 | s1b-42 | Appendix A |
| s1b-4 | 5.4 | s1b-28 | 4.6 | s1b-44 | 8.1 |
| s1b-5 | 5.5 | s1b-29 | 4.5 | s1b-45 | 4.11 |
| s1b-7 | 1.6 | s1b-30 | 4.4 | s1b-46 | 8.2 |
| s1b-8 | 1.7 (windows) and 5.6 (portfolio, paper) | s1b-31 | 4.7 | s1b-47 | 8.3 |
| s1b-9 | 5.7 | s1b-33 | 4.8 | s1b-48 | 6.5 |
| s1b-10 | 5.8 | s1b-35 | 4.2 | s1b-51 | Appendix A |
| s1b-15 | 1.10 | s1b-36 | 4.1 | s1b-52 | 6.6 |
| s1b-17 | 5.9 | s1b-37 | 4.3 | s1b-53 | 6.7 |
| s1b-20 | 1.9 | s1b-38 | Appendix A | s1b-55 | 6.8 |
| s1b-21 | Appendix A | | | s1b-57 | 6.9 |
| | | | | s1b-61 | 15.7 |

Closed by the triage (FIXED or OBSOLETE): s1b-6, 11, 12, 13, 14, 16, 18, 19, 23, 24, 26, 32, 34, 40, 43, 49, 50, 54, 56, 58, 59, 60, 62, 63, 64, 65, 66, 67, 68, 69.

**triage-s2.md**

| ID | Task item | ID | Task item | ID | Task item |
| --- | --- | --- | --- | --- | --- |
| s2-1 | 11.7 | s2-31 | 14.8 | s2-51 | 14.2 |
| s2-2 | 11.8 | s2-32 | 14.5 | s2-52 | 13.13 |
| s2-3 | 11.9 | s2-33 | 14.6 | s2-54 | 13.14 |
| s2-4 | 11.10 | s2-34 | 10.12 | s2-55 | 9.5 |
| s2-6 | 11.3 | s2-35 | 14.7 | s2-56 | 9.7 |
| s2-7 | 15.4 | s2-36 | 14.1 | s2-57 | 9.6 |
| s2-8 | 11.4 | s2-37 | 14.9 | s2-58 | 9.8 |
| s2-9 | 11.2 | s2-38 | 13.5 | s2-59 | 9.9 |
| s2-10 | 11.6 | s2-40 | 13.3 | s2-61 | 9.10 |
| s2-11 | 11.5 | s2-41 | 13.4 | s2-65 | 9.1 |
| s2-12 | 12.5 | s2-42 | 13.1 | s2-66 | 9.11; `stressOk` half: Appendix A |
| s2-17 | 8.6 | s2-44 | 13.9 | s2-67 | 13.6 |
| s2-18 | 12.6 | s2-45 | 13.10 | s2-69 | 13.7 |
| s2-19 | 12.7 | s2-46 | 13.11 | s2-70 | 13.8 |
| s2-21 | 12.8 | s2-47 | Appendix A (README line in 13) | s2-71 | 16.5 |
| s2-22 | Appendix A | s2-48 | Appendix A | s2-72 | 16.6 |
| s2-23 | 13.2 | s2-49 | 13.12 | s2-73 | 16.7 |
| s2-26 | 14.3 | s2-50 | 14.4 | s2-74 | Appendix A |
| s2-27 | 10.11 | | | s2-77 | 12.9 |
| s2-28 | 14.10 | | | | |

Closed by the triage (FIXED): s2-5, 13, 14, 15, 16, 20, 24, 25, 29, 30, 39, 43, 53, 60, 62, 63, 64, 68, 75, 76, 78, 79.

**Task 17** (items 17.1-17.10) has no triage IDs. It comes from Montra's docs of 2026-12-03, not from the ledgers.
