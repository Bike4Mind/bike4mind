// Serialized with .toString() into the status site's viewer-request CloudFront function
// (infra/statusSite.ts): no imports and no free names, and only syntax cloudfront-js-2.0 runs.

// Must stay in sync with productUnfurlKey in packages/server-utils/src/status/publish/types.ts.
export const UNFURL_PATH_PREFIX = '/data/v1/ecosystem/unfurl/';

/**
 * The published link-preview stub a chat unfurler should get for a product page, or null to let the
 * site's own routing serve the SPA. Matched by user agent: a browser that does not name an unfurler gets
 * the SPA.
 */
export function productUnfurlTarget(uri: string, userAgent: string): string | null {
  // PUBLIC_SLUG_PATTERN in ./types.ts, inlined because the edge copy cannot import it.
  const match = /^\/products\/([a-z][a-z0-9-]{2,40})\/?$/.exec(uri);
  if (!match) return null;
  const unfurler =
    /Slackbot|Twitterbot|facebookexternalhit|LinkedInBot|Discordbot|WhatsApp|TelegramBot|SkypeUriPreview|Mastodon/i;
  if (!unfurler.test(userAgent)) return null;
  return '/data/v1/ecosystem/unfurl/' + match[1] + '.html';
}
