# Signup, credit, pricing and plan settings inventory

Every setting that decides what a user gets and what they pay: where an admin edits it, which code reads
it, and whether changing it changes what a customer pays. Use it before moving, merging or removing one of
these settings, and keep it current when you add one.

The source of truth stays in code:

- Setting definitions: `settingsMap` and `API_SERVICE_GROUPS` in `b4m-core/common/src/schemas/settings.ts`.
- The Growth and Pricing tab layout: `GROWTH_PRICING_SECTIONS` and `GROWTH_PRICING_LINKS` in
  `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`.
- Keys hidden from Admin Settings because Growth and Pricing or an Invite Center section owns them:
  `SETTING_HOMES` in `apps/client/app/components/admin/settingHomes.ts`.
- Keys hidden from Admin Settings on `PRODUCTION_STAGES` (`production`, `dev`): definitions with
  `hideOnProductionStages`, collected by `stageHiddenSettingKeys` in `b4m-core/common/src/schemas/settings.ts`.

## Scope

- Every key on the Growth and Pricing tab.
- Every key on the Invite Center Schedule and Rewards sections (`SETTING_HOMES` in `settingHomes.ts`).
- Every key in the `Credits System` group (`API_SERVICE_GROUPS.CREDITS`).
- Every key in the `API Rate Limiting` group (`API_SERVICE_GROUPS.RATE_LIMITING`).
- Pricing that is not an admin setting: the model pricing catalog, credit packs, subscription plans and the
  deploy-time markup. These are listed separately, after the settings table.

Out of scope: spend brakes that cap usage without pricing it (data lake embedding budgets) and settings
that only toggle a feature.

## Columns

- **Admin tab**: where an admin edits the key. `Admin Settings > <section> > <group or category>` follows the
  section and group names the Admin Settings tab shows.
- **Code readers**: what reads the value at runtime, summarized. The full `git grep -lw <key>` result for each
  key is in the [appendix](#appendix-git-grep-results). Some readers go through a helper rather than naming
  the key; those helpers are named here.
- **Changes customer price**: `yes` when changing the value changes what a customer is charged, or what they
  receive for money already paid. Free grants and limits are `no` even when they change platform cost.
- **Proposed section**: where the key belongs in the five-section layout from the admin settings epic:
  Signup and starter credits / Credit pricing and conversion / Model pricing / Plans, seats and packs /
  Usage limits.

## Settings

| Key                                    | Admin tab                                                                                                              | Code readers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Changes customer price                                                                                                                                                                                                                                                                                                                                             | Proposed section              |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| `allowOpenRegistration`                | Growth and Pricing > Signup                                                                                            | Registration (`b4m-core/services/src/userService/register.ts`), the login and register pages through `/api/settings/serverConfigPublic`, OTP and OAuth sign-in through `isOpenRegistrationAllowed` (`apps/client/server/utils/auth/openRegistration.ts`), and the starter-credit amount (`getOpenSignupStarterCredits` in `apps/client/server/utils/starterCredits.ts`).                                                                                                                                                                                                                                                                                                                                           | no. Decides who receives the signup grant (`signupGrantInitialCredits`), so it changes platform cost, not price.                                                                                                                                                                                                                                                   | Signup and starter credits    |
| `signupGrantSignupPoolDaily`           | Invite Center > Schedule                                                                                               | The per-pool budget reservation (`resolvePoolBudget` and `reserveSignupGrantBudget` in `b4m-core/services/src/userService/signupGrantBudget.ts`), drawn by the initial signup grant (`freeCredits.ts`, the first tranche in `stagedSignupGrant.ts`) and held-grant releases (`heldSignupGrants.ts`). Paid credits (purchases, plan credits, seat grants) and operator-issued invite grants never draw it.                                                                                                                                                                                                                                                                                                          | no. Caps free signup credits per UTC day; 0 or a missing/invalid value pauses them (missing alerts admins) and overflow is held, then paid oldest first by the hourly release.                                                                                                                                                                                     | Signup and starter credits    |
| `signupGrantTricklePoolDaily`          | Invite Center > Schedule                                                                                               | The same reservation with the trickle pool, drawn by the daily signup drip (`dripSignupGrant` in `stagedSignupGrant.ts`) and by gear and first-answer referral rewards (`payCreditReward` in `b4m-core/services/src/creditService/payCreditReward.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                            | no. Caps free drip and reward credits per UTC day; 0 or a missing/invalid value pauses them (missing alerts admins). A drip past it is skipped for the day; a reward past it is queued and paid oldest first by the hourly release, and a drip waits while it would leave the pool unable to pay the oldest queued reward. It is independent of signup-pool holds. | Signup and starter credits    |
| `signupGrantActivityMinActiveSeconds`  | Invite Center > Schedule > Activity and payment unlock                                                                 | The server-accrued active time a UTC day needs before the drip pays (`resolveRequiredActiveSeconds` in `activityUnlock.ts`, `recordActiveSession.ts`) and the "about N minutes" unlock copy (`newUserWelcomeModel.ts`). Clamped to 60-7200, default 60.                                                                                                                                                                                                                                                                                                                                                                                                                                                            | no. Sets how long a free drip takes to earn.                                                                                                                                                                                                                                                                                                                       | Signup and starter credits    |
| `signupGrantActivityPreviewTestMode`   | Invite Center > Schedule > Activity and payment unlock (not shown on `production` or `dev`)                            | Preview-only five-minute earning windows in `signupDripPeriod.ts`; default off. Only `pr<number>` stages honor the switch. Production/staging keep UTC days, and the platform budget still uses real UTC days.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | no. Accelerates free-grant testing only.                                                                                                                                                                                                                                                                                                                           | Signup and starter credits    |
| `signupUnlockPaymentHoldHours`         | Invite Center > Schedule > Activity and payment unlock                                                                 | Payment unlock scheduling in `b4m-core/services/src/userService/stagedSignupGrant.ts` (reached from `creditPurchaseUnlock.ts`) and the payment-unlock copy (`SignupGrantStatus.tsx`, `newUserWelcomeModel.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no. Sets the settlement hold before a payment releases the remaining signup credits.                                                                                                                                                                                                                                                                               | Signup and starter credits    |
| `signupGrantUnprotectedMaxCredits`     | Admin Settings > User Management > Credits System > Unprotected Signup Grant Limit (credits); full administrators only | The settings save route (`checkSignupGrantSave` in `b4m-core/common/src/signupGrantGuard.ts`, called by `apps/client/pages/api/settings/update.ts`): `signupGrantInitialCredits` or `signupGrantInviteBonusCredits` above it cannot be saved unless `signupGrantRiskPolicy` is valid and enabled, and the policy cannot be turned off while either is above it. Also the payout: while the policy is off, the first staged tranche is capped at it (`capUnassessedSignupGrant` in `b4m-core/services/src/userService/signupRisk.ts`, read by `stagedSignupGrant.ts`) and the rest waits for the unlock. Default 1000.                                                                                              | no. A limit on free grants, at save and at payout.                                                                                                                                                                                                                                                                                                                 | Signup and starter credits    |
| `signupGrantInitialCredits`            | Invite Center > Schedule                                                                                               | The post-verification tranche snapshotted at enrollment (`resolveSignupGrantSchedule` in `b4m-core/common/src/signupGrant.ts`) and the signup copy (`useSignupGrantSchedule.ts`, `useSignupGrantCredits.ts`). Unset reads as 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no. A free grant.                                                                                                                                                                                                                                                                                                                                                  | Signup and starter credits    |
| `signupGrantDailyCredits`              | Invite Center > Schedule                                                                                               | The per-day drip amount (`resolveSignupGrantSchedule`, read by `resolveDripLimits` in `stagedSignupGrant.ts`). Unset reads as 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | no. A free grant.                                                                                                                                                                                                                                                                                                                                                  | Signup and starter credits    |
| `signupGrantDripCap`                   | Invite Center > Schedule                                                                                               | The per-account drip total and the unlock pool snapshotted at enrollment (`resolveSignupGrantSchedule`). Unset reads as the registry default, 0: nothing drips. Open and referral signups enroll the same schedule either way; admin-issued invites with an explicit amount keep that allocation.                                                                                                                                                                                                                                                                                                                                                                                                                  | no. Caps free credits.                                                                                                                                                                                                                                                                                                                                             | Signup and starter credits    |
| `signupGrantInviteBonusCredits`        | Invite Center > Schedule                                                                                               | The extra grant for an invited account (`payInviteBonus` in `b4m-core/services/src/userService/inviteBonus.ts`, read through `resolveSignupGrantSchedule`), paid from the staged signup grant (`stagedSignupGrant.ts`) and for organization invites (`apps/client/server/credits/orgInviteBonus.ts`). Default 0 (off).                                                                                                                                                                                                                                                                                                                                                                                             | no. A free grant.                                                                                                                                                                                                                                                                                                                                                  | Signup and starter credits    |
| `freeTierDailySpendCapCredits`         | Invite Center > Schedule                                                                                               | The free-tier daily spend gate (`checkFreeTierDailySpendCap` in `packages/server-utils/src/billing/freeTierDailyCapGate.ts`) for accounts older than 7 days. Default 200; 0 disables the cap for every free-tier account, including the day-1 and days 2-7 tiers.                                                                                                                                                                                                                                                                                                                                                                                                                                                  | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `freeTierDay1SpendCapCredits`          | Invite Center > Schedule                                                                                               | The same gate during an account's first 24 hours. Default 500; 0 falls back to the steady-state cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `freeTierDays2To7SpendCapCredits`      | Invite Center > Schedule                                                                                               | The same gate for accounts aged 24 hours to 7 days. Default 300; 0 falls back to the steady-state cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `freeTierFeatureAccess` (`dailyLimit`) | No editor; settings API only                                                                                           | The free-tier daily credit limit of one feature (`checkFreeTierFeatureDailyLimit` in `packages/server-utils/src/billing/freeTierFeatureDailyLimit.ts`), checked after the overall cap while `enforceCredits` is on and the work bills the person. Unset or 0: no limit.                                                                                                                                                                                                                                                                                                                                                                                                                                            | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `freeTierDailyVoiceMinutes`            | None: replaced by `dailyLimit` (minutes) of the `voiceConversation` rule in `freeTierFeatureAccess`                    | The free-tier daily limit on ElevenLabs voice calls (`admitFreeVoiceCall` in `packages/server-utils/src/voice/voiceDailyLimit.ts`), read by `resolveVoiceFreeLimits` only while the rule sets none. Default 10; 0 turns it off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `gearRewardMinAccountAgeDays`          | Invite Center > Rewards                                                                                                | The account age a verified account needs before Gears credit rewards pay (`apps/client/server/services/gears/catalog.ts`), quoted by the Gears page through `apps/client/pages/api/gears/status.ts`. Default 7.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no. A wait before a free grant.                                                                                                                                                                                                                                                                                                                                    | Signup and starter credits    |
| `ReferralFirstAnswerCredits`           | Invite Center > Rewards                                                                                                | The inviter payout when the invited friend has a first answer and a verified email (`packages/server-utils/src/referrals/firstAnswerReward.ts`). Only friends who signed up on or after the first-value launch date (`FIRST_VALUE_LAUNCH_AT` in `apps/client/server/analytics/funnel.ts`) qualify. Default 0 (off).                                                                                                                                                                                                                                                                                                                                                                                                | no. A free grant.                                                                                                                                                                                                                                                                                                                                                  | Signup and starter credits    |
| `preferenceArenaCreditsPerVote`        | Growth and Pricing > Preference arena                                                                                  | The arena vote reward (`apps/client/server/preferenceArena/`), judged by `judgeArenaVote` in `b4m-core/common/src/preferenceArena.ts`. Default 0 (off).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | no. A free grant.                                                                                                                                                                                                                                                                                                                                                  | Signup and starter credits    |
| `preferenceArenaDailyVoteCap`          | Growth and Pricing > Preference arena                                                                                  | The same arena vote judge. Default 0 earns nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `preferenceArenaLifetimeCreditCap`     | Growth and Pricing > Preference arena                                                                                  | The same arena vote judge. Default 0 earns nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `ReferralFirstPaymentCredits`          | Invite Center > Rewards                                                                                                | The reward held for the inviter on the invited friend's first full-price Professional payment (`packages/server-utils/src/referrals/subscriptionReward.ts`), locked when the payment is recorded. Payments made while both payment rewards are 0 are not counted, so after activation the next eligible payment takes the first step. Default 0 (off).                                                                                                                                                                                                                                                                                                                                                             | no. A free grant.                                                                                                                                                                                                                                                                                                                                                  | Signup and starter credits    |
| `ReferralSecondPaymentCredits`         | Invite Center > Rewards                                                                                                | The reward held for the inviter on the invited friend's second full-price Professional payment (`packages/server-utils/src/referrals/subscriptionReward.ts`), locked when the payment is recorded. Payments made while both payment rewards are 0 are not counted, so after activation the next eligible payment takes the first step. Default 0 (off).                                                                                                                                                                                                                                                                                                                                                            | no. A free grant.                                                                                                                                                                                                                                                                                                                                                  | Signup and starter credits    |
| `ReferralMilestones`                   | Invite Center > Rewards                                                                                                | Credits an inviter earns once that many of their referred friends are active (a verified email and a first answer), as `friends:credits` pairs, e.g. `5:500, 10:1500`. Parsed by `parseReferralMilestones` (`b4m-core/common/src/utils/referralMilestones.ts`), paid once per milestone by `packages/server-utils/src/referrals/milestoneReward.ts` when a friend becomes active, and shown as progress in the referral modal (`apps/client/server/referrals/inviterSummary.ts`). Default empty (off).                                                                                                                                                                                                             | no. A free grant.                                                                                                                                                                                                                                                                                                                                                  | Signup and starter credits    |
| `ReferralHoldDays`                     | Invite Center > Rewards                                                                                                | Days a payment reward is held before the release job credits it (`packages/server-utils/src/referrals/subscriptionReward.ts`, `apps/workers/src/cron/referralRewardRelease.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | no. A hold period.                                                                                                                                                                                                                                                                                                                                                 | Signup and starter credits    |
| `ReferralInvitesPerUser`               | Invite Center > Rewards                                                                                                | The starting invite count at registration (`register.ts`). New signups only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `ReferralLinkSignupsPerMonth`          | Invite Center > Rewards                                                                                                | The most signups one user's share link is credited with in any 30 days (`apps/client/server/referrals/shareLink.ts`). A signup past it still creates the account but credits nobody. 0 stops share links from crediting anyone. Default 10.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | no. A limit.                                                                                                                                                                                                                                                                                                                                                       | Usage limits                  |
| `ReferralAlertRewardsPerDay`           | Invite Center > Rewards                                                                                                | The 24-hour reward-count alert in `packages/server-utils/src/referrals/firstAnswerReward.ts`, also checked when a held reward is released (`packages/server-utils/src/referrals/subscriptionReward.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | no. An alert threshold.                                                                                                                                                                                                                                                                                                                                            | Usage limits                  |
| `blockDisposableEmails`                | Admin Settings > User Management > Credits System                                                                      | `shouldBlockDisposableEmail` (`b4m-core/services/src/userService/disposableEmail.ts`), called from registration, the email-verified grant (`apps/client/server/auth/emailVerifiedGrants.ts`) and the OAuth starting-grant backfill.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | no. Stops free-credit farming.                                                                                                                                                                                                                                                                                                                                     | Signup and starter credits    |
| `blockedEmailDomains`                  | Admin Settings > User Management > Credits System                                                                      | `isAdminBlockedEmailDomain` inside `shouldBlockDisposableEmail` (`b4m-core/services/src/userService/disposableEmail.ts`), so the same readers as `blockDisposableEmails`. Entries are normalized and validated on save in `apps/client/pages/api/settings/update.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                              | no. Stops free-credit farming from domains the disposable list misses.                                                                                                                                                                                                                                                                                             | Signup and starter credits    |
| `syntheticUserEmailDomains`            | Admin Settings > User Management > Credits System                                                                      | Funnel analytics (`apps/client/server/analytics/funnel.ts`), and the reserved `persona-` username check (`b4m-core/services/src/userService/reservedUsername.ts`), which lets a verified email on one of these domains choose that prefix.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | no. Flags test accounts.                                                                                                                                                                                                                                                                                                                                           | Signup and starter credits    |
| `pricePerCredit`                       | Growth and Pricing > Credits and pricing                                                                               | The per-credit Stripe purchase (`handlePerCreditTransaction` in `apps/client/lib/credits/utils.ts`, reached from `/api/stripe/start-payment`), the floor check on save (`apps/client/pages/api/settings/update.ts`) and `PaymentButton.tsx`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | yes, but only on the per-credit purchase path. No UI offers it today (every `PaymentButton` is a credit pack), and credit packs ignore this key.                                                                                                                                                                                                                   | Credit pricing and conversion |
| `enforceCredits`                       | Growth and Pricing > Credits and pricing                                                                               | 62 files. The credit gates on every billed path: chat completion and reservation (`packages/server-utils/src/billing/reserveRequestCredits.ts`, `creditPreflight.ts`), image, music, video and generation jobs, voice sessions, embeddings, the agent executor in `apps/workers`, and `areCreditsEnforced` in `b4m-core/services/src/billing/isOperationalBillingEnabled.ts`; plus the credit UI (balance chip, composer, billing and credits modals). Default is off on self-host (`B4M_SELF_HOST`).                                                                                                                                                                                                              | yes. Off means usage is not deducted from balances.                                                                                                                                                                                                                                                                                                                | Credit pricing and conversion |
| `billOperationalUsage`                 | Growth and Pricing > Credits and pricing (only editor; Admin Settings links here)                                      | `isOperationalBillingEnabled` and `recordOperationalUsage` (`b4m-core/services/src/billing/`), used by session preflight and lake semantic search. Lake research runs (`apps/workers/src/dataLakes/runLakeResearch.ts`) do not read it: they bill credits through `forceCreditBilling` whatever this key is set to.                                                                                                                                                                                                                                                                                                                                                                                                | yes. With credits enforced, free accounts already pay background model and embedding charges; on extends these charges to paid accounts and organization pools. Off does not disable free-account billing.                                                                                                                                                         | Credit pricing and conversion |
| `enableTeamPlan`                       | Growth and Pricing > Team plan                                                                                         | The team checkout gate (`apps/client/pages/api/organizations/subscriptions/subscribe.ts`), the disabled-purchase message (`packages/server-utils/src/lib/subscriptions/constants.ts`), and the team UI through `useTeamPlanAvailable` (`CreateTeamModal.tsx`, `OrganizationBillingSection.tsx`, `PlansSection.tsx`, the organizations route).                                                                                                                                                                                                                                                                                                                                                                      | no. Decides whether the Team plan is sold, not its price.                                                                                                                                                                                                                                                                                                          | Plans, seats and packs        |
| `teamPlanMinSeats`                     | Growth and Pricing > Team plan                                                                                         | `resolveTeamPlanSettings` (`b4m-core/common/src/utils/teamPlanSettings.ts`), read on the server through `getTeamPlanSettings` and `assertSeatsWithinPlan` (`packages/server-utils/src/services/teamPlanSettings.ts`): team checkout, seat updates, admin grants and conversion to paid. In the UI through `useTeamSeatLimits`.                                                                                                                                                                                                                                                                                                                                                                                     | yes. Sets the smallest team purchase, and so the minimum charge.                                                                                                                                                                                                                                                                                                   | Plans, seats and packs        |
| `teamPlanMaxSeats`                     | Growth and Pricing > Team plan                                                                                         | The same resolver and helpers as `teamPlanMinSeats`, plus admin seat changes (`apps/client/pages/api/admin/organizations/[id]/seats.ts`), the partner-signup auto-raise (`applyPartnerRuleMembership.ts`, `OrganizationModel.ts`) and the admin Organizations tab.                                                                                                                                                                                                                                                                                                                                                                                                                                                 | no. A cap on seats.                                                                                                                                                                                                                                                                                                                                                | Plans, seats and packs        |
| `teamPlanCreditsPerSeat`               | Growth and Pricing > Team plan                                                                                         | The invoice credit grant (`getTeamPlanSettings` in `apps/workers/src/lib/userSubscriptions/serverUtils.ts`), admin team grants, and the Team plan card and grant modal through `useTeamCreditsPerSeat`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | yes. Sets how many credits each paid seat buys.                                                                                                                                                                                                                                                                                                                    | Plans, seats and packs        |
| `lowCreditsThreshold`                  | Growth and Pricing > Credits and pricing                                                                               | `resolveLowCreditsThreshold` (`b4m-core/common/src/utils/teamPlanSettings.ts`) through `useLowCreditsThreshold`: the credit chip, composer, billing modal and agent views.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | no. A warning threshold.                                                                                                                                                                                                                                                                                                                                           | Usage limits                  |
| `apiRateLimitFreePerMin`               | Admin Settings > Security > API Rate Limiting (linked from Growth and Pricing)                                         | `packages/server-utils/src/utils/userRateTier.ts`, applied by the per-user rate limiter (`apps/client/server/middlewares/perUserRateLimit.ts`) on every per-user rate-limited API route (`/api/chat`, `/api/opti`, and the other routes that opt in). A Free value of 0 blocks all free-tier requests on those routes.                                                                                                                                                                                                                                                                                                                                                                                             | no. A request rate limit.                                                                                                                                                                                                                                                                                                                                          | Usage limits                  |
| `apiRateLimitBasicPerMin`              | Admin Settings > Security > API Rate Limiting (linked from Growth and Pricing)                                         | Same as `apiRateLimitFreePerMin`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | no. A request rate limit.                                                                                                                                                                                                                                                                                                                                          | Usage limits                  |
| `apiRateLimitProPerMin`                | Admin Settings > Security > API Rate Limiting (linked from Growth and Pricing)                                         | Same as `apiRateLimitFreePerMin`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | no. A request rate limit.                                                                                                                                                                                                                                                                                                                                          | Usage limits                  |
| `apiRateLimitDefaultWritePerMin`       | Admin Settings > Security > API Rate Limiting                                                                          | The default per-user write limit (`apps/client/server/middlewares/defaultWriteRateLimit.ts`), mounted by `baseApi` on every authenticated route: one counter per signed-in user across all POST, PUT, PATCH and DELETE requests. API-key requests, admins, developer-tagged users and routes that opt out are not counted.                                                                                                                                                                                                                                                                                                                                                                                         | no. A request rate limit.                                                                                                                                                                                                                                                                                                                                          | Usage limits                  |
| `apiRateLimitDefaultWriteMode`         | Admin Settings > Security > API Rate Limiting                                                                          | The same middleware: `log` allows and logs writes over the limit, `enforce` refuses them with 429, `off` stops counting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | no. A request rate limit.                                                                                                                                                                                                                                                                                                                                          | Usage limits                  |
| `fileUploadLimitFreePerHour`           | Admin Settings > Security > API Rate Limiting                                                                          | The per-user hourly file-upload allowance (`apps/client/server/files/fileUploadBudget.ts`), spent per file by these upload routes: single and batch presign, direct upload, URL import, generated-image copy, re-chunk, reprocess and the public API. Applies to Free and admin-restricted users; a value of 0 blocks their uploads. Default 300 files per hour.                                                                                                                                                                                                                                                                                                                                                   | no. An upload rate limit.                                                                                                                                                                                                                                                                                                                                          | Usage limits                  |
| `fileUploadLimitPaidPerHour`           | Admin Settings > Security > API Rate Limiting                                                                          | Same as `fileUploadLimitFreePerHour`, for Basic and Pro subscribers. Admins and developer-tagged users are not limited. Default 3000 files per hour.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | no. An upload rate limit.                                                                                                                                                                                                                                                                                                                                          | Usage limits                  |
| `pendingUploadLimit`                   | Admin Settings > Security > API Rate Limiting                                                                          | The per-user cap on presigned client uploads whose bytes have not landed (`apps/client/server/files/pendingUploads.ts`), checked by single and batch presign, the public API and direct upload without content. An upload stops counting when its bytes land or 30 minutes after it was requested. Recent client-upload bytes remain reserved against storage quota until their charge is recorded. Admission checks a snapshot; overlapping requests can each pass the same count and byte reading, so this is not an atomic reservation or a strict concurrent maximum. One value for every tier; admins and developer-tagged users are not limited; a value of 0 blocks presigned uploads. Default 250 uploads. | no. An upload limit.                                                                                                                                                                                                                                                                                                                                               | Usage limits                  |
| `imageModerationLimitFreePerDay`       | Admin Settings > Security > API Rate Limiting                                                                          | The per-user daily allowance of moderation scans for uploaded images (`packages/server-utils/src/s3/imageModerationBudget.ts`), spent by the upload-landing scan, the on-demand moderate route and the daily moderation rescue sweep: one per still image, one per distinct frame (at most 60) for an animated image. An image over the allowance stays pending (not served). Applies to Free and admin-restricted users; a value of 0 holds all their uploaded images. Default 200 per day.                                                                                                                                                                                                                       | no. A moderation usage limit.                                                                                                                                                                                                                                                                                                                                      | Usage limits                  |
| `imageModerationLimitPaidPerDay`       | Admin Settings > Security > API Rate Limiting                                                                          | Same as `imageModerationLimitFreePerDay`, for Basic and Pro subscribers. Admins and developer-tagged users are not limited. Default 2000 per day.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | no. A moderation usage limit.                                                                                                                                                                                                                                                                                                                                      | Usage limits                  |

## Pricing that is not an admin setting

| Item                                                                      | Where it is edited                                                                                                                                                                                                                                                                                                                                                   | Code readers                                                                                                                                                                                          | Changes customer price               | Proposed section              |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------- |
| Model pricing catalog (per-model token rates and operator overrides)      | Models > Prices (`apps/client/app/components/admin/Models/Prices/ModelPricesSection.tsx`, which mounts `CreditAnalysis/components/ModelPricingCatalog.tsx`; linked from Growth and Pricing). Append-only rows written through `/api/admin/model-prices`.                                                                                                             | `modelPriceRepository` (`packages/database/src/models/billing/ModelPriceModel.ts`), read by the price catalog bootstrap, session operational preflight, voice session settlement and model discovery. | yes                                  | Model pricing                 |
| Markup and sale rate (`CREDITS_PER_USD_COST`, `MIN_PRICE_PER_CREDIT_USD`) | Deploy time only: `NEXT_PUBLIC_PRICE_MARGIN` and `NEXT_PUBLIC_USD_TO_CREDITS_RATE`, resolved in `b4m-core/common/src/pricing.ts`. No admin editor.                                                                                                                                                                                                                   | Every usage charge; the `pricePerCredit` floor; credit pack sizes; the Growth and Pricing derived values; `apps/client/app/utils/aiSettingsUtils.ts`.                                                 | yes                                  | Credit pricing and conversion |
| Credit packs (`CREDIT_PACKAGES`)                                          | Code only: `apps/client/lib/credits/constants.ts`. Credits are derived from the price at `MIN_PRICE_PER_CREDIT_USD`. No admin editor.                                                                                                                                                                                                                                | `CreditsModal.tsx`, `CreditsSection.tsx`, `PaymentButton.tsx`, and the package purchase in `apps/client/lib/credits/utils.ts`.                                                                        | yes                                  | Plans, seats and packs        |
| Subscription plans (`SUBSCRIPTION_PLANS`)                                 | Code (`packages/server-utils/src/lib/userSubscriptions/constants.ts`) plus Stripe price IDs from `NEXT_PUBLIC_STRIPE_PRICE_*` env vars. A hidden plan can also have a launch switch in Admin Settings (`EnableLibreOncology`, `EnableK2Plus`); checkout is refused while it is off. The admin Subscriptions tab shows each subscriber's plan but has no plan editor. | Plan cards and checkout, `/api/subscriptions/subscribe`, the invoice credit grant in `apps/workers/src/lib/userSubscriptions/serverUtils.ts`, admin grants and partner signup rules.                  | yes                                  | Plans, seats and packs        |
| Partner signup rules                                                      | Admin > Partner Signup Rules (`/api/admin/partner-signup-rules`)                                                                                                                                                                                                                                                                                                     | `packages/server-utils/src/entitlements/partnerRules.ts` and the partner-signup membership in `applyPartnerRuleMembership.ts`. Rule credits are added on top of the signup grant.                     | no. Free grants and plan membership. | Signup and starter credits    |

## Findings

- **Every key in scope has exactly one editor.**
- **Retired signup grant keys are gone.** `defaultFreeCredits`, `signupGrantCredits`, `stagedSignupGrantEnabled`,
  `verifiedUnlockCredits`, `signupGrantDailyBudget`, `signupGrantActivityEnabled`, `signupGrantActivityDailyCredits`,
  `signupGrantActivityMaxCredits`, `signupGrantActivityMinMessages`, `signupGrantActivityMinDays` and `defaultSeats`
  were removed from the registry. Migration `20260921237480_pin-signup-grant-schedule-keys` first pins the schedule
  keys they used to supply, then `20260921239996_drop-retired-grant-settings` backs up and deletes their rows
  (its `down` restores them).
- **`pricePerCredit` prices a path no UI offers.** Only the per-credit branch of `/api/stripe/start-payment`
  reads it, and every purchase button in the app sells a credit pack. It is a candidate for the legacy-path
  cleanup in the admin settings epic.
- **The Credits System group holds no pricing control.** `billOperationalUsage`, the one key there that
  priced anything, is edited on Growth and Pricing; `blockDisposableEmails` and `syntheticUserEmailDomains`
  are signup controls.
- **Packs, plans and the markup have no admin view.** They are set in code or at deploy time, so an admin
  cannot see what each one sells and grants from the console.

## Updating this inventory

When you add, move or remove a setting in this area, update its row and regenerate its appendix entry:

```bash
git grep -lw <key> -- ':!*.test.ts' ':!*.test.tsx' ':!**/__tests__/**' ':!**/__test__/**' \
  ':!*.md' ':!docs-site/**' ':!apps/client/e2e/**' ':!b4m-core/common/src/schemas/settings.ts'
```

## Appendix: git grep results

The full result of the command above for each key, as of this document's last update. The admin editor
files (`AdminGrowthPricingTab.tsx`, `AdminSettingsTab.tsx`, `settingHomes.ts`) appear because they name the keys they render or route.

<details><summary><code>allowOpenRegistration</code> (7 files)</summary>

- `apps/client/app/components/Register.tsx`
- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/routes/login.tsx`
- `apps/client/pages/api/settings/serverConfigPublic.ts`
- `apps/client/server/utils/auth/openRegistration.ts`
- `apps/client/server/utils/starterCredits.ts`
- `b4m-core/services/src/userService/register.ts`

</details>

<details><summary><code>ReferralFirstAnswerCredits</code> (4 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/components/admin/settingHomes.ts`
- `apps/client/server/referrals/inviterSummary.ts`
- `packages/server-utils/src/referrals/firstAnswerReward.ts`

</details>

<details><summary><code>ReferralFirstPaymentCredits</code> (4 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/components/admin/settingHomes.ts`
- `apps/client/server/referrals/inviterSummary.ts`
- `packages/server-utils/src/referrals/subscriptionReward.ts`

</details>

<details><summary><code>ReferralSecondPaymentCredits</code> (4 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/components/admin/settingHomes.ts`
- `apps/client/server/referrals/inviterSummary.ts`
- `packages/server-utils/src/referrals/subscriptionReward.ts`

</details>

<details><summary><code>ReferralMilestones</code> (4 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/components/admin/settingHomes.ts`
- `apps/client/server/referrals/inviterSummary.ts`
- `packages/server-utils/src/referrals/firstAnswerReward.ts`

</details>

<details><summary><code>ReferralHoldDays</code> (2 files)</summary>

- `apps/client/app/components/admin/settingHomes.ts`
- `packages/server-utils/src/referrals/subscriptionReward.ts`

</details>

<details><summary><code>ReferralInvitesPerUser</code> (2 files)</summary>

- `apps/client/app/components/admin/settingHomes.ts`
- `b4m-core/services/src/userService/register.ts`

</details>

<details><summary><code>ReferralLinkSignupsPerMonth</code> (2 files)</summary>

- `apps/client/app/components/admin/settingHomes.ts`
- `apps/client/server/referrals/shareLink.ts`

</details>

<details><summary><code>ReferralAlertRewardsPerDay</code> (3 files)</summary>

- `apps/client/app/components/admin/settingHomes.ts`
- `packages/server-utils/src/referrals/firstAnswerReward.ts`
- `packages/server-utils/src/referrals/subscriptionReward.ts`

</details>

<details><summary><code>blockDisposableEmails</code> (2 files)</summary>

- `b4m-core/services/src/userService/disposableEmail.ts`
- `b4m-core/services/src/userService/refreshSignupRiskScore.ts`

</details>

<details><summary><code>syntheticUserEmailDomains</code> (6 files)</summary>

- `apps/client/server/analytics/funnel.ts`
- `packages/server-utils/src/analytics/signupCohort.ts`
- `b4m-core/common/src/utils/syntheticIdentity.ts`
- `b4m-core/services/src/userService/reservedUsername.ts`
- `b4m-core/services/src/userService/signupProtection.ts`
- `packages/scripts/migrate/migrations/20260921238100_backfill-user-lane-flags.ts`

</details>

<details><summary><code>pricePerCredit</code> (5 files)</summary>

- `apps/client/app/components/Credits/PaymentButton.tsx`
- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/lib/credits/utils.ts`
- `apps/client/pages/api/settings/update.ts`
- `b4m-core/common/src/pricing.ts`

</details>

<details><summary><code>enforceCredits</code> (77 files)</summary>

- `apps/client/app/components/Credits/GenerationPayerNote.tsx`
- `apps/client/app/components/CreditsModal/CreditsModal.tsx`
- `apps/client/app/components/Project/Members.tsx`
- `apps/client/app/components/Session/AgentExecution/CreditCounter.tsx`
- `apps/client/app/components/Session/ConversationalVoice/ConversationalVoiceButton.tsx`
- `apps/client/app/components/Session/CreditButton.tsx`
- `apps/client/app/components/Session/CreditPayerNote.tsx`
- `apps/client/app/components/Session/MessageContent.tsx`
- `apps/client/app/components/Session/ModelSelection.tsx`
- `apps/client/app/components/Session/NewUserWelcome.tsx`
- `apps/client/app/components/Session/SessionBottom/SessionBottom.tsx`
- `apps/client/app/components/Session/SessionBottom/composerCreditUi.ts`
- `apps/client/app/components/Session/SessionBottom/useSendMessage.ts`
- `apps/client/app/components/Session/VoiceSessionModal/useVoiceSessionEngine.ts`
- `apps/client/app/components/Session/newUserWelcomeModel.ts`
- `apps/client/app/components/Session/useAffordableModelOffer.ts`
- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/components/inbox/Invites.tsx`
- `apps/client/app/components/layouts/Notebook/Sidenav/ProfileMenu.tsx`
- `apps/client/app/components/subscription/BillingDeepLinkModals.tsx`
- `apps/client/app/components/subscription/BillingModal.tsx`
- `apps/client/app/hooks/data/stripe.ts`
- `apps/client/app/routes/subscriptions/checkout.tsx`
- `apps/client/app/utils/validateChatInput.ts`
- `apps/client/pages/api/admin/users/[userId]/credit-summary.ts`
- `apps/client/pages/api/ai/music.ts`
- `apps/client/pages/api/ai/sound-effects.ts`
- `apps/client/pages/api/ai/test-realtime-voice.ts`
- `apps/client/pages/api/ai/voice-sessions/index.ts`
- `apps/client/pages/api/blog/generate-featured-image.ts`
- `apps/client/pages/api/settings/fetch.ts`
- `apps/client/pages/api/settings/update.ts`
- `apps/client/pages/api/v1/client-config.ts`
- `apps/client/pages/api/v1/embeddings.ts`
- `apps/client/pages/api/v1/voice/sessions/[id]/end.ts`
- `apps/client/pages/api/v1/voice/sessions/index.ts`
- `apps/client/server/adminAssistant/tools/getSetting.ts`
- `apps/client/server/agents/authoring/generateAgentAvatar.ts`
- `packages/server-utils/src/billing/billedWebTools.ts`
- `packages/server-utils/src/billing/freeTierDailyCapGate.ts`
- `packages/server-utils/src/billing/meterPlatformCompletion.ts`
- `packages/server-utils/src/billing/reserveRequestCredits.ts`
- `apps/client/server/chatCompletion/external/embedRoute.ts`
- `packages/server-utils/src/decisions/runDecision.ts`
- `packages/server-utils/src/generationJobs/wiring.ts`
- `apps/client/server/utils/callerModelList.ts`
- `apps/client/server/utils/creditPreflight.ts`
- `packages/server-utils/src/utils/userRateTier.ts`
- `apps/client/server/websocket/voiceSessionEnded.ts`
- `apps/workers/src/queueHandlers/agentExecutor.billing.ts`
- `apps/workers/src/queueHandlers/agentExecutor.iterationCreditGate.ts`
- `apps/workers/src/queueHandlers/agentExecutor.roundOutputCap.ts`
- `apps/workers/src/queueHandlers/agentExecutor.ts`
- `apps/workers/src/queueHandlers/fabFileVectorize.ts`
- `b4m-core/services/src/billing/assertKeySpendWithinCap.ts`
- `b4m-core/services/src/billing/assertOwnerHasCredits.ts`
- `b4m-core/services/src/billing/isOperationalBillingEnabled.ts`
- `b4m-core/services/src/billing/recordOperationalUsage.ts`
- `b4m-core/services/src/cliCompletions.ts`
- `b4m-core/services/src/creditService/newAccountSpendCap.ts`
- `b4m-core/services/src/dataLakeResearchService/startResearchRun.ts`
- `b4m-core/services/src/generationJobs/createJob.ts`
- `b4m-core/services/src/imageJobs/createImageJobs.ts`
- `b4m-core/services/src/imageJobs/types.ts`
- `b4m-core/services/src/llm/ChatCompletionInvoke.ts`
- `b4m-core/services/src/llm/ChatCompletionProcess.ts`
- `b4m-core/services/src/llm/ImageEdit.ts`
- `b4m-core/services/src/llm/ImageGeneration.ts`
- `b4m-core/services/src/llm/modelAdmission.ts`
- `b4m-core/services/src/llm/tools/ToolBuilder.ts`
- `b4m-core/services/src/musicJobs/createMusicJob.ts`
- `b4m-core/services/src/musicJobs/types.ts`
- `b4m-core/services/src/videoJobs/createVideoJob.ts`
- `b4m-core/services/src/videoJobs/types.ts`
- `b4m-core/slack/src/constants/slack-model-options.ts`
- `b4m-core/utils/src/settings.ts`
- `packages/database/src/models/infra/ops/AdminSettingsModel.ts`

</details>

<details><summary><code>billOperationalUsage</code> (5 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/workers/src/dataLakes/runLakeResearch.ts`
- `b4m-core/common/src/types/entities/UsageEventTypes.ts`
- `b4m-core/services/src/billing/isOperationalBillingEnabled.ts`
- `b4m-core/services/src/billing/recordOperationalUsage.ts`

</details>

<details><summary><code>enableTeamPlan</code> (6 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/hooks/data/teamPlanSettings.ts`
- `apps/client/lib/checkoutCatalog.ts`
- `apps/client/pages/api/organizations/subscriptions/subscribe.ts`
- `apps/client/server/utils/clientConfigFeatures.ts`
- `packages/server-utils/src/lib/subscriptions/constants.ts`

</details>

<details><summary><code>teamPlanMinSeats</code> (7 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/hooks/data/teamPlanSettings.ts`
- `apps/client/server/admin/creditGrants/grantSubscription.ts`
- `b4m-core/common/src/constants/organization.ts`
- `b4m-core/common/src/utils/teamPlanSettings.ts`
- `packages/server-utils/src/lib/subscriptions/schema.ts`
- `packages/server-utils/src/services/organizationService.ts`

</details>

<details><summary><code>teamPlanMaxSeats</code> (15 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/components/admin/OrganizationsTab.tsx`
- `apps/client/app/hooks/data/teamPlanSettings.ts`
- `apps/client/pages/api/admin/organizations/[id]/convert-to-paid.ts`
- `apps/client/pages/api/admin/organizations/[id]/seats.ts`
- `apps/client/pages/api/admin/partner-signup-rules/backfill.ts`
- `apps/client/server/admin/creditGrants/grantOrg.ts`
- `apps/client/server/admin/creditGrants/grantSubscription.ts`
- `b4m-core/common/src/constants/organization.ts`
- `b4m-core/common/src/types/entities/OrganizationTypes.ts`
- `b4m-core/common/src/utils/teamPlanSettings.ts`
- `b4m-core/services/src/organizationService/applyPartnerRuleMembership.ts`
- `packages/database/src/models/infra/admin/OrganizationModel.ts`
- `packages/server-utils/src/lib/subscriptions/schema.ts`
- `packages/server-utils/src/services/organizationService.ts`

</details>

<details><summary><code>teamPlanCreditsPerSeat</code> (4 files)</summary>

- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/hooks/data/teamPlanSettings.ts`
- `b4m-core/common/src/constants/organization.ts`
- `b4m-core/common/src/utils/teamPlanSettings.ts`

</details>

<details><summary><code>lowCreditsThreshold</code> (10 files)</summary>

- `apps/client/app/components/Agent/AgentView.tsx`
- `apps/client/app/components/AgentList/AgentsGrid.tsx`
- `apps/client/app/components/Session/CreditButton.tsx`
- `apps/client/app/components/Session/SessionBottom/SessionBottom.tsx`
- `apps/client/app/components/admin/AdminGrowthPricingTab.tsx`
- `apps/client/app/components/subscription/BillingModal.tsx`
- `apps/client/app/constants/agentForm.ts`
- `apps/client/app/hooks/data/teamPlanSettings.ts`
- `apps/client/pages/api/v1/client-config.ts`
- `b4m-core/common/src/utils/teamPlanSettings.ts`

</details>

<details><summary><code>apiRateLimitFreePerMin</code> (1 file)</summary>

- `packages/server-utils/src/utils/userRateTier.ts`

</details>

<details><summary><code>apiRateLimitBasicPerMin</code> (1 file)</summary>

- `packages/server-utils/src/utils/userRateTier.ts`

</details>

<details><summary><code>apiRateLimitProPerMin</code> (1 file)</summary>

- `packages/server-utils/src/utils/userRateTier.ts`

</details>

<details><summary><code>apiRateLimitDefaultWritePerMin</code> (1 file)</summary>

- `apps/client/server/middlewares/defaultWriteRateLimit.ts`

</details>

<details><summary><code>apiRateLimitDefaultWriteMode</code> (1 file)</summary>

- `apps/client/server/middlewares/defaultWriteRateLimit.ts`

</details>

<details><summary><code>fileUploadLimitFreePerHour</code> (1 file)</summary>

- `apps/client/server/files/fileUploadBudget.ts`

</details>

<details><summary><code>fileUploadLimitPaidPerHour</code> (1 file)</summary>

- `apps/client/server/files/fileUploadBudget.ts`

</details>

<details><summary><code>pendingUploadLimit</code> (1 file)</summary>

- `apps/client/server/files/pendingUploads.ts`

</details>

<details><summary><code>imageModerationLimitFreePerDay</code> (1 file)</summary>

- `packages/server-utils/src/s3/imageModerationBudget.ts`

</details>

<details><summary><code>imageModerationLimitPaidPerDay</code> (1 file)</summary>

- `packages/server-utils/src/s3/imageModerationBudget.ts`

</details>
