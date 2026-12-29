/**
 * Same-origin Next.js API routes (`/api/*`) must never be served from the service-worker
 * cache. Serwist's `defaultCache` has broad `.js`/catch-all matchers that otherwise
 * cache HTML API routes like `/api/react-artifact-sandbox`, so after a deploy a returning user
 * runs the stale shell for at least one load. API routes are dynamic and per-request - caching
 * their responses in the SW is wrong in principle.
 *
 * Kept as a tiny pure predicate (not inlined in `sw.ts`) so it is unit-testable: `sw.ts`
 * instantiates `Serwist` and references `self` at module load and can't be imported in a test.
 */
export function isApiPath(pathname: string): boolean {
  // Exact `/api` or anything under `/api/` - anchored so `/apiary`, `/api-docs`, `/foo/api/bar`
  // do NOT match.
  return pathname === '/api' || pathname.startsWith('/api/');
}

/**
 * Published artifact pages (`/p/*`, `/a/*`) may be gated to an org or to one user, and an organization's feed
 * (`/o/*`) must drop a post as soon as it is unpublished. The worker sees
 * the path before next.config rewrites it to `/api/publish/serve`, so `isApiPath` does not cover it.
 */
export function isPublishedArtifactPath(pathname: string): boolean {
  return pathname.startsWith('/p/') || pathname.startsWith('/a/') || pathname.startsWith('/o/');
}

const FONT_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);

/**
 * Responses the service worker must never write to Cache Storage, because they can carry one
 * account's private content: API routes, published artifact pages, and cross-origin requests
 * (presigned media URLs) other than fonts. Cache Storage outlives sign-out.
 */
export function isNeverCached(url: URL, sameOrigin: boolean): boolean {
  if (sameOrigin) return isApiPath(url.pathname) || isPublishedArtifactPath(url.pathname);
  return !FONT_HOSTS.has(url.hostname);
}

/** The service worker's precache holds only build assets; every other cache may hold per-user responses. */
export function isPrecacheName(cacheName: string): boolean {
  return cacheName.includes('precache');
}

/**
 * Origins the service worker never answers, so the browser fetches them natively and the document's
 * CSP stays authoritative. A worker re-fetch is checked against the worker script's own `connect-src`,
 * not the document's `script-src`, so a script host on `script-src` alone fails with a bare
 * `net::ERR_FAILED` (no CSP report) on every page the worker controls.
 *
 * - Cloudflare Turnstile: its script and widget frame must also come live, never from a cached
 *   `api.js` fallback. Prompted by sign-in failures from workers installed before it joined the CSP.
 * - GA4, Reddit and Meta script hosts (see redditPixel.ts / metaPixel.ts): through the worker the
 *   scripts never load, so every queued conversion is silently dropped.
 *
 * proxy.test.ts fails when a `script-src` host is neither on `connect-src` nor listed here.
 */
const BYPASS_ORIGINS = new Set([
  'https://challenges.cloudflare.com',
  'https://www.googletagmanager.com',
  'https://www.redditstatic.com',
  'https://connect.facebook.net',
]);

export function bypassesServiceWorker(url: URL): boolean {
  return BYPASS_ORIGINS.has(url.origin);
}
