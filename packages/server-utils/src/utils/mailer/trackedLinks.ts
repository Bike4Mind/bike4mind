import { load } from 'cheerio';
import { CAMPAIGN_WEB_VERSION_PATH } from '../../email/campaignWebVersion';

// An <a> start tag, quoted values allowed to hold `>`. Only <a href> is wrapped: the click endpoint accepts
// nothing else, so a wrapped <link href> or data-href would not redirect.
const ANCHOR_TAG = /<a\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
// The tag's attributes before its href, walked one by one so `href=` inside another attribute's value is
// never taken for the href, then the href itself.
const HREF_IN_ANCHOR =
  /^(<a(?:\s+(?!href\s*=)[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*\s+)(href\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))/i;

/** An href attribute's value as a browser follows it: entities decoded, tabs and newlines removed. */
function decodedHref(attribute: string): string | undefined {
  return load(
    `<a ${attribute}></a>`,
    null,
    false
  )('a')
    .attr('href')
    ?.replace(/[\t\n\r]/g, '')
    .trim();
}

function wrappedHref(attribute: string, token: string, baseUrl: string): string {
  const url = decodedHref(attribute);
  if (!url || !/^https?:\/\//i.test(url)) return attribute;
  if (url.includes('/api/email/track/') || url.includes('/email/unsubscribe')) return attribute;
  // Wrapped, the web-version token would sit in the click URL's query string, which WAF logs keep verbatim.
  if (url.startsWith(`${baseUrl}${CAMPAIGN_WEB_VERSION_PATH}/`)) return attribute;
  // encodeURIComponent leaves no character that needs escaping inside a double-quoted attribute.
  return `href="${baseUrl}/api/email/track/click/${token}?url=${encodeURIComponent(url)}"`;
}

/**
 * Points every http(s) link of a campaign email at the click-tracking redirect, which sends the reader on
 * to the link's decoded URL. The raw attribute text is HTML, so `?a=1&amp;b=2` must become `?a=1&b=2`
 * before it is URL-encoded into the redirect, or the reader lands on `?a=1&amp;b=2`. Tracking and
 * unsubscribe links are left as they are. Must stay in sync with
 * apps/client/server/services/email/issuedTrackingLink.ts, which accepts a click only for an <a href> it
 * reads back decoded from the issued HTML (its test round-trips this function's output).
 */
export function wrapLinksForTracking(html: string, token: string, baseUrl: string): string {
  return html.replace(ANCHOR_TAG, tag =>
    tag.replace(
      HREF_IN_ANCHOR,
      (_match, leading: string, attribute: string) => `${leading}${wrappedHref(attribute, token, baseUrl)}`
    )
  );
}
