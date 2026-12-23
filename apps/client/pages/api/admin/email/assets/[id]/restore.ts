import { isValidObjectId } from 'mongoose';
import { EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { emailAssetRepository } from '@bike4mind/database/models/infra/email/EmailAssetModel';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import type { Request, Response } from 'express';

/** POST puts a hidden image back in the email image library (the Undo of a hide). */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  auth: 'jwtOnly',
}).post(
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.query;
    if (typeof id !== 'string' || !isValidObjectId(id)) return res.status(400).json({ error: 'Invalid image id' });
    const existing = await emailAssetRepository.findById(id);
    if (!existing) return res.status(404).json({ error: 'Image not found' });
    const asset = await emailAssetRepository.restore(id);
    if (!asset) return res.status(409).json({ error: 'This image is being deleted.' });
    await recordAdminActionFromRequest(req, {
      action: 'email.asset.restored',
      target: { kind: 'settings', id: asset.key, displayName: asset.originalName ?? asset.key },
      summary: `restored email image ${asset.key}`,
    });
    return res.status(200).json({ ok: true });
  })
);

export default handler;
