# Orchestration release decision

Status: **pending owner sign-off**. One paid A/B/C run has been made; its
results are below. The gates, the evidence each one needs and the known limits
were fixed before that run, so the decision cannot be fitted to the data.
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

- [x] Paid runs authorized for an allowlisted account, with the spend cap recorded
      ($40).
- [x] Arms A, B and C, cold and warm, with the repeat count recorded (1).
- [x] The run's `results-orchestration.json`, its exact config and command, and
      the report built from it, kept with the decision (summarized below).
- [x] Human sign-off on every `objective+human-pending` outcome. None arose: the
      one human-review task was rejected by its objective check in every cell.
- [ ] Unattributed or incomplete-usage attempts listed and explained. Listed
      below, not yet explained: 65 of 110 attempts reported no usage.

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

## Results of the 2026-12-14 run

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

## Presets stay opt-in

Nothing in this evaluation changes a default. Orchestration stays off unless a
session turns it on, the stored role policy is unchanged, and arm C's worker
routing exists only inside the evaluator. Any cheaper-worker preset that follows
from a passing decision ships opt-in, with its gates and limitations linked here.

## Decision

Pending owner sign-off.

Recommendation: the gates pass on paper but the run did not test what they are
meant to test, so treat the result as inconclusive. Keep orchestration and any
cheaper-worker preset opt-in and experimental, and change no default. Before
another paid run, find out why B and C dispatched no workers and why most
requests returned no usage, and record a missing provider cost as null rather
than 0. Then repeat the run with at least three repeats per cell and revisit
this decision with that report.
