# ELYMM hardening (stage 2.1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the open issues that the stage 1 and stage 2 reviews parked, before ELYMM trades live.

**Architecture:** These are fixes inside the existing three processes:
- `agent.js` holds the keys and is the only writer of `state`;
- `server.js` serves the API;
- `learner.js` has no keys.

The plan adds no new process, collection or dependency. Every behaviour change is test-first (`node --test`) and documented in README, `docs/API.md` and the matching spec's Build notes.

**Tech Stack:** Node ≥22, MongoDB driver, ethers v6, `node:test`. Tests use mongodb-memory-server and make no network calls.

**Source of the items:** the ledgers below. Each task names the entry it closes.
- `.superpowers/sdd/2026-12-01-elymm-stage-1/progress.md` (stage 1);
- `.superpowers/sdd/2026-12-01-elymm-stage-2/progress.md` (stage 2), lines 148-152 ("Final: parked").

## Global Constraints

- **Read-only research.** Nothing in tests or tooling sends a transaction or reaches the network. Never sign or send.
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
  - Each commit message ends with a `Co-Authored-By: Claude <model> <noreply@anthropic.com>` trailer naming the model that wrote it.
- **Test output.** `npm test` ends with 0 failures and pristine output. The suite was 1046/1046 at the start of this plan (HEAD 9f415b4).
- **Docs.** Docs change with behaviour:
  - README;
  - `docs/API.md`;
  - stage 2 spec §16 "Build notes" (`docs/superpowers/specs/2026-12-01-elymm-stage-2-learning-design.md`) for strategy or learning changes;
  - the stage 1 spec (`docs/superpowers/specs/` file dated 2026-12-01 without "stage-2") for stage 1 behaviour.
- **Repo over plan.** Where this plan describes code differently from the repo, the repo wins. Adapt, and say so in the report.

---

### Task 1: Strategy rollback safety (stage 2 parked items 1-4)

**Files:**
- Modify:
  - `src/agent/tick.js` (`rollbackIfDue`, `reconcileVersions`, init);
  - `src/agent/commands.js` (`applyRollback`);
  - `src/strategy/versions.js` (`setVersionStatus`, a new `agentRanges`);
  - `src/learn/trials.js` (auto mode, probation end).
- Tests: `src/agent/tick.shadow.test.js`, `src/agent/commands.test.js`, `src/strategy/versions.test.js`, `src/learn/trials.test.js`.
- Docs: README (around the "rollback" paragraph, ~line 221), `docs/API.md` (state `strategy`, version `reason`), stage 2 spec §16.

**Requirements:**

1. **The agent's own rollback falls back to v1.0.** In `rollbackIfDue`:
   - When the rollback to `probation.previousId` is refused `invalid_params`, roll back to `v1.0` instead, provided `v1.0` is not the active version. `v1.0` is always valid, because the ranges are built around it.
   - Make `applyRollback` accept an optional `toId` for this, passed as `body.toId`.
   - Log an error naming both versions and the refusal.
   - Only if the fallback is refused too, or there is nothing to fall back to, is the marker cleared with the error log, as today.
   - Every other refusal code keeps today's behaviour.
2. **The learner uses the agent's ranges.**
   - At start, after the baseline is ensured, the agent writes its effective ranges (`baselineRanges(db, config)`) to `state.learnRanges` as plain JSON-safe data. Re-written on every start. The agent is the only writer.
   - Add `agentRanges(db, config, state)` in `src/strategy/versions.js`. It returns `state.learnRanges` when present and well-formed, else `baselineRanges(db, config)`.
   - The learner uses `agentRanges` wherever it predicts what the agent would refuse:
     - the auto-mode skip (`trials.js` ~208);
     - the probation-end rollback (requirement 3).
   - `Infinity` bounds must survive the round trip through MongoDB. Test it.
3. **The learner's probation-end rollback targets a version the agent will accept.**
   - In `checkTrials` §3, when the comparison calls for a rollback and `previous` fails `agentRanges`, the command targets `v1.0` (when `v1.0` is not active).
   - If no acceptable target exists, queue nothing and log a warning once per probation. Never queue a command the agent would refuse on every check.
4. **Reconciling at start no longer hides the breaching version.**
   - In `reconcileVersions`, an extra `active` document whose `activatedAt` is later than the active-id document's `activatedAt` is the version a cut-short rollback demoted. It becomes `rolled_back`, with reason `reconciled at start: a rollback to <activeId> was cut short`.
   - Any other extra `active` document becomes `retired` with no reason.
   - Then a later toId-less rollback (`rollbackTargetOf` picks the latest *retired*) can never resolve to the breaching version.
5. **`reason` follows the API contract.** `docs/API.md` says `reason` is "why a version was rejected or rolled back, `null` otherwise". So `setVersionStatus` sets `reason: null` when it moves a version to any status other than `rejected` or `rolled_back`, unless a reason is given for one of those two.

**Tests (write first, see them fail):**
- `previousId` fails the agent's ranges, so the due rollback lands on `v1.0`, and the marker is gone.
- The fallback is refused too, so the marker is cleared with an error log, and `activeId` is unchanged.
- `state.learnRanges` is written at init. `agentRanges` prefers it, and falls back when it is absent or malformed.
- `Infinity` survives the round trip.
- The learner's probation-end rollback targets `v1.0` when previous fails the agent's ranges, and queues nothing when no target is acceptable.
- The auto-mode skip uses the agent's ranges, not the learner's `LEARN_RANGE_*`.
- Reconcile: a later-activated extra `active` becomes `rolled_back` with the reason. A toId-less operator rollback afterwards does not resolve to it.
- `setVersionStatus` clears a stale reason on a move to `active`/`retired`.

- [ ] Write the failing tests and run them (RED)
- [ ] Implement, run focused tests (GREEN), run `npm test`
- [ ] Update README, API.md and spec §16; commit

### Task 2: Market-read timeouts count against the intel budget (stage 2 parked item 5)

**Files:**
- Modify: `src/intel/claude.js`. Optionally move `timeoutCostUsd` from `src/learn/researcher.js` (~69-80) into a shared place, for example `src/intel/budget.js`, and use it from both.
- Tests: `src/intel/claude.test.js`, plus the researcher test if the helper moves.
- Docs: README budget note.

**Requirements:**
- A timed-out (aborted) market read books an upper-bound cost against `INTEL_DAILY_BUDGET_USD`, using the same formula as the learner: the input tokens (one token per 3 characters of the request, rounded up) × the input price, plus the request's `max_tokens` × the output price.
- Every other failure keeps today's cost.
- The cost is booked even if the later insert or event emit throws. The stage 1 minor "insertIntel/emitEvent throws, the attempt is dropped (spend uncounted)" is closed here: book the spend first.
- The grace `setTimeout` in `claude.js` (~56) is cleared or `unref`'d, so there is no stray timer in tests.

**Tests:** a timeout books a cost above 0 equal to the formula; a refusal or HTTP error books what it does today; a throwing `insertIntel` still leaves the spend counted.

- [ ] RED, GREEN, `npm test`, docs, commit

### Task 3: An operator command settles a stuck live trade (stage 1 parked)

**Context.** `resolvePendingTrades` (`src/exec/live.js` ~208-260) marks a live trade `stuck` after 10 failed reads of its fill. That happens when its swap row is `mined` (or `reverted`) but the fill can't be parsed, for example a receipt with no `Swap` log. A stuck trade stays `pending` forever and blocks all trading.

**Files:**
- Modify: `src/agent/commands.js` (validate, plan, apply), `src/api/operator.js` (route), `src/exec/live.js` (a booking helper, if useful).
- Tests: `src/agent/commands.test.js`, `src/api/operator.test.js`, `src/exec/live.test.js`.
- Docs: `docs/API.md` (operator section plus the trade `stuck` note at ~668), README operator calls.

**Requirements:**
- **The command.** A new operator-only command, `trade_settle`, with body `{ tradeId, amountOutRaw, reason }`. The operator has looked up the trade's `txHash` on the explorer and read what the wallet received.
- **The route.** `POST /api/operator/trades/:id/settle` (follow the existing operator route style).
- **Validation (server and agent):**
  - The trade exists, is `mode: 'live'`, `status: 'pending'` and `stuck: true`.
  - `amountOutRaw` is a decimal integer string > 0.
  - `amountOutRaw` ≥ the trade's `minOutRaw`: the swap succeeded, so the router enforced `minOut`.
  - `amountOutRaw` ≤ 10 × `expectedOutRaw`, a guard against a typo.
  - `reason` is required, as for kill.
  - Refusal codes: `unknown_trade`, `not_stuck`, `invalid_amount`.
- **The agent books it as filled.**
  - Book it exactly as a normal fill would be: inventory, ledger, decision outcome, events. Use the given `amountOutRaw` and the trade's recorded `amountInRaw`.
  - Read gas from the receipt when it is readable. When it isn't, book gas 0 and say so in the note.
  - Mark the trade with `settledBy: 'operator'` and `settleReason`.
  - Only from `pending`: settling a trade that settled meanwhile changes nothing and reports `already_settled`.
  - Reuse the code that books a fill. Do not copy it.
- **A swap that reverted:** its ledger row reads `reverted`, so its `revertedFields` path doesn't need this command. Leave it unchanged.

**Tests:** each validation refusal; the happy path books inventory and outcome the same as `resolvePendingTrades` would for the same fill; idempotence; a non-operator `by` is refused `operator_only`.

- [ ] RED, GREEN, `npm test`, docs, commit

### Task 4: Agent start/stop and stored-limits robustness (stage 1 parked M-1, M-2, M-3)

**Files:** `src/agent/tick.js` (`takeLock` ~943, `start`, `stop` ~994, `clampStoredLimits` ~277), `src/agent/commands.js` (resume), the funding recipient check (find it: `grep -rn recipient src/funding src/agent`), and their tests.

**Requirements:**
- **M-1.** A `stop()` that arrives while `takeLock` is awaiting its DB round trip must stop the agent before `init`, `applyCommands` or `recover` run. Check `stopping` right after each await in the start path, and release the lock if it was just taken. Test it with a lock call held open by a deferred promise.
- **M-2.** A confirmed `resume` after a fee-recipient kill re-runs the recipient check on the next tick. Today the next check can be up to 10 minutes away. If the recipient is still wrong, the agent kills again before any send. Test it.
- **M-3.** A stored runtime limit that is corrupt (not a finite number of the right kind) must not be silently replaced by the `.env` value. Fail closed:
  - log an error;
  - emit a status (`reason: 'limits_corrupt'`);
  - pause trading (a pause with reason `limits_corrupt`) until an operator `limits` command writes valid values.
  - Clamping a *valid* stored value to a lower `HARD_` ceiling keeps today's behaviour.
  - Test both.

- [ ] RED, GREEN, `npm test`, docs (API.md pause reasons, README), commit

### Task 5: Secret hygiene in logs, config errors, scripts and API errors (stage 1 minors)

**Files:** `src/log.js`, `src/config.js`, `scripts/check.js`, `src/api/serialize.js` (`safeError` ~56), and their tests.

**Requirements:**
- **Log redaction.** Redact by pattern as well as by exact name.
  - Any key matching `/(priv|secret|pass(word|phrase)?|auth(orization)?|api[-_]?key|token|keystore|mnemonic|seed)/i` is redacted. Exception: a known-safe name containing "token", such as `tokenAddress`, `tokenPct` or `tokenRaw`. Keep an explicit allowlist of these names, and test that each is left alone.
  - 64-hex strings with a `0x` prefix, inside string values or error messages, that sit next to the words "key" or "private" are redacted too.
  - A circular structure must not throw: fall back to a safe placeholder.
- **Config errors** never echo a raw URL. Name the variable and the host only, using `new URL()` to parse.
  - Replace the prefix-only URL regex with `new URL()` validation: http(s) only, no spaces.
  - A raw private key with an `0X` prefix is accepted the same as `0x`, or refused with a clear message. Pick one, and test it.
- **`scripts/check.js`** prints the RPC host only, never the path or query, which can carry an API key.
- **`safeError`** also strips bare hostnames in `getaddrinfo ENOTFOUND <host>` style messages.
  - Every reason string that reaches an event or the status view passes through it: `kill.reason`, `pauses[].reason`, and the status `reason`/`command` on the SSE stream.

**Tests:** for each bullet, including that the safe "token" names survive redaction.

- [ ] RED, GREEN, `npm test`, commit

### Task 6: The allowed-call check requires exact calldata (stage 1 minor)

**Files:** the send guard and its allowlist (`grep -rn "guardAllowlist\|allowlist" src/exec src/chain`), and its tests.

**Requirements:**
- A call is allowed only if re-encoding its decoded arguments with the same ABI fragment reproduces the calldata byte for byte. Trailing bytes, or a non-canonical encoding, are refused, with the existing refusal type.
- The guard passes a frozen copy of the tx to the sender, not the mutable object.
- Close these test gaps:
  - value on non-payable calls;
  - calldata on a native send;
  - zero-value HYPE;
  - checksum and case variants of addresses;
  - trailing calldata.

- [ ] RED, GREEN, `npm test`, commit

### Task 7: Live event stream limits (stage 1 minor)

**Files:** the SSE route (`grep -rn "text/event-stream" src/api`), `src/config.js`, `.env.example`, and tests.

**Requirements:**
- **A per-IP stream cap.** Add `API_STREAM_MAX_PER_IP`, default 5. A connection over the cap gets HTTP 429 with the API's normal error body. The client IP comes from `req.ip`, so it follows the Express `trust proxy` setting that the README's nginx note (Task 8) documents.
- **Backpressure.** When `res.write` returns false, stop writing to that client until `drain`. A client that stays undrained for longer than 30 s is closed.
- **Resume edge cases:**
  - A new client starting at the latest seq must not miss an event whose seq is lower than one it already got: order by seq and keep a small reorder window, or document it if that isn't feasible.
  - A `Last-Event-ID` newer than the newest event is treated as the newest, not as silence.

- [ ] RED, GREEN, `npm test`, `docs/API.md` and `.env.example`, commit

### Task 8: Docs and housekeeping (stage 1 parked note and minors)

**Files:** README, `docs/API.md`, `.gitattributes`, `src/api/` (Express setup), `scripts/check.js` only if needed.

**Requirements:**
- **README: running behind nginx.** Set `X-Forwarded-For`, and set Express `trust proxy` through a new `API_TRUST_PROXY` setting (default off; validated; in `.env.example`) so rate limits and the stream cap see client IPs.
- **README:** tests touch no network, but mongodb-memory-server downloads a MongoDB binary once on first use. Say so.
- **`docs/API.md`:** `switches.funding`'s `env` is false when `FUNDING_MODE=off`. Say so.
- **`.gitattributes`.** First run `git ls-files --eol`.
  - If every tracked text file is `i/lf`, add `* text=auto eol=lf` plus binary rules, which changes nothing in the index.
  - If any file is `i/crlf`, don't renormalize. Add only the binary rules, and report the list.
- **Check.** `npm test` stays green.

- [ ] Do, verify `git status` shows only the intended files, commit

### Task 9: Split the two largest agent files (structure only, no behaviour change)

**Files:**
- `src/agent/tick.js` (~1007 lines). Move cohesive groups out into new files under `src/agent/`, for example `strategyRuntime.js` (loadStrategy, rollbackIfDue, reconcileVersions) and `pendingTrades.js`.
- `src/agent/commands.js` (~586 lines). Move the strategy planner into `src/agent/strategyCommands.js`.
- Tests: keep every test. Move tests only where they plainly belong to a moved module.

**Requirements:**
- Pure moves, with an unchanged public surface: every export that other modules or tests import keeps working from its old path, or every import site is updated in the same commit.
- `npm test` passes, with the same test count or more, and the same names.
- No logic edits. Each moved function's body is byte-identical apart from imports. The reviewer diffs with `git diff -M --color-moved`.

- [ ] Move, `npm test`, commit
