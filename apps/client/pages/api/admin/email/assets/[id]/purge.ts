import { isValidObjectId } from 'mongoose';
import { EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { emailAssetRepository } from '@bike4mind/database/models/infra/email/EmailAssetModel';
import { getAppFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { appFileCdnPath, invalidateRouterPaths } from '@bike4mind/server-utils/services/cdn/invalidateRouterCdn';
import { parseAdminActionReason, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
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
    const asset = await emailAssetRepository.findById(id);
    if (!asset) return res.status(404).json({ error: 'Image not found' });

    // Ordered so a failure at any step leaves a hidden, purging record whose object may be gone, never a
    // listed record pointing at a missing object; a retry of the purge is safe from any step. The audit
    // write is strict (adminAuditCatalogue), so a failed audit stops before anything is destroyed.
    await recordAdminActionFromRequest(req, {
      action: 'email.asset.purged',
      target: { kind: 'settings', id: asset.key, displayName: asset.originalName ?? asset.key },
      summary: `permanently deleted email image ${asset.key}`,
      reason,
    });
    await emailAssetRepository.markPurging(id);
    await getAppFilesStorage().deletePermanently(asset.key);
    const cdnPath = appFileCdnPath(asset.key);
    if (cdnPath) await invalidateRouterPaths([cdnPath], { label: 'email-asset', logger: req.logger });
    await emailAssetRepository.deleteById(id);
    req.logger.info('Email image purged', { key: asset.key, userId: req.user.id });
    return res.status(200).json({ ok: true });
  })
);

export default handler;
