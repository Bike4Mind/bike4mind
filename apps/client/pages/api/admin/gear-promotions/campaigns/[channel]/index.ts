import { ApiKeyScope, EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';
import { CAMPAIGN_CHANNELS } from '@bike4mind/database/models/content/GearPromotionModel';
import { z } from 'zod';
import { adminApi } from '@server/middlewares/adminApi';
import { listChannelPromotions } from '@server/services/gears/promotionAdmin';
import { parseBody } from '@server/services/gears/promotionAdminRoute';

const ChannelParamsSchema = z.object({ channel: z.enum(CAMPAIGN_CHANNELS) });

/**
 * GET /api/admin/gear-promotions/campaigns/:channel
 *
 * Every bonus on the channel across its campaigns, newest window first (capped at
 * PROMOTION_LIST_LIMIT), for the Promotions list in Manage Gears. Read-only.
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
}).get(async (req, res) => {
  const { channel } = parseBody(ChannelParamsSchema, req.query);
  return res.json({ promotions: await listChannelPromotions(channel) });
});

export const config = { api: { externalResolver: true } };

export default handler;
