# Orchestration release decision (scaffold)

Status: **pending**. No paid A/B/C run has been made and no release decision is
written. This page fixes the gates, the evidence each one needs, and the known
limits before any number exists, so the decision cannot be fitted to the data.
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

- [ ] Paid runs authorized for an allowlisted account, with the spend cap recorded.
- [ ] Arms A, B and C, cold and warm, with the repeat count recorded.
- [ ] Each run's `results-orchestration.json`, its exact config and command, and
      the report built from it, attached to the decision.
- [ ] Human sign-off on every `objective+human-pending` outcome.
- [ ] Unattributed or incomplete-usage attempts listed and explained; a cost total
      that is null because of missing usage is not a pass.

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

## Presets stay opt-in

Nothing in this evaluation changes a default. Orchestration stays off unless a
session turns it on, the stored role policy is unchanged, and arm C's worker
routing exists only inside the evaluator. Any cheaper-worker preset that follows
from a passing decision ships opt-in, with its gates and limitations linked here.

## Decision

Pending the paid runs above. To be written with the report attached.
