import * as cheerio from 'cheerio';
import { safeFetch, SsrfError } from '@bike4mind/server-utils/utils/ssrfProtection';

export type EmailImageFailureReason =
  | 'not-https'
  | 'host-not-allowed'
  | 'unresolved-variable'
  | 'not-2xx'
  | 'not-image'
  | 'fetch-failed'
  | 'blocked'
  | 'too-many-images';

export interface EmailImageResult {
  src: string;
  ok: boolean;
  reason?: EmailImageFailureReason;
  status?: number;
  contentType?: string;
}

export interface EmailImagePreflightResult {
  ok: boolean;
  results: EmailImageResult[];
}

export type EmailImageFetcher = typeof safeFetch;

export const MAX_PREFLIGHT_IMAGES = 50;
const CONCURRENCY = 5;
const FETCH_TIMEOUT_MS = 5000;

/**
 * Hosts (hostname plus any non-default port) an email image may live on: this stage's CDN and app
 * host. A relative CDN base (self-host, personal dev stages) resolves against APP_URL, the same way
 * the upload route builds its URL in pages/api/admin/email/assets.ts.
 */
export function getEmailImageAllowedHosts(env: Record<string, string | undefined> = process.env): string[] {
  const hosts = new Set<string>();
  const appUrl = env.APP_URL;
  for (const candidate of [env.NEXT_PUBLIC_CDN_URL, appUrl]) {
    if (!candidate) continue;
    try {
      hosts.add(new URL(candidate, appUrl).host.toLowerCase());
    } catch {
      // Relative CDN base with no APP_URL: nothing to allow.
    }
  }
  return [...hosts];
}

export function extractEmailImageSources(html: string): string[] {
  const $ = cheerio.load(html);
  const sources: string[] = [];
  $('img').each((_i, el) => {
    const src = $(el).attr('src');
    if (src !== undefined) sources.push(src);
    const srcset = $(el).attr('srcset');
    if (srcset) {
      for (const candidate of srcset.split(',')) {
        const url = candidate.trim().split(/\s+/)[0];
        if (url) sources.push(url);
      }
    }
  });
  return [...new Set(sources.map(s => s.trim()))];
}

// Matches host plus port, so the check cannot be pointed at a port the configured URL does not name.
function isAllowedImageUrl(url: URL, allowedHosts: Set<string>): boolean {
  return url.protocol === 'https:' && allowedHosts.has(url.host.toLowerCase());
}

async function checkOne(src: string, allowedHosts: Set<string>, fetcher: EmailImageFetcher): Promise<EmailImageResult> {
  if (src.includes('{{') || src.includes('}}')) return { src, ok: false, reason: 'unresolved-variable' };

  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return { src, ok: false, reason: 'not-https' };
  }
  if (url.protocol !== 'https:') return { src, ok: false, reason: 'not-https' };
  if (!isAllowedImageUrl(url, allowedHosts)) return { src, ok: false, reason: 'host-not-allowed' };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // safeFetch resolves DNS before fetching and the signal does not cover that lookup, so race it too.
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timed out'));
    }, FETCH_TIMEOUT_MS);
  });
  try {
    const response = await Promise.race([
      fetcher(
        url.toString(),
        { method: 'HEAD', signal: controller.signal },
        {
          assertRedirectAllowed: target => {
            if (!isAllowedImageUrl(target, allowedHosts)) {
              throw new SsrfError('redirect leaves the allowed image hosts');
            }
          },
        }
      ),
      timeout,
    ]);
    await response.body?.cancel().catch(() => undefined);
    const status = response.status;
    if (status < 200 || status >= 300) return { src, ok: false, reason: 'not-2xx', status };
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    // Many email clients drop SVG and WebP, so they fail like any other non-image.
    if (!contentType.startsWith('image/') || contentType === 'image/svg+xml' || contentType === 'image/webp') {
      return { src, ok: false, reason: 'not-image', status, contentType };
    }
    return { src, ok: true, status, contentType };
  } catch (e) {
    return { src, ok: false, reason: e instanceof SsrfError ? 'blocked' : 'fetch-failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks every <img> src and srcset candidate in an email body: each must be an https URL on this
 * deployment's own CDN or app host and answer a HEAD with 2xx and a raster image content type.
 * Off-host URLs are never fetched.
 */
export async function preflightEmailImages(
  html: string,
  options: { fetcher?: EmailImageFetcher; allowedHosts?: string[] } = {}
): Promise<EmailImagePreflightResult> {
  const fetcher = options.fetcher ?? safeFetch;
  const allowedHosts = new Set((options.allowedHosts ?? getEmailImageAllowedHosts()).map(h => h.toLowerCase()));

  const sources = extractEmailImageSources(html);
  const checked = sources.slice(0, MAX_PREFLIGHT_IMAGES);
  const results: EmailImageResult[] = new Array(checked.length);
  let next = 0;
  const worker = async () => {
    while (next < checked.length) {
      const i = next++;
      results[i] = await checkOne(checked[i], allowedHosts, fetcher);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, checked.length) }, worker));

  if (sources.length > MAX_PREFLIGHT_IMAGES) {
    results.push({
      src: `${sources.length - MAX_PREFLIGHT_IMAGES} more images not checked`,
      ok: false,
      reason: 'too-many-images',
    });
  }
  return { ok: results.every(r => r.ok), results };
}
