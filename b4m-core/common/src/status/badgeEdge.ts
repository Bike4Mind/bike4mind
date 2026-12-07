// Serialized with .toString() into the status site's viewer-response CloudFront function
// (infra/statusSite.ts): no imports and no free names, and only syntax cloudfront-js-2.0 runs.

export const BADGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";
// Must stay in sync with UNKNOWN_BADGE_KEY in packages/server-utils/src/status/publish/types.ts.
export const UNKNOWN_BADGE_PATH = '/data/v1/ecosystem/badges/_unknown.svg';
/** STATUS_HARD_STALE_AFTER_SECONDS, for a badge without hard-stale metadata; the edge cannot import it. */
export const BADGE_HARD_STALE_SECONDS = 900;

type EdgeHeaders = Record<string, { value: string } | undefined>;
export interface BadgeEdgeEvent {
  request: { uri: string };
  response: { statusCode: number; statusDescription?: string; headers: EdgeHeaders };
}

/**
 * Locks every response it runs on (badges and the product unfurl stubs) down to an inert document, and
 * redirects a product badge whose generated-at metadata is missing, unparseable or older than its
 * hard-stale threshold (the hard-stale-after-seconds metadata, else 900) to the unknown badge, so a stopped
 * publisher cannot leave a cached green badge up. A badge loses its validators, so a browser refetches
 * rather than revalidating to a 304 this check would not see; a 304 still gets the check.
 */
export function badgeEdgeResponse(event: BadgeEdgeEvent, nowMs: number): BadgeEdgeEvent['response'] {
  const csp = "default-src 'none'; style-src 'unsafe-inline'";
  const unknownPath = '/data/v1/ecosystem/badges/_unknown.svg';
  const isBadge = event.request.uri.indexOf('/data/v1/ecosystem/badges/') === 0;
  const response = event.response;
  response.headers['content-security-policy'] = { value: csp };
  response.headers['x-content-type-options'] = { value: 'nosniff' };
  if (!isBadge || event.request.uri === unknownPath) return response;
  if (response.statusCode !== 200 && response.statusCode !== 304) return response;
  delete response.headers['etag'];
  delete response.headers['last-modified'];
  const stamp = response.headers['x-amz-meta-generated-at'];
  const ageSeconds = stamp ? (nowMs - Date.parse(stamp.value)) / 1000 : NaN;
  const limitHeader = response.headers['x-amz-meta-hard-stale-after-seconds'];
  const limit = limitHeader ? Number(limitHeader.value) : NaN;
  const hardStaleAfter = isFinite(limit) && limit > 0 ? limit : 900;
  if (isFinite(ageSeconds) && ageSeconds <= hardStaleAfter) return response;
  return {
    statusCode: 302,
    statusDescription: 'Found',
    headers: {
      location: { value: unknownPath },
      'cache-control': { value: 'no-store' },
      'content-security-policy': { value: csp },
      'x-content-type-options': { value: 'nosniff' },
    },
  };
}
