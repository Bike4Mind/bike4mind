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
`client=all|web|cli|desktop|mcp|api|agent|unknown`, `days=7|28|90`, optional inclusive `end`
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
  from `POST /api/v1/turns` or `POST /api/chat`, an image request from the in-app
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

## Launch, eligibility and maturity

`feature_releases` is an admin-maintained history per feature: `launch`,
`rollout`, `change` or `withdrawn`, each with an effective UTC day, the clients it
applies to (none means all) and the plans (`everyone`, `paid`, `admins` or
`unknown`). An entry holds until the next one; entries on one day apply in the
order they were recorded. `POST /api/admin/analytics/feature-releases` records an
entry and `DELETE /api/admin/analytics/feature-releases/<id>` removes a mistaken
one. Both need `settings:manage` and a reason, and both are audited.

For each period, the adoption response reports:

- the eligibility in force at the start of the period, or unknown when no entry
  precedes it;
- whether an entry took effect inside the period;
- the eligible population.

The eligible population is the number of distinct users in the selected audience
with rolled-up activity (`analytics_user_days`) in the period. A day the rollup
has not processed yet is missing from it. It is counted only
when one known state covered the whole period and opened the feature to every
client and plan, and the query is not narrowed to one client. Ledger client
attribution and plan history are not reliable enough to count anything narrower.
The active-user read is capped at 20,000 users in each period. When either period
is over, every population is unavailable and `populationOverBudget` is set.
The Comparison column reads Not available when the feature is withdrawn as of
the last day of the current period (`latestEligibility`).

Comparison maturity is one of:

- `unknown`: no launch has been recorded.
- `immature`: the previous period starts before launch.
- `eligibility_changed`: an entry took effect inside the compared span.
- `mature`: none of the above.

A withdrawn feature shows as not available, not as unused.

A release-aware comparison is the same equal-window view, ending `days - 1` days
after an entry's effective day, so the two periods sit either side of it. It is
offered only once that window is complete, and it is described as an
observation, not as an effect of the release.

## Interpretation and limitations

- Ledger writes are best-effort. Historical completeness and instrumentation
  start dates are unknown. Every count is an observation, not a population total.
  Previous windows without records are unavailable, not evidence of zero users.
- Launch, eligibility and maturity are only as good as the recorded release
  history; without it they are unknown, and the view cannot tell unavailable
  from unused.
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

1. Record eligible exposure/discovery events with matching attribution and exact
   denominators before showing eligible -> exposed -> attempted -> successful
   -> returned funnels.
2. Extend attempt recording to `POST /api/v1/image-jobs`, CLI completions and
   further registry features as they gain admission points.
3. Plan-aware eligible populations once plan history per user is reliable.
