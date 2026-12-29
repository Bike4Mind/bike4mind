import { z } from 'zod';
import { baseApi } from '@server/middlewares/baseApi';
import { optionalJwtAuth } from '@server/middlewares/optionalJwtAuth';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { isAnalyticsConfigured } from '@bike4mind/server-utils/analytics/emitActiveEvent';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { resolveServerConsent } from '@bike4mind/server-utils/analytics/serverConsent';
import { isProbableBot, readVisitId } from '@server/analytics/visitSession';

/**
 * POST /api/analytics/desktop-download - a click on a desktop app download or on copying its install
 * command (app/utils/desktopDownloadBeacon.ts). Works signed out; a valid Bearer JWT attributes it.
 */

const DESKTOP_DOWNLOAD_RATE_LIMIT = { limit: 30, windowMs: 60 * 1000, bucket: 'analytics-desktop-download' } as const;

const BodySchema = z.strictObject({
  platform: z.enum(['mac', 'windows', 'linux']),
  occurrenceId: z.uuid(),
});

const handler = baseApi({ auth: false, maxBodySize: 1024 })
  .use(rateLimit(DESKTOP_DOWNLOAD_RATE_LIMIT))
  .use(optionalJwtAuth())
  .post(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    if (!isAnalyticsConfigured()) return res.status(204).end();
    if (isProbableBot(req.headers['user-agent'])) return res.status(204).end();
    if (resolveServerConsent(req) !== 'granted') return res.status(204).end();

    const body = BodySchema.safeParse(req.body);
    if (!body.success) return res.status(204).end();

    // Awaited so the send is not cut off when the function is frozen; it never throws.
    await recordRequestFeatureUsed(req, 'desktop_download', {
      ...body.data,
      sessionId: readVisitId(req.headers.cookie),
    });

    return res.status(204).end();
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
