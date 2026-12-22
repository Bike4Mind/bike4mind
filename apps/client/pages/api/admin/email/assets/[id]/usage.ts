import { isValidObjectId } from 'mongoose';
import { EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { emailAssetRepository } from '@bike4mind/database/models/infra/email/EmailAssetModel';
import { EmailTemplate } from '@bike4mind/database/models/infra/email/EmailTemplateModel';
import type { Request, Response } from 'express';

/**
 * GET counts the email templates whose HTML embeds this image, so the delete dialog can warn before a scheduled
 * send loses it. A substring match on the key is exact enough: every key holds a random UUID.
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
  auth: 'jwtOnly',
}).get(
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.query;
    if (typeof id !== 'string' || !isValidObjectId(id)) return res.status(400).json({ error: 'Invalid image id' });
    const asset = await emailAssetRepository.findById(id);
    if (!asset) return res.status(404).json({ error: 'Image not found' });
    const templateCount = await EmailTemplate.countDocuments({ htmlContent: { $regex: escapeRegex(asset.key) } });
    return res.status(200).json({ templateCount });
  })
);

export default handler;
