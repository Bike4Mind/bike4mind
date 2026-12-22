import * as z from 'zod';
import { adminGearClaimResetResultSchema, BadRequestError } from '@bike4mind/common';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { GEAR_KEYS } from '@client/lib/gears/keys';
import { GEAR_PROMOTION_KEY_PATTERN } from '@client/lib/gears/promotion';
import { readSignupGrantAdminAction } from '@server/credits/signupGrantAdminAction';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';
import { resetGearClaim } from '@server/services/gears/claimReset';
import { respond } from '@server/utils/respond';

// Exactly one item, by exact key. readSignupGrantAdminAction has already validated `reason`.
const BodySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('gear'), key: z.enum(GEAR_KEYS), reason: z.string() }),
  z.strictObject({
    kind: z.literal('promotion'),
    key: z.string().regex(GEAR_PROMOTION_KEY_PATTERN),
    reason: z.string(),
  }),
]);

/**
 * POST /api/admin/users/[userId]/gear-claims/reset: resets one claim of one user, so the user can claim the item
 * again. A claim with nothing to reset is a 200 `nothing_to_reset` and writes no audit entry.
 */
const handler = adminApi({ auth: 'jwtOnly', adminPermissions: { POST: 'gears:reset_claims' } })
  .use(csrfProtection())
  .post(async (req, res) => {
    const { userId, reason, target } = await readSignupGrantAdminAction(
      req,
      'user.gear_claim.reset',
      'reset gear claims of'
    );
    const body = BodySchema.safeParse(req.body);
    if (!body.success) throw new BadRequestError('Name one claim: a kind (gear or promotion) and its key');
    const item =
      body.data.kind === 'gear'
        ? { kind: body.data.kind, key: body.data.key }
        : { kind: body.data.kind, key: body.data.key };

    const result = await resetGearClaim({
      userId,
      item,
      actorId: req.user!.impersonatedBy ?? req.user!.id,
      reason,
      audit: async ({ was, creditsTakenBack, resetId, creditTransactionId }) => {
        await recordAdminActionFromRequest(req, {
          action: 'user.gear_claim.reset',
          target,
          summary: `reset ${item.kind === 'gear' ? 'gear reward' : 'campaign bonus'} claim ${item.key}`,
          reason,
          details: { ...item, was, creditsTakenBack, resetId },
          related: creditTransactionId ? { creditTransactionId } : undefined,
        });
      },
    });
    return respond(res, adminGearClaimResetResultSchema, result);
  });

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '32kb' } } };
export default handler;
