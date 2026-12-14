# Orchestration release decision

Status: **pending owner sign-off**. Two paid A/B/C runs have been made, both on
2026-12-14; their results are below. The first was inconclusive and is kept as
recorded. The gates, the evidence each one needs and the known limits were fixed
before the first run, so the decision cannot be fitted to the data.
Running the suite is described in
[live-evaluation.md](./live-evaluation.md#orchestration-suite-arms-abc).

## What is being decided

Whether Desktop should offer a role policy that sends implementation workers to a
cheaper model under a premium orchestrating parent, and on what terms. The three
arms the evaluator compares:

| Arm | Parent | Workers | Escalation |
|-----|--------|---------|------------|
| A | premium | none (no orchestration) | none |
| B | premium | premium | none (no role may escalate) |
| C | premium | worker model | implementation role may ask for the premium model; the harness grants at most `maxEscalationsPerTask` per task inside the spend cap |

## Gates

All three must pass against arm B on the same suite revision, temperature and
repeat count. The report (`buildOrchestrationReport` in
`src/main/chat/orchestrationEvaluation/report.ts`) computes each as true, false or
null; null means the inputs were undefined (for example no accepted result in an
arm) and counts as not passed.

1. **Acceptance holds:** C's accepted count is at least B's (`acceptedAtLeastB`).
2. **No new critical failures:** no task B accepted is rejected by C in the same
   cell (`noNewFailuresVsB`, listed in `newFailuresVsB`).
3. **Cost per accepted result drops by at least 30% vs B**
   (`costPerAcceptedReductionVsBPasses`). The cost numerator includes failed
   attempts, retries, repairs, escalations, cache writes and reads. The reduction
   vs A is reported but is not a gate.

A cell where the harness refused a request in any arm (`harnessLimited` on its
outcome) is left out of all three gates, since its result says which arm ran out
of requests first, not how good the work was. Those cells are listed in
`excludedForHarnessLimit`; the per-arm totals still charge their cost.

Acceptance is the harness's own objective check of the files the run produced.
A model reporting success is never counted as acceptance. Tasks marked for human
review stay `objective+human-pending` until a person signs them off.

## Evidence required before deciding

First run (see its results section for why it is not evidence):

- [x] Paid runs authorized for an allowlisted account, with the spend cap recorded
      ($40).
- [x] Arms A, B and C, cold and warm, with the repeat count recorded (1).
- [x] The run's `results-orchestration.json`, its exact config and command, and
      the report built from it, kept with the decision (summarized below).
- [x] Human sign-off on every `objective+human-pending` outcome. None arose: the
      one human-review task was rejected by its objective check in every cell.
- [ ] Unattributed or incomplete-usage attempts listed and explained. Listed
      below, not yet explained: 65 of 110 attempts reported no usage.

Second run (per-arm, cold only):

- [x] Paid runs authorized for an allowlisted account, spend cap recorded ($40
      per arm run).
- [ ] Arms A, B and C, cold and warm. Only cold was run, one repeat.
- [x] The three per-arm results files, their configs and command, and the report
      combined from them, kept with the decision (summarized below).
- [x] Human sign-off on every `objective+human-pending` outcome. None arose: all
      five tasks have objective checks.
- [x] Unattributed or incomplete-usage attempts listed and explained. There are
      none: all 92 attempts reported usage and credits.

## Known limitations

- Small samples do not establish equivalence. A passing gate is evidence, not
  proof, and the per-cell spread in the report should be read with it.
- Provider-priced USD is a catalog-rate calculation from reported usage, not an
  invoice.
- The suite is seven small fixture tasks. It does not represent large
  repositories, long sessions or tasks without an objective check.
- Worker escalation is granted by the harness, not by the product's automatic
  upgrade path, which stays off in every arm.
- A worker-level budget pause has no producer in Desktop today; the evaluator
  covers a stopped and resumed run at cell granularity instead.
- The live run writes raw results only; building the report from them is a
  separate step.

## Results of the first 2026-12-14 run (inconclusive)

Run against production on 2026-12-14 with parent `claude-opus-5-5`, worker
`claude-sonnet-5-5`, arms A/B/C, cold and warm, one repeat, `maxWorkers` 2,
`maxEscalationsPerTask` 1, spend cap $40, suite revision `d8158e7e`. Pricing
came from the model catalog at run time; the cache TTL was 5 minutes.

```sh
node apps/desktop/scripts/controlled-cost-evaluation.cjs --live --accept-paid-requests --config=orchestration.json
```

```json
{"version":1,"suite":"orchestration","orchestration":{"premiumModelId":"claude-opus-5-5","workerModelId":"claude-sonnet-5-5","spendCapUsd":40}}
```

Totals: 110 attempts recorded, $0.762 provider-priced. Billed credits are
unknown for the run as a whole: 45 attempts reported 1,528 credits and 65
reported none.

| Arm | Accepted | Provider USD | USD per accepted |
|-----|----------|--------------|------------------|
| A | 5 of 14 | 0.2851 | 0.0570 |
| B | 4 of 14 | 0.2838 | 0.0710 |
| C | 4 of 14 | 0.1931 | 0.0483 |

Acceptance by task type, cold and warm together, was the same in every arm
except one cell: `direct-small` and `bounded-implementation` 2 of 2;
`parallel-separate-files` 1 of 2 in A and 0 of 2 in B and C; `shared-interface`,
`false-assumption`, `verification-repair` and `budget-pause-resume` 0 of 2.

Paired task deltas (14 pairs per comparison, median cost delta 0 in each):

| Pair | Cost delta range (USD) | Accepted delta |
|------|------------------------|----------------|
| B vs A | -0.0582 to +0.0334 | -1 |
| C vs A | -0.0582 to +0.0160 | -1 |
| C vs B | -0.0902 to +0.0002 | 0 |

Gates (arm C warm hit the harness request limit on `fix-greeting`, so that cell
is excluded from every arm's gate inputs, leaving 12 cells per arm):

| Gate | Result |
|------|--------|
| Acceptance holds (C 3 vs B 3) | pass |
| No new critical failures vs B | pass |
| Cost per accepted at least 30% lower vs B ($0.0517 vs $0.0818) | pass (36.7%) |
| Cost per accepted vs A (not a gate) | 17.6% lower |

The totals above were recomputed independently from the raw attempts and match the
report.

### Why the passing gates are not evidence

- **No worker ran in any arm.** Every outcome has `workerCount` 0 and
  `escalations` 0, and every attempt is the parent on `claude-opus-5-5`. Arms B
  and C behaved like arm A, so the cheaper-worker routing the decision is about
  was never exercised.
- **Most requests reported nothing.** 65 of 110 attempts are recorded as
  complete with every usage field null, a provider cost of 0 and no credits. In
  each cell only the first two tasks (three in arm A cold) got a response with
  usage, and those are exactly the accepted outcomes; every other task failed
  because its output files were never written. Acceptance here measures whether
  the model answered at all, not the quality of the work.
- **The cost gap is cache placement.** Almost all of C's saving against B is in
  the cold cell, where C wrote 14,616 cache tokens and B wrote 31,500. Cells ran
  back to back inside the 5-minute cache TTL, which is consistent with C reusing
  a prefix an earlier cell had written rather than with any routing difference.
- **Zero is reported where usage is missing.** Those 65 attempts carry a
  provider cost of 0 rather than null, so the USD totals look complete even
  though their usage is unknown. The credit totals are null, as they should be.

### Limitations of this run

- One repeat per cell, 14 task cells per arm, so there is no measure of
  run-to-run spread beyond the paired deltas above.
- One date (2026-12-14), one environment (production) and one model pair; prices
  and model behavior can change.
- The suite is seven small fixture tasks, as noted above.

### Cause, found after the run

The server's per-run evaluation budget began refusing completions partway
through the run, and Desktop treated each refusal as an ordinary turn error. The
runner moved on, every later request was refused the same way, and those
requests were saved as completed attempts with no usage and a cost of 0. The
delegation-shaped tasks came after the cap was reached, so they never reached a
provider and no worker could start.

## Results of the second 2026-12-14 run (per-arm)

### Method

The second run depends on evaluator changes made after the first (PR #10342):
the run stops at the first server budget refusal with a named status and records
the refused request as `refused`; an attempt without usage gets a null cost, not
0; a run can cover one arm and a subset of tasks, with its own checkpoint,
results file and server run, so each arm gets the full per-run budget;
`combineOrchestrationRuns` in `report.ts` merges the per-arm results files into
one report; and a new `regional-sales` task (type `delegation-required`) asks the
parent to hand three independent regions to workers.

Each arm ran as its own live run against production with parent
`claude-opus-5-5`, worker `claude-sonnet-5-5`, cold only, one repeat,
`maxWorkers` 2, `maxEscalationsPerTask` 1 and a $40 spend cap per arm run, over a
five-task subset: `csv-to-json` (parallel-separate-files), `rename-shared-field`
(shared-interface), `sorted-names` (verification-repair), `word-counts`
(budget-pause-resume) and `regional-sales` (delegation-required). All three runs
share suite revision `2b98483e`. Pricing came from the model catalog at run time;
the cache TTL was 5 minutes. The config for arm A (B and C differ only in
`orchestrationArms`):

```sh
node apps/desktop/scripts/controlled-cost-evaluation.cjs --live --accept-paid-requests --config=orch-A.json
```

```json
{"version":1,"suite":"orchestration","orchestration":{"premiumModelId":"claude-opus-5-5","workerModelId":"claude-sonnet-5-5","orchestrationArms":["A"],"temperatures":["cold"],"tasks":["csv-to-json","rename-shared-field","sorted-names","word-counts","regional-sales"],"spendCapUsd":40}}
```

### Data checks

- Every run ended with status `complete`; no run stopped on the evaluation
  budget, and every outcome has `budgetStops` 0 and `harnessLimited` false, so no
  cell is excluded from the gates.
- All 92 attempts are `completed` with usage, a non-zero provider cost and
  credits. None is refused, failed or missing usage.
- Workers ran. On `regional-sales`, arms B and C each started 2 workers: B's 14
  implementation attempts ran on `claude-opus-5-5`, C's 12 on
  `claude-sonnet-5-5`. No worker started on the other four tasks in any arm; the
  parent did that work itself. No escalation was requested or granted in any arm.

### Results

Totals: 92 attempts, $1.9546 provider-priced, 3,910 credits.

| Arm | Accepted | Attempts | Provider USD | Credits | USD per accepted | Workers | Escalations |
|-----|----------|----------|--------------|---------|------------------|---------|-------------|
| A | 5 of 5 | 21 | 0.4550 | 910 | 0.0910 | 0 | 0 |
| B | 5 of 5 | 39 | 0.8878 | 1,775 | 0.1776 | 2 | 0 |
| C | 5 of 5 | 32 | 0.6119 | 1,225 | 0.1224 | 2 | 0 |

Every task was accepted by its objective check in every arm, with no retries.
Median latency per task was 20.2 s (A), 26.7 s (B) and 32.2 s (C); the slowest
task in each arm was `regional-sales` at 55.9 s, 164.3 s and 135.3 s.

Cost per task (USD):

| Task | A | B | C |
|------|---|---|---|
| csv-to-json | 0.1254 | 0.1561 | 0.0676 |
| rename-shared-field | 0.0736 | 0.0848 | 0.0758 |
| sorted-names | 0.0534 | 0.0616 | 0.0641 |
| word-counts | 0.0649 | 0.0807 | 0.0805 |
| regional-sales | 0.1378 | 0.5046 | 0.3239 |

Paired task deltas (5 pairs per comparison, accepted delta 0 in each):

| Pair | Cost delta range (USD) | Median |
|------|------------------------|--------|
| B vs A | +0.0083 to +0.3668 | +0.0158 |
| C vs A | -0.0577 to +0.1861 | +0.0107 |
| C vs B | -0.1807 to +0.0025 | -0.0090 |

Gates:

| Gate | Result |
|------|--------|
| Acceptance holds (C 5 vs B 5) | pass |
| No new critical failures vs B | pass |
| Cost per accepted at least 30% lower vs B ($0.1224 vs $0.1776) | pass (31.1%) |
| Cost per accepted vs A (not a gate) | 34.5% higher |

The report was built with `combineOrchestrationRuns` and
`buildOrchestrationReport`, which accepted the three runs (same suite revision
and models, one result per arm cell). The totals, cost per accepted result, gate
reductions and paired delta ranges were recomputed independently from the raw
attempts and match the report.

### Reading the result

- **The routing difference shows on the one delegated task.** On
  `regional-sales`, the only task where workers ran, C cost 35.8% less than B
  ($0.3239 vs $0.5046) with the same outcome.
- **The gate passes by a thin margin that noise can move.** On the other four
  tasks B and C ran the same way (premium parent, no workers), so their cost
  differences are run-to-run variation. One of them is large: C's `csv-to-json`
  cost $0.0676 against B's $0.1561. Without that task the C vs B reduction is
  25.6%, below the gate. With one repeat there is no measure of that spread.
- **Orchestration costs more than the premium model alone.** C's cost per
  accepted result is 34.5% higher than A's, and on `regional-sales` C cost 2.35
  times A ($0.3239 vs $0.1378) for the same accepted result. On this suite,
  cheaper workers reduce the cost of orchestrating, but orchestrating still costs
  more than not orchestrating.
- **Escalation was not exercised.** No worker asked for the premium model, so the
  run says nothing about the cost or quality of escalation.

### Limitations of this run

- One repeat, cold only, five tasks per arm: no warm cell and no measure of
  run-to-run spread.
- Workers ran on one task out of five; the parallel-separate-files and
  shared-interface tasks did not lead the parent to delegate.
- Each arm ran as its own server run at a different time, so cache state and
  provider conditions are not identical across arms.
- One date, one environment (production) and one model pair; prices and model
  behavior can change. The suite revision differs from the first run's, so the
  two runs cannot be pooled.

## Presets stay opt-in

Nothing in this evaluation changes a default. Orchestration stays off unless a
session turns it on, the stored role policy is unchanged, and arm C's worker
routing exists only inside the evaluator. Any cheaper-worker preset that follows
from a passing decision ships opt-in, with its gates and limitations linked here.

## Decision

Pending owner sign-off.

First run: the gates passed on paper but the run did not test what they are
meant to test, so its result was treated as inconclusive. Its causes are
described above and were addressed before the second run.

Recommendation after the second run: the quality gates are met (5 of 5 accepted
in every arm, no new failures) and the cost gate is met narrowly (31.1% lower
than B against a 30% target), with workers exercised on one task. That supports
offering cheaper implementation workers as the preferred configuration when a
user turns orchestration on, but not changing any default:

- Keep orchestration off by default, and keep the cheaper-worker preset (arm C's
  role policy) opt-in and marked experimental.
- Make no savings claim against single-model work: on this suite, orchestration
  with cheaper workers cost 34.5% more per accepted result than the premium model
  alone.
- Before treating the cost gate as settled, repeat the comparison with at least
  three repeats per cell, include the warm cell, and add tasks where delegation
  and escalation actually happen, since the margin over the gate is smaller than
  the observed run-to-run variation.
