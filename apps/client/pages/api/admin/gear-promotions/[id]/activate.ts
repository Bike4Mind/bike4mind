import { ApiKeyScope, EMAIL_CAMPAIGNS_BROAD_SEND } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { promotionTransitionHandler } from '@server/services/gears/promotionAdminRoute';

/**
 * POST /api/admin/gear-promotions/:id/activate
 *
 * Activates a draft bonus. Body: { confirmMaxSpend }, the computed max spend the person typed.
 * Changing a campaign bonus's status commits or stops spend, so it needs email:send.
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_BROAD_SEND },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(promotionTransitionHandler('activate'));

export const config = { api: { externalResolver: true } };

export default handler;
