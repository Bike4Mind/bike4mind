/**
 * Values for the `Connection-Allowlist` response header (https://wicg.github.io/connection-allowlists/).
 * It names the URLs a document and the documents nested in it may connect to, for every kind of
 * connection including navigation, and leaves WebRTC off. Browsers without support ignore it, so the
 * CSP stays in place beside it.
 *
 * `redirects=allow` is required: unversioned CDN URLs (cdn.tailwindcss.com, unpkg.com/<package>)
 * answer with a redirect, which the header refuses by default.
 */
const REDIRECTS = 'redirects=allow';

const CSP_ORIGIN = /https?:\/\/[^\s;,'"/*]+(?=[\s;/]|$)/g;

/** Allows the response's own origin plus every origin the CSP names, so the two cannot drift apart. */
export function connectionAllowlistFromCsp(csp: string): string {
  const origins = [...new Set(csp.match(CSP_ORIGIN) ?? [])];
  return `(${['response-origin', ...origins.map(origin => `"${origin}/*"`)].join(' ')}); ${REDIRECTS}`;
}

/**
 * Allows any URL, for pages whose outside links or remote images must keep working. An allowlist
 * covers the tabs a page opens too, so a list of named hosts would stop those links.
 */
export const ANY_URL_CONNECTION_ALLOWLIST = `(response-origin "*://*:*/*"); ${REDIRECTS}`;
