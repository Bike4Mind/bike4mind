import { ApiKeyScope, EMAIL_CAMPAIGNS_BROAD_SEND } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { promotionTransitionHandler } from '@server/services/gears/promotionAdminRoute';

/**
 * POST /api/admin/gear-promotions/:id/end
 *
 * Ends an active or paused bonus for good.
 * Changing a campaign bonus's status commits or stops spend, so it needs email:send.
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_BROAD_SEND },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(promotionTransitionHandler('end'));

export const config = { api: { externalResolver: true } };

export default handler;
