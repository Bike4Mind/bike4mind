// @vitest-environment node
/**
 * Route tests for GET /api/v1/public-data-lakes. `baseApi` and the catalog read are stubbed; the
 * contract prelude, its response drift check, the card mapper and the keyset cursor run for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  ApiKeyScope,
  DATA_LAKE_READ_API_KEY_SCOPES,
  ListPublicDataLakesResponseSchema,
  isZodError,
  listPublicDataLakesContract,
} from '@bike4mind/common';
import { decideScopeGate } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';

const h = vi.hoisted(() => ({
  browse: vi.fn(),
  record: vi.fn(),
  adminReached: vi.fn(),
  baseApiOptions: [] as Array<Record<string, unknown> | undefined>,
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options?: Record<string, unknown>) => {
    h.baseApiOptions.push(options);
    type Mw = (req: unknown, res: unknown, next: () => void) => unknown;
    const used: Mw[] = [];
    const compose =
      (...handlers: Mw[]) =>
      async (req: unknown, res: unknown) => {
        for (const handler of [...used, ...handlers]) {
          let advanced = false;
          await handler(req, res, () => {
            advanced = true;
          });
          if (!advanced) return;
        }
      };
    const chain: Record<string, unknown> = {};
    chain.use = (mw: Mw) => {
      used.push(mw);
      return chain;
    };
    chain.get = compose;
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: () => 60 }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: async () => {
    h.adminReached();
    return { userId: 'u1', isAdmin: true, userTags: [], organizationIds: [] };
  },
  toMemberAccessContext: async () => ({ userId: 'u1', isAdmin: false, userTags: [], organizationIds: [] }),
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeRepository: {},
  dataLakeResearchConfigRepository: {},
  lakeAccessEventRepository: {},
  lakeFollowRepository: {},
  userRepository: {},
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    dataLakeService: { ...actual.dataLakeService, browsePublicDataLakes: h.browse, recordLakeAccessEvent: h.record },
  };
});

const { default: handler } = await import('@pages/api/v1/public-data-lakes');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const summary = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: `65a00000000000000000000${n}`,
  slug: `lake-${n}`,
  name: `Lake ${n}`,
  description: n === 1 ? 'First' : undefined,
  fileTagPrefix: `l${n}:`,
  ownerDisplayName: 'Casey',
  fileCount: n,
  totalSizeBytes: n * 10,
  isOwn: false,
  canManage: false,
  lastUpdatedAt: new Date('2026-02-01T00:00:00.000Z'),
  ...overrides,
});

async function call(query: Record<string, string> = {}) {
  const { req, res } = createMocks({ method: 'GET', query });
  Object.assign(req, { user: { id: 'u1', organizationId: null }, logger });
  try {
    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode ?? (isZodError(error) ? 422 : 500);
    return { status, body: {} as Record<string, unknown> };
  }
  return { status: res._getStatusCode(), body: res._getJSONData() as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.browse.mockResolvedValue({ data: [summary(1), summary(2)], total: 2 });
});

describe('scopes', () => {
  it('needs a data-lake read scope', () => {
    const scopes = [...DATA_LAKE_READ_API_KEY_SCOPES];
    expect(listPublicDataLakesContract.scopes).toEqual(scopes);
    expect(Object.keys(listPublicDataLakesContract.responses)).toContain('403');
    expect(decideScopeGate(scopes, [ApiKeyScope.AI_GENERATE], new Set())).toEqual({ outcome: 'deny' });
    expect(decideScopeGate(scopes, [ApiKeyScope.DATALAKE_READ], new Set())).toEqual({ outcome: 'allow' });
    expect(h.baseApiOptions.map(o => JSON.stringify(o?.requiredScopes))).toEqual([JSON.stringify(scopes)]);
  });
});

describe('GET /api/v1/public-data-lakes', () => {
  it('maps cards to snake_case and omits the follow fields while EnableLakeFollow is off', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(ListPublicDataLakesResponseSchema.safeParse(res.body).success).toBe(true);
    const [first, second] = res.body.data as Record<string, unknown>[];
    expect(first).toEqual({
      id: summary(1).id,
      name: 'Lake 1',
      slug: 'lake-1',
      description: 'First',
      owner_display_name: 'Casey',
      file_count: 1,
      total_size_bytes: 10,
      is_own: false,
      can_manage: false,
      last_updated_at: '2026-02-01T00:00:00.000Z',
    });
    expect(second.description).toBeNull();
    expect(res.body.next_cursor).toBeNull();
    expect(h.adminReached).not.toHaveBeenCalled();
  });

  it('carries trusted_sites, follower_count and is_followed while EnableLakeFollow is on', async () => {
    h.browse.mockResolvedValue({
      data: [summary(1, { trustedSites: ['example.com'], followerCount: 4, isFollowed: true })],
      total: 1,
    });
    const res = await call();
    expect(ListPublicDataLakesResponseSchema.safeParse(res.body).success).toBe(true);
    expect((res.body.data as Record<string, unknown>[])[0]).toMatchObject({
      trusted_sites: ['example.com'],
      follower_count: 4,
      is_followed: true,
    });
  });

  it('never serves an owner email, even when the summary carries one', async () => {
    h.browse.mockResolvedValue({ data: [summary(1, { ownerEmail: 'casey@example.com' })], total: 1 });
    const res = await call();
    expect(JSON.stringify(res.body)).not.toContain('@example.com');
  });

  it('fetches one extra row, serves limit rows, and resumes after the last served (name, id)', async () => {
    h.browse.mockResolvedValueOnce({ data: [summary(1), summary(2), summary(3)], total: 3 });
    const first = await call({ limit: '2', search: 'lake' });
    expect(h.browse.mock.calls[0][1]).toEqual({ search: 'lake', limit: 3, after: undefined });
    expect((first.body.data as unknown[]).length).toBe(2);
    expect(typeof first.body.next_cursor).toBe('string');
    expect(h.record.mock.calls[0][1].resolvedLakeIds).toEqual([summary(1).id, summary(2).id]);

    h.browse.mockResolvedValueOnce({ data: [summary(3)], total: 3 });
    const second = await call({ limit: '2', search: 'lake', cursor: first.body.next_cursor as string });
    expect(h.browse.mock.calls[1][1].after).toEqual({ name: 'Lake 2', id: summary(2).id });
    expect(second.body.next_cursor).toBeNull();
  });

  it('binds a cursor to its search: another search gets 422, the same search still pages', async () => {
    h.browse.mockResolvedValueOnce({ data: [summary(1), summary(2), summary(3)], total: 3 });
    const first = await call({ limit: '2', search: 'lake' });
    const cursor = first.body.next_cursor as string;
    h.browse.mockClear();
    expect((await call({ limit: '2', search: 'other', cursor })).status).toBe(422);
    expect((await call({ limit: '2', cursor })).status).toBe(422);
    expect(h.browse).not.toHaveBeenCalled();
    h.browse.mockResolvedValueOnce({ data: [summary(3)], total: 3 });
    expect((await call({ limit: '2', search: ' lake ', cursor })).status).toBe(200);
  });

  it('rejects a malformed cursor, a foreign cursor and an out-of-range limit with 422', async () => {
    expect((await call({ cursor: 'garbage' })).status).toBe(422);
    const foreign = Buffer.from(JSON.stringify({ v: 1, s: 'v1.data-lakes', after: summary(1).id })).toString(
      'base64url'
    );
    expect((await call({ cursor: foreign })).status).toBe(422);
    expect((await call({ limit: '51' })).status).toBe(422);
    expect(h.browse).not.toHaveBeenCalled();
  });

  it('records no browse access for an empty page', async () => {
    h.browse.mockResolvedValue({ data: [], total: 0 });
    const res = await call();
    expect(res.body).toEqual({ data: [], next_cursor: null });
    expect(h.record).not.toHaveBeenCalled();
  });
});
