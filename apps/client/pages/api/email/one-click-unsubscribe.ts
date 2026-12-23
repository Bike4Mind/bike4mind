import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { BadRequestError } from '@bike4mind/common';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { emailJobRepository } from '@bike4mind/database/models/infra/email/EmailJobModel';
import { emailPreferencesRepository } from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { campaignUnsubscribePageUrl } from '@bike4mind/server-utils/email/campaignUnsubscribe';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { getClientIp } from '@bike4mind/server-utils/utils/ip';
import { Logger } from '@bike4mind/observability';
import { baseApi } from '@server/middlewares/baseApi';

const QuerySchema = z.object({ token: z.string().min(1).max(256) });

const tokenOf = (req: { query?: unknown }) => {
  const parsed = QuerySchema.safeParse(req.query);
  return parsed.success ? parsed.data.token : undefined;
};

// Per client IP and token: providers POST from shared IPs, so an IP-only bucket would throttle a whole
// mailbox provider during a campaign. The token is hashed so it is not stored in the bucket key.
const oneClickRateLimitSubject = (req: Request): string => {
  const token = tokenOf(req);
  const ip = getClientIp(req);
  return token ? `${ip}:${createHash('sha256').update(token).digest('hex').slice(0, 32)}` : ip;
};

/**
 * POST /api/email/one-click-unsubscribe?token=... - the RFC 8058 target of a campaign email's List-Unsubscribe
 * header (packages/server-utils/src/email/campaignUnsubscribe.ts). Mail providers POST
 * `List-Unsubscribe=One-Click` from their servers with no cookie, Origin or Referer, so there is no CSRF check:
 * the attempt's tracking token is the authorization. It unsubscribes the recipient from the campaign's category,
 * the same suppression the orchestrator applies, and a repeated POST is a no-op that answers 200 again. A GET (a
 * client without one-click support opening the URL) changes nothing and redirects to the unsubscribe page.
 */
const handler = baseApi({ auth: false })
  .use(
    rateLimit({
      limit: 10,
      windowMs: 15 * 60 * 1000,
      bucket: 'email-one-click-unsubscribe',
      subject: oneClickRateLimitSubject,
    })
  )
  .post(async (req, res) => {
    const token = tokenOf(req);
    const attempt = token ? await emailSendAttemptRepository.findByTrackingToken(token) : null;
    if (!attempt) throw new BadRequestError('This unsubscribe link is not valid.');

    const job = await emailJobRepository.findById(attempt.jobId);
    if (job?.category) {
      await emailPreferencesRepository.unsubscribeFromCategory(attempt.recipientEmail, job.category, attempt.id);
    } else {
      // The campaign is gone, so its category is unknown; stop every campaign rather than ignore the request.
      Logger.warn('One-click unsubscribe for a deleted campaign: unsubscribing the recipient from all campaigns');
      await emailPreferencesRepository.globalUnsubscribe(attempt.recipientEmail, attempt.id);
    }
    return res.status(200).end();
  })
  .get((req, res) => {
    const token = tokenOf(req);
    const target = token ? campaignUnsubscribePageUrl('', encodeURIComponent(token)) : '/email/unsubscribe';
    return res.redirect(303, target);
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
