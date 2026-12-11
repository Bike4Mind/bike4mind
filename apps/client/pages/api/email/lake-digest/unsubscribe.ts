import { z } from 'zod';
import { BadRequestError } from '@bike4mind/common';
import { lakeDigestSubscriptionRepository } from '@bike4mind/database/models/ai/LakeDigestSubscriptionModel';
import {
  LAKE_DIGEST_UNSUBSCRIBE_ALL,
  readLakeDigestUnsubscribeToken,
} from '@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken';
import { lakeDigestLinkRateLimit } from '@bike4mind/server-utils/dataLakes/lakeDigestLinkRateLimit';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

const BodySchema = z.object({
  token: z.string().min(1).max(2048),
  lakeId: z.string().min(1).max(64).optional(),
  all: z.literal(true).optional(),
});

/**
 * POST /api/email/lake-digest/unsubscribe - body { token, lakeId? | all? }. A verified token stops the
 * digest of `lakeId`, or every digest of the user with `all: true`. With neither, it stops what the
 * link was for: that lake, or every digest when it is an `all` token. Every verified
 * token gets the same 200, whether or not a row was removed, and the response names no address or lake.
 * Any valid token, including a per-lake one, may stop any one of the user's digests or all of them.
 * Only a token that fails verification is a 400. A GET changes nothing.
 */
const handler = baseApi({ auth: false })
  .use(csrfProtection())
  .use(lakeDigestLinkRateLimit())
  .post(async (req, res) => {
    const { token, lakeId, all } = BodySchema.parse(req.body);
    const scope = readLakeDigestUnsubscribeToken(token);
    if (!scope) throw new BadRequestError('This unsubscribe link is not valid.');

    if (all) {
      await lakeDigestSubscriptionRepository.deleteAllForUser(scope.userId);
    } else if (lakeId) {
      await lakeDigestSubscriptionRepository.unsubscribe(scope.userId, lakeId);
    } else if (scope.lakeId === LAKE_DIGEST_UNSUBSCRIBE_ALL) {
      await lakeDigestSubscriptionRepository.deleteAllForUser(scope.userId);
    } else {
      await lakeDigestSubscriptionRepository.unsubscribe(scope.userId, scope.lakeId);
    }
    return res.status(200).json({ success: true });
  });

export default handler;
