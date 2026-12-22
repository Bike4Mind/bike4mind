import * as z from 'zod';

/**
 * GET /api/admin/users/[userId]/gear-claims: the gear rewards and campaign bonuses a user has claimed, one row
 * per item, for the profile Credits tab. Built by listGearClaims (apps/client/server/services/gears/claimReset.ts).
 */

export const adminGearClaimSchema = z.object({
  kind: z.enum(['gear', 'promotion']),
  key: z.string(),
  title: z.string(),
  /** What the claim credited, or will credit while it is queued. */
  credits: z.number(),
  /** The part of a paid claim's credits that already expired, so a reset leaves it out. Absent when none did. */
  expiredCredits: z.number().optional(),
  /** `reset` when an admin reset the latest claim and the user has not claimed the item again. */
  status: z.enum(['paid', 'queued', 'reset']),
  claimedAt: z.string(),
  resettable: z.boolean(),
  /** Why a paid or queued claim cannot be reset now, or null. */
  blockedReason: z.string().nullable(),
});
export type AdminGearClaim = z.infer<typeof adminGearClaimSchema>;

export const adminGearClaimsSchema = z.object({ claims: z.array(adminGearClaimSchema) });
export type AdminGearClaims = z.infer<typeof adminGearClaimsSchema>;

/** POST /api/admin/users/[userId]/gear-claims/reset. `balance` is the user's balance after the reset. */
export const adminGearClaimResetResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('reset'),
    was: z.enum(['paid', 'queued']),
    creditsTakenBack: z.number(),
    /** The part of the claim that had already expired and was not taken again. Absent when none had. */
    creditsExpired: z.number().optional(),
    balance: z.number(),
  }),
  z.object({ outcome: z.literal('nothing_to_reset') }),
]);
export type AdminGearClaimResetResult = z.infer<typeof adminGearClaimResetResultSchema>;
