import { randomUUID } from 'crypto';
import { ApiKeyScope } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { appFileKeyToCdnPath } from '@bike4mind/server-utils/utils/appFileProxy';
import { EMAIL_ASSETS_PREFIX } from '@bike4mind/server-utils/utils/emailAssetsPrefix';
import { getAppFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { detectEmailImageType, isCompleteEmailImage, isEmailImageMime } from '@server/email/emailAssetImage';
import type { Request, Response } from 'express';

/**
 * Uploads an image for use in email templates and returns its public CDN URL. The body is the raw
 * file; Content-Type is the declared type and must match the sniffed bytes. Objects are permanent
 * (sent mail keeps pointing at them), so there is no delete.
 */

export const MAX_EMAIL_IMAGE_BYTES = 1024 * 1024;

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
  adminPermissions: { POST: 'settings:manage' },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  maxBodySize: MAX_EMAIL_IMAGE_BYTES,
}).post(
  asyncHandler(async (req: Request, res: Response) => {
    const declared = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!isEmailImageMime(declared)) {
      return res.status(400).json({ error: 'Only PNG, JPEG, GIF and WebP images are accepted' });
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
      return res.status(400).json({ error: 'File contents do not match a PNG, JPEG, GIF or WebP image' });
    }
    if (!isCompleteEmailImage(body, sniffed.mime)) {
      return res.status(400).json({ error: 'Image file is incomplete or corrupt' });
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
    return res.status(200).json({ key, url: publicUrl(key) });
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
