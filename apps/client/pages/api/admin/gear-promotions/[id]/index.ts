import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { campaignSenderOf } from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { adminApi } from '@server/middlewares/adminApi';
import {
  UpdateGearPromotionSchema,
  removeGearPromotion,
  updateGearPromotion,
} from '@server/services/gears/promotionAdmin';
import { auditPromotionChange, parseBody, promotionAuditTarget } from '@server/services/gears/promotionAdminRoute';

/**
 * PATCH  /api/admin/gear-promotions/:id
 *   Edits a bonus. A draft takes any field; a running (active or paused) one only a later Ends, a
 *   first-N no lower than its claims, and its texts (409 gear_promotion_field_locked otherwise).
 *   Raising a running bonus's max spend also needs email:send, and is audited strictly in its transaction.
 * DELETE /api/admin/gear-promotions/:id
 *   Removes a draft. A bonus that ran is ended instead, so its claims keep their record.
 */
const handler = adminApi({
  adminPermissions: { PATCH: EMAIL_CAMPAIGNS_MANAGE, DELETE: EMAIL_CAMPAIGNS_MANAGE },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .patch(async (req, res) => {
    const { id } = req.query as { id: string };
    const patch = parseBody(UpdateGearPromotionSchema, req.body);
    const change = await updateGearPromotion(id, patch, campaignSenderOf(req), raise =>
      auditPromotionChange(req, 'settings.gear_promotion.max_spend_raised', 'raised max spend of', raise)
    );
    if (change.after !== change.before && !change.raisedMaxSpend) {
      await auditPromotionChange(req, 'settings.gear_promotion.updated', 'updated', change);
    }
    return res.json({
      id,
      key: change.after.key,
      status: change.after.status,
      maxSpend: change.after.pool.maxCredits ?? null,
    });
  })
  .delete(async (req, res) => {
    const { id } = req.query as { id: string };
    const removed = await removeGearPromotion(id);
    await recordAdminActionFromRequest(req, {
      action: 'settings.gear_promotion.removed',
      target: promotionAuditTarget(removed),
      summary: `removed draft campaign bonus ${removed.key}`,
      details: { campaignRef: removed.campaignRef, trigger: removed.trigger, reward: removed.reward },
    });
    return res.status(204).end();
  });

export const config = { api: { externalResolver: true } };

export default handler;
