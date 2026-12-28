import * as z from 'zod';

/**
 * GET /api/admin/users/[userId]/signup-grant-pending: what an account still has coming from the signup
 * grant, for the profile Credits tab. It is the only place an admin reads the block flag, because the
 * user's own payload and websocket copy never carry it.
 */

/** One admin action: whether it would change anything now, and why not when it would not. */
export const adminSignupGrantActionStateSchema = z.object({
  /** The account is in a state where the action applies. */
  available: z.boolean(),
  /** The no-op reason (see SignupGrantNoopReason in services) when `available` is false. */
  reason: z.string().nullable(),
  /** False when the viewing admin may see the action but not run it. */
  permitted: z.boolean(),
});
export type AdminSignupGrantActionState = z.infer<typeof adminSignupGrantActionStateSchema>;

export const adminSignupGrantPendingSchema = z.object({
  hasGrant: z.boolean(),
  /** `package` when the account redeemed a grant package at signup. */
  source: z.enum(['default', 'package']).nullable(),
  stage: z.enum(['pending_email', 'signup', 'unlocked']).nullable(),
  schedule: z
    .object({
      signupCredits: z.number(),
      unlockCredits: z.number(),
      /** Credits paid out of the grant so far. */
      received: z.number(),
      /** Credits the activity drip has paid so far. */
      dripped: z.number(),
      dripCap: z.number(),
      dailyCredits: z.number(),
      /** Still to come from the grant: signup + unlock - received, under the live cap. */
      remaining: z.number(),
      /** Still to come from the drip alone: the live cap minus what it has paid. */
      dripRemaining: z.number(),
    })
    .nullable(),
  /** A tranche waiting on the pool or on review; `credits` is 0 when the amount is not recorded. */
  held: z
    .object({
      reason: z.enum(['budget_exhausted', 'risk_review']).nullable(),
      since: z.string().nullable(),
      credits: z.number(),
    })
    .nullable(),
  /**
   * The signup tranche the grant assessment withheld and nobody has released yet, with why. `queued` is false
   * when the policy could not be read: those accounts are not on the risk review queue. `unlocksAfterPayment`:
   * a verified payment can release it without an admin.
   */
  reviewHold: z
    .object({ queued: z.boolean(), unlocksAfterPayment: z.boolean(), reasons: z.array(z.string()) })
    .nullable(),
  /** Why the assessment paid only part of the signup tranche; null once the grant is fully released. */
  reducedReasons: z.array(z.string()).nullable(),
  /** A payment unlock waiting for its payment to settle. */
  heldUnlock: z.object({ reason: z.string(), releaseAt: z.string() }).nullable(),
  /** A disputed, refunded or fraud-warned payment: only an admin can release more. */
  forfeited: z.object({ cause: z.string(), at: z.string() }).nullable(),
  blocked: z.object({ at: z.string() }).nullable(),
  rewards: z.object({
    queuedCount: z.number(),
    queuedCredits: z.number(),
    pausedCount: z.number(),
    pausedCredits: z.number(),
  }),
  /** UTC day (YYYY-MM-DD) of the latest activity drip payout. */
  lastActivityCreditDay: z.string().nullable(),
  /**
   * The invite the account signed up through, or null without one. `bonusPaid`: null while the invite bonus
   * may still be paid, 0 once settled with nothing paid or when the account can no longer earn it (no grant, a
   * forfeited unlock, a reduced tranche), otherwise the credits paid.
   */
  invite: z.object({ source: z.enum(['referral', 'organization']), bonusPaid: z.number().nullable() }).nullable(),
  actions: z.object({
    releaseHeld: adminSignupGrantActionStateSchema,
    releaseRemaining: adminSignupGrantActionStateSchema,
    block: adminSignupGrantActionStateSchema,
    unblock: adminSignupGrantActionStateSchema,
  }),
});
export type AdminSignupGrantPending = z.infer<typeof adminSignupGrantPendingSchema>;

/** One row of the Invite Center pending list (GET /api/admin/signup-grants/pending). */
export const adminSignupGrantPendingRowSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  createdAt: z.string().nullable(),
  source: z.enum(['default', 'package']).nullable(),
  /** How the account was invited (signupInvite), or null when it signed up without an invite. */
  inviteSource: z.enum(['referral', 'organization']).nullable(),
  stage: z.enum(['pending_email', 'signup', 'unlocked']).nullable(),
  /** `locked`: credits remain but nothing pays them without an unlock or an admin. */
  status: z.enum(['held', 'dripping', 'locked', 'blocked']),
  held: z
    .object({
      reason: z.enum(['budget_exhausted', 'risk_review']).nullable(),
      since: z.string().nullable(),
      credits: z.number(),
    })
    .nullable(),
  blocked: z.object({ at: z.string().nullable() }).nullable(),
  /** Same math as the profile pending card's `schedule.remaining`, under the live drip cap. */
  remaining: z.number(),
  dripRemaining: z.number(),
  rewards: z.object({
    queuedCount: z.number(),
    queuedCredits: z.number(),
    pausedCount: z.number(),
    pausedCredits: z.number(),
  }),
});
export type AdminSignupGrantPendingRow = z.infer<typeof adminSignupGrantPendingRowSchema>;

export const adminSignupGrantPendingListSchema = z.object({
  data: z.array(adminSignupGrantPendingRowSchema),
  nextCursor: z.string().nullable(),
  /** Whether the viewer holds `credits:adjust`, which bulk release needs on top of listing. */
  viewer: z.object({ canRelease: z.boolean() }),
});
export type AdminSignupGrantPendingList = z.infer<typeof adminSignupGrantPendingListSchema>;

/** Each part is null when its read failed, so one bad read blanks one tile rather than the whole header. */
export const adminSignupGrantPendingSummarySchema = z.object({
  exposure: z
    .object({ accountsWithRemaining: z.number(), totalRemaining: z.number(), totalDripRemaining: z.number() })
    .nullable(),
  /** Payable accounts with credits to come that were active in the last `days` days. */
  activity: z.object({ days: z.number(), accounts: z.number(), remaining: z.number() }).nullable(),
  /** Upper bound on today's (UTC `day`) drip: a drip pays only on activity and behind the trickle pool. */
  drip: z.object({ day: z.string(), committed: z.number(), accounts: z.number() }).nullable(),
  trickle: z.object({ day: z.string(), spentToday: z.number(), limit: z.number(), missing: z.boolean() }).nullable(),
  queue: z.object({ held: z.number(), oldestHeldAt: z.string().nullable() }).nullable(),
});
export type AdminSignupGrantPendingSummary = z.infer<typeof adminSignupGrantPendingSummarySchema>;
