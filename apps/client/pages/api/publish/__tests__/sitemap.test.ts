import { beforeEach, describe, expect, it, vi } from 'vitest';

const refs = vi.hoisted(() => ({
  baseApiOptions: undefined as unknown,
  list: vi.fn(),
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
}));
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
    refs.origin = 'https://app.example.test/';
    vi.stubEnv('NEXT_PUBLIC_SEED_STAGE_NAME', '');
  });

  it('is public: crawlers fetch it without credentials', () => {
    expect(refs.baseApiOptions).toEqual({ auth: false });
  });

  it('lists canonical /p/ urls with lastmod and cache headers', async () => {
    refs.list.mockResolvedValue([
      { tier: 'user', scopeId: 'u1', slug: 'hello', updatedAt: new Date('2026-01-02T00:00:00.000Z') },
    ]);

    const { status, body, headers } = await get();

    expect(status).toBe(200);
    expect(body).toContain(
      '<loc>https://app.example.test/p/u/u1/hello</loc><lastmod>2026-01-02T00:00:00.000Z</lastmod>'
    );
    expect(headers['Content-Type']).toBe('application/xml; charset=utf-8');
    expect(headers['Cache-Control']).toBe('public, max-age=0, s-maxage=900, stale-while-revalidate=300');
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
