import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE, EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';
import { CAMPAIGN_CHANNELS } from '@bike4mind/database/models/content/GearPromotionModel';
import { gearPromotionCampaignRepository } from '@bike4mind/database/models/content/GearPromotionCampaignModel';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { z } from 'zod';
import { adminApi } from '@server/middlewares/adminApi';
import { CampaignCeilingSchema, setCampaignCeiling } from '@server/services/gears/promotionAdmin';
import { parseBody } from '@server/services/gears/promotionAdminRoute';

const CampaignParamsSchema = z.object({ channel: z.enum(CAMPAIGN_CHANNELS), id: z.string().trim().min(1).max(64) });

/**
 * GET /api/admin/gear-promotions/campaigns/:channel/:id
 * PUT /api/admin/gear-promotions/campaigns/:channel/:id   body { perPersonMaxCredits: number | null }
 *
 * The campaign's per-person ceiling across all its bonuses (null: none). Editable in any state;
 * lowering it never takes back credits already earned, and it must be at least the largest bonus.
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, PUT: EMAIL_CAMPAIGNS_MANAGE },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .get(async (req, res) => {
    const ref = parseBody(CampaignParamsSchema, req.query);
    const row = await gearPromotionCampaignRepository.findByCampaign(ref);
    return res.json({ campaignRef: ref, perPersonMaxCredits: row?.perPersonMaxCredits ?? null });
  })
  .put(async (req, res) => {
    const ref = parseBody(CampaignParamsSchema, req.query);
    const { perPersonMaxCredits } = parseBody(CampaignCeilingSchema, req.body);
    const change = await setCampaignCeiling(ref, perPersonMaxCredits);
    if (change.before !== change.after) {
      await recordAdminActionFromRequest(req, {
        action: 'settings.gear_promotion_campaign.updated',
        target: {
          kind: 'settings',
          id: `${ref.channel}:${ref.id}`,
          displayName: `Campaign ${ref.channel}:${ref.id} bonus ceiling`,
        },
        summary: `set the per-person bonus ceiling of campaign ${ref.channel}:${ref.id}`,
        details: { campaignRef: ref },
        changes: [{ field: 'perPersonMaxCredits', before: change.before, after: change.after }],
      });
    }
    return res.json({ campaignRef: ref, perPersonMaxCredits: change.after });
  });

export const config = { api: { externalResolver: true } };

export default handler;
