import { createHash, randomUUID } from 'crypto';
import type { EmailAssetActor } from '@bike4mind/common';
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
  type EmailImageMime,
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
import type { Request } from 'express';

/**
 * Stores an email library image after sniffing, moderation and sha256 dedupe, and audits it. Shared by the
 * raw-body admin upload route (../../pages/api/admin/email/assets.ts) and the base64 JSON route that also accepts
 * API keys (../../pages/api/admin/email/assets/upload.ts); each maps the result to its own response.
 */

export const MAX_EMAIL_IMAGE_BYTES = 1024 * 1024;

// ms. Well under the 60 s server Lambda timeout (infra/web.ts) so a slow scan still ends in the caller's 503.
export const EMAIL_IMAGE_SCAN_DEADLINE_MS = 30_000;

const MAX_ORIGINAL_NAME_LENGTH = 255;

export function parseOriginalName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const base = value.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_ORIGINAL_NAME_LENGTH);
  return cleaned || null;
}

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000;

export const emailAssetResponse = (asset: IEmailAsset, deduped: boolean) => ({
  id: String(asset._id),
  key: asset.key,
  url: emailAssetPublicUrl(asset.key),
  bytes: asset.bytes,
  width: asset.width,
  height: asset.height,
  sizeWarning: asset.bytes > EMAIL_IMAGE_WARN_BYTES,
  deduped,
});

export type UploadEmailAssetInput = {
  body: Buffer;
  /** When set, the sniffed type must match it; when absent the sniffed bytes alone decide. */
  declaredMime?: EmailImageMime;
  product?: string;
  originalName: string | null;
  actor: EmailAssetActor;
};

export type UploadEmailAssetResult =
  | { ok: true; asset: IEmailAsset; deduped: boolean }
  | { ok: false; status: 400 | 409 | 422 | 429 | 503; error: string };

const fail = (status: 400 | 409 | 422 | 429 | 503, error: string): UploadEmailAssetResult => ({
  ok: false,
  status,
  error,
});

export async function uploadEmailAsset(req: Request, input: UploadEmailAssetInput): Promise<UploadEmailAssetResult> {
  const { body, declaredMime, product, originalName, actor } = input;
  if (body.length === 0) return fail(400, 'Empty upload');

  const sniffed = detectEmailImageType(body);
  if (!sniffed || (declaredMime !== undefined && sniffed.mime !== declaredMime)) {
    return fail(400, 'File contents do not match a PNG, JPEG or GIF image');
  }
  if (!isCompleteEmailImage(body, sniffed.mime)) {
    return fail(400, 'Image file is incomplete or corrupt');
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
      return fail(422, 'This image was blocked by content moderation');
    }
    // The type was already sniffed, so this is Rekognition refusing the image's size or dimensions.
    if (err instanceof UnsupportedImageFormatError) {
      return fail(400, 'This image could not be scanned. Try a smaller image with fewer pixels or frames.');
    }
    if (err instanceof ModerationBudgetExceededError) {
      return fail(429, 'You have reached your daily image scanning allowance. Try again tomorrow.');
    }
    req.logger.error('Email image moderation unavailable; upload refused', { error: err, userId: req.user.id });
    return fail(503, "Images can't be checked right now. Try again in a few minutes.");
  }

  const dims = emailImageDimensions(body, sniffed.mime);
  if (!dims) return fail(400, 'Image file is incomplete or corrupt');

  const sha256 = createHash('sha256').update(body).digest('hex');
  const audit = (asset: IEmailAsset, deduped: boolean) =>
    recordAdminActionFromRequest(req, {
      action: 'email.asset.uploaded',
      target: { kind: 'settings', id: asset.key, displayName: asset.key },
      summary: `uploaded email image ${asset.key}`,
      details: { contentType: sniffed.mime, bytes: body.length, deduped, product: product ?? null, actor },
    });

  // Identical bytes reuse the library image: same key and URL, tag added, un-hidden, no new object.
  const reuse = async (): Promise<UploadEmailAssetResult | null> => {
    const existing = await emailAssetRepository.findBySha256(sha256);
    if (!existing) return null;
    if (existing.purgingAt && isStalePurge(existing)) {
      // A purge that stopped partway: finish it, then store these bytes as a new image.
      req.logger.warn('Finishing an abandoned email image purge before upload', { key: existing.key });
      await finishEmailAssetPurge(existing, req.logger);
      return null;
    }
    const reused = existing.purgingAt ? null : await emailAssetRepository.reuseExisting(String(existing._id), product);
    if (!reused) return fail(409, 'This image is being deleted. Try again in a few minutes.');
    req.logger.info('Email image upload matched an existing library image', {
      key: reused.key,
      userId: req.user.id,
    });
    await audit(reused, true);
    return { ok: true, asset: reused, deduped: true };
  };

  const reused = await reuse();
  if (reused) return reused;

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
      actor,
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
    return fail(409, 'The image library changed during upload. Try uploading again.');
  }

  req.logger.info('Email image uploaded', { key, bytes: body.length, userId: req.user.id });
  await audit(asset, false);
  return { ok: true, asset, deduped: false };
}
