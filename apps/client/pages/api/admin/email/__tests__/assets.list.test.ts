// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const h = vi.hoisted(() => ({
  routes: {} as Record<string, unknown>,
  list: vi.fn(),
  listProducts: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const chain = {
      get: (fn: unknown) => ((h.routes.GET = fn), chain),
      post: (fn: unknown) => ((h.routes.POST = fn), fn),
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: vi.fn() }));
vi.mock('@bike4mind/database/models/infra/email/EmailAssetModel', () => ({
  emailAssetRepository: { list: h.list, listProducts: h.listProducts },
}));

import { EMAIL_IMAGE_WARN_BYTES } from '@server/email/emailAssetImage';

await import('../assets');
const list = () => h.routes.GET as (req: Request, res: Response) => Promise<unknown>;

const ID_A = '64b000000000000000000002';
const ID_B = '64b000000000000000000001';

const doc = (id: string, overrides: Record<string, unknown> = {}) => ({
  _id: id,
  key: `email-assets/newsletters/2026-12/${id}.png`,
  contentType: 'image/png',
  bytes: 1000,
  width: 600,
  height: 300,
  products: ['acme'],
  originalName: 'hero.png',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  purgingAt: null,
  ...overrides,
});

const get = async (query: Record<string, unknown> = {}, isAdmin = false) => {
  const res = {} as Response & { statusCode: number; body: Record<string, unknown> };
  res.status = vi.fn((code: number) => ((res.statusCode = code), res)) as unknown as Response['status'];
  res.json = vi.fn((payload: Record<string, unknown>) => ((res.body = payload), res)) as unknown as Response['json'];
  await list()(
    { query, user: { isAdmin, adminPermissions: [] }, logger: { info: vi.fn() } } as unknown as Request,
    res
  );
  return res;
};

describe('GET /api/admin/email/assets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.list.mockResolvedValue({
      items: [doc(ID_A), doc(ID_B, { bytes: EMAIL_IMAGE_WARN_BYTES + 1 })],
      nextCursor: ID_B,
    });
    h.listProducts.mockResolvedValue(['acme', 'beta']);
    process.env.NEXT_PUBLIC_CDN_URL = 'https://cdn.example.com';
  });
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_CDN_URL;
  });

  it('returns list items with CDN URLs, the next cursor and the product facet', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(h.list).toHaveBeenCalledWith({ limit: 48, includePurging: false });
    expect(h.listProducts).toHaveBeenCalledWith(false);
    expect(res.body.nextCursor).toBe(ID_B);
    expect(res.body.products).toEqual(['acme', 'beta']);
    const items = res.body.items as Array<Record<string, unknown>>;
    expect(items.map(i => i.id)).toEqual([ID_A, ID_B]);
    expect(String(items[0].url)).toMatch(new RegExp(`^https://cdn\\.example\\.com/.*${ID_A}\\.png$`));
    expect(items[0]).toMatchObject({ width: 600, height: 300, originalName: 'hero.png', large: false, purging: false });
    expect(items[0].createdAt).toBe('2026-12-01T00:00:00.000Z');
    expect(items[1].large).toBe(true);
  });

  it('includes pending deletions when the caller is a full admin', async () => {
    h.list.mockResolvedValue({ items: [doc(ID_A, { purgingAt: new Date() })], nextCursor: null });
    const res = await get({}, true);
    expect(h.list).toHaveBeenCalledWith({ limit: 48, includePurging: true });
    expect(h.listProducts).toHaveBeenCalledWith(true);
    expect(res.body.items).toMatchObject([{ id: ID_A, purging: true }]);
  });

  it('passes the product filter, cursor and limit through', async () => {
    await get({ product: 'acme', cursor: ID_A, limit: '10' });
    expect(h.list).toHaveBeenCalledWith({ product: 'acme', cursor: ID_A, limit: 10, includePurging: false });
  });

  it.each([
    [{ product: 'Bad_Slug' }, 'Invalid product'],
    [{ cursor: 'not-an-id' }, 'Invalid cursor'],
    [{ limit: '0' }, 'Invalid limit'],
    [{ limit: '101' }, 'Invalid limit'],
    [{ limit: '2.5' }, 'Invalid limit'],
    [{ product: ['a', 'b'] }, 'Repeated query parameter'],
  ])('rejects %j with 400', async (query, error) => {
    const res = await get(query);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe(error);
    expect(h.list).not.toHaveBeenCalled();
  });

  it('accepts the maximum page size', async () => {
    await get({ limit: '100' });
    expect(h.list).toHaveBeenCalledWith({ limit: 100, includePurging: false });
  });
});
