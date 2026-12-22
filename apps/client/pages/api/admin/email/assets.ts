import { createHash, randomUUID } from 'crypto';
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
import { emailAssetPublicUrl } from '@bike4mind/server-utils/utils/emailAssetUrl';
import { finishEmailAssetPurge, isStalePurge } from '@server/email/emailAssetPurge';
import { EMAIL_ASSETS_PREFIX } from '@bike4mind/server-utils/utils/emailAssetsPrefix';
import { getAppFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  detectEmailImageType,
  EMAIL_IMAGE_WARN_BYTES,
  emailImageDimensions,
  isCompleteEmailImage,
  isEmailImageMime,
} from '@server/email/emailAssetImage';
import { adminSettingsRepository } from '@bike4mind/database/infra';
import { moderateImageOrThrow } from '@bike4mind/services/llm/imageModerationGate';
import {
  ImageModerationBlockedError,
  ModerationBudgetExceededError,
  RekognitionImageModerationService,
  UnsupportedImageFormatError,
} from '@bike4mind/utils/imageModeration';
import { imageModerationIncidents } from '@bike4mind/server-utils/moderation/imageModerationIncidents';
import { reserveImageModerationCalls } from '@bike4mind/server-utils/s3/imageModerationBudget';
import type { Request, Response } from 'express';

/**
 * GET lists the email image library (newest first, `?product=` filter, `?cursor=` paging).
 *
 * POST uploads an image for use in email templates, records it in the email image library, and returns its
 * public CDN URL. The body is the raw file; Content-Type is the declared type and must match the sniffed
 * bytes. `?product=<slug>` tags the image and `?name=<file name>` keeps its original name. Identical bytes
 * resolve to the existing library image (same key and URL), so a re-upload never stores a second object.
 */

export const MAX_EMAIL_IMAGE_BYTES = 1024 * 1024;

// ms. Well under the 60 s server Lambda timeout (infra/web.ts) so a slow scan still ends in this route's 503.
export const EMAIL_IMAGE_SCAN_DEADLINE_MS = 30_000;

const MAX_ORIGINAL_NAME_LENGTH = 255;

type QueryValue = string | string[] | undefined;

/** Undefined when absent; null when present but not a single valid slug. */
function parseProduct(value: QueryValue): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' && EMAIL_ASSET_PRODUCT_RE.test(value) ? value : null;
}

function parseOriginalName(value: QueryValue): string | null {
  if (typeof value !== 'string') return null;
  const base = value.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_ORIGINAL_NAME_LENGTH);
  return cleaned || null;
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

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000;

const assetResponse = (asset: IEmailAsset, deduped: boolean) => ({
  id: String(asset._id),
  key: asset.key,
  url: emailAssetPublicUrl(asset.key),
  bytes: asset.bytes,
  width: asset.width,
  height: asset.height,
  sizeWarning: asset.bytes > EMAIL_IMAGE_WARN_BYTES,
  deduped,
});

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
      if (body.length === 0) {
        return res.status(400).json({ error: 'Empty upload' });
      }

      const sniffed = detectEmailImageType(body);
      if (!sniffed || sniffed.mime !== declared) {
        return res.status(400).json({ error: 'File contents do not match a PNG, JPEG or GIF image' });
      }
      if (!isCompleteEmailImage(body, sniffed.mime)) {
        return res.status(400).json({ error: 'Image file is incomplete or corrupt' });
      }

      // Objects here are public and permanent, so a scan that cannot run fails the upload (fail closed).
      try {
        await moderateImageOrThrow({
          service: new RekognitionImageModerationService(req.logger, undefined, {
            deadlineMs: EMAIL_IMAGE_SCAN_DEADLINE_MS,
          }),
          enabled: (await adminSettingsRepository.getSettingsValue('ImageModerationEnabled')) ?? true,
          incidents: imageModerationIncidents,
          buffer: body,
          mimeType: sniffed.mime,
          incidentMeta: { userId: req.user.id, provider: 'email-asset', model: 'email-asset', surface: 'upload' },
          logger: req.logger,
          checkOptions: { reserveDetectorCalls: calls => reserveImageModerationCalls(req.user, calls) },
        });
      } catch (err) {
        if (err instanceof ImageModerationBlockedError) {
          return res.status(422).json({ error: 'This image was blocked by content moderation' });
        }
        // The type was already sniffed, so this is Rekognition refusing the image's size or dimensions.
        if (err instanceof UnsupportedImageFormatError) {
          return res
            .status(400)
            .json({ error: 'This image could not be scanned. Try a smaller image with fewer pixels or frames.' });
        }
        if (err instanceof ModerationBudgetExceededError) {
          return res
            .status(429)
            .json({ error: 'You have reached your daily image scanning allowance. Try again tomorrow.' });
        }
        req.logger.error('Email image moderation unavailable; upload refused', { error: err, userId: req.user.id });
        return res.status(503).json({ error: "Images can't be checked right now. Try again in a few minutes." });
      }

      const dims = emailImageDimensions(body, sniffed.mime);
      if (!dims) {
        return res.status(400).json({ error: 'Image file is incomplete or corrupt' });
      }

      const sha256 = createHash('sha256').update(body).digest('hex');
      const audit = (asset: IEmailAsset, deduped: boolean) =>
        recordAdminActionFromRequest(req, {
          action: 'email.asset.uploaded',
          target: { kind: 'settings', id: asset.key, displayName: asset.key },
          summary: `uploaded email image ${asset.key}`,
          details: { contentType: sniffed.mime, bytes: body.length, deduped, product: product ?? null },
        });

      // Identical bytes reuse the library image: same key and URL, tag added, un-hidden, no new object.
      const reuse = async (): Promise<Response | null> => {
        const existing = await emailAssetRepository.findBySha256(sha256);
        if (!existing) return null;
        if (existing.purgingAt && isStalePurge(existing)) {
          // A purge that stopped partway: finish it, then store these bytes as a new image.
          req.logger.warn('Finishing an abandoned email image purge before upload', { key: existing.key });
          await finishEmailAssetPurge(existing, req.logger);
          return null;
        }
        const reused = existing.purgingAt
          ? null
          : await emailAssetRepository.reuseExisting(String(existing._id), product);
        if (!reused) {
          return res.status(409).json({ error: 'This image is being deleted. Try again in a few minutes.' });
        }
        req.logger.info('Email image upload matched an existing library image', {
          key: reused.key,
          userId: req.user.id,
        });
        await audit(reused, true);
        return res.status(200).json(assetResponse(reused, true));
      };

      const reusedResponse = await reuse();
      if (reusedResponse) return reusedResponse;

      const month = new Date().toISOString().slice(0, 7);
      const key = `${EMAIL_ASSETS_PREFIX}newsletters/${month}/${randomUUID()}.${sniffed.ext}`;
      const storage = getAppFilesStorage();
      await storage.upload(body, key, {
        ContentType: sniffed.mime,
        ContentLength: body.length,
        CacheControl: 'public, max-age=31536000, immutable',
      });

      // The record is written only after the object exists, so only a purging record can point at a missing object.
      let asset: IEmailAsset;
      try {
        asset = await emailAssetRepository.create({
          sha256,
          key,
          contentType: sniffed.mime,
          bytes: body.length,
          width: dims.width,
          height: dims.height,
          products: product ? [product] : [],
          originalName,
          uploadedBy: req.user.id,
          actor: 'session',
        });
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
        // A concurrent upload of the same bytes won the unique sha256 index; drop our copy (its URL was never returned).
        await storage
          .deletePermanently(key)
          .catch((deleteErr: unknown) =>
            req.logger.warn('Could not delete a duplicate email image object', { key, error: deleteErr })
          );
        const winner = await reuse();
        if (winner) return winner;
        // The winner can be permanently deleted before we look it up again.
        return res.status(409).json({ error: 'The image library changed during upload. Try uploading again.' });
      }

      req.logger.info('Email image uploaded', { key, bytes: body.length, userId: req.user.id });
      await audit(asset, false);
      return res.status(200).json(assetResponse(asset, false));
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
