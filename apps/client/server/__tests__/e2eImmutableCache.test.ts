import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Route } from '@playwright/test';
import { clearImmutableCache, createImmutableCache, installWafBypass } from '../../e2e/helpers/waf-bypass';

type Reply = { status: number; headers?: Record<string, string>; body?: string };
type Fulfilled = { status?: number; headers?: Record<string, string>; body?: Buffer; response?: Reply };

const A = 'https://api.example.com';

function createHarness(replies: Record<string, Reply>) {
  let handler: ((route: Route) => Promise<void>) | undefined;
  let fetches = 0;
  const context = {
    route: async (_matcher: unknown, fn: (route: Route) => Promise<void>) => {
      handler = fn;
    },
  } as unknown as BrowserContext;

  async function request(url: string, { method = 'GET', navigation = false } = {}) {
    let fulfilled: Fulfilled | undefined;
    const route = {
      request: () => ({
        url: () => url,
        method: () => method,
        headers: () => ({}),
        postDataBuffer: () => null,
        isNavigationRequest: () => navigation,
      }),
      fetch: async (options?: { url?: string }) => {
        fetches++;
        const reply = replies[options?.url ?? url] ?? { status: 200 };
        return {
          status: () => reply.status,
          headers: () => reply.headers ?? {},
          dispose: async () => {},
          body: async () => Buffer.from(reply.body ?? ''),
          reply,
        };
      },
      fulfill: async (options: Fulfilled & { response?: { reply: Reply } }) => {
        fulfilled = options.response ? { response: options.response.reply } : options;
      },
      abort: async () => {},
    } as unknown as Route;
    await handler!(route);
    return fulfilled;
  }

  return { context, request, fetches: () => fetches };
}

const IMMUTABLE = { 'cache-control': 'public, max-age=31536000, immutable', 'content-type': 'text/javascript' };

describe('createImmutableCache', () => {
  const entry = (size: number) => ({ status: 200, headers: {}, body: Buffer.alloc(size) });

  it('evicts the oldest entries once the byte cap is exceeded', () => {
    const cache = createImmutableCache(10);
    cache.set('a', entry(4));
    cache.set('b', entry(4));
    cache.set('c', entry(4));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeDefined();
    expect(cache.get('c')).toBeDefined();
    expect(cache.size).toBe(8);
  });

  it('does not keep an entry larger than the cap', () => {
    const cache = createImmutableCache(10);
    cache.set('big', entry(11));
    expect(cache.get('big')).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('replaces an existing key without double counting', () => {
    const cache = createImmutableCache(10);
    cache.set('a', entry(4));
    cache.set('a', entry(6));
    expect(cache.size).toBe(6);
  });
});

describe('WAF bypass immutable response cache', () => {
  beforeEach(() => {
    vi.stubEnv('API_URL', A);
    vi.stubEnv('E2E_WAF_BYPASS_TOKEN', 'waf-token');
    clearImmutableCache();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('serves a repeat request for an immutable 200 from memory with headers and body intact', async () => {
    const harness = createHarness({ [`${A}/_next/static/a.js`]: { status: 200, headers: IMMUTABLE, body: 'code' } });
    await installWafBypass(harness.context);
    await harness.request(`${A}/_next/static/a.js`);
    const second = await harness.request(`${A}/_next/static/a.js`);
    expect(harness.fetches()).toBe(1);
    expect(second?.status).toBe(200);
    expect(second?.headers).toEqual(IMMUTABLE);
    expect(second?.body?.toString()).toBe('code');
  });

  it('never caches a non-200, even with an immutable cache-control', async () => {
    const harness = createHarness({ [`${A}/_next/static/gone.js`]: { status: 404, headers: IMMUTABLE } });
    await installWafBypass(harness.context);
    await harness.request(`${A}/_next/static/gone.js`);
    const second = await harness.request(`${A}/_next/static/gone.js`);
    expect(harness.fetches()).toBe(2);
    expect(second?.response?.status).toBe(404);
  });

  it('drops transfer framing headers from the cached copy', async () => {
    const framed = { ...IMMUTABLE, 'content-encoding': 'gzip', 'content-length': '99', 'transfer-encoding': 'chunked' };
    const harness = createHarness({ [`${A}/_next/static/c.js`]: { status: 200, headers: framed, body: 'code' } });
    await installWafBypass(harness.context);
    await harness.request(`${A}/_next/static/c.js`);
    const second = await harness.request(`${A}/_next/static/c.js`);
    expect(second?.headers).toEqual(IMMUTABLE);
  });

  it('does not cache a 200 without immutable', async () => {
    const harness = createHarness({ [`${A}/api/x`]: { status: 200, headers: { 'cache-control': 'max-age=60' } } });
    await installWafBypass(harness.context);
    await harness.request(`${A}/api/x`);
    await harness.request(`${A}/api/x`);
    expect(harness.fetches()).toBe(2);
  });

  it('does not cache navigations or non-GET requests', async () => {
    const harness = createHarness({ [`${A}/page`]: { status: 200, headers: IMMUTABLE } });
    await installWafBypass(harness.context);
    await harness.request(`${A}/page`, { navigation: true });
    await harness.request(`${A}/page`, { navigation: true });
    await harness.request(`${A}/page`, { method: 'POST' });
    await harness.request(`${A}/page`, { method: 'POST' });
    expect(harness.fetches()).toBe(4);
  });

  it('does not store a redirected 200 under the original url', async () => {
    const harness = createHarness({
      [`${A}/a.js`]: { status: 302, headers: { location: `${A}/b.js` } },
      [`${A}/b.js`]: { status: 200, headers: IMMUTABLE, body: 'code' },
    });
    await installWafBypass(harness.context);
    await harness.request(`${A}/a.js`);
    await harness.request(`${A}/a.js`);
    expect(harness.fetches()).toBe(4);
  });

  it('keeps slow link pacing on a cached response', async () => {
    const harness = createHarness({
      [`${A}/_next/static/b.js`]: { status: 200, headers: IMMUTABLE, body: 'x'.repeat(500) },
    });
    await installWafBypass(harness.context, { slowLink: { latency: 40, downloadThroughput: 10_000 } });
    await harness.request(`${A}/_next/static/b.js`);
    const started = Date.now();
    await harness.request(`${A}/_next/static/b.js`);
    expect(harness.fetches()).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(85);
  });
});
