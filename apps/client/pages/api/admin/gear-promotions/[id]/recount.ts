import { ApiKeyScope, EMAIL_CAMPAIGNS_BROAD_SEND } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { promotionRecountHandler } from '@server/services/gears/promotionAdminRoute';

/**
 * POST /api/admin/gear-promotions/:id/recount
 *
 * Re-counts an active or paused bonus's recipients and sets its max spend to recipients x bonus.
 * Body: { confirmMaxSpend }, the re-counted max spend the person typed; a mismatch is a 400 carrying
 * `maxSpend` and `recipients`. It can raise committed spend, so it needs email:send and a person.
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_BROAD_SEND },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(promotionRecountHandler);

export const config = { api: { externalResolver: true } };

export default handler;
