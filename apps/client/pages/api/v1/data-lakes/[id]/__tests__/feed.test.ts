// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ListDataLakeFeedResponseSchema, NotFoundError } from '@bike4mind/common';
import { encodeCursor } from '@server/utils/cursorPagination';

const { mockAssert, mockListFeed, mockRecordAccess } = vi.hoisted(() => ({
  mockAssert: vi.fn(),
  mockListFeed: vi.fn(),
  mockRecordAccess: vi.fn(),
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
  requireFeatureEnabled: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: () => 60 }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: async () => ({ userId: 'u1', isAdmin: true, userTags: [], organizationIds: [] }),
  toMemberAccessContext: async () => ({ userId: 'u1', isAdmin: false, userTags: [], organizationIds: [] }),
}));
vi.mock('@server/dataLakes/lakeMembershipWrite', () => ({ lakeAccessDb: {} }));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  dataLakeProposalRepository: {},
  dataLakeResearchRunRepository: {},
  fabFileRepository: {},
  lakeAccessEventRepository: {},
  lakeConfigChangeEventRepository: {},
  lakeMembershipChangeEventRepository: {},
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    dataLakeService: {
      ...actual.dataLakeService,
      assertLakeAccessWithGrantsById: mockAssert,
      listLakeFeed: mockListFeed,
      recordLakeAccessEvent: mockRecordAccess,
    },
  };
});

const { default: handler } = await import('@pages/api/v1/data-lakes/[id]/feed');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const LAKE = { id: '65a000000000000000000001', slug: 'handbook', datalakeTag: 'datalake:handbook' };
const OTHER_LAKE = { ...LAKE, id: '65a000000000000000000002', slug: 'other' };
const AT = '2026-06-01T00:00:00.000Z';
const INNER_CURSOR = `${Date.parse(AT)}_65c000000000000000000001`;

const fileItem = {
  kind: 'file_added',
  id: 'evt-1',
  at: AT,
  fabFileId: '65b000000000000000000001',
  fileName: 'report.pdf',
  mimeType: 'application/pdf',
  source: { host: 'example.org', foundByResearch: true, admission: 'auto' },
};
const runItem = {
  kind: 'run_finished',
  id: 'run-1',
  at: AT,
  addedCount: 2,
  run: { spentMicroUsd: 4321, stopReason: 'cost_ceiling' },
};

async function run(query: Record<string, string> = {}) {
  const { req, res } = createMocks({ method: 'GET', query: { id: 'handbook', ...query } });
  Object.assign(req, { user: { id: 'u1' }, logger });
  await handler(req as never, res as never);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAssert.mockResolvedValue({ lake: LAKE, grants: [] });
  mockRecordAccess.mockResolvedValue(undefined);
});

describe('GET /api/v1/data-lakes/{id}/feed', () => {
  it('serves the reader projection in snake_case, dropping manager-only fields', async () => {
    mockListFeed.mockResolvedValueOnce({ items: [fileItem, runItem], pinned: [runItem], hasMore: false });
    const res = await run();

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    const body = res._getJSONData();
    expect(ListDataLakeFeedResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      data: [
        {
          type: 'file_added',
          id: 'evt-1',
          at: AT,
          file_id: fileItem.fabFileId,
          file_name: 'report.pdf',
          mime_type: 'application/pdf',
          source: { host: 'example.org', found_by_research: true },
        },
        { type: 'run_finished', id: 'run-1', at: AT, added_count: 2 },
      ],
      next_cursor: null,
    });
    expect(mockListFeed).toHaveBeenCalledWith(
      LAKE,
      expect.objectContaining({ grants: [] }),
      { before: undefined, limit: 20 },
      expect.anything(),
      { projection: 'reader' }
    );
    expect(mockRecordAccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        resolvedLakeIds: [LAKE.id],
        fileIds: [fileItem.fabFileId],
        surface: 'data-lake-api-v1-feed',
      }),
      logger,
      expect.anything()
    );
  });

  it('maps an item with no source or mime type to nulls', async () => {
    mockListFeed.mockResolvedValueOnce({
      items: [{ ...fileItem, mimeType: undefined, source: undefined }],
      hasMore: false,
    });
    const item = (await run())._getJSONData().data[0];
    expect(item.mime_type).toBeNull();
    expect(item.source).toBeNull();
  });

  it('follows next_cursor to the next page', async () => {
    mockListFeed.mockResolvedValueOnce({ items: [fileItem], hasMore: true, nextCursor: INNER_CURSOR });
    const cursor = (await run({ limit: '1' }))._getJSONData().next_cursor;
    expect(cursor).toEqual(expect.any(String));

    mockListFeed.mockResolvedValueOnce({ items: [], hasMore: false });
    const second = await run({ limit: '1', cursor });
    expect(mockListFeed).toHaveBeenLastCalledWith(
      LAKE,
      expect.anything(),
      { before: { createdAt: new Date(AT), id: '65c000000000000000000001' }, limit: 1 },
      expect.anything(),
      { projection: 'reader' }
    );
    expect(second._getJSONData()).toEqual({ data: [], next_cursor: null });
  });

  it('answers 422 for a cursor minted on another lake, before reading the feed', async () => {
    mockAssert.mockResolvedValueOnce({ lake: OTHER_LAKE, grants: [] });
    mockListFeed.mockResolvedValueOnce({ items: [fileItem], hasMore: true, nextCursor: INNER_CURSOR });
    const cursor = (await run({ id: 'other' }))._getJSONData().next_cursor;
    mockListFeed.mockClear();

    await expect(run({ cursor })).rejects.toMatchObject({ statusCode: 422 });
    expect(mockListFeed).not.toHaveBeenCalled();
  });

  it('answers 422 for a cursor scoped to this lake whose inner value is malformed', async () => {
    const cursor = encodeCursor(`v1.data-lakes.feed.${LAKE.id}`, 'not-a-feed-cursor');
    await expect(run({ cursor })).rejects.toMatchObject({ statusCode: 422, message: 'Invalid cursor' });
    expect(mockListFeed).not.toHaveBeenCalled();
  });

  it('answers 422 for a limit above 50', async () => {
    await expect(run({ limit: '51' })).rejects.toMatchObject({ name: 'ZodError' });
    expect(mockListFeed).not.toHaveBeenCalled();
  });

  it('answers 404 for a lake the caller is not a member of, checked with the member context', async () => {
    mockAssert.mockRejectedValueOnce(new NotFoundError('Data lake not found'));
    await expect(run()).rejects.toMatchObject({ statusCode: 404 });
    expect(mockAssert).toHaveBeenCalledWith('handbook', expect.objectContaining({ isAdmin: false }), expect.anything());
    expect(mockListFeed).not.toHaveBeenCalled();
  });

  it('records no read for a page with no files', async () => {
    mockListFeed.mockResolvedValueOnce({ items: [runItem], hasMore: false });
    await run();
    expect(mockRecordAccess).not.toHaveBeenCalled();
  });
});
