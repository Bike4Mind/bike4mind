import { z } from 'zod';
import { BadRequestError, LAKE_DIGEST_UNSUBSCRIBE_PATH } from '@bike4mind/common';
import { lakeDigestSubscriptionRepository } from '@bike4mind/database/models/ai/LakeDigestSubscriptionModel';
import { readLakeDigestUnsubscribeToken } from '@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken';
import { lakeDigestLinkRateLimit } from '@bike4mind/server-utils/dataLakes/lakeDigestLinkRateLimit';
import { baseApi } from '@server/middlewares/baseApi';

const QuerySchema = z.object({ token: z.string().min(1).max(2048) });

/**
 * POST /api/email/lake-digest/one-click?token=... - the RFC 8058 target of the digest's List-Unsubscribe
 * header. Mail providers POST `List-Unsubscribe=One-Click` from their servers, with no cookie, Origin or
 * Referer, so there is no CSRF check: the signed token in the URL is the authorization. A verified token
 * stops every lake digest of its user, which is what a mail client's Unsubscribe button promises. A GET (a
 * client without one-click support opening the URL) changes nothing and redirects to the confirm page.
 * The in-email links use ./unsubscribe.ts instead.
 */
const handler = baseApi({ auth: false })
  .use(lakeDigestLinkRateLimit())
  .post(async (req, res) => {
    const parsed = QuerySchema.safeParse(req.query);
    const scope = parsed.success ? readLakeDigestUnsubscribeToken(parsed.data.token) : null;
    if (!scope) throw new BadRequestError('This unsubscribe link is not valid.');
    await lakeDigestSubscriptionRepository.deleteAllForUser(scope.userId);
    return res.status(200).end();
  })
  .get((req, res) => {
    const parsed = QuerySchema.safeParse(req.query);
    const fragment = parsed.success ? `#token=${encodeURIComponent(parsed.data.token)}` : '';
    return res.redirect(303, `${LAKE_DIGEST_UNSUBSCRIBE_PATH}${fragment}`);
  });

export default handler;
