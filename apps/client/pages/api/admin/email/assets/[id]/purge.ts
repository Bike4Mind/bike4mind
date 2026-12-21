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
    const existing = await emailAssetRepository.findById(id);
    if (!existing) return res.status(404).json({ error: 'Image not found' });
    // A mark authorizes later crash recovery. Write the strict audit before marking so failed
    // or interrupted audits cannot leave an image eligible for deletion.
    await recordAdminActionFromRequest(req, {
      action: 'email.asset.purged',
      target: { kind: 'settings', id: existing.key, displayName: existing.originalName ?? existing.key },
      summary: `requested permanent deletion of email image ${existing.key}`,
      reason,
    });
    const asset = await emailAssetRepository.markPurging(id, new Date());
    if (!asset) return res.status(404).json({ error: 'Image not found' });
    await finishEmailAssetPurge(asset, req.logger);
    req.logger.info('Email image purged', { key: asset.key, userId: req.user.id });
    return res.status(200).json({ ok: true });
  })
);

export default handler;
