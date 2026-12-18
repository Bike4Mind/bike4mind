/** The public web version of a sent campaign; next.config rewrites it to pages/api/email/view/[token].ts. */
export const CAMPAIGN_WEB_VERSION_PATH = '/email/view';

/** Shape of EmailJobModel's generateWebVersionToken (16 random bytes, base64url). */
export const WEB_VERSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export const campaignWebVersionUrl = (baseUrl: string, token: string) =>
  `${baseUrl}${CAMPAIGN_WEB_VERSION_PATH}/${token}`;

/** Signed-in email preferences (profile settings, General tab); the web version has no recipient to unsubscribe. */
export const campaignPreferencesSettingsUrl = (baseUrl: string) => `${baseUrl}/profile?tab=settings&subtab=general`;

/** Email HTML is inline-styled with remote images; nothing on the page may run, frame it or post anywhere. */
const WEB_VERSION_CSP =
  "default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https:; font-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Sent on every web version response, the 404 included; apps/client/proxy.ts leaves these headers to the
 * handler on /email/view/<token> and /api/email/view/<token> (one token segment only).
 */
export const webVersionPageHeaders: Readonly<Record<string, string>> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': WEB_VERSION_CSP,
  'X-Robots-Tag': 'noindex',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

const ROBOTS_META = '<meta name="robots" content="noindex">';

export const webVersionNotFoundDocument = `<!DOCTYPE html><html><head><meta charset="utf-8">${ROBOTS_META}<title>Not found</title></head><body><p>This page was not found.</p></body></html>`;

const escapeTitle = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A full template document gets the robots tag in its head; a body fragment is wrapped in a document. */
export function webVersionDocument(html: string, subject: string): string {
  const head = /<head(\s[^>]*)?>/i;
  if (head.test(html)) return html.replace(head, tag => tag + ROBOTS_META);
  const htmlTag = /<html(\s[^>]*)?>/i;
  if (htmlTag.test(html)) return html.replace(htmlTag, tag => `${tag}<head>${ROBOTS_META}</head>`);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${ROBOTS_META}<title>${escapeTitle(subject)}</title></head><body>${html}</body></html>`;
}
