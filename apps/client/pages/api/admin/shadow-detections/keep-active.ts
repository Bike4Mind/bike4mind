import { ApiKeyScope, detectionKeepActiveRequestSchema, detectionKeepActiveResponseSchema } from '@bike4mind/common';
import { detectionKeepActiveRepository, userRepository, withTransaction } from '@bike4mind/database';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import {
  isSelfOrImpersonator,
  parseAdminActionReason,
  recordAdminActionFromRequest,
  SELF_ADMIN_ACTION_MESSAGE,
} from '@bike4mind/server-utils/utils/adminAudit';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { adminApi } from '@server/middlewares/adminApi';
import { respond } from '@server/utils/respond';

const ONE_MINUTE_MS = 60_000;
const KEEP_ACTIVE_RATE_LIMIT = 60;

/**
 * Records that an account named in a confirmed detection may stay active, or undoes that. It only
 * changes what the still-active count includes; the account itself is never touched. The decision and
 * its audit entry commit together.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { POST: 'users:moderate' },
})
  .use(
    rateLimit({
      limit: KEEP_ACTIVE_RATE_LIMIT,
      windowMs: ONE_MINUTE_MS,
      bucket: 'admin-shadow-detection-keep-active',
    })
  )
  .post(
    asyncHandler(async (req, res) => {
      const parsed = detectionKeepActiveRequestSchema.safeParse(req.body);
      if (!parsed.success) throw new BadRequestError('Expected an account and whether to keep it active or undo that');
      const request = parsed.data;
      const reason = request.action === 'keep' ? parseAdminActionReason(request.reason) : undefined;
      if (isSelfOrImpersonator(req.user, request.userId)) throw new ForbiddenError(SELF_ADMIN_ACTION_MESSAGE);
      // Stored ids are lower case; a case variant must not become a second record.
      const userId = request.userId.toLowerCase();
      const user = await userRepository.findById(userId);
      if (!user) throw new NotFoundError('Account not found');

      const target = { kind: 'user' as const, id: userId, displayName: user.name || user.username || userId };
      const changed = await withTransaction(async () => {
        if (request.action === 'keep') {
          if (!(await detectionKeepActiveRepository.keep(userId, req.user.id))) return false;
          await recordAdminActionFromRequest(req, {
            action: 'security.detection.account_kept_active',
            target,
            summary: 'kept an account in a confirmed detection active',
            reason,
          });
          return true;
        }
        if (!(await detectionKeepActiveRepository.undo(userId))) return false;
        await recordAdminActionFromRequest(req, {
          action: 'security.detection.account_kept_active_undone',
          target,
          summary: 'no longer keeps an account in a confirmed detection active',
        });
        return true;
      });
      respond(res, detectionKeepActiveResponseSchema, { changed });
    })
  );

export const config = { api: { externalResolver: true } };
export default handler;
