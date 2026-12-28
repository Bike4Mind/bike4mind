import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('next/server', () => {
  class MockNextResponse {
    public status: number;
    public headers: Headers;
    public forwardedRequestHeaders?: Headers;

    constructor(_body?: string, init?: { status?: number }) {
      this.status = init?.status ?? 200;
      this.headers = new Headers();
    }

    static next(init?: { request?: { headers?: Headers } }) {
      const response = new MockNextResponse();
      response.forwardedRequestHeaders = init?.request?.headers;
      return response;
    }

    static redirect(url: string | URL, status = 307) {
      const response = new MockNextResponse(undefined, { status });
      response.headers.set('Location', String(url));
      return response;
    }
  }
  return { NextResponse: MockNextResponse };
});

// What the postbuild step writes over the placeholder (scripts/injectShellScriptHashes.mjs).
vi.mock('./server/csp/shellScriptHashes', async importOriginal => ({
  ...(await importOriginal<typeof import('./server/csp/shellScriptHashes')>()),
  SHELL_SCRIPT_HASHES: 'aGFzaE9uZQ== aGFzaFR3bw==',
}));

import { proxy } from './proxy';
import { bypassesServiceWorker } from './app/swRoutes';
import type { NextRequest } from 'next/server';

function makeRequest(url: string, headers: Record<string, string> = {}): NextRequest {
  const parsedUrl = new URL(url);
  return {
    nextUrl: parsedUrl,
    url,
    method: 'GET',
    headers: new Headers(headers),
  } as unknown as NextRequest;
}

describe('proxy CSP header', () => {
  it('sets Content-Security-Policy on HTML routes', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toBeTruthy();
  });

  it('global style-src does not contain the blanket https: wildcard', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).not.toMatch(/style-src [^;]*\bhttps:(?!\/\/)/);
  });

  it('does not admit executable or other resources from the retired marketing vendor', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/new'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).not.toContain('https://assets.mailerlite.com');
  });

  it('keeps sandbox-only script hosts out of the app CSP', () => {
    const csp = proxy(makeRequest('https://app.bike4mind.com/new')).headers.get('Content-Security-Policy') ?? '';
    expect(csp).not.toContain('unpkg.com');
    expect(csp).not.toContain('cdn.tailwindcss.com');
  });

  it('allow-lists every host the ad pixels need, in each directive that governs them', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const sources = (name: string) => (csp.match(new RegExp(`${name} ([^;]*)`))?.[1] ?? '').split(/\s+/);

    // A pixel blocked by CSP fails silently - no event, no error anyone sees -
    // so the hosts are asserted rather than left to a live smoke test.
    expect(sources('script-src')).toContain('https://www.redditstatic.com');
    expect(sources('img-src')).toContain('https://alb.reddit.com');
    expect(sources('connect-src')).toEqual(
      expect.arrayContaining(['https://pixel-config.reddit.com', 'https://alb.reddit.com'])
    );

    // fbevents.js chooses an image or sendBeacon transport at runtime, so
    // www.facebook.com has to be on both img-src and connect-src.
    expect(sources('script-src')).toContain('https://connect.facebook.net');
    expect(sources('img-src')).toContain('https://www.facebook.com');
    expect(sources('connect-src')).toContain('https://www.facebook.com');
  });

  it('allows the Turnstile script, widget frame and verification calls', () => {
    const csp = proxy(makeRequest('https://app.bike4mind.com/login')).headers.get('Content-Security-Policy') ?? '';
    const sources = (name: string) => (csp.match(new RegExp(`${name} ([^;]*)`))?.[1] ?? '').split(/\s+/);
    for (const directive of ['script-src', 'frame-src', 'connect-src']) {
      expect(sources(directive)).toContain('https://challenges.cloudflare.com');
    }
  });

  // The service worker re-fetches cross-origin requests, and a worker fetch is checked against
  // connect-src, not script-src: a host on script-src alone loads on a first visit, then fails with
  // no CSP report on every page the worker controls (see bypassesServiceWorker in app/swRoutes.ts).
  it('lets every script-src host load on a page the service worker controls', () => {
    const csp = proxy(makeRequest('https://app.bike4mind.com/new')).headers.get('Content-Security-Policy') ?? '';
    const sources = (name: string) => (csp.match(new RegExp(`${name} ([^;]*)`))?.[1] ?? '').split(/\s+/);
    const connectSrc = sources('connect-src');
    const workerMayFetch = (origin: string) => {
      const { hostname } = new URL(origin);
      return connectSrc.some(
        src => src === origin || (src.startsWith('https://*.') && hostname.endsWith(src.slice('https://*'.length)))
      );
    };

    const scriptHosts = sources('script-src').filter(src => src.startsWith('https://'));
    expect(scriptHosts).toContain('https://connect.facebook.net');
    expect(scriptHosts.filter(origin => !workerMayFetch(origin) && !bypassesServiceWorker(new URL(origin)))).toEqual(
      []
    );
  });

  // connect-src too: the service worker's image cache re-fetches tiles, and a worker fetch is
  // checked against connect-src, so img-src alone leaves the map blank once the SW is active.
  it.each(['img-src', 'connect-src'])('%s allows the OpenStreetMap tiles the inline location map loads', directive => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const values = (csp.match(new RegExp(`${directive} ([^;]*)`))?.[1] ?? '').split(/\s+/);
    expect(values).toContain('https://tile.openstreetmap.org');
  });

  // Source chip favicons redirect from google.com to t*.gstatic.com. connect-src as well, for the
  // same service-worker re-fetch as the map tiles.
  it.each(['img-src', 'connect-src'])('%s allows the gstatic host the source chip favicons redirect to', directive => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const values = (csp.match(new RegExp(`${directive} ([^;]*)`))?.[1] ?? '').split(/\s+/);
    expect(values).toContain('https://*.gstatic.com');
  });

  // The admin email previews render newsletter HTML in a srcdoc iframe, which inherits this policy;
  // the newsletter's images are hosted on the marketing site. Images only, so no other directive gets it.
  it('allows newsletter images from the marketing site in img-src only', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/admin'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const values = (directive: string) => (csp.match(new RegExp(`${directive} ([^;]*)`))?.[1] ?? '').split(/\s+/);
    expect(values('img-src')).toContain('https://bike4mind.com');
    for (const directive of ['default-src', 'script-src', 'connect-src', 'frame-src', 'media-src']) {
      expect(values(directive)).not.toContain('https://bike4mind.com');
    }
  });

  // ElevenLabs hosts voice preview clips on regional hosts (api.us.elevenlabs.io). connect-src as
  // well, for the same service-worker re-fetch as the map tiles above.
  it.each(['media-src', 'connect-src'])('%s allows the ElevenLabs hosts that serve voice previews', directive => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const values = (csp.match(new RegExp(`${directive} ([^;]*)`))?.[1] ?? '').split(/\s+/);
    expect(values).toContain('https://*.elevenlabs.io');
  });

  // A voice call opens a socket to api.elevenlabs.io, or to ElevenLabs' LiveKit host
  // (livekit.rtc.elevenlabs.io) when it connects over WebRTC. An https: source does not cover wss:.
  it('connect-src allows the ElevenLabs sockets a voice call opens', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const values = (csp.match(/connect-src ([^;]*)/)?.[1] ?? '').split(/\s+/);
    expect(values).toContain('wss://*.elevenlabs.io');
  });

  // Social post thumbnails load straight from each network's image CDN. connect-src as well, for
  // the same service-worker re-fetch as the map tiles above. video.cdn.bsky.app is where
  // video.bsky.app redirects every poster frame, and CSP checks each redirect hop.
  const socialImageHosts = [
    'https://cdn.bsky.app',
    'https://video.bsky.app',
    'https://video.cdn.bsky.app',
    'https://*.fbcdn.net',
    'https://i.ytimg.com',
  ];

  it.each(['img-src', 'connect-src'])('%s allows the social CDN hosts that serve post thumbnails', directive => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const values = (csp.match(new RegExp(`${directive} ([^;]*)`))?.[1] ?? '').split(/\s+/);
    expect(values).toEqual(expect.arrayContaining(socialImageHosts));
  });

  // These CDNs serve whatever their users upload, so they may load images and be fetched, never
  // run as script, frame or media.
  it('keeps the social CDN hosts out of every other directive', () => {
    const csp = proxy(makeRequest('https://app.bike4mind.com/dashboard')).headers.get('Content-Security-Policy') ?? '';
    for (const directive of csp.split(';')) {
      const [name, ...sources] = directive.trim().split(/\s+/);
      if (name === 'img-src' || name === 'connect-src') continue;
      for (const host of socialImageHosts) expect(sources, name).not.toContain(host);
    }
  });

  it('connect-src allows the GitHub API the desktop download page reads its latest release from', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/desktop'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const connectSrc = (csp.match(/connect-src ([^;]*)/)?.[1] ?? '').split(/\s+/);
    expect(connectSrc).toContain('https://api.github.com');
  });

  it('frame-src allows only the -nocookie YouTube host', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const frameSrc = csp.match(/frame-src ([^;]*)/)?.[1] ?? '';
    // Help demo embeds hardcode the -nocookie host, so www.youtube.com is never
    // framed. Compare whole tokens: 'https://www.youtube' prefixes both hosts,
    // so a substring check would never fail.
    expect(frameSrc.split(/\s+/)).toContain('https://www.youtube-nocookie.com');
    expect(frameSrc.split(/\s+/)).not.toContain('https://www.youtube.com');
  });

  it('frame-src lists only the third-party hosts the app frames', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const frameSrc = csp.match(/frame-src ([^;]*)/)?.[1] ?? '';
    expect(frameSrc.split(/\s+/).filter(source => source.startsWith('https:'))).toEqual([
      'https://challenges.cloudflare.com',
      'https://accounts.google.com',
      'https://js.stripe.com',
      'https://hooks.stripe.com',
      // react-google-drive-picker creates this frame, so no app code names the host.
      'https://docs.google.com',
      'https://www.youtube-nocookie.com',
    ]);
  });

  it('CSP header contains only known directives (no leaked source comments)', () => {
    // Guards against accidentally embedding // line comments inside the cspHeader
    // template literal — JS template literals do not strip // comments, so any
    // such line gets concatenated into the runtime header and browsers log
    // "Unrecognized Content-Security-Policy directive" warnings on every page.
    const response = proxy(makeRequest('https://app.bike4mind.com/dashboard'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).not.toMatch(/(^|;\s*)\/\//);
    for (const directive of csp
      .split(';')
      .map(d => d.trim())
      .filter(Boolean)) {
      expect(directive).toMatch(/^[a-z-]+(?:\s|$)/);
    }
  });

  it('does NOT set Content-Security-Policy on /api/ routes', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/api/users'));
    const csp = response.headers.get('Content-Security-Policy');
    expect(csp).toBeNull();
  });

  it('does NOT set Content-Security-Policy on /api/artifact-sandbox (handler sets its own)', () => {
    // The sandbox handler at pages/api/artifact-sandbox.ts sets its own scoped CSP.
    // Middleware must NOT also set the global app CSP or it would conflict.
    const response = proxy(makeRequest('https://app.bike4mind.com/api/artifact-sandbox'));
    const csp = response.headers.get('Content-Security-Policy');
    expect(csp).toBeNull();
  });

  it('does NOT set Content-Security-Policy on /p/ routes', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/p/some-artifact'));
    const csp = response.headers.get('Content-Security-Policy');
    expect(csp).toBeNull();
  });

  it('does NOT set CSP or X-Frame-Options on /uc/ routes (Approach B isolated origin)', () => {
    // The isolated bundle must be framable by the cross-origin app wrapper; a global
    // X-Frame-Options: SAMEORIGIN here would block that. The handler sets its own CSP.
    const response = proxy(makeRequest('https://pub1.usercontent.app.bike4mind.com/uc/u/u1/my-page'));
    expect(response.headers.get('Content-Security-Policy')).toBeNull();
    expect(response.headers.get('X-Frame-Options')).toBeNull();
  });

  it('does NOT set CSP on /a/ share-link routes (handler sets its own sandbox CSP)', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/a/lHDIsomeToken'));
    expect(response.headers.get('Content-Security-Policy')).toBeNull();
  });

  it('does NOT set CSP on /o/ feeds (handler sets its own), but still does on the app routes beside them', () => {
    expect(proxy(makeRequest('https://app.bike4mind.com/o/acme')).headers.get('Content-Security-Policy')).toBeNull();
    const app = proxy(makeRequest('https://app.bike4mind.com/organizations'));
    expect(app.headers.get('Content-Security-Policy')).not.toBeNull();
  });

  it('does NOT clobber Referrer-Policy on /a/ routes (handler sets no-referrer)', () => {
    const share = proxy(makeRequest('https://app.bike4mind.com/a/lHDIsomeToken'));
    expect(share.headers.get('Referrer-Policy')).toBeNull();
    // Other routes still get the app default.
    const page = proxy(makeRequest('https://app.bike4mind.com/home'));
    expect(page.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });

  it('does NOT set CSP or X-Frame-Options on /embed/ routes (serve handler sets key-scoped frame-ancestors)', () => {
    // The global CSP would clobber the per-key frame-ancestors and X-Frame-Options:
    // SAMEORIGIN would block the external framing the embed widget exists for.
    const response = proxy(makeRequest('https://app.bike4mind.com/embed/chat?k=b4m_live_x'));
    expect(response.headers.get('Content-Security-Policy')).toBeNull();
    expect(response.headers.get('X-Frame-Options')).toBeNull();
  });

  it('leaves CSP, framing and Referrer-Policy on a campaign web version to its handler', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/email/view/AbCdEfGhIjKlMnOpQrStUv'));
    expect(response.headers.get('Content-Security-Policy')).toBeNull();
    expect(response.headers.get('X-Frame-Options')).toBeNull();
    expect(response.headers.get('Referrer-Policy')).toBeNull();
    expect(
      proxy(makeRequest('https://app.bike4mind.com/email/unsubscribe')).headers.get('Content-Security-Policy')
    ).not.toBeNull();
    const direct = proxy(makeRequest('https://app.bike4mind.com/api/email/view/AbCdEfGhIjKlMnOpQrStUv'));
    expect(direct.headers.get('Referrer-Policy')).toBeNull();
  });

  it('redirects a mixed-case web version prefix to the lowercase path the rewrite serves, keeping the token as sent', () => {
    for (const prefix of ['/Email/VIEW', '/EMAIL/VIEW', '/email/View']) {
      const response = proxy(makeRequest(`https://app.bike4mind.com${prefix}/AbCdEfGhIjKlMnOpQrStUv?utm=x`));
      expect(response.status).toBe(308);
      expect(response.headers.get('Location')).toBe(
        'https://app.bike4mind.com/email/view/AbCdEfGhIjKlMnOpQrStUv?utm=x'
      );
    }
    const deeper = proxy(makeRequest('https://app.bike4mind.com/EMAIL/VIEW/AbCdEfGhIjKlMnOpQrStUv/extra'));
    expect(deeper.status).not.toBe(308);
    expect(deeper.headers.get('Content-Security-Policy')).not.toBeNull();
    expect(deeper.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    const upperApi = proxy(makeRequest('https://app.bike4mind.com/API/EMAIL/VIEW/AbCdEfGhIjKlMnOpQrStUv'));
    expect(upperApi.status).not.toBe(308);
    expect(upperApi.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });

  it('keeps the app headers on a web version path deeper than one token segment (the rewrite misses it)', () => {
    const deeper = proxy(makeRequest('https://app.bike4mind.com/email/view/AbCdEfGhIjKlMnOpQrStUv/extra'));
    expect(deeper.headers.get('Content-Security-Policy')).not.toBeNull();
    expect(deeper.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(deeper.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    const deeperApi = proxy(makeRequest('https://app.bike4mind.com/api/email/view/AbCdEfGhIjKlMnOpQrStUv/extra'));
    expect(deeperApi.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });

  it('does NOT clobber Referrer-Policy on /embed/ routes (the URL carries the ?k= key)', () => {
    const embed = proxy(makeRequest('https://app.bike4mind.com/embed/chat?k=b4m_live_x'));
    expect(embed.headers.get('Referrer-Policy')).toBeNull();
  });

  it('does NOT clobber Referrer-Policy on the signed file content route (the URL carries ?exp=&sig=)', () => {
    const content = proxy(
      makeRequest('https://app.bike4mind.com/api/files/0123456789abcdef01234567/content?exp=1&sig=x')
    );
    expect(content.headers.get('Referrer-Policy')).toBeNull();
    const sibling = proxy(makeRequest('https://app.bike4mind.com/api/files/0123456789abcdef01234567'));
    expect(sibling.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });

  it('serves a verified-hop landing with strict-origin, so the token never rides a Referer', () => {
    const landing = proxy(makeRequest('https://app.bike4mind.com/new?utm_source=x&b4m_hop=abc.123.def'));
    expect(landing.headers.get('Referrer-Policy')).toBe('strict-origin');
    // Only the landing that carries one: the same page without it keeps the app default.
    const plain = proxy(makeRequest('https://app.bike4mind.com/new?utm_source=x'));
    expect(plain.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });

  it('sets X-Frame-Options on HTML routes', () => {
    const response = proxy(makeRequest('https://app.bike4mind.com/'));
    expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
  });

  it('always sets X-Content-Type-Options nosniff', () => {
    const apiResponse = proxy(makeRequest('https://app.bike4mind.com/api/data'));
    const pageResponse = proxy(makeRequest('https://app.bike4mind.com/home'));
    expect(apiResponse.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(pageResponse.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});

describe('proxy security blocking', () => {
  // Plain objects are intentional here — new URL() would normalize these malicious
  // paths before the middleware sees them (e.g. /../etc/passwd → /etc/passwd),
  // defeating the purpose. These tests verify the regex fires on raw unnormalized
  // input, matching what Next.js middleware receives at runtime.
  it('returns 400 for path traversal in pathname', () => {
    const req = {
      nextUrl: { pathname: '/../etc/passwd', hostname: 'app.bike4mind.com' },
      url: 'https://app.bike4mind.com/../etc/passwd',
      method: 'GET',
      headers: new Headers(),
    } as unknown as NextRequest;
    const response = proxy(req);
    expect(response.status).toBe(400);
  });

  it('returns 400 for null byte in URL', () => {
    const req = {
      nextUrl: { pathname: '/page%00', hostname: 'app.bike4mind.com' },
      url: 'https://app.bike4mind.com/page%00',
      method: 'GET',
      headers: new Headers(),
    } as unknown as NextRequest;
    const response = proxy(req);
    expect(response.status).toBe(400);
  });

  it('returns 400 for malformed percent encoding', () => {
    const req = {
      nextUrl: { pathname: '/%25zz', hostname: 'app.bike4mind.com' },
      url: 'https://app.bike4mind.com/%25zz',
      method: 'GET',
      headers: new Headers(),
    } as unknown as NextRequest;
    const response = proxy(req);
    expect(response.status).toBe(400);
  });

  describe('logged source address', () => {
    function blockTraversal(headers: Record<string, string>): string {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      proxy({
        nextUrl: { pathname: '/../etc/passwd', hostname: 'app.bike4mind.com' },
        url: 'https://app.bike4mind.com/../etc/passwd',
        method: 'GET',
        headers: new Headers(headers),
      } as unknown as NextRequest);
      return String(warn.mock.calls.at(-1)?.[0]);
    }

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it('logs the CloudFront viewer address, not the client-supplied x-forwarded-for', () => {
      const line = blockTraversal({
        'cloudfront-viewer-address': '198.51.100.7:51234',
        'x-forwarded-for': '203.0.113.66',
      });
      expect(line).toContain('from 198.51.100.7');
      expect(line).not.toContain('203.0.113.66');
    });

    it('logs unknown when only x-forwarded-for is present', () => {
      expect(blockTraversal({ 'x-forwarded-for': '203.0.113.66' })).toContain('from unknown');
    });

    it('applies the same rule to the malformed-encoding line', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      proxy({
        nextUrl: { pathname: '/%25zz', hostname: 'app.bike4mind.com' },
        url: 'https://app.bike4mind.com/%25zz',
        method: 'GET',
        headers: new Headers({ 'x-forwarded-for': '203.0.113.66' }),
      } as unknown as NextRequest);
      const line = String(warn.mock.calls.at(-1)?.[0]);
      expect(line).toContain('malformed URL encoding');
      expect(line).toContain('from unknown');
    });

    it('logs the trusted x-forwarded-for hop on self-host', () => {
      vi.stubEnv('B4M_SELF_HOST', 'true');
      vi.stubEnv('TRUSTED_PROXY_HOPS', '1');
      const line = blockTraversal({ 'x-forwarded-for': '203.0.113.66, 198.51.100.7' });
      expect(line).toContain('from 198.51.100.7');
      expect(line).not.toContain('203.0.113.66');
    });
  });
});

describe('proxy CSP for the pdf.js worker', () => {
  it("allows wasm compilation via 'wasm-unsafe-eval' on the worker script, without JS eval", () => {
    const csp = proxy(makeRequest('https://app.bike4mind.com/pdf.worker-6.3.289.min.mjs')).headers.get(
      'Content-Security-Policy'
    );
    const scriptSrc = (csp ?? '').split(';').find(d => d.trim().startsWith('script-src')) ?? '';
    expect(scriptSrc).toContain("'wasm-unsafe-eval'");
    expect(scriptSrc).not.toContain(" 'unsafe-eval'");
  });

  it("allows 'wasm-unsafe-eval' on the legacy unversioned worker path", () => {
    const csp = proxy(makeRequest('https://app.bike4mind.com/pdf.worker.min.mjs')).headers.get(
      'Content-Security-Policy'
    );
    expect(csp).toContain("'wasm-unsafe-eval'");
  });

  it.each([
    '/foo/pdf.worker-6.3.289.min.mjs',
    '/pdf.worker-6.3.289.min.mjs.map',
    '/pdf.worker-x.mjs',
    '/pdf.worker.min.mjs/x',
    '/pdf.worker-x.min.mjs',
    '/pdf.workerXminXmjs',
    '/pdf.worker-6.3.min.mjs',
    '/pdf.worker-6.3.289.mjs',
  ])("keeps 'wasm-unsafe-eval' off near-miss path %s", path => {
    const csp = proxy(makeRequest(`https://app.bike4mind.com${path}`)).headers.get('Content-Security-Policy');
    expect(csp).not.toContain("'wasm-unsafe-eval'");
  });

  it("adds both 'wasm-unsafe-eval' and dev 'unsafe-eval' on the worker path in development", () => {
    vi.stubEnv('NODE_ENV', 'development');
    try {
      const csp = proxy(makeRequest('https://app.bike4mind.com/pdf.worker-6.3.289.min.mjs')).headers.get(
        'Content-Security-Policy'
      );
      const scriptSrc = (csp ?? '').split(';').find(d => d.trim().startsWith('script-src')) ?? '';
      expect(scriptSrc).toContain("'wasm-unsafe-eval'");
      expect(scriptSrc).toContain("'unsafe-eval'");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps 'wasm-unsafe-eval' off app pages", () => {
    const csp = proxy(makeRequest('https://app.bike4mind.com/dashboard')).headers.get('Content-Security-Policy');
    expect(csp).not.toContain("'wasm-unsafe-eval'");
  });
});

describe('proxy CSP script-src — dev-only unsafe-eval boundary', () => {
  // #8512 deliberately removed 'unsafe-eval' from the deployed CSP; it is re-added ONLY in
  // development (Turbopack/React dev needs eval()). These cases lock the env boundary so a
  // regression that re-broadens it — or drops the `NODE_ENV === 'development'` guard —
  // fails CI instead of silently re-weakening the production policy.
  const scriptSrc = (url: string): string => {
    const csp = proxy(makeRequest(url)).headers.get('Content-Security-Policy') ?? '';
    return (
      csp
        .split(';')
        .map(d => d.trim())
        .find(d => d.startsWith('script-src')) ?? ''
    );
  };

  it("does NOT include 'unsafe-eval' outside development (vitest defaults NODE_ENV=test)", () => {
    expect(scriptSrc('https://app.bike4mind.com/dashboard')).not.toContain("'unsafe-eval'");
  });

  it("includes 'unsafe-eval' when NODE_ENV === 'development'", () => {
    vi.stubEnv('NODE_ENV', 'development');
    try {
      expect(scriptSrc('https://app.bike4mind.com/dashboard')).toContain("'unsafe-eval'");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('proxy CSP - optional PYODIDE_BASE_URL mirror', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const directive = (csp: string, name: string): string =>
    csp
      .split(';')
      .map(d => d.trim())
      .find(d => d.startsWith(`${name} `)) ?? '';

  it('adds a valid mirror origin (no path) to both script-src and connect-src', () => {
    vi.stubEnv('PYODIDE_BASE_URL', 'http://mirror.local:8080/pyodide/v0.25.1/full/');
    const csp = proxy(makeRequest('https://app.bike4mind.com/dashboard')).headers.get('Content-Security-Policy') ?? '';
    expect(directive(csp, 'script-src')).toContain('http://mirror.local:8080');
    expect(directive(csp, 'connect-src')).toContain('http://mirror.local:8080');
    expect(csp).not.toContain('/pyodide/v0.25.1/full/');
  });

  it('warns and omits an invalid mirror value rather than injecting extra directives', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('PYODIDE_BASE_URL', 'http://evil ; script-src none');
    const csp = proxy(makeRequest('https://app.bike4mind.com/dashboard')).headers.get('Content-Security-Policy') ?? '';
    expect(csp).not.toContain('evil');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('adds nothing when unset, empty, or invalid - byte-identical to the no-var baseline', () => {
    const url = 'https://app.bike4mind.com/dashboard';
    // afterEach clears stubs and PYODIDE_BASE_URL is not in the base env, so this is the no-var baseline.
    const baseline = proxy(makeRequest(url)).headers.get('Content-Security-Policy') ?? '';
    expect(baseline).toContain('https://cdn.jsdelivr.net'); // the default CDN is already allow-listed

    vi.stubEnv('PYODIDE_BASE_URL', '');
    expect(proxy(makeRequest(url)).headers.get('Content-Security-Policy')).toBe(baseline);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('PYODIDE_BASE_URL', 'not a url');
    expect(proxy(makeRequest(url)).headers.get('Content-Security-Policy')).toBe(baseline);
    warn.mockRestore();
  });
});

describe('proxy origin verification', () => {
  const SECRET = 'a'.repeat(48);
  type Forwarded = { status: number; forwardedRequestHeaders?: Headers };

  beforeEach(() => {
    vi.stubEnv('ORIGIN_VERIFY_SECRET', SECRET);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('passes a request carrying the secret and strips the header before handlers see it', () => {
    const response = proxy(
      makeRequest('https://app.bike4mind.com/api/health', { 'x-b4m-origin-verify': SECRET, 'x-other': '1' })
    ) as unknown as Forwarded;
    expect(response.status).toBe(200);
    expect(response.forwardedRequestHeaders?.has('x-b4m-origin-verify')).toBe(false);
    expect(response.forwardedRequestHeaders?.get('x-other')).toBe('1');
  });

  it.each(['/api/health', '/api/v1/chat', '/dashboard'])('403s %s when the header is missing', path => {
    expect(proxy(makeRequest(`https://abc.lambda-url.us-east-2.on.aws${path}`)).status).toBe(403);
  });

  it.each([
    ['wrong', 'b'.repeat(48)],
    ['short', 'a'.repeat(47)],
    ['long', 'a'.repeat(49)],
  ])('403s a %s header value', (_label, value) => {
    const response = proxy(makeRequest('https://app.bike4mind.com/api/health', { 'x-b4m-origin-verify': value }));
    expect(response.status).toBe(403);
  });

  it('never logs the header value', () => {
    proxy(makeRequest('https://app.bike4mind.com/api/health', { 'x-b4m-origin-verify': 'leaked-value' }));
    expect(String(vi.mocked(console.warn).mock.calls)).not.toContain('leaked-value');
  });

  it('does not gate or rewrite request headers when the secret is unset', () => {
    vi.stubEnv('ORIGIN_VERIFY_SECRET', '');
    const response = proxy(makeRequest('https://app.bike4mind.com/api/health')) as unknown as Forwarded;
    expect(response.status).toBe(200);
    expect(response.forwardedRequestHeaders).toBeUndefined();
  });

  it('removes unverified fingerprint headers without refusing access', () => {
    vi.stubEnv('ORIGIN_VERIFY_SECRET', '');
    const response = proxy(
      makeRequest('https://example.com/api/otc/verify', {
        'cloudfront-viewer-ja4-fingerprint': 'client-supplied',
      })
    ) as unknown as Forwarded;
    expect(response.status).toBe(200);
    expect(response.forwardedRequestHeaders?.has('cloudfront-viewer-ja4-fingerprint')).toBe(false);
  });

  it('preserves a fingerprint only after origin verification', () => {
    const response = proxy(
      makeRequest('https://example.com/api/otc/verify', {
        'x-b4m-origin-verify': SECRET,
        'cloudfront-viewer-ja4-fingerprint': 'synthetic',
      })
    ) as unknown as Forwarded;
    expect(response.forwardedRequestHeaders?.get('cloudfront-viewer-ja4-fingerprint')).toBe('synthetic');
  });

  it('strips the fingerprint on self-host even after origin verification', () => {
    vi.stubEnv('B4M_SELF_HOST', 'true');
    const response = proxy(
      makeRequest('https://example.com/api/otc/verify', {
        'x-b4m-origin-verify': SECRET,
        'cloudfront-viewer-ja4-fingerprint': 'synthetic',
      })
    ) as unknown as Forwarded;
    expect(response.status).toBe(200);
    expect(response.forwardedRequestHeaders?.has('cloudfront-viewer-ja4-fingerprint')).toBe(false);
  });
});

describe('proxy server-action probes', () => {
  function makePost(url: string, headers: Record<string, string> = {}): NextRequest {
    return { ...makeRequest(url, headers), method: 'POST' } as NextRequest;
  }

  it.each(['/', '/dashboard', '/api/health'])('404s a POST to %s carrying Next-Action + RSC headers', path => {
    const response = proxy(makePost(`https://app.bike4mind.com${path}`, { 'Next-Action': 'x', RSC: '1' }));
    expect(response.status).toBe(404);
  });

  it('404s a Next-Action header even without RSC', () => {
    expect(proxy(makePost('https://app.bike4mind.com/', { 'Next-Action': 'x' })).status).toBe(404);
  });

  it('passes an ordinary API POST through', () => {
    const response = proxy(makePost('https://app.bike4mind.com/api/health', { 'content-type': 'application/json' }));
    expect(response.status).toBe(200);
  });

  describe('ordering against the [SECURITY] guards', () => {
    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it('still 403s and logs a direct-origin probe', () => {
      vi.stubEnv('ORIGIN_VERIFY_SECRET', 'a'.repeat(48));
      const response = proxy(makePost('https://abc.lambda-url.us-east-2.on.aws/', { 'Next-Action': 'x' }));
      expect(response.status).toBe(403);
      expect(String(vi.mocked(console.warn).mock.calls)).toContain('Blocked direct-origin request');
    });

    it('still 400s and logs a probe on a malformed path', () => {
      const response = proxy(makePost('https://app.bike4mind.com/%25zz', { 'Next-Action': 'x' }));
      expect(response.status).toBe(400);
      expect(String(vi.mocked(console.warn).mock.calls)).toContain('Blocked malformed URL encoding');
    });
  });
});

describe('proxy configured object-store origin', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const policy = () => proxy(makeRequest('https://app.example.invalid/home')).headers.get('Content-Security-Policy')!;
  const directives = (csp: string) =>
    Object.fromEntries(
      csp
        .split(';')
        .filter(part => part.trim())
        .map(part => {
          const [name, ...sources] = part.trim().split(/\s+/);
          return [name, sources];
        })
    );

  it.each([
    [' http://127.0.0.1:19000/ ', 'http://127.0.0.1:19000'],
    ['https://objects.example.invalid/prefix?value=1#fragment', 'https://objects.example.invalid'],
    ['https://user:fixture@objects.example.invalid:443/path', 'https://objects.example.invalid'],
  ])('adds only the normalized object-store origin for %s', (configured, origin) => {
    vi.stubEnv('S3_PRESIGN_ENDPOINT', '');
    const baseline = directives(policy());
    vi.stubEnv('S3_PRESIGN_ENDPOINT', configured);
    const actual = directives(policy());
    expect(Object.keys(actual)).toEqual(Object.keys(baseline));
    for (const [name, sources] of Object.entries(baseline)) {
      expect(actual[name]).toEqual(
        ['connect-src', 'img-src', 'media-src'].includes(name) ? [...sources, origin] : sources
      );
    }
  });

  it('keeps the complete default policy unchanged when unset or blank', () => {
    vi.stubEnv('S3_PRESIGN_ENDPOINT', undefined);
    const baseline = policy();
    for (const blank of ['', '   ']) {
      vi.stubEnv('S3_PRESIGN_ENDPOINT', blank);
      expect(policy()).toBe(baseline);
    }
  });

  it.each([
    'not-a-url',
    'ftp://objects.example.invalid',
    'https://objects.example.invalid;extra',
    'https://objects.example.invalid\n.other',
    'https://*.example.invalid',
    'https://objects,example.invalid',
    'https://objects.example.invalid\u0001',
    'https://objects.example.invalid\u007f',
  ])('omits invalid configuration with a value-free diagnostic: %s', configured => {
    vi.stubEnv('S3_PRESIGN_ENDPOINT', '');
    const baseline = policy();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('S3_PRESIGN_ENDPOINT', configured);
    expect(policy()).toBe(baseline);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
      name: 'S3_PRESIGN_ENDPOINT',
      message: '[csp] ignoring invalid deployment media origin',
    });
  });

  it.each(['/api/files', '/p/example', '/embed/chat'])('preserves policy exclusions for %s', path => {
    vi.stubEnv('S3_PRESIGN_ENDPOINT', 'https://objects.example.invalid');
    expect(proxy(makeRequest(`https://app.example.invalid${path}`)).headers.get('Content-Security-Policy')).toBeNull();
  });
});

// The owner's management listing shows thumbnails as presigned GETs on the published-artifacts
// bucket (server/services/publish/thumbnailUrl.ts). img-src governs the <img>; connect-src governs
// the service worker's image-cache re-fetch. A policy that narrows either drops them silently.
describe('proxy CSP admits owner-only artifact thumbnail links', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const admits = (csp: string, directive: string, url: string) => {
    const { protocol, host, origin } = new URL(url);
    const sources = (csp.match(new RegExp(`${directive} ([^;]*)`))?.[1] ?? '').trim().split(/\s+/);
    return sources.some(source => {
      if (source === origin) return true;
      const wildcard = /^(https?:)\/\/\*\.([^/]+)$/.exec(source);
      return !!wildcard && wildcard[1] === protocol && host.endsWith(`.${wildcard[2]}`);
    });
  };
  const thumbnailPath = `/publish-thumbnails/pub1/${'a'.repeat(64)}.webp?X-Amz-Signature=fixture`;

  it.each(['img-src', 'connect-src'])('%s admits a hosted presigned S3 link', directive => {
    vi.stubEnv('S3_PRESIGN_ENDPOINT', '');
    const csp = proxy(makeRequest('https://app.example.invalid/home')).headers.get('Content-Security-Policy') ?? '';
    expect(admits(csp, directive, `https://example-bucket.s3.us-east-1.amazonaws.com${thumbnailPath}`)).toBe(true);
  });

  it.each(['img-src', 'connect-src'])('%s admits a self-host object-store link', directive => {
    vi.stubEnv('S3_PRESIGN_ENDPOINT', 'https://objects.example.invalid');
    const csp = proxy(makeRequest('https://app.example.invalid/home')).headers.get('Content-Security-Policy') ?? '';
    expect(admits(csp, directive, `https://objects.example.invalid/example-bucket${thumbnailPath}`)).toBe(true);
  });
});

describe("proxy upstream What's New feed origin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const policy = () => proxy(makeRequest('https://app.example.invalid/home')).headers.get('Content-Security-Policy')!;
  const sourcesOf = (csp: string, name: string) =>
    csp
      .split(';')
      .map(part => part.trim().split(/\s+/))
      .find(([directive]) => directive === name)!
      .slice(1);

  it('lets media, posters and the service worker load from the upstream origin', () => {
    vi.stubEnv('WHATS_NEW_FEED_URL', 'https://upstream.example.invalid/api/v1/whats-new');
    const csp = policy();
    for (const name of ['connect-src', 'img-src', 'media-src']) {
      expect(sourcesOf(csp, name)).toContain('https://upstream.example.invalid');
    }
    expect(sourcesOf(csp, 'script-src')).not.toContain('https://upstream.example.invalid');
  });

  it('adds nothing for an unset or non-https feed', () => {
    vi.stubEnv('WHATS_NEW_FEED_URL', '');
    const baseline = policy();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WHATS_NEW_FEED_URL', 'http://upstream.example.invalid/api/v1/whats-new');
    expect(policy()).toBe(baseline);
  });
});

describe('proxy [SECURITY] log lines redact share-link tokens', () => {
  const token = 'synthetic-share-token-0123456789';
  const warned = () => String(vi.mocked(console.warn).mock.calls);

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([`/a/${token}`, `/p/a/${token}`, `/uc/a/${token}`, `/api/publish/serve/%61/${token}`])(
    'redacts the direct-origin line for %s',
    path => {
      vi.stubEnv('ORIGIN_VERIFY_SECRET', 'a'.repeat(48));
      expect(proxy(makeRequest(`https://app.bike4mind.com${path}`)).status).toBe(403);
      expect(warned()).toContain('Blocked direct-origin request');
      expect(warned()).toContain('[redacted]');
      expect(warned()).not.toContain(token);
    }
  );

  it('redacts the path traversal line', () => {
    expect(proxy(makeRequest(`https://app.bike4mind.com/a/${token}/..%2fx`)).status).toBe(400);
    expect(warned()).toContain('Blocked path traversal attempt');
    expect(warned()).not.toContain(token);
  });

  it('redacts the malformed encoding line', () => {
    expect(proxy(makeRequest(`https://app.bike4mind.com/a/${token}/%25zz`)).status).toBe(400);
    expect(warned()).toContain('Blocked malformed URL encoding');
    expect(warned()).not.toContain(token);
  });
});

describe('proxy report-only shell policy', () => {
  const REPORT_ONLY = 'Content-Security-Policy-Report-Only';
  const scriptSrc = (policy: string | null) =>
    policy
      ?.split(';')
      .find(d => d.trim().startsWith('script-src'))
      ?.trim();

  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows the shell scripts by hash instead of unsafe-inline, and reports instead of blocking', () => {
    const response = proxy(makeRequest('https://app.example.com/notebooks/abc'));
    const reportOnly = response.headers.get(REPORT_ONLY);
    expect(scriptSrc(reportOnly)).toBe(
      "script-src 'self' 'sha256-aGFzaE9uZQ==' 'sha256-aGFzaFR3bw==' 'unsafe-eval' 'report-sample' blob: https://accounts.google.com https://js.stripe.com https://apis.google.com https://cdn.jsdelivr.net https://www.googletagmanager.com https://www.redditstatic.com https://connect.facebook.net https://challenges.cloudflare.com"
    );
    expect(reportOnly).toContain('report-uri /api/csp-report;');
    // The enforced policy is unchanged.
    expect(scriptSrc(response.headers.get('Content-Security-Policy'))).toContain("'unsafe-inline'");
  });

  it('carries only script-src and worker-src, so it reports nothing the enforced policy already applies', () => {
    const response = proxy(makeRequest('https://app.example.com/'));
    const directives = (response.headers.get(REPORT_ONLY) ?? '')
      .split(';')
      .map(d => d.trim().split(' ')[0])
      .filter(Boolean);
    expect(directives).toEqual(['script-src', 'worker-src', 'report-uri']);
    const enforcedWorkerSrc = response.headers
      .get('Content-Security-Policy')
      ?.split(';')
      .find(d => d.trim().startsWith('worker-src'))
      ?.trim();
    expect(response.headers.get(REPORT_ONLY)).toContain(`${enforcedWorkerSrc};`);
  });

  it.each(['/status/incidents/abc', '/status/products/abc', '/api/user', '/p/page'])(
    'is not sent on %s, which does not serve the prebuilt shell',
    pathname => {
      expect(proxy(makeRequest(`https://app.example.com${pathname}`)).headers.get(REPORT_ONLY)).toBeNull();
    }
  );

  it('is not sent on self-host', () => {
    vi.stubEnv('B4M_SELF_HOST', 'true');
    const response = proxy(makeRequest('https://app.example.com/'));
    expect(response.headers.get(REPORT_ONLY)).toBeNull();
    expect(response.headers.get('Content-Security-Policy')).toContain("'unsafe-inline'");
  });

  it('is not sent outside a production build, where the hashes are not written', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(proxy(makeRequest('https://app.example.com/')).headers.get(REPORT_ONLY)).toBeNull();
  });
});
