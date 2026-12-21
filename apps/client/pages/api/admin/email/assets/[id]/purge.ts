import { isValidObjectId } from 'mongoose';
import { EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { emailAssetRepository } from '@bike4mind/database/models/infra/email/EmailAssetModel';
import { parseAdminActionReason, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { finishEmailAssetPurge } from '@server/email/emailAssetPurge';
import type { Request, Response } from 'express';

/**
 * POST permanently deletes an email image: its object, its CDN copy and its library record. Full admins only;
 * any email that already embeds the URL shows a broken image afterwards.
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  fullAdminMethods: ['POST'],
  auth: 'jwtOnly',
}).post(
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.query;
    if (typeof id !== 'string' || !isValidObjectId(id)) return res.status(400).json({ error: 'Invalid image id' });
    const reason = parseAdminActionReason((req.body as { reason?: unknown } | undefined)?.reason);
    // Marked first, so no upload of the same bytes can reuse the image once this request has claimed it. A
    // failed audit or object delete releases the mark, so the image is back in the library to retry. A failure
    // after the object is gone leaves a hidden, purging record that the next upload of the same bytes finishes
    // once it is stale.
    const purgingAt = new Date();
    const asset = await emailAssetRepository.markPurging(id, purgingAt);
    if (!asset) return res.status(404).json({ error: 'Image not found' });
    try {
      await recordAdminActionFromRequest(req, {
        action: 'email.asset.purged',
        target: { kind: 'settings', id: asset.key, displayName: asset.originalName ?? asset.key },
        summary: `permanently deleted email image ${asset.key}`,
        reason,
      });
    } catch (err) {
      await emailAssetRepository.releasePurge(id, purgingAt, asset);
      throw err;
    }
    await finishEmailAssetPurge(asset, req.logger, () => emailAssetRepository.releasePurge(id, purgingAt, asset));
    req.logger.info('Email image purged', { key: asset.key, userId: req.user.id });
    return res.status(200).json({ ok: true });
  })
);

export default handler;
