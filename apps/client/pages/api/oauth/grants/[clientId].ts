import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { oauthGrantRepository, oauthRefreshTokenRepository } from '@bike4mind/database';
import { logAuthAudit } from '@server/utils/authAudit';
import { creditsSpentInPeriod, monthlySpendPeriod, MonthlySpendCapInputSchema } from '@bike4mind/common';
import { ForbiddenError, NotFoundError, parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';

/**
 * DELETE - revoke one OAuth client grant. The repository scopes the update to req.user.id,
 * so a clientId belonging to another account's grant is indistinguishable from an
 * unknown one (404 either way) and can never be revoked cross-account.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .delete(
    asyncHandler<{}, unknown, unknown, { clientId?: string }>(async (req, res) => {
      // An admin impersonating a user would act on the real customer's grants; refuse it.
      if (req.user.impersonatedBy) throw new ForbiddenError('Cannot manage OAuth grants while impersonating a user.');

      const userId = req.user.id;
      const clientId = req.query.clientId!;

      // A later re-consent clears the grant's revokedAt, so kill the refresh families now rather than
      // relying on the refresh-time grant check alone. Families go first: if this throws, the grant is
      // still live and a retry repeats both, whereas after the grant revoke a retry would 404 and skip it.
      await oauthRefreshTokenRepository.revokeAllForGrant(userId, clientId);
      const revoked = await oauthGrantRepository.revoke(userId, clientId);
      if (!revoked) throw new NotFoundError('OAuth grant not found');

      await logAuthAudit(req, { userId, event: 'oauth_grant_revoked', metadata: { clientId } });
      return res.status(200).json({ revoked: true, clientId });
    })
  )
  .patch(
    /**
     * Set or clear (`null`) the monthly spend cap on the caller's grant to this client: what the client may
     * spend, through its exchange keys and its own connector requests (billing/keyMonthlySpendCap.ts). Session-only, so the client
     * cannot lift its own cap.
     */
    asyncHandler<{}, unknown, unknown, { clientId?: string }>(async (req, res) => {
      if (req.user.impersonatedBy) throw new ForbiddenError('Cannot manage OAuth grants while impersonating a user.');

      const userId = req.user.id;
      const clientId = req.query.clientId!;
      const { monthlySpendCap } = parseOrBadRequest(MonthlySpendCapInputSchema, req.body);

      if (!(await oauthGrantRepository.setMonthlySpendCap(userId, clientId, monthlySpendCap))) {
        throw new NotFoundError('OAuth grant not found');
      }
      req.logger.info('[KEY_SPEND] grant monthly spend cap set', { clientId, monthlySpendCap });
      const state = await oauthGrantRepository.findSpendState(userId, clientId);
      return res.status(200).json({
        clientId,
        monthlySpendCap,
        monthSpentCredits: creditsSpentInPeriod(state?.monthSpend, monthlySpendPeriod(new Date())),
      });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
