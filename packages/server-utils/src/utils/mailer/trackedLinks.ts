import { load } from 'cheerio';

const HREF_ATTRIBUTE = /href\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

/** An href attribute's value as a browser reads it: entities such as `&amp;` decoded. */
function decodedHref(attribute: string): string | undefined {
  return load(`<a ${attribute}></a>`, null, false)('a').attr('href');
}

/**
 * Points every http(s) link of a campaign email at the click-tracking redirect, which sends the reader on
 * to the link's decoded URL. The raw attribute text is HTML, so `?a=1&amp;b=2` must become `?a=1&b=2`
 * before it is URL-encoded into the redirect, or the reader lands on `?a=1&amp;b=2`. Tracking and
 * unsubscribe links are left as they are. The redirect is checked against the issued HTML by
 * apps/client/server/services/email/issuedTrackingLink.ts, which reads hrefs the same decoded way.
 */
export function wrapLinksForTracking(html: string, token: string, baseUrl: string): string {
  return html.replace(HREF_ATTRIBUTE, attribute => {
    const url = decodedHref(attribute)?.trim();
    if (!url || !/^https?:\/\//i.test(url)) return attribute;
    if (url.includes('/api/email/track/') || url.includes('/email/unsubscribe')) return attribute;
    // encodeURIComponent leaves no character that needs escaping inside a double-quoted attribute.
    return `href="${baseUrl}/api/email/track/click/${token}?url=${encodeURIComponent(url)}"`;
  });
}
