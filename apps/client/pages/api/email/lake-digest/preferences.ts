import { z } from 'zod';
import { BadRequestError } from '@bike4mind/common';
import { emailPreferencesRepository } from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { buildLakeDigestRecipientContext } from '@bike4mind/server-utils/dataLakes/lakeDigestAccessContext';
import { lakeDigestLinkRateLimit } from '@bike4mind/server-utils/dataLakes/lakeDigestLinkRateLimit';
import {
  LAKE_DIGEST_UNSUBSCRIBE_ALL,
  readLakeDigestUnsubscribeToken,
} from '@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken';
import { listLakeDigestSubscriptions } from '@server/dataLakes/lakeDigest';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

const BodySchema = z.object({ token: z.string().min(1).max(2048) });

/**
 * POST /api/email/lake-digest/preferences - body { token }. Any verified digest token lists that user's
 * lake digest subscriptions; the token's own lake only says which lake the link was for. Read-only.
 * That includes a per-lake token: it lists all of the user's lake digests.
 * A user who is gone or not deliverable gets an empty list. Only a token that fails verification is a 400.
 */
const handler = baseApi({ auth: false })
  .use(csrfProtection())
  .use(lakeDigestLinkRateLimit())
  .post(async (req, res) => {
    const { token } = BodySchema.parse(req.body);
    const scope = readLakeDigestUnsubscribeToken(token);
    if (!scope) throw new BadRequestError('This unsubscribe link is not valid.');

    const linkScope = scope.lakeId === LAKE_DIGEST_UNSUBSCRIBE_ALL ? 'all' : 'lake';
    const linkLakeId = linkScope === 'lake' ? scope.lakeId : null;

    const [recipient] = await userRepository.findDigestRecipientsByIds([scope.userId]);
    if (!recipient) {
      return res.status(200).json({ linkScope, linkLakeId, globallyUnsubscribed: false, subscriptions: [] });
    }

    const [ctx, optedOut] = await Promise.all([
      buildLakeDigestRecipientContext(recipient),
      emailPreferencesRepository.findGloballyUnsubscribedEmails([recipient.email]),
    ]);
    const subscriptions = (await listLakeDigestSubscriptions(recipient.id, ctx)).map(({ dataLakeId, name }) => ({
      dataLakeId,
      name,
    }));
    return res.status(200).json({ linkScope, linkLakeId, globallyUnsubscribed: optedOut.length > 0, subscriptions });
  });

export default handler;
