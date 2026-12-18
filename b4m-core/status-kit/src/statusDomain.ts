// The status domain contract is documented in STATUS_DOMAIN.md, which must stay in sync with this file.

export const STATUS_DOMAIN_MARKER_HEADER = 'x-b4m-status-product';
// PUBLIC_SLUG_PATTERN in b4m-core/common/src/status/types.ts; this package has no dependencies to import it from.
export const PRODUCT_SLUG_PATTERN = /^[a-z][a-z0-9-]{2,40}$/;
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

// Hosted status site paths: the product route in apps/status-site/src/route.ts and the badge key the S3 publisher writes.
const PRODUCT_PATH = '/products/';
const BADGE_PATH = '/data/v1/ecosystem/badges/';
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export interface StatusDomainTarget {
  /** The product's public slug on the status page. */
  product: string;
  /** Origin of the hosted status site: a bare https URL such as `https://status.example.com`. */
  statusPage: string;
}

function resolveTarget({ product, statusPage }: StatusDomainTarget): { product: string; origin: string } {
  if (!PRODUCT_SLUG_PATTERN.test(product)) throw new TypeError(`invalid product slug: ${JSON.stringify(product)}`);
  let url: URL;
  try {
    url = new URL(statusPage);
  } catch {
    throw new TypeError(`statusPage is not a URL: ${JSON.stringify(statusPage)}`);
  }
  const bare = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
  if (url.protocol !== 'https:' || !bare) {
    throw new TypeError(`statusPage must be a bare https origin: ${JSON.stringify(statusPage)}`);
  }
  return { product, origin: url.origin };
}

export function productStatusPageUrl(target: StatusDomainTarget): string {
  const { product, origin } = resolveTarget(target);
  return `${origin}${PRODUCT_PATH}${product}`;
}

export function productBadgeUrl(target: StatusDomainTarget): string {
  const { product, origin } = resolveTarget(target);
  return `${origin}${BADGE_PATH}${product}.svg`;
}

/**
 * A fetch-style handler for a product's `status.<domain>` host: every GET or HEAD gets a 302 to the
 * product's page on the hosted status site, carrying the marker header the status domain check reads.
 * Throws on a bad slug or status page origin, so a misconfiguration fails at startup.
 */
export function createStatusDomainHandler(target: StatusDomainTarget): (request: Request) => Response {
  const location = productStatusPageUrl(target);
  return request => {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } });
    }
    // no-store: a removed or retargeted status domain must show on the next check, not after a cache expires.
    return new Response(null, {
      status: 302,
      headers: { location, 'cache-control': 'no-store', [STATUS_DOMAIN_MARKER_HEADER]: target.product },
    });
  };
}

export type StatusDomainFailure = 'unreachable' | 'not_redirect' | 'wrong_target' | 'missing_marker' | 'wrong_product';

export type StatusDomainCheck = { verified: true } | { verified: false; reason: StatusDomainFailure; detail: string };

export interface StatusDomainResponse {
  status: number;
  headers: { get(name: string): string | null };
}

function failed(reason: StatusDomainFailure, detail: string): StatusDomainCheck {
  return { verified: false, reason, detail };
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/** Reads an unfollowed response from `https://<status domain>/` against the product it should point at. */
export function checkStatusDomainResponse(
  response: StatusDomainResponse,
  target: StatusDomainTarget
): StatusDomainCheck {
  const expected = productStatusPageUrl(target);
  if (!REDIRECT_STATUSES.has(response.status)) return failed('not_redirect', `answered ${response.status}`);
  const location = response.headers.get('location');
  if (location === null) return failed('wrong_target', 'no Location header');
  if (!sameUrl(location, expected)) return failed('wrong_target', `redirects to ${location}`);
  const marker = response.headers.get(STATUS_DOMAIN_MARKER_HEADER);
  if (marker === null) return failed('missing_marker', `no ${STATUS_DOMAIN_MARKER_HEADER} header`);
  if (marker.trim() !== target.product) return failed('wrong_product', `marks product ${JSON.stringify(marker)}`);
  return { verified: true };
}

export interface StatusDomainProbeOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Requests `https://<host>/` without following redirects and checks the answer. Server-side only: a
 * browser hides a manual redirect's status and headers.
 */
export async function probeStatusDomain(
  host: string,
  target: StatusDomainTarget,
  options: StatusDomainProbeOptions = {}
): Promise<StatusDomainCheck> {
  let url: URL;
  try {
    url = new URL(`https://${host}/`);
  } catch {
    throw new TypeError(`invalid status domain host: ${JSON.stringify(host)}`);
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError(`invalid status domain host: ${JSON.stringify(host)}`);
  }
  productStatusPageUrl(target);
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(url.href, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    });
  } catch (error) {
    return failed('unreachable', error instanceof Error ? error.message : String(error));
  }
  await response.body?.cancel().catch(() => undefined);
  return checkStatusDomainResponse(response, target);
}
