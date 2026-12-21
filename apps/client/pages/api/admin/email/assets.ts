import { randomUUID } from 'crypto';
import { EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { appFileKeyToCdnPath } from '@bike4mind/server-utils/utils/appFileProxy';
import { EMAIL_ASSETS_PREFIX } from '@bike4mind/server-utils/utils/emailAssetsPrefix';
import { getAppFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  detectEmailImageType,
  EMAIL_IMAGE_WARN_BYTES,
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
 * Uploads an image for use in email templates and returns its public CDN URL. The body is the raw
 * file; Content-Type is the declared type and must match the sniffed bytes. Objects are permanent
 * (sent mail keeps pointing at them), so there is no delete.
 */

export const MAX_EMAIL_IMAGE_BYTES = 1024 * 1024;

// ms. Well under the 60 s server Lambda timeout (infra/web.ts) so a slow scan still ends in this route's 503.
export const EMAIL_IMAGE_SCAN_DEADLINE_MS = 30_000;

function publicUrl(key: string): string {
  const cdnBase = (process.env.NEXT_PUBLIC_CDN_URL || '').replace(/\/+$/, '');
  const url = `${cdnBase}/${appFileKeyToCdnPath(key)}`;
  // Self-host and personal dev stages use a relative CDN base; an email needs an absolute URL.
  try {
    return new URL(url, process.env.APP_URL).toString();
  } catch {
    return url;
  }
}

const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  auth: 'jwtOnly',
  maxBodySize: MAX_EMAIL_IMAGE_BYTES,
}).post(
  asyncHandler(async (req: Request, res: Response) => {
    const declared = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!isEmailImageMime(declared)) {
      return res.status(400).json({ error: 'Only PNG, JPEG and GIF images are accepted' });
    }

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

    const month = new Date().toISOString().slice(0, 7);
    const key = `${EMAIL_ASSETS_PREFIX}newsletters/${month}/${randomUUID()}.${sniffed.ext}`;
    await getAppFilesStorage().upload(body, key, {
      ContentType: sniffed.mime,
      ContentLength: body.length,
      CacheControl: 'public, max-age=31536000, immutable',
    });

    req.logger.info('Email image uploaded', { key, bytes: body.length, userId: req.user.id });
    await recordAdminActionFromRequest(req, {
      action: 'email.asset.uploaded',
      target: { kind: 'settings', id: key, displayName: key },
      summary: `uploaded email image ${key}`,
      details: { contentType: sniffed.mime, bytes: body.length },
    });
    return res
      .status(200)
      .json({ key, url: publicUrl(key), bytes: body.length, sizeWarning: body.length > EMAIL_IMAGE_WARN_BYTES });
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
