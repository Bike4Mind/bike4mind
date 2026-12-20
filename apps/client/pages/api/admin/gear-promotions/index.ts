import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE, EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';
import { CAMPAIGN_CHANNELS } from '@bike4mind/database/models/content/GearPromotionModel';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { z } from 'zod';
import { adminApi } from '@server/middlewares/adminApi';
import {
  CreateGearPromotionSchema,
  createGearPromotion,
  listCampaignPromotions,
} from '@server/services/gears/promotionAdmin';
import { parseBody, promotionAuditTarget } from '@server/services/gears/promotionAdminRoute';

const ListQuerySchema = z.object({ channel: z.enum(CAMPAIGN_CHANNELS), campaignId: z.string().trim().min(1).max(64) });

/**
 * GET  /api/admin/gear-promotions?channel=email&campaignId=<jobId>
 *   A campaign's bonuses in creation order, each with its stats, plus the campaign totals.
 * POST /api/admin/gear-promotions
 *   Creates a draft bonus. The server computes its max spend (pool) and, when omitted, its key.
 *
 * Activation, pause, resume and end are their own routes under [id], behind email:send.
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, POST: EMAIL_CAMPAIGNS_MANAGE },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .get(async (req, res) => {
    const { channel, campaignId } = parseBody(ListQuerySchema, req.query);
    return res.json(await listCampaignPromotions({ channel, id: campaignId }));
  })
  .post(async (req, res) => {
    const input = parseBody(CreateGearPromotionSchema, req.body);
    const created = await createGearPromotion(input, req.user.id);
    await recordAdminActionFromRequest(req, {
      action: 'settings.gear_promotion.created',
      target: promotionAuditTarget(created),
      summary: `created draft campaign bonus ${created.key}`,
      details: {
        campaignRef: created.campaignRef,
        trigger: created.trigger,
        reward: created.reward,
        firstN: created.pool.maxClaims ?? null,
        maxSpend: created.pool.maxCredits ?? null,
        startsAt: created.startsAt,
        endsAt: created.endsAt,
      },
    });
    return res.status(201).json({ id: String(created._id ?? created.id), key: created.key });
  });

export const config = { api: { externalResolver: true } };

export default handler;
