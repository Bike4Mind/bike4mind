# Organization credit balance: hard stop verification (#1238)

**Question:** Is an organization's `currentCredits` balance a hard stop (a real floor that
rejects spend at zero), or a soft limit that can be pushed negative?

**Verdict: it is a hard stop per single request.** An org's balance floors at zero on every metered
spend path and is never driven negative by one request. The whole floor is gated on the `enforceCredits` admin setting by design
(except the embed path, which is settings-free).

This matters because org-wide balance is the only bound on *aggregate* spend. The per-member cap
(`maxCreditsPerMember`, overridable per member via `userDetails[].maxCredits`) is a UTC
calendar-month budget that limits any single member but scales with headcount; once orgs self-serve
which members reach the expensive execution paths (#1237), the balance is what caps total exposure.

## Where the floor is enforced (evidence)

Three independent layers, all keyed on the org balance when the request is org-billed:

1. **Atomic pre-flight reservation** (primary, race-safe). Bare `$inc(-required)` then reject +
   roll back if the returned `currentCredits < 0`. Because the check reads the value *returned by*
   the atomic decrement, it closes the check-then-act race.
   - chat: `b4m-core/services/src/llm/ChatCompletionProcess.ts` (reservation ~2445-2457, holder is
     the org when org-billed ~2422-2426)
   - CLI: `b4m-core/services/src/cliCompletions.ts` (~280-293)
   - sound-effects: `apps/client/pages/api/ai/sound-effects.ts` (~114-123)

2. **Settlement true-up clamp** (never-negative reconciliation). Pre-reservation runs on a local
   *estimate*; provider-basis settlement can exceed it. `computeSettlementDelta`
   (`ChatCompletionProcess.ts:539-550`) clamps the shortfall debit to the available balance and
   reports the remainder as `writtenOffCredits` (uncollected revenue surfaced on the usage event
   for margin reporting). The balance floors at zero; the platform eats the overrun rather than
   pushing the customer negative. A `[BILLING_SHORTFALL_CLAMP]` warn fires when it triggers
   (`ChatCompletionProcess.ts:3758-3767`).

3. **Embed pre-gate** (settings-free). `assertOwnerHasCredits`
   (`b4m-core/services/src/billing/assertOwnerHasCredits.ts`) refuses a broke owner *regardless* of
   `enforceCredits`, so an anonymous embed end-user can never spend an org into the negative even on
   a credits-off stage. Used by `apps/client/server/chatCompletion/external/embedRoute.ts:384`.

## Consistency across spend paths

- The atomic reservation is enforced identically in the three text/audio paths above, but it is
  **inline-triplicated** rather than a shared helper. Currently consistent; a shared
  `reserveOrReject` seam would prevent drift (suggested follow-up, deliberately not done here to
  avoid refactoring hot billing paths under a "confirm" task).
- **In-stream tool calls** validate through the shared `validateUserCredits`
  (`b4m-core/services/src/llm/tools/base/utils.ts`) inside an already-reserved chat completion. The
  reserved balance is written back to `organization.currentCredits` so mid-stream validation sees
  the reduced figure (`ChatCompletionProcess.ts:2460-2461`), and the settlement clamp (layer 2)
  trues the whole stream up without going negative.
- **Standalone image/video generation** validates the balance before generating and deducts after it,
  in `ImageGeneration.ts` rather than `ChatCompletionProcess`.

## Where it is (deliberately) soft

- **`enforceCredits` toggle.** Layers 1 and 2 only run when the `enforceCredits` admin setting is
  on. When off (self-host / credits-off deployments) nothing is reserved or floored - intentional.
  Layer 3 (embed) is the exception and is settings-free.
- **Per-member cap** (`maxCreditsPerMember`). Its monthly reset is lazy: reads treat a stale `periodStart` as 0 spent
  (`memberCreditCap.ts`) and the settlement write resets the row atomically
  (`OrganizationRepository.updateUserDetails`), so there is no reset job. That is the *per-member* axis, not the
  org-wide balance, and does not affect the balance floor.

## Regression coverage

- `computeSettlementDelta` example cases and a swept **hard-stop invariant** (`available + delta >= 0`
  for all inputs; shortfall conserved between collected and written-off) live in
  `b4m-core/services/src/llm/ChatCompletion.test.ts`, with a fractional-credit case alongside the
  integer sweep (real credits are token-derived floats).
  Scope: that is a unit test on one pure function. It pins the arithmetic of the clamp, **not** that
  any given spend path calls it. The cross-path claims in
  this document rest on code reading, which is what a "confirm" task can establish; do not cite this
  test as broader proof.
- `assertOwnerHasCredits` (embed floor) is pinned in
  `b4m-core/services/src/billing/assertOwnerHasCredits.test.ts`.
