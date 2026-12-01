# Feature adoption: observed use, attempts and outcomes

The Adoption view on Feature activity / Event metrics reads the usage ledger for
successful use of `chat`, `image_generation`, and `image_edit`, and the
`feature_operations` telemetry for attempts and outcomes. Feature IDs, labels and
aliases come from the versioned registry in `b4m-core/common/src/featureOperations.ts`;
labels are presentation-only and the IDs remain the grouping keys. This is not the
complete adoption and discovery scope.

## Read contract

`GET /api/admin/analytics/feature-adoption` requires a JWT session with
`support:read`. Parameters: `accounts=external|internal|all` (default external),
`client=all|web|cli|desktop|api|agent|unknown`, `days=7|28|90`, optional inclusive `end`
(a complete UTC day; default yesterday). Two adjacent equal windows exclude today,
matching Analytics' complete-day comparison rule. Repeat use is the intersection
of successful users in those two windows, not signup-cohort retention.

Only `status=ok` settlements with nonempty user/request IDs count. Grouping is by
canonical feature, user and request ID, not provider rows or event-name keywords.
The first successful settlement within the queried two-window span owns the
operation. Tool, operational and other unverified features, system source,
worker runs and non-turn run purposes are excluded. Missing or conflicting source
attribution is unknown; no device is inferred from it. API/agent sources can be
isolated without changing their user denominator. Account classification and
access exclusions reuse Analytics' current counting helpers (including its
orphan-user behavior), not a new staff-domain list.

The query has a 15-second per-query deadline, at most 180 days of ledger data,
and a 5,000 user/feature/period-group response budget. Exceeding the budget fails
explicitly; results are never silently truncated. Summary, user contribution
detail and JSON export use the same response and filters. Raw Events and By user
remain available. No landing dashboard or campaign attribution changes are made.

## Attempts and outcomes

`feature_operations` holds one row per user operation, keyed by feature and quest
ID, with the registry version, the client (`resolveClientSurface`, the same
classifier as the per-user client stamp), the attempt count and the final outcome.

- An attempt is recorded when an operation is admitted for processing: a chat turn
  from `POST /api/ai/llm` or `POST /api/chat`, an image request from the in-app
  `POST /api/image-jobs`, or `POST /api/v1/image-generations` / `image-edits`.
  Requests refused before a quest exists (validation, credits, access) are not
  attempts. A retry of the same quest increments the attempt count and clears the
  outcome until it settles again. Impersonated and system sessions are skipped.
- Outcomes come from the quest (`succeeded` = done, `failed` = error turn with its
  error code, `stopped` = stopped by the user) at every quest settle site: the
  ChatCompletion processor and its failure handler, the `wait=true` path, the
  image queue handlers, check-timeout, the v1 poll, stop-reply and the timeout
  sweep. In-app image requests settle from their generation jobs through the job
  engine's terminal hook; any produced image makes the batch a success, and a
  weaker outcome never overwrites a stronger one.
- An operation with no outcome is unresolved, never a failure.
- `feature_operation_coverage` stores when recording began per feature. Attempt
  counts and the succeeded/attempted ratio are shown only for periods recording
  fully covered; otherwise they are unavailable. Both numerator and denominator
  are always printed; no percentage is shown.
- Not yet instrumented, so outside the counts: `POST /api/v1/image-jobs`, CLI
  streaming completions and session turns, and agent/tool sub-operations.

`GET /api/admin/analytics/feature-adoption/operations` (same permission and
filters, plus `feature`, `userId`, optional `cursor`) returns that user's
operation receipts for both periods, 50 per page, newest first. A user outside
the selected audience is a 404, so the drill-down never shows someone the
aggregate excluded. Receipts and the attempt counts read the same rows and agree.

## Interpretation and limitations

- Ledger writes are best-effort. Historical completeness and instrumentation
  start dates are unknown. Every count is an observation, not a population total.
  Previous windows without records are unavailable, not evidence of zero users.
- Launch date, rollout/client/plan eligibility, eligible population and comparison
  maturity are unknown. The view cannot distinguish unavailable from unused.
- The ledger has no consistent failure rows, so attempt and outcome figures come
  only from operation telemetry, never from the ledger.
- Chat ledger rows are written with `source: web` regardless of caller, so the
  ledger client filter does not separate chat clients; the telemetry client does.
- Discovery/exposure is not measured. Low observed use is not evidence of poor
  demand. No automatic keep/remove verdict or causal release claim is made.
- User detail reports ledger contributions plus recorded attempts; receipts are
  operation-level. JSON exports include both periods' user contributions, the
  outcome counts and the exact effective filters.
- The operation key is only as reliable as recorder request IDs. A retried
  operation with a new request ID cannot be joined retrospectively. Settlements
  outside the bounded read span cannot be used to assign first-ever success.

## Remaining acceptance scope / instrumentation follow-ups

1. Maintain authoritative release/launch, client/plan rollout and eligibility
   history and population snapshots; then mark comparisons immature as needed.
2. Add release-aware equal-window, mature-cohort comparisons as observations,
   with no causal attribution claim.
3. Record eligible exposure/discovery events with matching attribution and exact
   denominators before showing eligible -> exposed -> attempted -> successful
   -> returned funnels.
4. Extend attempt recording to `POST /api/v1/image-jobs`, CLI completions and
   further registry features as they gain admission points.
