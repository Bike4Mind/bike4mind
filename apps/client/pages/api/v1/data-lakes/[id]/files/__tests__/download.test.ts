// @vitest-environment node
/**
 * Route tests for GET /api/v1/data-lakes/{id}/files/{file_id}/download. `baseApi` is stubbed and the
 * S3 signer is a mock; the contract prelude, membership scope check, fabFilesService's moderation
 * withholding and `toPublicFile` run for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { FileResponseSchema, NotFoundError } from '@bike4mind/common';

const { mockAssertLakeAccess, mockFindFile, mockRecordAccess, mockSign, mockFeatureEnabled } = vi.hoisted(() => ({
  mockAssertLakeAccess: vi.fn(),
  mockFindFile: vi.fn(),
  mockRecordAccess: vi.fn(),
  mockSign: vi.fn(),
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
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: async () => ({ userId: 'u1', isAdmin: true, userTags: [], organizationIds: [] }),
  toMemberAccessContext: async () => ({ userId: 'u1', isAdmin: false, userTags: [], organizationIds: [] }),
}));
vi.mock('@bike4mind/server-utils/files/loadAccessibleFabFile', () => ({
  buildFabFileAdapter: () => ({ db: {}, storage: { generateSignedUrl: mockSign } }),
}));
vi.mock('@server/dataLakes/lakeMembershipWrite', () => ({ lakeAccessDb: {} }));
vi.mock('@bike4mind/database', async () => ({
  isExcludedSessionSummary: (await vi.importActual<typeof import('@bike4mind/database')>('@bike4mind/database'))
    .isExcludedSessionSummary,
  adminSettingsRepository: {},
  lakeAccessEventRepository: {},
  fabFileRepository: { findById: mockFindFile },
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

const { default: handler } = await import('@pages/api/v1/data-lakes/[id]/files/[file_id]/download');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const LAKE = {
  id: '65a000000000000000000001',
  slug: 'handbook',
  fileTagPrefix: 'hb:',
  datalakeTag: 'datalake:handbook',
  createdByUserId: 'u1',
  status: 'active',
};
const FILE_ID = '65b000000000000000000001';
const SIGNED = 'https://files.example.com/obj?X-Amz-Date=20260101T000000Z&X-Amz-Expires=3600&X-Amz-Signature=abc';

// Uploaded by another member, so only lake membership (the meta tag) can authorize it.
const memberFile = (overrides: Record<string, unknown> = {}) => ({
  id: FILE_ID,
  userId: 'someone-else',
  fileName: 'handbook.pdf',
  mimeType: 'application/pdf',
  fileSize: 1234,
  filePath: 'uploads/someone-else/handbook.pdf',
  moderationStatus: 'clean',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  tags: [{ name: LAKE.datalakeTag }],
  ...overrides,
});

async function run(fileId = FILE_ID) {
  const { req, res } = createMocks({ method: 'GET', query: { id: 'handbook', file_id: fileId } });
  Object.assign(req, { user: { id: 'u1' }, logger });
  await handler(req as never, res as never);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFeatureEnabled.value = true;
  mockAssertLakeAccess.mockResolvedValue(LAKE);
  mockRecordAccess.mockResolvedValue(undefined);
  mockSign.mockResolvedValue(SIGNED);
  mockFindFile.mockResolvedValue(memberFile());
});

describe('GET /api/v1/data-lakes/{id}/files/{file_id}/download', () => {
  it('signs a clean member file another member uploaded, and audits the read', async () => {
    const res = await run();

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    const body = res._getJSONData();
    expect(FileResponseSchema.strict().safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ id: FILE_ID, file_name: 'handbook.pdf', moderation_status: 'clean' });
    expect(body.download_url).toBe(SIGNED);
    expect(body.download_url_expires_at).toEqual(expect.any(String));
    expect(mockSign).toHaveBeenCalledWith('uploads/someone-else/handbook.pdf', expect.any(Number), expect.anything());
    expect(mockRecordAccess).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        resolvedLakeIds: [LAKE.id],
        fileIds: [FILE_ID],
        surface: 'data-lake-api-v1-file-download',
      }),
      logger,
      {}
    );
  });

  it.each(['pending', 'blocked', undefined])('withholds the URL while moderation is %s', async status => {
    mockFindFile.mockResolvedValueOnce(memberFile({ moderationStatus: status }));

    const body = (await run())._getJSONData();

    expect(body.download_url).toBeNull();
    expect(body.download_url_expires_at).toBeNull();
    expect(mockSign).not.toHaveBeenCalled();
    expect(mockRecordAccess).not.toHaveBeenCalled();
  });

  it.each([
    ['not a member of this lake', memberFile({ tags: [{ name: 'datalake:other' }] })],
    ['deleted', memberFile({ deletedAt: new Date() })],
    ['archived', memberFile({ archivedAt: new Date() })],
    ['an uncurated session summary', memberFile({ sessionId: 's1' })],
    ['missing', null],
  ])('answers 404 for a file that is %s, without signing', async (_label, file) => {
    mockFindFile.mockResolvedValueOnce(file);

    await expect(run()).rejects.toMatchObject({ statusCode: 404 });
    expect(mockSign).not.toHaveBeenCalled();
    expect(mockRecordAccess).not.toHaveBeenCalled();
  });

  it('answers 404 for a malformed file id before any lookup', async () => {
    await expect(run('not-an-id')).rejects.toMatchObject({ statusCode: 404 });
    expect(mockFindFile).not.toHaveBeenCalled();
  });

  it('answers 404 for a lake the caller is not a member of, using the member context', async () => {
    mockAssertLakeAccess.mockRejectedValueOnce(new NotFoundError('Data lake not found'));

    await expect(run()).rejects.toMatchObject({ statusCode: 404 });
    expect(mockAssertLakeAccess).toHaveBeenCalledWith('handbook', expect.objectContaining({ isAdmin: false }), {
      db: {},
      logger,
    });
    expect(mockFindFile).not.toHaveBeenCalled();
  });

  it('answers 403 when the feature is disabled', async () => {
    mockFeatureEnabled.value = false;
    expect((await run())._getStatusCode()).toBe(403);
    expect(mockAssertLakeAccess).not.toHaveBeenCalled();
  });

  it('fails closed when the signer throws: no response body carries a URL', async () => {
    mockSign.mockRejectedValueOnce(new Error('signer down'));

    await expect(run()).rejects.toThrow('signer down');
    expect(mockRecordAccess).not.toHaveBeenCalled();
  });
});
