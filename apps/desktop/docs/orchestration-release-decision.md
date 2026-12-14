# Orchestration release decision

Status: **pending owner sign-off**. Paid A/B/C runs were made on 2026-12-14:
one combined run, which was inconclusive and is kept as recorded, then three
repetitions of a per-arm comparison; their results are below. The gates, the evidence each one needs and the known limits were fixed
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

Repeated per-arm runs (three repetitions, cold only):

- [x] Paid runs authorized for an allowlisted account, spend cap recorded ($40
      per arm run).
- [ ] Arms A, B and C, cold and warm. Only cold was run, three repetitions of
      one repeat each.
- [x] The nine per-arm results files, their configs and command, and the three
      reports combined from them, kept with the decision (summarized below).
- [x] Human sign-off on every `objective+human-pending` outcome. None arose: all
      five tasks have objective checks.
- [x] Unattributed or incomplete-usage attempts listed and explained. There are
      none: all 288 attempts reported usage and credits.
- [x] Paid comparisons repeated to show variability: three repetitions, with the
      spread reported per arm and per gate.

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

## Results of the repeated per-arm runs (three repetitions, 2026-12-14)

### Method

These runs depend on evaluator changes made after the first run (PR #10342):
the run stops at the first server budget refusal with a named status and records
the refused request as `refused`; an attempt without usage gets a null cost, not
0; a run can cover one arm and a subset of tasks, with its own checkpoint,
results file and server run, so each arm gets the full per-run budget;
`combineOrchestrationRuns` in `report.ts` merges the per-arm results files into
one report; and a new `regional-sales` task (type `delegation-required`) asks the
parent to hand three independent regions to workers.

The comparison was run three times (repetitions 1 to 3). Each repetition is
three live runs against production, one per arm, in the order A, B, C, with
parent `claude-opus-5-5`, worker `claude-sonnet-5-5`, cold only, one repeat per
run, `maxWorkers` 2, `maxEscalationsPerTask` 1 and a $40 spend cap per arm run,
over a five-task subset: `csv-to-json` (parallel-separate-files),
`rename-shared-field` (shared-interface), `sorted-names` (verification-repair),
`word-counts` (budget-pause-resume) and `regional-sales` (delegation-required).
All nine runs share suite revision `2b98483e`. Pricing came from the model
catalog at run time; the cache TTL was 5 minutes. Repetition 1 is the run first
recorded on this page as the "second run"; its numbers are unchanged. The config
for arm A (B and C differ only in `orchestrationArms`), the same in every
repetition:

```sh
node apps/desktop/scripts/controlled-cost-evaluation.cjs --live --accept-paid-requests --config=orch-A.json
```

```json
{"version":1,"suite":"orchestration","orchestration":{"premiumModelId":"claude-opus-5-5","workerModelId":"claude-sonnet-5-5","orchestrationArms":["A"],"temperatures":["cold"],"tasks":["csv-to-json","rename-shared-field","sorted-names","word-counts","regional-sales"],"spendCapUsd":40}}
```

Each repetition's report was built with `combineOrchestrationRuns` and
`buildOrchestrationReport` over its three per-arm results files; each run
carries its own repeat number 1, so repetitions are combined per repetition and
the spread is taken across the three reports.

### Data checks

- All nine runs ended with status `complete`. No run stopped on the evaluation
  budget, and every outcome has `budgetStops` 0 and `harnessLimited` false, so no
  cell is excluded from any gate.
- All 288 attempts are `completed` with usage, a non-zero provider cost and
  credits. None is refused, failed, unattributed or missing usage.
- Workers ran in every repetition. On `regional-sales`, arms B and C started 2
  workers each in all three repetitions (B's implementation attempts on
  `claude-opus-5-5`: 14, 14, 12; C's on `claude-sonnet-5-5`: 12, 12, 11). No
  worker started on the other four tasks in any arm or repetition. No escalation
  was requested or granted. C retried `regional-sales` once in repetitions 2 and
  3 and still accepted it; there were no other retries.

### Results

Totals over the nine runs: 288 attempts, $5.9815 provider-priced, 11,966
credits (repetition 1: 92 attempts, $1.9546; repetitions 2 and 3: 196 attempts,
$4.0268).

Per repetition:

| Repetition | Arm | Accepted | Attempts | Provider USD | Credits | USD per accepted |
|------------|-----|----------|----------|--------------|---------|------------------|
| 1 | A | 5 of 5 | 21 | 0.4550 | 910 | 0.0910 |
| 1 | B | 5 of 5 | 39 | 0.8878 | 1,775 | 0.1776 |
| 1 | C | 5 of 5 | 32 | 0.6119 | 1,225 | 0.1224 |
| 2 | A | 5 of 5 | 21 | 0.4467 | 891 | 0.0893 |
| 2 | B | 5 of 5 | 39 | 0.9060 | 1,812 | 0.1812 |
| 2 | C | 5 of 5 | 38 | 0.7090 | 1,418 | 0.1418 |
| 3 | A | 5 of 5 | 22 | 0.4599 | 918 | 0.0920 |
| 3 | B | 5 of 5 | 38 | 0.8187 | 1,641 | 0.1637 |
| 3 | C | 5 of 5 | 38 | 0.6866 | 1,376 | 0.1373 |

Spread across the three repetitions:

| Arm | Accepted | USD per accepted: mean (min to max) | Attempts (min to max) |
|-----|----------|-------------------------------------|-----------------------|
| A | 5 of 5 in each | 0.0908 (0.0893 to 0.0920) | 21 to 22 |
| B | 5 of 5 in each | 0.1742 (0.1637 to 0.1812) | 38 to 39 |
| C | 5 of 5 in each | 0.1338 (0.1224 to 0.1418) | 32 to 38 |

Cost per task (USD), repetitions 1 / 2 / 3:

| Task | A | B | C |
|------|---|---|---|
| csv-to-json | 0.1254 / 0.1246 / 0.1364 | 0.1561 / 0.1582 / 0.0686 | 0.0676 / 0.0678 / 0.0675 |
| rename-shared-field | 0.0736 / 0.0734 / 0.0740 | 0.0848 / 0.0789 / 0.0788 | 0.0758 / 0.0838 / 0.0845 |
| sorted-names | 0.0534 / 0.0528 / 0.0533 | 0.0616 / 0.0621 / 0.0711 | 0.0641 / 0.0616 / 0.0756 |
| word-counts | 0.0649 / 0.0621 / 0.0628 | 0.0807 / 0.0790 / 0.0743 | 0.0805 / 0.0810 / 0.0792 |
| regional-sales | 0.1378 / 0.1337 / 0.1334 | 0.5046 / 0.5278 / 0.5258 | 0.3239 / 0.4148 / 0.3798 |

Gates, per repetition:

| Gate | Rep. 1 | Rep. 2 | Rep. 3 | Passed |
|------|--------|--------|--------|--------|
| Acceptance holds (C vs B accepted) | 5 vs 5, pass | 5 vs 5, pass | 5 vs 5, pass | 3 of 3 |
| No new critical failures vs B | none, pass | none, pass | none, pass | 3 of 3 |
| Cost per accepted at least 30% lower vs B | 31.1%, pass | 21.7%, fail | 16.1%, fail | 1 of 3 |
| Cost per accepted vs A (not a gate) | 34.5% higher | 58.7% higher | 49.3% higher | - |

The mean C vs B reduction over the three repetitions is 23.0% (16.1% to 31.1%).

Leaving out the four tasks where no arm started a worker, so B and C ran the
same way (premium parent alone), leaves `regional-sales`, the only task where
routing differed. There C cost 35.8%, 21.4% and 27.8% less than B (1 of 3 at or
above 30%, mean 28.3%), and 2.35, 3.10 and 2.85 times A.

The totals, cost per accepted result and gate values above were recomputed
independently from the raw attempts of all nine runs and match the three
reports exactly.

### Reading the result

- **The quality gates hold consistently.** Every arm accepted every task in
  every repetition, with no new failures in C.
- **The cost gate does not.** It passed only in repetition 1, the run first
  recorded here, and only by 1.1 points. Repetitions 2 and 3 came in at 21.7% and
  16.1%. The spread across repetitions (15 points) is larger than any margin
  over the gate.
- **Part of the measured saving is cache order, not routing.** The arms of a
  repetition ran one after another within the 5-minute cache TTL, and B and C
  share the same system and tool prefix (about 16,800 tokens). C always ran
  right after B, so C's first task (`csv-to-json`) read that prefix from cache
  in every repetition (about $0.068). B's first task wrote it fresh in
  repetitions 1 and 2 (about $0.157) and read it from cache in repetition 3,
  which started within the TTL of repetition 2's arm C ($0.0686). Without
  `csv-to-json` the C vs B reduction is 25.6%, 14.3% and 17.5%.
- **On the delegated task the saving is real but below target on average.**
  Workers on `claude-sonnet-5-5` cost less than on `claude-opus-5-5` in every
  repetition, but the parent's own coordination cost on that task varied
  ($0.20 to $0.29 in C), and the task saving averaged 28.3%.
- **Orchestration costs more than the premium model alone.** C's cost per
  accepted result is 34.5% to 58.7% higher than A's. Cheaper workers reduce the
  cost of orchestrating, but on this suite orchestrating still costs more than
  not orchestrating.
- **Escalation was not exercised.** No worker asked for the premium model, so
  these runs say nothing about the cost or quality of escalation.

### Limitations of these runs

- Three repetitions of one repeat each, cold only, five tasks per arm: no warm
  cell, and three points are enough to show the spread but not to estimate it
  precisely.
- Workers ran on one task out of five; the parallel-separate-files and
  shared-interface tasks did not lead the parent to delegate.
- The "cold" cell is not equally cold across arms: arms ran in a fixed order
  within the cache TTL, which favors C on the first task (see above).
- Each arm ran as its own server run at a different time, so provider
  conditions are not identical across arms.
- One date, one environment (production) and one model pair; prices and model
  behavior can change. The suite revision differs from the first run's, so the
  first run cannot be pooled with these.

## Presets stay opt-in

Nothing in this evaluation changes a default. Orchestration stays off unless a
session turns it on, the stored role policy is unchanged, and arm C's worker
routing exists only inside the evaluator. Any cheaper-worker preset that follows
from a passing decision ships opt-in, with its gates and limitations linked here.

## Decision

Pending owner sign-off.

First run: the gates passed on paper but the run did not test what they are
meant to test, so its result was treated as inconclusive. Its causes are
described above and were addressed before the repeated runs.

Recommendation after three repetitions: the quality gates are met in every
repetition (5 of 5 accepted in every arm, no new failures), but the cost gate is
not met consistently (1 of 3 repetitions at or above 30% lower than B; mean
23.0%, range 16.1% to 31.1%), and part of the measured saving comes from cache
order rather than worker routing. Under the rule that all three gates must pass,
the gates are not met, so:

- Keep orchestration off by default. No default changes.
- Do not ship a cheaper-worker preset (arm C's role policy) as a recommended
  configuration. If it is offered at all, it stays opt-in and marked
  experimental, with no savings claim against premium workers.
- Make no savings claim against single-model work: orchestration with cheaper
  workers cost 34.5% to 58.7% more per accepted result than the premium model
  alone.
- Refine before re-evaluating: reduce the parent's coordination cost on
  delegated work, add tasks where delegation and escalation actually happen,
  run the warm cell, and randomize or space the arm order beyond the cache TTL
  so the first task starts from the same cache state in every arm.
