import { beforeEach, describe, expect, it, vi } from 'vitest';

const refs = vi.hoisted(() => ({
  baseApiOptions: undefined as unknown,
  list: vi.fn(),
  feeds: vi.fn(),
  maxUrls: 50_000,
  origin: 'https://app.example.test/',
}));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    refs.baseApiOptions = options;
    return { get: (fn: (req: unknown, res: unknown) => unknown) => fn };
  },
}));
vi.mock('@bike4mind/database/models/content/listSearchListedPublishedArtifacts', () => ({
  listSearchListedPublishedArtifacts: refs.list,
  get SEARCH_SITEMAP_MAX_URLS() {
    return refs.maxUrls;
  },
}));
vi.mock('@server/services/publish/officialFeed', () => ({ listOfficialFeedEntries: refs.feeds }));
vi.mock('@client/config/general', () => ({
  get CANONICAL_ORIGIN() {
    return refs.origin;
  },
}));

import handler from '../sitemap';

async function get(): Promise<{ status?: number; body?: string; headers: Record<string, string> }> {
  const out: { status?: number; body?: string; headers: Record<string, string> } = { headers: {} };
  const res = {
    setHeader: (name: string, value: string) => (out.headers[name] = value),
    status: (code: number) => {
      out.status = code;
      return res;
    },
    send: (b: string) => (out.body = b),
    end: () => undefined,
  };
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)({}, res);
  return out;
}

describe('GET /api/publish/sitemap', () => {
  beforeEach(() => {
    refs.list.mockReset();
    refs.maxUrls = 50_000;
    refs.feeds.mockReset().mockResolvedValue([]);
    refs.origin = 'https://app.example.test/';
    vi.stubEnv('NEXT_PUBLIC_SEED_STAGE_NAME', '');
  });

  it('is public: crawlers fetch it without credentials', () => {
    expect(refs.baseApiOptions).toEqual({ auth: false });
  });

  it('lists canonical /p/ urls with lastmod and cache headers', async () => {
    refs.list.mockResolvedValue([
      {
        publicId: 'b1',
        tier: 'user',
        scopeId: 'u1',
        slug: 'hello',
        source: { kind: 'bundle' },
        publishedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
      {
        publicId: 'r1',
        tier: 'user',
        scopeId: 'u1',
        slug: 'a-reply',
        source: { kind: 'reply' },
        publishedAt: new Date('2026-01-03T00:00:00.000Z'),
      },
      {
        publicId: 'f1',
        tier: 'user',
        scopeId: 'u1',
        slug: 'a-file',
        source: { kind: 'fabfile' },
        publishedAt: new Date('2026-01-04T00:00:00.000Z'),
      },
    ]);

    const { status, body, headers } = await get();

    expect(status).toBe(200);
    expect(body).toContain(
      '<loc>https://app.example.test/p/u/u1/hello</loc><lastmod>2026-01-02T00:00:00.000Z</lastmod>'
    );
    expect(body).toContain('<loc>https://app.example.test/p/r/r1</loc><lastmod>2026-01-03T00:00:00.000Z</lastmod>');
    expect(body).toContain('<loc>https://app.example.test/p/f/f1</loc><lastmod>2026-01-04T00:00:00.000Z</lastmod>');
    expect(body).not.toContain('/p/u/u1/a-reply');
    expect(body).not.toContain('/p/u/u1/a-file');
    expect(headers['Content-Type']).toBe('application/xml; charset=utf-8');
    expect(headers['Cache-Control']).toBe('public, max-age=0, s-maxage=900, stale-while-revalidate=300');
  });

  it('lists organization feeds first and stays within the url limit', async () => {
    refs.maxUrls = 2;
    refs.feeds.mockResolvedValue([{ path: '/o/acme', lastmod: new Date('2026-01-05T00:00:00.000Z') }]);
    refs.list.mockResolvedValue(
      ['one', 'two'].map(slug => ({
        publicId: slug,
        tier: 'user',
        scopeId: 'u1',
        slug,
        source: { kind: 'bundle' },
        publishedAt: new Date('2026-01-02T00:00:00.000Z'),
      }))
    );

    const { body } = await get();

    expect(body).toContain('<loc>https://app.example.test/o/acme</loc><lastmod>2026-01-05T00:00:00.000Z</lastmod>');
    expect(body).toContain('/p/u/u1/one');
    expect(body).not.toContain('/p/u/u1/two');
  });

  it('serves an empty urlset without querying when no canonical origin is configured', async () => {
    refs.origin = '';

    const { status, body } = await get();

    expect(status).toBe(200);
    expect(body).not.toContain('<url>');
    expect(refs.list).not.toHaveBeenCalled();
  });

  it('404s on a non-crawlable stage without querying', async () => {
    vi.stubEnv('NEXT_PUBLIC_SEED_STAGE_NAME', 'staging');

    const { status } = await get();

    expect(status).toBe(404);
    expect(refs.list).not.toHaveBeenCalled();
  });
});
