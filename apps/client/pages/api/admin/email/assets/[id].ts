import { isValidObjectId } from 'mongoose';
import { EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { emailAssetRepository } from '@bike4mind/database/models/infra/email/EmailAssetModel';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import type { Request, Response } from 'express';

/** DELETE hides an image from the email image library. The object keeps serving, so sent emails still render. */
const handler = adminApi({
  adminPermissions: { DELETE: EMAIL_CAMPAIGNS_MANAGE },
  auth: 'jwtOnly',
}).delete(
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.query;
    if (typeof id !== 'string' || !isValidObjectId(id)) return res.status(400).json({ error: 'Invalid image id' });
    const asset = await emailAssetRepository.hide(id);
    if (!asset) return res.status(404).json({ error: 'Image not found' });
    await recordAdminActionFromRequest(req, {
      action: 'email.asset.hidden',
      target: { kind: 'settings', id: asset.key, displayName: asset.originalName ?? asset.key },
      summary: `hid email image ${asset.key}`,
    });
    return res.status(200).json({ ok: true });
  })
);

export default handler;
