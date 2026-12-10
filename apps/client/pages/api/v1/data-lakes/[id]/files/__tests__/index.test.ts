// @vitest-environment node
/**
 * Route tests for GET /api/v1/data-lakes/{id}/files. `baseApi` is stubbed; the contract prelude,
 * cursor codec, membership scope resolution and ingestion classifier run for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiErrorSchema, DATA_LAKES, ListDataLakeFilesResponseSchema, NotFoundError } from '@bike4mind/common';

const { mockAssertLakeAccess, mockFindPage, mockRecordAccess, mockFeatureEnabled } = vi.hoisted(() => ({
  mockAssertLakeAccess: vi.fn(),
  mockFindPage: vi.fn(),
  mockRecordAccess: vi.fn(),
  mockFeatureEnabled: { value: true },
}));

vi.mock('@server/middlewares/baseApi', () => ({
  methodNotAllowedHandler: () => () => undefined,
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
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: () => 60 }));
// Distinct contexts so the test can tell which builder the route called: the admin one must never
// reach the lake gate on this member-scoped route.
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: async () => ({ userId: 'u1', isAdmin: true, userTags: [], organizationIds: [] }),
  toMemberAccessContext: async () => ({ userId: 'u1', isAdmin: false, userTags: [], organizationIds: [] }),
}));
vi.mock('@server/dataLakes/lakeMembershipWrite', () => ({ lakeAccessDb: {} }));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  lakeAccessEventRepository: {},
  fabFileRepository: { findLakeMemberPage: mockFindPage },
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    dataLakeService: {
      ...actual.dataLakeService,
      assertLakeAccess: mockAssertLakeAccess,
      recordLakeAccessEvent: mockRecordAccess,
    },
  };
});

const { default: handler } = await import('@pages/api/v1/data-lakes/[id]/files/index');
const { default: errorHandler } = await import('@server/middlewares/errorHandler');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const LAKE = {
  id: '65a000000000000000000001',
  slug: 'handbook',
  fileTagPrefix: 'hb:',
  datalakeTag: 'datalake:handbook',
  createdByUserId: 'u1',
  status: 'active',
};
const OTHER_LAKE = { ...LAKE, id: '65a000000000000000000002', slug: 'other' };

const fileRow = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: `65b00000000000000000000${n}`,
  fileName: `f${n}.pdf`,
  mimeType: 'application/pdf',
  fileSize: 100 * n,
  moderationStatus: 'clean',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  chunkCount: 4,
  vectorizedChunkCount: 4,
  error: null,
  ...overrides,
});

async function run(query: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const { req, res } = createMocks({ method: 'GET', query: { id: 'handbook', ...query } });
  Object.assign(req, { user: { id: 'u1' }, logger, ...extra });
  await handler(req as never, res as never);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFeatureEnabled.value = true;
  mockAssertLakeAccess.mockResolvedValue(LAKE);
  mockRecordAccess.mockResolvedValue(undefined);
});

describe('GET /api/v1/data-lakes/{id}/files', () => {
  it('pages members with ingestion status and follows next_cursor to the last page', async () => {
    mockFindPage.mockResolvedValueOnce({
      data: [fileRow(1), fileRow(2, { moderationStatus: undefined, chunkCount: 0, vectorizedChunkCount: 0 })],
      hasMore: true,
    });
    const first = await run({ limit: '2' });
    expect(first.getHeader('Cache-Control')).toBe('private, no-store');
    expect(first._getStatusCode()).toBe(200);
    const body = first._getJSONData();
    expect(ListDataLakeFilesResponseSchema.safeParse(body).success).toBe(true);
    expect(body.data).toEqual([
      {
        id: fileRow(1).id,
        file_name: 'f1.pdf',
        mime_type: 'application/pdf',
        file_size: 100,
        moderation_status: 'clean',
        created_at: '2026-01-01T00:00:00.000Z',
        ingestion_status: 'ready',
      },
      expect.objectContaining({ id: fileRow(2).id, moderation_status: null, ingestion_status: 'not_ingested' }),
    ]);
    expect(body.next_cursor).toEqual(expect.any(String));
    expect(mockFindPage).toHaveBeenLastCalledWith(
      { kind: 'owned', datalakeTag: LAKE.datalakeTag, fileTagPrefix: 'hb:', creatorUserId: 'u1' },
      { afterId: undefined, limit: 2 }
    );

    mockFindPage.mockResolvedValueOnce({ data: [fileRow(3)], hasMore: false });
    const second = await run({ limit: '2', cursor: body.next_cursor });
    expect(mockFindPage).toHaveBeenLastCalledWith(expect.anything(), { afterId: fileRow(2).id, limit: 2 });
    expect(second._getJSONData().next_cursor).toBeNull();
  });

  it('answers 422 for a cursor minted on another lake, before any query', async () => {
    mockAssertLakeAccess.mockResolvedValueOnce(OTHER_LAKE);
    mockFindPage.mockResolvedValueOnce({ data: [fileRow(1)], hasMore: true });
    const cursor = (await run({ id: 'other', limit: '1' }))._getJSONData().next_cursor;
    mockFindPage.mockClear();

    await expect(run({ cursor })).rejects.toMatchObject({ statusCode: 422 });
    expect(mockFindPage).not.toHaveBeenCalled();
  });

  it('answers an empty-string cursor with the 422 error envelope, not a 500', async () => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'handbook', cursor: '' } });
    Object.assign(req, { user: { id: 'u1' }, logger });
    // baseApi is stubbed, so hand the rejection to the real errorHandler the way baseApi's onError does.
    await handler(req as never, res as never).catch((err: unknown) =>
      errorHandler(err as never, req as never, res as never)
    );

    expect(res._getStatusCode()).toBe(422);
    expect(ApiErrorSchema.safeParse(res._getJSONData()).success).toBe(true);
    expect(res._getJSONData().error).toMatch(/cursor/);
    expect(mockFindPage).not.toHaveBeenCalled();
  });

  it('answers 404 for a lake the caller is not a member of, using the member context', async () => {
    mockAssertLakeAccess.mockRejectedValueOnce(new NotFoundError('Data lake not found'));

    await expect(run()).rejects.toMatchObject({ statusCode: 404 });
    expect(mockAssertLakeAccess).toHaveBeenCalledWith('handbook', expect.objectContaining({ isAdmin: false }), {
      db: {},
      logger,
    });
    expect(mockFindPage).not.toHaveBeenCalled();
  });

  it('answers 403 when the feature is disabled', async () => {
    mockFeatureEnabled.value = false;
    const res = await run();
    expect(res._getStatusCode()).toBe(403);
    expect(mockAssertLakeAccess).not.toHaveBeenCalled();
  });

  it("queries a registry lake with the registry scope's open prefix arm", async () => {
    const registryLake = { ...DATA_LAKES[0], createdByUserId: '' };
    mockAssertLakeAccess.mockResolvedValueOnce(registryLake);
    mockFindPage.mockResolvedValueOnce({ data: [], hasMore: false });

    await run();

    expect(mockFindPage.mock.calls[0][0]).toMatchObject({ kind: 'registry', datalakeTag: registryLake.datalakeTag });
  });

  it('records an access event only for a non-empty page', async () => {
    mockFindPage.mockResolvedValueOnce({ data: [], hasMore: false });
    await run();
    expect(mockRecordAccess).not.toHaveBeenCalled();

    mockFindPage.mockResolvedValueOnce({ data: [fileRow(1)], hasMore: false });
    await run();
    expect(mockRecordAccess).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        resolvedLakeIds: [LAKE.id],
        fileIds: [fileRow(1).id],
        surface: 'data-lake-api-v1-files',
      }),
      logger,
      {}
    );
  });
});
