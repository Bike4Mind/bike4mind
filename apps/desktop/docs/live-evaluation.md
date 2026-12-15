# Opt-in Desktop live evaluation

Implementation is not authorization or evidence of savings. No paid calls were
made while implementing this evaluator. Run it only with explicit authorization
for the signed-in account's evaluation budget.

## Run

Build Desktop, launch it normally, sign in to the intended server/account, and
quit it completely. The evaluator starts only after normal authentication restores.
A server administrator must independently allow the account and the exact model ID
in Admin > Settings > AI Configuration: add the user ID to **Controlled
Evaluation: Allowed User IDs** (`evaluationUserIds`) and, after verifying its
provider identity, the model ID to **Controlled Evaluation: Allowed Model IDs**
(`evaluationModelIds`). Both are comma-separated, empty by default, and both are
required. They are read on every evaluation request, so a change applies without a
redeploy, and clearing them switches evaluation off again. A client flag cannot
grant administrative permission.

From the repository root:

```sh
pnpm --filter @bike4mind/desktop build
node apps/desktop/scripts/controlled-cost-evaluation.cjs --live --accept-paid-requests
```

This launches the built Electron app with `--controlled-cost-evaluation-live`.
The normal signed-in AuthService, ModelCatalog, ChatService, completion transport,
and read-only local tools are used. No provider credentials or alternate provider
route are accepted. The exact available OpenAI-backed `gpt-6.1-sol` catalog record
and its pricing map are pinned on the first run. An absent/disabled model, changed
pricing on resume, missing evaluation contract, or administrative refusal stops
the run before further dispatch. There is no model fallback or automatic spend.

When the run settles, the app exits by itself and the command returns the same exit
code: `0` for a complete run, `1` for anything else. A run that did not complete
prints `EVALUATION: stopped (<status>).` followed by the reason, or by `Inspect the
local evaluation report.` If the server refuses the account or the model, the status
is `server-administrative-authorization-required`, the reason names the admin setting
to change, and the controlled-cost checkpoint records the refused stage as
`admission-refused`. When the server refuses a completion because the run's spend,
token or request cap has no room left, the orchestration suite stops with
`stopped-evaluation-budget-exhausted`: the cell in progress is marked harness-limited,
the refused request is recorded as `refused`, and an attempt with no usage carries a
null cost, so the run's cost totals read as unknown rather than complete.
A `restart-required` stop also exits `1`;
it is not a failure, so run the same command again to continue.

The server creates one evaluation-enabled completion run. Every request, including
compaction and auxiliary requests, carries that run and a unique evaluation
request identity. The same run is recovered after restart. The fixed shared limits
are $150 provider-priced USD, 2,000,000 input-plus-output tokens, and 200 requests;
each request has a 2,048 output ceiling and each turn at most 24 rounds. Server
admission remains authoritative and may reject a request sooner (for example,
its full-context conservative reservation may exceed remaining tokens).

The separate dry-run command remains free and uses scripted responses:

```sh
node apps/desktop/scripts/controlled-cost-evaluation.cjs --dry-run
```

## Orchestration suite (arms A/B/C)

A second suite compares a premium model working alone (arm A), an orchestrating
premium parent with premium workers (arm B), and the same parent with workers on
a cheaper model (arm C). The gates, limitations and the pending decision are in
[orchestration-release-decision.md](./orchestration-release-decision.md). Paid
runs of this suite were made on 2026-12-14. The first (one repeat, about $0.76
provider-priced) did not exercise worker routing. Then the comparison was
repeated three times, each arm as its own run, cold only, over a five-task
subset (about $5.98 provider-priced in total); workers ran on one task, the
quality gates held in every repetition and the cost gate passed in 1 of 3.
Results and limits are recorded on that page.

The free dry run drives all three arms over every suite task with scripted
responses and writes a sanitized `report.json` to `$B4M_ORCHESTRATION_DRY_RUN_OUT`
(default `<os tmpdir>/b4m-orchestration-dry-run/`):

```sh
pnpm --filter @bike4mind/desktop build
node apps/desktop/scripts/controlled-cost-evaluation.cjs --dry-run --suite=orchestration
```

In the scripted report, the `delegation-required` row has accepted counts of
0 for arm A, 1 for arm B, and 0 for arm C. B and C both start a worker.
The OpenAI fixture worker in C is offered `apply_patch` and cannot use the
script's `file_write` reply, so that task is rejected by the acceptance check.

A live run uses the same authorization as above, both model IDs must be allowed,
and it needs a config file:

```sh
node apps/desktop/scripts/controlled-cost-evaluation.cjs --live --accept-paid-requests --config=orchestration.json
```

```json
{
  "version": 1,
  "suite": "orchestration",
  "orchestration": {
    "premiumModelId": "<premium catalog id>",
    "workerModelId": "<worker catalog id>",
    "spendCapUsd": 40
  }
}
```

`spendCapUsd` is required and may not exceed the shared $150 limit. Optional
fields and defaults: `orchestrationArms` (`A`, `B`, `C`), `temperatures` (`cold`,
`warm`), `tasks` (every suite task; a list of task IDs runs only those),
`repeats` (1, up to 5), `maxWorkers` (2), `maxEscalationsPerTask` (1, up to
2). Both models are resolved by exact catalog ID; the run refuses before dispatch
when either is missing, disabled, unpriced or without tool support, or when the
two IDs are the same, or when the run has more cells than the 200-request cap.
Each cell gets an equal share of that cap, computed from the cells in the run,
and arms alternate task by task; a request refused by the share or the spend cap
is recorded as a budget stop.
Writes are refused anywhere outside each task's fixture project.

In arms B and C, every task except the direct-small one is a worker task: its
first message asks the parent not to edit the fixture itself but to start an
implementation agent with `session_spawn`, passing role `implementation` and the
task's contract, then check the files. When `maxWorkers` is above 1, the
parallel-files task's brief also offers one agent per output file, each given the
contract with `ownedChanges` set to its own file. Every session the parent's spawns
reach is counted in `workerCount`. A worker task is rejected when no routed worker
was started (in arm C, when no implementation attempt ran on the worker model),
with one fixed reason code in its `failures`. The check does not tell which session
wrote the files: a parent that starts a worker and then writes or repairs the files
itself is still accepted. A `session_spawn` call that starts no worker gives its
worker slot back. The codes:

- `worker-dispatch:no-worker`: the parent started no worker.
- `worker-dispatch:spawn-refused`: no worker started and a `session_spawn` call failed.
- `worker-dispatch:no-contract`: workers started, but none with a contract or role.
- `worker-dispatch:worker-model-unused` (arm C): no implementation attempt ran on
  the worker model.

A cell the harness stopped (a budget refusal or a thrown error) records that stop
instead of a code. Each report cell sums these as `workerDispatchFailures` (`{ reason, count }`
entries); only the codes reach the report, never model or error text.

Results are checkpointed per cell in `checkpoint-orchestration.json` and written to
`results-orchestration.json` in the evaluation directory. A run over a subset of
arms, temperatures or tasks uses its own names instead, for example
`results-orchestration-A-cold-tasks-<hash>.json`, with a matching checkpoint and
budget ledger (`orchestrationRunFiles` in `runner.ts`). Runs with different subsets
never resume or overwrite each other, and each one mints its own server run, so
each gets the full per-run budget. A cell that was in flight
when a run stopped is recorded as `interrupted-not-replayed` on resume, never
re-sent; the attempts it already paid for stay in its results. Build the report from the results with `buildOrchestrationReport`
(`src/main/chat/orchestrationEvaluation/report.ts`); no command does that step yet.
The report refuses results that ran different task suites (suite revisions) or
different parent or implementation models, and two results for the same arm,
temperature and repeat.

The `regional-sales` task (type `delegation-required`) asks the parent to give
all three region summaries and the roll-up to one implementation worker, then
verify the outputs. Arm A has no workers and does the same work itself. A
run's suite revision covers only the tasks it runs, so a run over the original
seven tasks keeps the revision those tasks had before this one was added.

### Per-arm runs and the per-run budget

The server gives one run 2,000,000 tokens (input including cached input, plus
output) and 200 requests, and admits a request only when the remaining tokens
also cover a reservation of the model's whole context window. The first paid run
(all 42 cells: 7 tasks, 3 arms, cold and warm, repeats 1) stopped after 45
usage-bearing requests: 1,008,104 tokens, about 22,400 per request (about 19,500
on arm A and 24,000 on arms B and C, which carry the orchestration tools). The
next admission was refused with about 990,000 tokens left, which matches a
reservation of a 1M-token context window. So a run can spend about 1,000,000
tokens, about 44 premium requests at that size; the 200-request cap does not bind.
Every cell that finished used 3 or 4 requests.

One arm with repeats 1 over all 8 tasks, cold and warm, is 16 cells and about
16 x 4 x 22,000 = 1.4M tokens before repairs and workers, so it does not fit.
Cold only over all 8 tasks is about 0.75M on arm B or C before repairs, plus
about 0.2M for the workers of `regional-sales`, so it does not fit reliably
either. Cold only over five tasks does: `csv-to-json`, `rename-shared-field`,
`sorted-names`, `word-counts` and `regional-sales`, about 0.8M on arm B or C and
0.55M on arm A. It leaves out `fix-greeting` and `inventory-summary`, which every
arm accepted in the first run, and `port-in-json-config`, which needs human review
and gave no objective signal. Warm cells need their cold sibling in the same run
inside the cache TTL, so they cannot be split into a separate run.

Run each arm as its own live run with the same subset, then combine:

```json
{
  "version": 1,
  "suite": "orchestration",
  "orchestration": {
    "premiumModelId": "<premium catalog id>",
    "workerModelId": "<worker catalog id>",
    "orchestrationArms": ["A"],
    "temperatures": ["cold"],
    "tasks": ["csv-to-json", "rename-shared-field", "sorted-names", "word-counts", "regional-sales"],
    "spendCapUsd": 40
  }
}
```

Repeat with `["B"]` and `["C"]`, keeping every other field the same. Pass the
three results files to `combineOrchestrationRuns` (`report.ts`) and its `results`
to `buildOrchestrationReport`; the paired deltas and gates are computed exactly as
for one run over all three arms. It refuses files whose suite revision, premium
model or worker model differ, or that cover the same arm cell twice. A run that
still runs out stops with `stopped-evaluation-budget-exhausted`; its cut-short
cell is marked harness-limited and left out of every arm's gate inputs. Partial
results still show totals and paired deltas, but they are not release evidence. A
release gate has no verdict if either arm stopped or has attempts without a scored
outcome, or when the scored task, temperature, or repeat keys differ between the
two arms; otherwise a passing gate could compare one arm's cost over work the
other arm never did. Keep such results for diagnosis and rerun the arm that
stopped.

A completed checkpoint from an earlier suite revision refuses a new run with
"Evaluation checkpoint configuration changed." To rerun, move
`checkpoint-orchestration.json` and `results-orchestration.json` out of the
evaluation directory (keep them; never delete a paid run's results) and leave
`budget-orchestration.sqlite` in place. Then start the live command again. A start
without a checkpoint opens a new server run on the same ledger: the earlier run's
rows stay in `budget-orchestration.sqlite`, but they count toward neither the new
run's spend cap and request limit nor its results. Before opening the new run it
asks the server to settle any charge the earlier run left open, and it is refused
only while the server still has one unsettled; start it again later.

## Independent controls

Supply a local JSON config using `--config=/absolute/path/config.json` after the
two live opt-in arguments. Unknown keys, credentials, and model overrides are refused.

```json
{
  "version": 1,
  "arms": ["reference", "deferred-zero", "ttl-only", "compaction-only"],
  "warm": true,
  "longLoop": true,
  "loopDepth": 8,
  "workers": false,
  "toolChange": true,
  "restart": false,
  "pauseMs": 0
}
```

- `reference` uses ordinary loading, 5m policy, no explicit compaction.
- `deferred-zero` uses the existing deferred loader with start-set threshold 0
  only when the exact model supports it. The OpenAI sweep skips it as an effective
  duplicate; it does not pretend this evaluates Anthropic deferred loading.
- `deferred-default` is the same, but with the setting's default start-set
  threshold, so the built-in tools stay loaded in the cached head. This is the
  shape the `EnableDeferredToolLoading` rollout would send.
- `ttl-only` changes only TTL policy to 1h when the model advertises support;
  otherwise it is skipped, without creating another session or request.
- `compaction-only` explicitly invokes ChatService compaction and then checks
  that the task answer survives it. Its summarization attempts count in arm cost.
- `warm` repeats the evidence-based sum in the same stored session.
- `workers` launches one read-only child per arm through the normal ChatService
  spawn/watch lifecycle and waits for its automatic parent wake. Child reads,
  parent wake, and auxiliary requests share the same evaluation run. Requests are
  serialized before admission; a pending/unknown receipt still stops all dispatch.
- `longLoop` asks the model to follow a linked-file chain sequentially. Acceptance
  requires the exact sum and at least `loopDepth` successful file reads, not merely
  an HTTP success. Depth is independently bounded from 4 to 16.
- `toolChange` withdraws glob/search between turns and then replays the history
  through ChatService with file_read still callable. It does not change permissions.
- `pauseMs` waits actual wall-clock time (up to 3,660,000 ms) before resuming.
  Choose 310000 for just beyond 5m, or 3660000 for beyond 1h; run separately from
  compaction if measuring TTL alone. Flags do not establish cache hits.
- `restart` checkpoints at a process boundary and writes `restart-required`.
  Quit the whole Electron process and launch with the identical command/config.
  A new main-process identity is required before the post-restart turn can run.
  This is a real process boundary, not service recreation counted as a restart.

Each arm gets the same generated project/user instructions, ledger-sum task, and
linked-file task, isolated in its own project/session. The fixtures use synthetic
data and explicit exact-answer/tool-use checks. No code writes or shell commands
are authorized. Reading global user instructions is replaced by fixture-specific
required instructions; existing tool path protections and session approvals remain.

## Persistence, receipts, and recovery

State lives in `controlled-evaluation/` under Electron userData. Never remove or
copy either suite's database. For the controlled-cost suite, do not move its
checkpoint to reset spending either. For the orchestration suite, moving the
checkpoint aside starts a new server run with its own spend cap (see
"Orchestration suite" above). Normal completion-run ownership
checks bind the remote run to the signed-in account and billing owner.

- `budget-v2.sqlite`: durable local holds, server identity, authoritative receipt
  revisions, sanitized request measurements, platform settlement separately.
- `checkpoint.json`: private resumable fixture/session identifiers and stage state.
- `report.json`: the exportable sanitized report, atomically replaced after a run.
- `active.lock`: process exclusion. A dead process's lock is recovered; an active
  process's lock is never silently stolen.

Complete server receipts with provider usage/rates replace holds with actual
provider-priced usage; rejected-before-dispatch receipts settle at zero. Pending,
unknown, missing, conflicting, or incomplete receipts retain holds and prevent the
next request. SSE credits/USD never release a provider hold. Failed/disconnected
attempts remain in reports. Restart first fetches remote receipts and does not
automatically replay an interrupted paid turn. The interrupted stage is recorded
as a failed result; the server's durable request ID prevents duplicate dispatch.

An ambiguous run-creation response is held as `mint-pending`. On the next explicit
launch the identical POST uses the persisted rootSessionId: server idempotency
returns the same run and counters, never silently mints another budget. An explicit
`--recover-run=<known-run-UUID>` may also import an ownership-checked existing run;
it cannot replace a different acknowledged run or exceed the configured limits.

Only `report.json` is intended for export. It omits raw prompts, answers, paths,
session/request IDs, tool arguments, exceptions, credentials, and task contents.
It includes failed attempts, acceptance/rejection by arm and stage, exact catalog
pricing, receipt rate/provenance fields, provider-priced cost distinct from platform
USD/credits, and cost per accepted result (null when spend remains unresolved).
Per-request role-based source categories and lengths expose size changes without
exporting text or content-derived hashes. These byte measurements are not tokenizer
counts or causal cache attribution; stable-prefix and rewrite causes remain unknown.

## Explicit final Opus phase

To prepare a final comparison, set `finalModelId` in the config to the exact
available, priced direct-Anthropic Opus catalog ID before the first sweep. The
initial budget then includes both exact model IDs, but the sweep's local dispatch
gate permits only `gpt-6.1-sol`, including auxiliary requests. Merely listing Opus
does not authorize its dispatch. After the sweep completes with at least one
accepted fresh evidence-based result, a separate launch is
required with the same config and this additional explicit opt-in:

```sh
node apps/desktop/scripts/controlled-cost-evaluation.cjs --live --accept-paid-requests --final --config=/absolute/path/config.json
```

The final phase uses the same server run, ledger, USD/token/request limits, and
matched fixtures. It creates `checkpoint-final.json` and `report-final.json` and
enables effective deferred-loading and 1h arms only when that exact model supports
them. Both models must be administratively allowed. No automatic phase transition,
fallback, model alias substitution, or second spending budget is created.

## Real remaining constraints

Provider response identities must exactly match the catalog-dispatched ID;
provider aliases without a matching identity retain unknown holds. Tool-output
shrink or orchestration default changes are not inferred from this harness.

Provider-priced costs are catalog-rate calculations from authoritative provider
usage, not provider invoices. OpenAI receipts explicitly report zero cache-write
5m/1h counts; categories remain unknown when not supplied. Receipts include input
and output admission bounds separately and platform charges where available.
Prefix hashes alone cannot distinguish expired cache,
new useful context, or a provider-specific rewrite cause. No optimization, live
acceptance result, or savings claim follows from mock tests. Actual controlled
live reports are still required before claiming the issue's measured-improvement
acceptance criteria or changing rollout defaults.

## Free verification

```sh
VITEST_MAX_WORKERS=25% pnpm --filter @bike4mind/desktop exec vitest run src/main/chat/liveEvaluation.test.ts src/main/chat/evaluationBudget.test.ts src/main/chat/completions.test.ts src/main/chat/ChatService.usage.test.ts
VITEST_MAX_WORKERS=25% pnpm --filter @bike4mind/desktop exec vitest run src/main/chat/orchestrationEvaluation src/main/chat/ChatService.orchestrationEvaluation.test.ts
node --test apps/desktop/scripts/test_controlled_cost_evaluation.cjs
pnpm --filter @bike4mind/desktop typecheck
```

The integration test drives actual ChatService local tool execution with mocked
completion streams and authoritative receipt lookup. It makes no provider calls.
