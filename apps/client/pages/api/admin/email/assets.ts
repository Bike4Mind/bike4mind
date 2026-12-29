import { isValidObjectId } from 'mongoose';
import {
  EMAIL_ASSET_PRODUCT_RE,
  EMAIL_CAMPAIGNS_MANAGE,
  EMAIL_CAMPAIGNS_READ,
  isFullAdmin,
  type EmailAssetListItem,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { emailAssetRepository, type IEmailAsset } from '@bike4mind/database/models/infra/email/EmailAssetModel';
import { campaignSenderOf } from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { emailAssetPublicUrl } from '@bike4mind/server-utils/utils/emailAssetUrl';
import { EMAIL_IMAGE_WARN_BYTES, isEmailImageMime } from '@server/email/emailAssetImage';
import {
  emailAssetResponse,
  MAX_EMAIL_IMAGE_BYTES,
  parseOriginalName,
  uploadEmailAsset,
} from '@server/email/uploadEmailAsset';
import type { Request, Response } from 'express';

/**
 * GET lists the email image library (newest first, `?product=` filter, `?cursor=` paging).
 *
 * POST uploads an image for use in email templates, records it in the email image library, and returns its
 * public CDN URL. The body is the raw file; Content-Type is the declared type and must match the sniffed
 * bytes. `?product=<slug>` tags the image and `?name=<file name>` keeps its original name. Identical bytes
 * resolve to the existing library image (same key and URL), so a re-upload never stores a second object.
 */

export { EMAIL_IMAGE_SCAN_DEADLINE_MS, MAX_EMAIL_IMAGE_BYTES } from '@server/email/uploadEmailAsset';

type QueryValue = string | string[] | undefined;

/** Undefined when absent; null when present but not a single valid slug. */
function parseProduct(value: QueryValue): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' && EMAIL_ASSET_PRODUCT_RE.test(value) ? value : null;
}

export const EMAIL_ASSET_PAGE_DEFAULT = 48;
export const EMAIL_ASSET_PAGE_MAX = 100;

const toListItem = (asset: IEmailAsset): EmailAssetListItem => ({
  id: String(asset._id),
  key: asset.key,
  url: emailAssetPublicUrl(asset.key),
  contentType: asset.contentType,
  bytes: asset.bytes,
  width: asset.width,
  height: asset.height,
  products: asset.products ?? [],
  originalName: asset.originalName ?? null,
  createdAt: new Date(asset.createdAt).toISOString(),
  large: asset.bytes > EMAIL_IMAGE_WARN_BYTES,
  purging: asset.purgingAt != null,
});

type ListQuery = { product?: string; cursor?: string; limit: number };

function parseListQuery(query: Request['query']): ListQuery | string {
  const single = (value: unknown): string | undefined | null =>
    value === undefined ? undefined : typeof value === 'string' ? value : null;
  const product = single(query.product);
  const cursor = single(query.cursor);
  const limit = single(query.limit);
  if (product === null || cursor === null || limit === null) return 'Repeated query parameter';
  const parsed: ListQuery = { limit: EMAIL_ASSET_PAGE_DEFAULT };
  if (product !== undefined && product !== '') {
    if (!EMAIL_ASSET_PRODUCT_RE.test(product)) return 'Invalid product';
    parsed.product = product;
  }
  if (cursor !== undefined && cursor !== '') {
    if (!isValidObjectId(cursor)) return 'Invalid cursor';
    parsed.cursor = cursor;
  }
  if (limit !== undefined && limit !== '') {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > EMAIL_ASSET_PAGE_MAX) return 'Invalid limit';
    parsed.limit = n;
  }
  return parsed;
}

const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, POST: EMAIL_CAMPAIGNS_MANAGE },
  auth: 'jwtOnly',
  maxBodySize: MAX_EMAIL_IMAGE_BYTES,
})
  .get(
    asyncHandler(async (req: Request, res: Response) => {
      const query = parseListQuery(req.query);
      if (typeof query === 'string') return res.status(400).json({ error: query });
      const includePurging = isFullAdmin(req.user);
      const [page, products] = await Promise.all([
        emailAssetRepository.list({ ...query, includePurging }),
        emailAssetRepository.listProducts(includePurging),
      ]);
      return res.status(200).json({ items: page.items.map(toListItem), nextCursor: page.nextCursor, products });
    })
  )
  .post(
    asyncHandler(async (req: Request, res: Response) => {
      const declared = String(req.headers['content-type'] ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!isEmailImageMime(declared)) {
        return res.status(400).json({ error: 'Only PNG, JPEG and GIF images are accepted' });
      }
      const product = parseProduct(req.query.product as QueryValue);
      if (product === null) {
        return res.status(400).json({ error: 'Invalid product' });
      }
      const originalName = parseOriginalName(req.query.name as QueryValue);

      // Hard mid-stream cap so a missing or false Content-Length cannot buffer an unbounded body.
      const chunks: Buffer[] = [];
      let received = 0;
      for await (const chunk of req) {
        const buf = chunk as Buffer;
        received += buf.length;
        if (received > MAX_EMAIL_IMAGE_BYTES) {
          req.destroy();
          return res.status(413).json({ error: 'Image is larger than 1 MB', maxBytes: MAX_EMAIL_IMAGE_BYTES });
        }
        chunks.push(buf);
      }
      const body = Buffer.concat(chunks);
      const result = await uploadEmailAsset(req, {
        body,
        declaredMime: declared,
        product,
        originalName,
        actor: campaignSenderOf(req).actor,
      });
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      return res.status(200).json(emailAssetResponse(result.asset, result.deduped));
    })
  );

// Raw stream: the handler reads and size-caps the bytes itself.
export const config = {
  api: {
    bodyParser: false,
    externalResolver: true,
  },
};

export default handler;
