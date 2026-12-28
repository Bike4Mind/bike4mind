import { ApiKeyScope, confirmedStillActiveSchema } from '@bike4mind/common';
import { shadowDetectionRepository } from '@bike4mind/database';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { adminApi } from '@server/middlewares/adminApi';
import { respond } from '@server/utils/respond';

const ONE_MINUTE_MS = 60_000;
const STILL_ACTIVE_RATE_LIMIT = 60;

/**
 * Accounts still active in recently confirmed detections, for the notice, row chips and "Keep active"
 * controls on the admin Detections page. Read-only.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { GET: 'support:read' },
})
  .use(
    rateLimit({
      limit: STILL_ACTIVE_RATE_LIMIT,
      windowMs: ONE_MINUTE_MS,
      bucket: 'admin-shadow-detection-still-active',
    })
  )
  .get(
    asyncHandler(async (_req, res) => {
      respond(res, confirmedStillActiveSchema, await shadowDetectionRepository.findConfirmedStillActive());
    })
  );

export const config = { api: { externalResolver: true } };
export default handler;
