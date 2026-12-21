import { describe, expect, it, vi } from 'vitest';
import { SsrfError } from '@bike4mind/server-utils/utils/ssrfProtection';
import {
  getEmailImageAllowedHosts,
  MAX_PREFLIGHT_IMAGES,
  preflightEmailImages,
  type EmailImageFetcher,
} from './emailImagePreflight';

const HOSTS = ['cdn.example.com', 'app.example.com'];
const GOOD = 'https://cdn.example.com/email-assets/newsletters/2026-12/a.png';

const respond = (status: number, contentType?: string) =>
  new Response(null, { status, headers: contentType ? { 'content-type': contentType } : {} });

const fetcherOf = (impl: (url: string) => Response | Promise<Response>) =>
  vi.fn(async (url: string) => impl(url)) as unknown as EmailImageFetcher & ReturnType<typeof vi.fn>;

const img = (src: string) => `<img src="${src}">`;

describe('preflightEmailImages', () => {
  it('passes when every image is a 2xx raster image on an allowed host', async () => {
    const fetcher = fetcherOf(() => respond(200, 'image/png'));
    const result = await preflightEmailImages(img(GOOD), { fetcher, allowedHosts: HOSTS });
    expect(result).toEqual({ ok: true, results: [{ src: GOOD, ok: true, status: 200, contentType: 'image/png' }] });
    expect(fetcher).toHaveBeenCalledWith(GOOD, expect.objectContaining({ method: 'HEAD' }), expect.any(Object));
  });

  it('is ok for html without images', async () => {
    const fetcher = fetcherOf(() => respond(200, 'image/png'));
    expect(await preflightEmailImages('<p>hi</p>', { fetcher, allowedHosts: HOSTS })).toEqual({
      ok: true,
      results: [],
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['text/html', 'not-image'],
    ['image/svg+xml', 'not-image'],
    ['image/webp', 'not-image'],
    [undefined, 'not-image'],
  ])('flags content type %s as %s', async (contentType, reason) => {
    const fetcher = fetcherOf(() => respond(200, contentType));
    const result = await preflightEmailImages(img(GOOD), { fetcher, allowedHosts: HOSTS });
    expect(result.ok).toBe(false);
    expect(result.results[0]).toMatchObject({ ok: false, reason });
  });

  it.each([404, 403, 500])('flags HTTP %s as not-2xx', async status => {
    const fetcher = fetcherOf(() => respond(status, 'text/plain'));
    const result = await preflightEmailImages(img(GOOD), { fetcher, allowedHosts: HOSTS });
    expect(result.results[0]).toMatchObject({ ok: false, reason: 'not-2xx', status });
  });

  it.each([
    ['http://cdn.example.com/a.png', 'not-https'],
    ['data:image/png;base64,AAAA', 'not-https'],
    ['cid:logo', 'not-https'],
    ['/email-assets/a.png', 'not-https'],
    ['https://example.com/missing.png', 'host-not-allowed'],
    ['https://cdn.example.com.evil.test/a.png', 'host-not-allowed'],
    ['https://cdn.example.com:8443/a.png', 'host-not-allowed'],
    ['https://app.example.com:22/a.png', 'host-not-allowed'],
    ['https://cdn.example.com/{{logo}}', 'unresolved-variable'],
    ['{{imageUrl}}', 'unresolved-variable'],
  ])('rejects %s as %s without fetching', async (src, reason) => {
    const fetcher = fetcherOf(() => respond(200, 'image/png'));
    const result = await preflightEmailImages(img(src), { fetcher, allowedHosts: HOSTS });
    expect(result.ok).toBe(false);
    expect(result.results[0]).toMatchObject({ ok: false, reason });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['https://self.example.com:8443/a.png', true],
    ['https://self.example.com/a.png', false],
    ['https://self.example.com:9443/a.png', false],
  ])('pins %s to the configured port (ok: %s)', async (src, ok) => {
    const fetcher = fetcherOf(() => respond(200, 'image/png'));
    const result = await preflightEmailImages(img(src), { fetcher, allowedHosts: ['self.example.com:8443'] });
    expect(result.ok).toBe(ok);
  });

  it('accepts an explicit default https port', async () => {
    const fetcher = fetcherOf(() => respond(200, 'image/png'));
    const result = await preflightEmailImages(img('https://cdn.example.com:443/a.png'), {
      fetcher,
      allowedHosts: HOSTS,
    });
    expect(result.ok).toBe(true);
  });

  it.each(['https://evil.test/x.png', 'https://cdn.example.com:8443/x.png', 'http://cdn.example.com/x.png'])(
    'blocks a redirect to %s',
    async target => {
      const fetcher = vi.fn(
        async (_url: string, _init: RequestInit, opts?: { assertRedirectAllowed?: (t: URL) => void }) => {
          opts?.assertRedirectAllowed?.(new URL(target));
          return respond(200, 'image/png');
        }
      ) as unknown as EmailImageFetcher;
      const result = await preflightEmailImages(img(GOOD), { fetcher, allowedHosts: HOSTS });
      expect(result.results[0]).toMatchObject({ ok: false, reason: 'blocked' });
    }
  );

  it('allows a redirect that stays on an allowed host', async () => {
    const fetcher = vi.fn(
      async (_url: string, _init: RequestInit, opts?: { assertRedirectAllowed?: (t: URL) => void }) => {
        opts?.assertRedirectAllowed?.(new URL('https://app.example.com/a.png'));
        return respond(200, 'image/gif');
      }
    ) as unknown as EmailImageFetcher;
    const result = await preflightEmailImages(img(GOOD), { fetcher, allowedHosts: HOSTS });
    expect(result.ok).toBe(true);
  });

  it('maps SsrfError to blocked and other errors to fetch-failed', async () => {
    const other = 'https://cdn.example.com/b.png';
    const fetcher = fetcherOf(url => {
      throw url === GOOD ? new SsrfError('private address') : new Error('ECONNRESET');
    });
    const result = await preflightEmailImages(img(GOOD) + img(other), { fetcher, allowedHosts: HOSTS });
    expect(result.results).toEqual([
      { src: GOOD, ok: false, reason: 'blocked' },
      { src: other, ok: false, reason: 'fetch-failed' },
    ]);
  });

  it('checks srcset candidates and dedupes repeated URLs', async () => {
    const big = 'https://cdn.example.com/b.png';
    const fetcher = fetcherOf(() => respond(200, 'image/png'));
    const html = `<img src="${GOOD}" srcset="${GOOD} 1x, ${big} 2x"><img src=" ${GOOD} ">`;
    const result = await preflightEmailImages(html, { fetcher, allowedHosts: HOSTS });
    expect(result.results.map(r => r.src)).toEqual([GOOD, big]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('checks at most the cap and reports the rest as one failure', async () => {
    const fetcher = fetcherOf(() => respond(200, 'image/png'));
    const html = Array.from({ length: MAX_PREFLIGHT_IMAGES + 3 }, (_, i) =>
      img(`https://cdn.example.com/${i}.png`)
    ).join('');
    const result = await preflightEmailImages(html, { fetcher, allowedHosts: HOSTS });
    expect(fetcher).toHaveBeenCalledTimes(MAX_PREFLIGHT_IMAGES);
    expect(result.ok).toBe(false);
    expect(result.results).toHaveLength(MAX_PREFLIGHT_IMAGES + 1);
    expect(result.results.at(-1)).toMatchObject({ ok: false, reason: 'too-many-images' });
  });
});

describe('getEmailImageAllowedHosts', () => {
  it('uses the CDN and app hostnames', () => {
    expect(
      getEmailImageAllowedHosts({ NEXT_PUBLIC_CDN_URL: 'https://CDN.example.com/', APP_URL: 'https://app.example.com' })
    ).toEqual(['cdn.example.com', 'app.example.com']);
  });

  it('resolves a relative CDN base against APP_URL', () => {
    expect(
      getEmailImageAllowedHosts({ NEXT_PUBLIC_CDN_URL: '/api/app-files/serve', APP_URL: 'https://self.example.com' })
    ).toEqual(['self.example.com']);
  });

  it('keeps a non-default port so only that port is allowed', () => {
    expect(
      getEmailImageAllowedHosts({ NEXT_PUBLIC_CDN_URL: '/serve', APP_URL: 'https://self.example.com:8443' })
    ).toEqual(['self.example.com:8443']);
  });

  it('allows nothing when neither is resolvable', () => {
    expect(getEmailImageAllowedHosts({ NEXT_PUBLIC_CDN_URL: '/api/app-files/serve' })).toEqual([]);
  });
});
