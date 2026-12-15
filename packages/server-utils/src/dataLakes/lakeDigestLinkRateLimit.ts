import type { Request } from 'express';
import { getClientIp } from '../utils/ip';
import { rateLimit } from '../middlewares/rateLimit';
import { readLakeDigestUnsubscribeToken } from './lakeDigestUnsubscribeToken';

const LAKE_DIGEST_LINK_BUCKET = 'lake-digest-link';

/**
 * Client IP plus the verified token's user, so a token holder cannot spend another client's allowance; IP alone when the token does not verify.
 * The token is in the body, or in the query for the one-click route.
 */
export const lakeDigestLinkRateLimitSubject = (req: Request): string => {
  const token = (req.body as { token?: unknown } | undefined)?.token ?? req.query?.token;
  const scope = typeof token === 'string' ? readLakeDigestUnsubscribeToken(token) : null;
  const ip = getClientIp(req);
  return scope ? `${ip}:${scope.userId}` : ip;
};

/** One shared bucket for the preferences, unsubscribe and one-click routes behind a digest email link. */
export const lakeDigestLinkRateLimit = () =>
  rateLimit({
    limit: 30,
    windowMs: 15 * 60 * 1000,
    bucket: LAKE_DIGEST_LINK_BUCKET,
    subject: lakeDigestLinkRateLimitSubject,
  });
