import { z } from 'zod';
import { ApiKeyScope, EMAIL_ASSET_PRODUCT_RE, EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import {
  emailAssetResponse,
  MAX_EMAIL_IMAGE_BYTES,
  parseOriginalName,
  uploadEmailAsset,
} from '@server/email/uploadEmailAsset';
import type { Request, Response } from 'express';

/**
 * POST adds an image to the email image library from an `admin:*` or `email-campaigns:write` API key (or a
 * session), as JSON `{ fileName, product?, contentBase64 }`. Same pipeline as the raw-body admin upload in
 * ../assets.ts; answers 201 for a new image and 200 when identical bytes resolve to an existing one, which also
 * un-hides that image if it was hidden from the library.
 */

/** Longest base64 string that can decode to MAX_EMAIL_IMAGE_BYTES. */
export const MAX_EMAIL_IMAGE_BASE64_LENGTH = 4 * Math.ceil(MAX_EMAIL_IMAGE_BYTES / 3);

// ~1.4 MB of base64 plus the JSON around it. Must equal bodyParser.sizeLimit below ('1.5mb' is 1.5 * 1024 * 1024),
// which is the only cap a chunked request without content-length meets.
const MAX_JSON_BODY_BYTES = 1.5 * 1024 * 1024;

// Buffer.from(_, 'base64') silently skips characters outside the alphabet, so the shape is checked first.
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const UploadBodySchema = z.object({
  fileName: z.string().min(1).max(255),
  product: z.string().regex(EMAIL_ASSET_PRODUCT_RE).optional(),
  // No max here: an oversize image is a 413, not a 400.
  contentBase64: z.string().min(1),
});

const tooLarge = (res: Response) =>
  res.status(413).json({ error: 'Image is larger than 1 MB', maxBytes: MAX_EMAIL_IMAGE_BYTES });

const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
  maxBodySize: MAX_JSON_BODY_BYTES,
}).post(
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = UploadBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Body must be { fileName, product?, contentBase64 }' });
    }
    const { fileName, product, contentBase64 } = parsed.data;
    if (contentBase64.length > MAX_EMAIL_IMAGE_BASE64_LENGTH) return tooLarge(res);
    if (contentBase64.length % 4 !== 0 || !BASE64_RE.test(contentBase64)) {
      return res.status(400).json({
        error: 'contentBase64 must be standard base64 on one line (no data: URL prefix, line breaks or spaces)',
      });
    }
    const body = Buffer.from(contentBase64, 'base64');
    if (body.length > MAX_EMAIL_IMAGE_BYTES) return tooLarge(res);

    const result = await uploadEmailAsset(req, {
      body,
      product,
      originalName: parseOriginalName(fileName),
      actor: req.apiKeyInfo ? 'apiKey' : 'session',
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    return res.status(result.deduped ? 200 : 201).json(emailAssetResponse(result.asset, result.deduped));
  })
);

export const config = {
  api: {
    externalResolver: true,
    bodyParser: { sizeLimit: '1.5mb' },
  },
};

export default handler;
