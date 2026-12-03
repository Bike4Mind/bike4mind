// @vitest-environment node
/**
 * Route tests for GET /api/v1/data-lakes. `baseApi` is stubbed (no DB connect, no auth chain) but
 * `nextRouteForContract` is not, so query validation and the response drift check run for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { DATA_LAKES, ListDataLakesResponseSchema } from '@bike4mind/common';

const {
  mockListDataLakes,
  mockFindLakes,
  mockComputeStats,
  mockFeatureEnabled,
  mockToMemberAccessContext,
  mockRateLimitOptions,
  mockResolveCaller,
} = vi.hoisted(() => ({
  mockResolveCaller: vi.fn(),
  mockListDataLakes: vi.fn(),
  mockFindLakes: vi.fn(),
  mockComputeStats: vi.fn(),
  mockFeatureEnabled: { value: true },
  mockToMemberAccessContext: vi.fn(),
  mockRateLimitOptions: vi.fn(),
}));

// Keeps next-connect's registrar shape and runs `.use()` middleware ahead of each handler, so the
// feature-flag gate is exercised alongside the contract prelude.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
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
    chain.post = compose;
    chain.delete = compose;
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled:
    () => (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) =>
      mockFeatureEnabled.value
        ? next()
        : res.status(403).json({ error: 'Feature not available', code: 'FEATURE_DISABLED' }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => {
    mockRateLimitOptions(options);
    return (_req: unknown, _res: unknown, next: () => void) => next();
  },
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: () => 60 }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toMemberAccessContext: mockToMemberAccessContext,
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeRepository: { find: mockFindLakes },
  fabFileRepository: { computeDataLakeStats: mockComputeStats },
}));
vi.mock('@server/dataLakes/resolveLakeAccessReasonCaller', () => ({
  resolveLakeAccessReasonCaller: mockResolveCaller,
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return { ...actual, dataLakeService: { ...actual.dataLakeService, listDataLakes: mockListDataLakes } };
});

const { default: handler } = await import('@pages/api/v1/data-lakes/index');
// Captured before any beforeEach clears it: the limiter is built once, at module load.
const rateLimitOptionsAtLoad: unknown = mockRateLimitOptions.mock.calls[0]?.[0];

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const MEMBER_CTX = { userId: 'u1', isAdmin: false, userTags: [], organizationIds: [], entitlementKeys: [] };

const lakeConfig = (id: string, canManage = false) => ({
  id,
  canManage,
  name: `Lake ${id}`,
  slug: `lake-${id}`,
  fileTagPrefix: `${id}:`,
  datalakeTag: `datalake:${id}`,
  status: 'active' as const,
});
const lakeDoc = (id: string) => ({
  ...lakeConfig(id),
  fileCount: 2,
  totalSizeBytes: 20,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  systemPrompt: 'editor only',
});

const callerFollowing = (followedLakeIds: string[] | undefined) => ({
  caller: {
    organizationIds: [],
    userTags: [],
    entitlementKeys: [],
    grantedLakeIds: [],
    orgGrantedLakes: {},
    followedLakeIds: new Set(followedLakeIds ?? []),
  },
  followedLakeIds,
});

const DB_IDS = ['65a000000000000000000003', '65a000000000000000000001', '65a000000000000000000002'];

function get(query: Record<string, string> = {}) {
  const { req, res } = createMocks({ method: 'GET', query });
  Object.assign(req, { user: { id: 'u1', isAdmin: true }, logger });
  return { req, res };
}

async function run(query: Record<string, string> = {}) {
  const { req, res } = get(query);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the contract router's param type carries prelude-only fields
  await (handler as any)(req, res);
  return res;
}

async function errorOf(query: Record<string, string>): Promise<{ statusCode?: number; name?: string }> {
  try {
    await run(query);
  } catch (err) {
    return err as { statusCode?: number; name?: string };
  }
  throw new Error('expected the handler to throw');
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFeatureEnabled.value = true;
  mockToMemberAccessContext.mockResolvedValue(MEMBER_CTX);
  mockListDataLakes.mockResolvedValue(DB_IDS.map(id => lakeConfig(id)));
  mockFindLakes.mockImplementation(async (filter: { _id: { $in: string[] } }) => filter._id.$in.map(lakeDoc));
  mockComputeStats.mockResolvedValue({ fileCount: 9, totalSizeBytes: 90, totalChunkedChars: 0 });
  mockResolveCaller.mockResolvedValue(callerFollowing(undefined));
});

describe('GET /api/v1/data-lakes', () => {
  it('lists the member reach, even for an admin, as one schema-valid page', async () => {
    const res = await run();
    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(ListDataLakesResponseSchema.safeParse(body).success).toBe(true);
    expect(mockListDataLakes).toHaveBeenCalledWith(MEMBER_CTX, expect.anything());
    expect(body.data.map((lake: { id: string }) => lake.id)).toEqual([...DB_IDS].sort());
    expect(body.next_cursor).toBeNull();
    expect(JSON.stringify(body)).not.toContain('editor only');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('carries the list grant-aware manage flag as can_manage, false for a built-in lake', async () => {
    const registry = DATA_LAKES[0];
    mockListDataLakes.mockResolvedValue([
      lakeConfig(DB_IDS[1], true),
      lakeConfig(DB_IDS[2], false),
      {
        id: registry.id,
        name: registry.name,
        slug: registry.slug,
        fileTagPrefix: registry.fileTagPrefix,
        datalakeTag: registry.datalakeTag,
        canManage: true,
      },
    ]);
    const body = (await run())._getJSONData();
    const flags = Object.fromEntries(body.data.map((l: { id: string; can_manage: boolean }) => [l.id, l.can_manage]));
    expect(flags).toEqual({ [DB_IDS[1]]: true, [DB_IDS[2]]: false, [registry.id]: false });
    expect(ListDataLakesResponseSchema.safeParse(body).success).toBe(true);
  });

  it('labels access_reason and is_followed without dropping an unfollowed public lake', async () => {
    mockListDataLakes.mockResolvedValue([
      { ...lakeConfig(DB_IDS[0]), isOwn: true },
      { ...lakeConfig(DB_IDS[1]), isPublic: true },
      { ...lakeConfig(DB_IDS[2]), isPublic: true },
    ]);
    mockResolveCaller.mockResolvedValue(callerFollowing([DB_IDS[1]]));
    const body = (await run())._getJSONData();
    expect(ListDataLakesResponseSchema.safeParse(body).success).toBe(true);
    const byId = Object.fromEntries(
      body.data.map((l: { id: string; access_reason: string; is_followed: boolean }) => [
        l.id,
        [l.access_reason, l.is_followed],
      ])
    );
    expect(byId).toEqual({
      [DB_IDS[0]]: ['owner', false],
      [DB_IDS[1]]: ['followed', true],
      [DB_IDS[2]]: ['public', false],
    });
  });

  it('omits is_followed and never labels followed while EnableLakeFollow is off', async () => {
    mockListDataLakes.mockResolvedValue(DB_IDS.map(id => ({ ...lakeConfig(id), isPublic: true })));
    const body = (await run())._getJSONData();
    expect(body.data).toHaveLength(3);
    for (const lake of body.data) {
      expect(lake.access_reason).toBe('public');
      expect(lake).not.toHaveProperty('is_followed');
    }
  });

  describe('public_lakes', () => {
    const ID = (n: number) => `65b00000000000000000000${n}`;
    const mixedRows = () => [
      { ...lakeConfig(ID(1)), isOwn: true, isPublic: true },
      { ...lakeConfig(ID(2)), isPublic: true },
      { ...lakeConfig(ID(3)), isPublic: true, organizationId: 'org1' },
      { ...lakeConfig(ID(4)), isPublic: true },
      { ...lakeConfig(ID(5)), isPublic: true, requiredUserTag: 'vip' },
      { ...lakeConfig(ID(6)), isPublic: true },
    ];
    const followingTwo = () => {
      const resolved = callerFollowing([ID(2)]);
      return {
        ...resolved,
        caller: { ...resolved.caller, organizationIds: ['org1'], grantedLakeIds: [ID(4)], userTags: ['vip'] },
      };
    };
    const reasons = (body: { data: Array<{ id: string; access_reason: string }> }) =>
      Object.fromEntries(body.data.map(l => [l.id, l.access_reason]));

    beforeEach(() => {
      mockListDataLakes.mockResolvedValue(mixedRows());
      mockResolveCaller.mockResolvedValue(followingTwo());
    });

    it('keeps an unfollowed public lake by default', async () => {
      const body = (await run())._getJSONData();
      expect(reasons(body)[ID(6)]).toBe('public');
      expect(body.data).toHaveLength(6);
    });

    it("drops only the unfollowed public lake with 'followed'", async () => {
      const body = (await run({ public_lakes: 'followed' }))._getJSONData();
      expect(ListDataLakesResponseSchema.safeParse(body).success).toBe(true);
      expect(reasons(body)).toEqual({
        [ID(1)]: 'owner',
        [ID(2)]: 'followed',
        [ID(3)]: 'organization',
        [ID(4)]: 'shared',
        [ID(5)]: 'tag',
      });
    });

    it("drops an unfollowed public lake before paging, so a 'followed' page is full", async () => {
      const resolved = callerFollowing([ID(9)]);
      mockResolveCaller.mockResolvedValue({
        ...resolved,
        caller: { ...resolved.caller, organizationIds: ['org1'], grantedLakeIds: [ID(4)], userTags: ['vip'] },
      });
      const body = (await run({ public_lakes: 'followed', limit: '2' }))._getJSONData();
      expect(body.data.map((lake: { id: string }) => lake.id)).toEqual([ID(1), ID(3)]);
      expect(body.next_cursor).toEqual(expect.any(String));
    });

    it("keeps every public lake with 'followed' while EnableLakeFollow is off", async () => {
      mockResolveCaller.mockResolvedValue({ ...followingTwo(), followedLakeIds: undefined });
      const body = (await run({ public_lakes: 'followed' }))._getJSONData();
      expect(body.data).toHaveLength(6);
    });

    it('rejects an unknown value with a 422', async () => {
      expect((await errorOf({ public_lakes: 'some' })).name).toBe('ZodError');
    });
  });

  it('returns each lake tag, the value a session lakeScope takes', async () => {
    const body = (await run())._getJSONData();
    expect(body.data.map((lake: { datalake_tag: string }) => lake.datalake_tag)).toEqual(
      [...DB_IDS].sort().map(id => `datalake:${id}`)
    );
  });

  it('pages by id with an opaque cursor until next_cursor is null', async () => {
    const first = (await run({ limit: '2' }))._getJSONData();
    expect(first.data).toHaveLength(2);
    expect(first.next_cursor).toEqual(expect.any(String));

    const second = (await run({ limit: '2', cursor: first.next_cursor }))._getJSONData();
    expect(second.data.map((lake: { id: string }) => lake.id)).toEqual(['65a000000000000000000003']);
    expect(second.next_cursor).toBeNull();
  });

  it('re-reads documents for only the page it serves', async () => {
    await run({ limit: '1' });
    expect(mockFindLakes).toHaveBeenCalledWith({ _id: { $in: ['65a000000000000000000001'] } });
  });

  it('counts a built-in lake live and nulls its timestamps', async () => {
    const registry = DATA_LAKES[0];
    mockListDataLakes.mockResolvedValue([
      {
        id: registry.id,
        name: registry.name,
        slug: registry.slug,
        fileTagPrefix: registry.fileTagPrefix,
        datalakeTag: registry.datalakeTag,
      },
    ]);
    const body = (await run())._getJSONData();
    expect(mockFindLakes).not.toHaveBeenCalled();
    expect(body.data[0]).toMatchObject({ built_in: true, file_count: 9, total_size_bytes: 90, created_at: null });
  });

  it('rejects an out-of-range limit and a foreign cursor with a 422', async () => {
    expect((await errorOf({ limit: '0' })).name).toBe('ZodError');
    expect((await errorOf({ limit: '101' })).name).toBe('ZodError');
    expect((await errorOf({ cursor: 'not-a-cursor' })).statusCode).toBe(422);
  });

  it('answers 403 FEATURE_DISABLED when Data Lakes are off, before listing anything', async () => {
    mockFeatureEnabled.value = false;
    const res = await run();
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(mockListDataLakes).not.toHaveBeenCalled();
  });

  // Named explicitly for consistency with the id-scoped v1 routes, even though this static route's
  // default pathname bucket would already be stable.
  it('rate-limits on the named static-route bucket', () => {
    expect(rateLimitOptionsAtLoad).toEqual(expect.objectContaining({ bucket: '/api/v1/data-lakes', windowMs: 60_000 }));
  });
});
