import { z } from 'zod';
import { BadRequestError } from '@bike4mind/common';
import { lakeDigestSubscriptionRepository } from '@bike4mind/database/models/ai/LakeDigestSubscriptionModel';
import {
  LAKE_DIGEST_UNSUBSCRIBE_ALL,
  readLakeDigestUnsubscribeToken,
} from '@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

const BodySchema = z.object({ token: z.string().min(1).max(2048) });

/**
 * POST /api/email/lake-digest/unsubscribe - body { token }. The token from a digest email's link
 * stops that lake's digest, or every digest for the user when it is an `all` token. Every verified
 * token gets the same 200, whether or not a row was removed, and the response names no address or lake.
 * Only a token that fails verification is a 400. A GET changes nothing.
 */
const handler = baseApi({ auth: false })
  .use(csrfProtection())
  .use(rateLimit({ limit: 10, windowMs: 15 * 60 * 1000 }))
  .post(async (req, res) => {
    const { token } = BodySchema.parse(req.body);
    const scope = readLakeDigestUnsubscribeToken(token);
    if (!scope) throw new BadRequestError('This unsubscribe link is not valid.');

    if (scope.lakeId === LAKE_DIGEST_UNSUBSCRIBE_ALL) {
      await lakeDigestSubscriptionRepository.deleteAllForUser(scope.userId);
    } else {
      await lakeDigestSubscriptionRepository.unsubscribe(scope.userId, scope.lakeId);
    }
    return res.status(200).json({ success: true });
  });

export default handler;
