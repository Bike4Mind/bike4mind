import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { getSettingsMap } from '@bike4mind/utils';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { PutObjectCommandInput } from '@aws-sdk/client-s3';
import { presignPutForReal, signedHeaders } from '@server/files/__tests__/presignPutForReal';
import { settingsMap } from '@bike4mind/common';
import { MCP_KEY_LAKE_JOIN_REFUSED } from '@server/dataLakes/mcpKeyLakeJoin';

const h = vi.hoisted(() => ({
  createFabFile: vi.fn(),
  findUser: vi.fn(),
  assertLakeWriteAccess: vi.fn(),
  assertLakeAdmission: vi.fn(),
  // Resolves the lakes it authorized; [] when the request carries no client meta-tag.
  assertCanWriteDataLakeTags: vi.fn(async () => []),
  findByDatalakeTag: vi.fn(),
  // The real fallback tagger checks the lake's prefix against other lakes in scope before
  // stamping a content tag; without this it takes its overlap-check-failed path on every test.
  lakeFind: vi.fn(),
  getSettingsValue: vi.fn(),
  batchFindById: vi.fn(),
  appendFiles: vi.fn(),
  orgFindById: vi.fn(),
  consumeFileUploadBudget: vi.fn(async (_req: unknown, _fileCount: number) => undefined),
  pendingBytes: new Map<string | undefined, number>(),
  admitPendingUploads: vi.fn(),
  s3ClientConfigs: [] as unknown[],
  baseApiOptions: undefined as unknown,
}));

// Callable chain routed by req.method, same shape as the batches lifecycle test. Captures the
// options for the scope-gate test below.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions = options;
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'POST']?.(req, res), {
      use: () => chain,
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));

vi.mock('@server/files/fileUploadBudget', () => ({ consumeFileUploadBudget: h.consumeFileUploadBudget }));
vi.mock('@server/files/pendingUploads', () => ({ admitPendingUploads: h.admitPendingUploads }));

// The global setup mocks `sst` without a fabFileBucket, and the route reads its name.
vi.mock('sst', () => ({ Resource: { fabFileBucket: { name: 'test-bucket' } } }));
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    constructor(config: unknown) {
      h.s3ClientConfigs.push(config);
    }
  },
  PutObjectCommand: class {
    constructor(public input: unknown) {}
  },
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: vi.fn(async () => 'https://s3.test/put') }));

// The assertion point: whatever tags reach here are what gets persisted on the FabFile.
vi.mock('@bike4mind/server-utils/managers/fabFileManager', () => ({ createFabFile: h.createFabFile }));
vi.mock('@server/utils/browserUploadUrl', () => ({ resolveBrowserUploadUrl: (_id: string, url: string) => url }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: vi.fn(async () => ({ userId: 'u1', isAdmin: false, userTags: [], entitlementKeys: [] })),
}));

vi.mock('@bike4mind/database', () => ({
  userRepository: { findById: h.findUser },
  organizationRepository: { findById: (id: string) => h.orgFindById(id) },
  adminSettingsRepository: { getSettingsValue: h.getSettingsValue },
  // Scoped-override store the admission contract's lever (#1680) resolves through.
  scopedSettingsRepository: { findOverrides: vi.fn().mockResolvedValue([]) },
  dataLakeBatchRepository: { findById: h.batchFindById, appendFiles: h.appendFiles },
  dataLakeRepository: { findByDatalakeTag: h.findByDatalakeTag, find: h.lakeFind },
  dataLakeAccessGrantRepository: {
    listByLake: vi.fn().mockResolvedValue([]),
    listActiveByLakes: vi.fn().mockResolvedValue([]),
    listByPrincipal: vi.fn().mockResolvedValue([]),
    findGrant: vi.fn().mockResolvedValue(null),
    upsertGrant: vi.fn().mockResolvedValue({}),
    removeGrant: vi.fn().mockResolvedValue(true),
    removeAllForLake: vi.fn().mockResolvedValue(0),
  },
}));

// Partial: only the lake-authorization collaborators are stubbed. The fallback tagger is the
// subject of these tests and must be the real one - a mocked reconciler would only prove the
// mock returned what the mock was told to return.
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<{ dataLakeService: Record<string, unknown> }>();
  return {
    ...actual,
    dataLakeService: {
      ...actual.dataLakeService,
      assertLakeWriteAccess: h.assertLakeWriteAccess,
      assertCanWriteDataLakeTags: h.assertCanWriteDataLakeTags,
      assertLakeAdmission: h.assertLakeAdmission,
    },
  };
});

// resolveSupportedMimeType and checkStorageLimit are real gates on this path; only the settings
// read is stubbed.
vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getSettingsMap: vi.fn(async () => ({})) };
});

import handler from '../generate-presigned-urls-batch';

beforeEach(() => {
  h.pendingBytes.clear();
  h.findUser.mockResolvedValue({ id: 'u1', currentStorageSize: 0 });
  h.admitPendingUploads.mockImplementation(async () => ({
    count: 0,
    bytesFor: (organizationId: string | undefined) => h.pendingBytes.get(organizationId) ?? 0,
  }));
});

const LAKE = {
  id: 'lake-1',
  // Slug and prefix deliberately differ: deriving the fallback from `dataLakeSlug` instead of
  // the lake's fileTagPrefix would otherwise pass unnoticed.
  slug: 'acme-2026',
  createdByUserId: 'u1',
  datalakeTag: 'datalake:orga:acme-2026',
  fileTagPrefix: 'acme:',
  // A real lake always carries one (schema default 'draft'), and this door now refuses a lake
  // that is no longer taking files.
  status: 'active',
};

const makeRes = () => {
  const json = vi.fn();
  const res = { json, status: vi.fn(() => ({ json })) } as never;
  return { res, json };
};

const req = (body: unknown, overrides: Record<string, unknown> = {}) =>
  ({
    method: 'POST',
    user: { id: 'u1', isAdmin: false, tags: [], groups: [] },
    ability: {},
    body,
    logger: { error: vi.fn(), warn: vi.fn() },
    ...overrides,
  }) as never;

const run = (body: unknown, res: unknown, overrides?: Record<string, unknown>) =>
  (handler as (req: unknown, res: unknown) => Promise<void>)(req(body, overrides), res);

const file = (overrides: Record<string, unknown> = {}) => ({
  fileName: 'report.txt',
  mimeType: 'text/plain',
  fileSize: 10,
  relativePath: 'report.txt',
  tags: [],
  ...overrides,
});

const tagNamesOf = (callIndex = 0) =>
  ((h.createFabFile.mock.calls[callIndex][0] as { tags?: { name: string }[] }).tags ?? []).map(t => t.name).sort();

describe('POST /api/files/generate-presigned-urls-batch - S3 client config', () => {
  it('sets requestChecksumCalculation to WHEN_REQUIRED (#1535)', () => {
    // Without this, getSignedUrl signs in a checksum of the empty sign-time body, which then
    // mismatches whatever the browser actually PUTs.
    expect(h.s3ClientConfigs[0]).toMatchObject({ requestChecksumCalculation: 'WHEN_REQUIRED' });
  });

  it('requires files:write at the baseApi route gate', () => {
    expect(h.baseApiOptions).toEqual({ requiredScopes: ['files:write'] });
  });
});

describe('POST /api/files/generate-presigned-urls-batch - upload allowance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createFabFile.mockImplementation(async () => ({ id: `f${h.createFabFile.mock.calls.length}` }));
  });

  it('spends one unit of the allowance per file in the batch, not one per request', async () => {
    const { res } = makeRes();
    await run({ files: [file(), file({ fileName: 'b.txt' }), file({ fileName: 'c.txt' })] }, res);

    expect(h.consumeFileUploadBudget).toHaveBeenCalledTimes(1);
    expect(h.consumeFileUploadBudget.mock.calls[0][1]).toBe(3);
  });

  it('creates no file and presigns nothing when the allowance refuses the batch', async () => {
    h.consumeFileUploadBudget.mockRejectedValueOnce(new Error('Upload limit reached'));
    const { res } = makeRes();

    await expect(run({ files: [file()] }, res)).rejects.toThrow('Upload limit reached');
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(getSignedUrl).not.toHaveBeenCalled();
  });
});

describe('POST /api/files/generate-presigned-urls-batch - in-flight uploads', () => {
  const teamLake = { id: 'lake-2', datalakeTag: 'datalake:team', organizationId: 'org-2', createdAt: new Date() };

  beforeEach(() => {
    vi.clearAllMocks();
    h.createFabFile.mockImplementation(async () => ({ id: `f${h.createFabFile.mock.calls.length}` }));
    h.getSettingsValue.mockResolvedValue(true);
    h.lakeFind.mockResolvedValue([]);
    h.assertCanWriteDataLakeTags.mockResolvedValue([teamLake]);
    h.findByDatalakeTag.mockImplementation(async (tag: string) => (tag === teamLake.datalakeTag ? teamLake : null));
    h.orgFindById.mockImplementation(async (id: string) => ({ id, storageLimit: 1, currentStorageSize: 0 }));
  });

  afterEach(() => {
    h.assertCanWriteDataLakeTags.mockResolvedValue([]);
  });

  const mixedBatch = () => ({
    files: [
      file({ fileSize: 60, tags: [{ name: 'datalake:team', strength: 1 }] }),
      file({ fileName: 'mine.txt', fileSize: 60 }),
      file({ fileName: 'mine2.txt', fileSize: 60 }),
    ],
  });

  it('admits every file in the batch against each pool it bills to', async () => {
    const { res } = makeRes();
    await run(mixedBatch(), res);

    expect(h.admitPendingUploads).toHaveBeenCalledTimes(1);
    const [, requested, owners] = h.admitPendingUploads.mock.calls[0] as [unknown, number, Iterable<string>];
    expect(requested).toBe(3);
    expect([...owners].sort()).toEqual(['org-2', undefined].sort());
  });

  it('refuses before spending the allowance or creating a file when the cap refuses', async () => {
    h.admitPendingUploads.mockRejectedValueOnce(new Error('uploads in progress'));
    const { res } = makeRes();

    await expect(run(mixedBatch(), res)).rejects.toThrow('uploads in progress');
    expect(h.consumeFileUploadBudget).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it('reads personal usage after admission rather than using the auth snapshot', async () => {
    h.admitPendingUploads.mockImplementationOnce(async () => {
      h.findUser.mockResolvedValue({ id: 'u1', storageLimit: 1, currentStorageSize: 1_000_000 });
      return { count: 0, bytesFor: () => 0 };
    });

    await expect(run(mixedBatch(), makeRes().res)).rejects.toMatchObject({
      info: { errorCode: 'storage_limit_exceeded', used_bytes: 1_000_000 },
    });
    expect(h.findUser).toHaveBeenCalledWith('u1');
    expect(h.consumeFileUploadBudget).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it('propagates a failed personal usage read before spending the allowance', async () => {
    h.findUser.mockRejectedValueOnce(new Error('usage unavailable'));
    await expect(run(mixedBatch(), makeRes().res)).rejects.toThrow('usage unavailable');
    expect(h.consumeFileUploadBudget).not.toHaveBeenCalled();
  });

  it('refuses when the personal owner disappeared after auth', async () => {
    h.findUser.mockResolvedValueOnce(null);
    await expect(run(mixedBatch(), makeRes().res)).rejects.toThrow('Sign in to upload files');
    expect(h.consumeFileUploadBudget).not.toHaveBeenCalled();
  });

  it('rejects a negative declared size before admission or allowance consumption', async () => {
    await expect(run({ files: [file({ fileSize: -1 })] }, makeRes().res)).rejects.toMatchObject({
      issues: [{ code: 'too_small', path: ['files', 0, 'fileSize'] }],
    });
    expect(h.admitPendingUploads).not.toHaveBeenCalled();
    expect(h.consumeFileUploadBudget).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it("counts an org pool's in-flight bytes against that org's quota only", async () => {
    // 1 MB org pool with 999_950 bytes already in flight: the 60-byte team file no longer fits.
    h.pendingBytes.set('org-2', 999_950);
    const { res } = makeRes();

    await expect(run(mixedBatch(), res)).rejects.toMatchObject({
      info: { errorCode: 'org_storage_limit_exceeded', used_bytes: 999_950, requested_bytes: 60 },
    });
    expect(h.consumeFileUploadBudget).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it("counts the uploader's personal in-flight bytes against their own quota", async () => {
    h.pendingBytes.set(undefined, 999_900);
    h.findUser.mockResolvedValue({ id: 'u1', storageLimit: 1, currentStorageSize: 0 });
    const { res } = makeRes();

    await expect(
      run(mixedBatch(), res, { user: { id: 'u1', isAdmin: false, tags: [], groups: [], storageLimit: 1 } })
    ).rejects.toMatchObject({
      info: { errorCode: 'storage_limit_exceeded', used_bytes: 999_900, requested_bytes: 120 },
    });
  });
});

describe('POST /api/files/generate-presigned-urls-batch - data-lake tags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue(true);
    h.assertLakeWriteAccess.mockResolvedValue(LAKE);
    h.findByDatalakeTag.mockResolvedValue(LAKE);
    h.lakeFind.mockResolvedValue([]);
    h.createFabFile.mockImplementation(async () => ({ id: `f${h.createFabFile.mock.calls.length}` }));
    h.batchFindById.mockResolvedValue({ id: 'b1', userId: 'u1', dataLakeId: LAKE.id });
    h.appendFiles.mockResolvedValue(null);
    h.orgFindById.mockImplementation(async (id: string) => ({ id, currentStorageSize: 0 }));
  });

  it('binds the declared fileSize into the signature, so S3 refuses a PUT of any other length', async () => {
    await run({ files: [file({ fileSize: 1234 })], dataLakeSlug: 'acme-2026' }, makeRes().res);
    const [, command, options] = vi.mocked(getSignedUrl).mock.calls.at(-1)!;
    expect((command as { input: { ContentLength?: number } }).input.ContentLength).toBe(1234);
    expect(options?.signableHeaders?.has('content-length')).toBe(true);
    // Marks the row for the landed-size gate, which judges only client uploads.
    expect(h.createFabFile.mock.calls[0][0]).toMatchObject({ clientUpload: true });
  });

  it('signs every upload URL as create-only, so the PUT must carry If-None-Match: *', async () => {
    await run({ files: [file()], dataLakeSlug: 'acme-2026' }, makeRes().res);
    const [, command, options] = vi.mocked(getSignedUrl).mock.calls.at(-1)!;
    const input = (command as unknown as { input: PutObjectCommandInput }).input;
    expect(input.IfNoneMatch).toBe('*');
    expect(signedHeaders(await presignPutForReal(input, options))).toContain('if-none-match');
  });

  it('stamps the lake org as owner of every file uploaded into an org lake', async () => {
    h.assertLakeWriteAccess.mockResolvedValue({ ...LAKE, organizationId: 'orga', createdAt: new Date() });
    const { res } = makeRes();
    await run({ files: [file(), file({ fileName: 'b.txt' })], dataLakeSlug: 'acme-2026' }, res);

    expect(h.createFabFile.mock.calls.map(call => (call[0] as { organizationId?: string }).organizationId)).toEqual([
      'orga',
      'orga',
    ]);
  });

  it('refuses an MCP key a lake, batch or tagged upload, and still presigns a plain one', async () => {
    const mcp = { apiKeyInfo: { keyId: 'k', scopes: ['files:write', 'datalake:write'], exposureCeiling: 'private' } };
    for (const body of [
      { files: [file()], dataLakeSlug: 'acme-2026' },
      { files: [file()], batchId: 'b1' },
      { files: [file({ tags: [{ name: 'acme:legal', strength: 1 }] })] },
    ]) {
      await expect(run(body, makeRes().res, mcp)).rejects.toMatchObject({
        statusCode: 403,
        message: MCP_KEY_LAKE_JOIN_REFUSED,
      });
    }
    expect(h.assertLakeWriteAccess).not.toHaveBeenCalled();
    expect(h.batchFindById).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();

    await run({ files: [file()] }, makeRes().res, mcp);
    expect(h.createFabFile).toHaveBeenCalledTimes(1);
  });

  it("leaves a personal lake's files personal", async () => {
    const { res } = makeRes();
    await run({ files: [file()], dataLakeSlug: 'acme-2026' }, res);

    expect(h.createFabFile.mock.calls[0][0]).not.toHaveProperty('organizationId');
  });

  describe('storage quota owner', () => {
    const FULL_USER = { id: 'u1', isAdmin: false, tags: [], groups: [], currentStorageSize: 1_000_000_000_000 };
    const orgLake = { ...LAKE, organizationId: 'orga', createdAt: new Date() };

    it("checks an org lake's files against the org quota, not the uploader's", async () => {
      h.assertLakeWriteAccess.mockResolvedValue(orgLake);
      // The org has no headroom; the uploader's own counter is far over its limit too, so a
      // regression to the user gate would ALSO refuse - the org read is what proves the owner.
      h.orgFindById.mockResolvedValue({ id: 'orga', currentStorageSize: 0, storageLimit: 0 });
      const { res } = makeRes();

      await expect(run({ files: [file()], dataLakeSlug: 'acme-2026' }, res)).rejects.toMatchObject({
        message: 'Organization storage limit exceeded',
      });
      expect(h.orgFindById).toHaveBeenCalledWith('orga');
      expect(h.createFabFile).not.toHaveBeenCalled();
    });

    it("lets an org lake's files in on the org's headroom even when the uploader's own quota is full", async () => {
      h.assertLakeWriteAccess.mockResolvedValue(orgLake);
      const { res } = makeRes();

      await run({ files: [file()], dataLakeSlug: 'acme-2026' }, res, { user: FULL_USER });

      expect(h.orgFindById).toHaveBeenCalledWith('orga');
      expect(h.createFabFile).toHaveBeenCalledTimes(1);
    });

    it("checks a personal lake's files against the uploader's quota and never reads an org", async () => {
      h.findUser.mockResolvedValue(FULL_USER);
      const { res } = makeRes();

      await expect(run({ files: [file()], dataLakeSlug: 'acme-2026' }, res, { user: FULL_USER })).rejects.toMatchObject(
        { message: 'File size exceeds storage limit' }
      );
      expect(h.orgFindById).not.toHaveBeenCalled();
      expect(h.createFabFile).not.toHaveBeenCalled();
    });

    describe('headroom per pool', () => {
      const BYTES_PER_MB = 1_000_000;
      // A pool with a 1 MB limit holding all but `headroom` bytes.
      const poolWithHeadroom = (headroom: number) => ({
        storageLimit: 1,
        currentStorageSize: BYTES_PER_MB - headroom,
      });

      afterEach(() => {
        h.assertCanWriteDataLakeTags.mockResolvedValue([]);
      });

      it("sums an org lake's files against the org headroom, whatever the uploader's own quota", async () => {
        h.assertLakeWriteAccess.mockResolvedValue(orgLake);
        h.orgFindById.mockResolvedValue({ id: 'orga', ...poolWithHeadroom(100) });
        const { res } = makeRes();

        await expect(
          run(
            { files: [file({ fileSize: 60 }), file({ fileName: 'b.txt', fileSize: 60 })], dataLakeSlug: 'acme-2026' },
            res
          )
        ).rejects.toMatchObject({ message: 'Organization storage limit exceeded' });
        expect(h.createFabFile).not.toHaveBeenCalled();
      });

      it("admits a mixed batch when each pool holds exactly its own file's headroom", async () => {
        h.findUser.mockResolvedValue({ id: 'u1', ...poolWithHeadroom(60) });
        const teamLake = { id: 'lake-2', datalakeTag: 'datalake:team', organizationId: 'org-2', createdAt: new Date() };
        h.assertCanWriteDataLakeTags.mockResolvedValue([teamLake]);
        h.findByDatalakeTag.mockImplementation(async (tag: string) => (tag === teamLake.datalakeTag ? teamLake : null));
        h.orgFindById.mockResolvedValue({ id: 'org-2', ...poolWithHeadroom(60) });
        const { res } = makeRes();

        await run(
          {
            files: [
              file({ fileSize: 60, tags: [{ name: 'datalake:team', strength: 1 }] }),
              file({ fileName: 'mine.txt', fileSize: 60 }),
            ],
          },
          res,
          { user: { id: 'u1', isAdmin: false, tags: [], groups: [], ...poolWithHeadroom(60) } }
        );

        expect(h.orgFindById).toHaveBeenCalledWith('org-2');
        expect(h.createFabFile).toHaveBeenCalledTimes(2);
      });
    });
  });

  it('gives the owner from a client meta-tag only to the file that carries it', async () => {
    const orgLake = { id: 'lake-2', datalakeTag: 'datalake:team', organizationId: 'org-2', createdAt: new Date() };
    h.assertCanWriteDataLakeTags.mockResolvedValue([orgLake]);
    h.findByDatalakeTag.mockImplementation(async (tag: string) => (tag === orgLake.datalakeTag ? orgLake : null));
    const { res } = makeRes();
    await run({ files: [file({ tags: [{ name: 'datalake:team', strength: 1 }] }), file({ fileName: 'b.txt' })] }, res);

    // Files are created under Promise.all, so key by name rather than call order.
    const owners = Object.fromEntries(
      h.createFabFile.mock.calls.map(call => {
        const created = call[0] as { fileName: string; organizationId?: string };
        return [created.fileName, created.organizationId];
      })
    );
    expect(owners).toEqual({ 'report.txt': 'org-2', 'b.txt': undefined });
  });

  it('gives a flat upload a tag under the lake prefix, not just the meta-tag', async () => {
    // The reported bug: a file picked through "Upload Files..." has a relativePath with no
    // separator, so the wizard derives no content tag and the file was invisible to tag-counts.
    const { res } = makeRes();
    await run({ files: [file()], dataLakeSlug: 'acme-2026' }, res);

    expect(tagNamesOf()).toEqual(['acme:uncategorized', 'datalake:orga:acme-2026']);
  });

  // Regression test: `datalakeTag` is resolved server-side from `dataLakeSlug` and never appears
  // in the client payload, so a scope check keyed only on client-supplied tags previously let a
  // files:write-only key join a lake this way with no data-lake scope at all.
  it('refuses a files:write-only key that joins a lake purely via dataLakeSlug (no client tags)', async () => {
    const { res } = makeRes();
    await expect(
      run({ files: [file()], dataLakeSlug: 'acme-2026' }, res, { apiKeyInfo: { scopes: ['files:write'] } })
    ).rejects.toThrow(/datalake:write is required/);
  });

  it('allows a key holding datalake:write to join a lake via dataLakeSlug alone', async () => {
    const { res } = makeRes();
    await run({ files: [file()], dataLakeSlug: 'acme-2026' }, res, { apiKeyInfo: { scopes: ['datalake:write'] } });

    expect(tagNamesOf()).toEqual(['acme:uncategorized', 'datalake:orga:acme-2026']);
  });

  // Regression test: a bare content tag matching the caller's OWN lake's fileTagPrefix joins that
  // lake via the prefix arm with no `dataLakeSlug`/meta-tag involved at all - the dataLakeSlug fix
  // above closed the lake-level gap, but this is the file-tag-only path that fix does not cover.
  it('refuses a files:write-only key applying a tag under its own lake prefix (no dataLakeSlug)', async () => {
    h.lakeFind.mockResolvedValue([LAKE]);
    const { res } = makeRes();
    await expect(
      run({ files: [file({ tags: [{ name: 'acme:legal', strength: 1 }] })] }, res, {
        apiKeyInfo: { scopes: ['files:write'] },
      })
    ).rejects.toThrow(/datalake:write is required/);
  });

  it('allows a key holding datalake:write to join a lake via its prefix arm alone (no dataLakeSlug)', async () => {
    h.lakeFind.mockResolvedValue([LAKE]);
    const { res } = makeRes();
    await run({ files: [file({ tags: [{ name: 'acme:legal', strength: 1 }] })] }, res, {
      apiKeyInfo: { scopes: ['datalake:write'] },
    });

    expect(h.createFabFile).toHaveBeenCalled();
  });

  it('refuses a prefix-arm join into a lake the uploader created but no longer manages', async () => {
    const { dataLakeAccessGrantRepository } = await import('@bike4mind/database');
    vi.mocked(dataLakeAccessGrantRepository.listActiveByLakes).mockResolvedValueOnce([
      { dataLakeId: LAKE.id, principalType: 'user', principalId: 'new-owner', role: 'owner' },
    ] as never);
    h.lakeFind.mockResolvedValue([LAKE]);
    const { res } = makeRes();
    await expect(
      run({ files: [file(), file({ tags: [{ name: 'acme:legal', strength: 1 }] })] }, res, {
        apiKeyInfo: { scopes: ['datalake:write'] },
      })
    ).rejects.toThrow('via tag "acme:legal"');
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it('leaves a file that already carries a lake content tag alone', async () => {
    const { res } = makeRes();
    await run(
      {
        files: [file({ relativePath: 'legal/a.txt', tags: [{ name: 'acme:legal', strength: 1 }] })],
        dataLakeSlug: 'acme-2026',
      },
      res
    );

    expect(tagNamesOf()).toEqual(['acme:legal', 'datalake:orga:acme-2026']);
  });

  it('stamps when the only client tag falls outside the lake prefix', async () => {
    // Guards against implementing the check as "has any tag": both cases above still pass under
    // that mistake, this one does not.
    const { res } = makeRes();
    await run({ files: [file({ tags: [{ name: 'important', strength: 1 }] })], dataLakeSlug: 'acme-2026' }, res);

    expect(tagNamesOf()).toEqual(['acme:uncategorized', 'datalake:orga:acme-2026', 'important']);
  });

  it('adds nothing to an upload that is not bound to a lake', async () => {
    const { res } = makeRes();
    await run({ files: [file()] }, res);

    expect(tagNamesOf()).toEqual([]);
    expect(h.assertLakeWriteAccess).not.toHaveBeenCalled();
    expect(h.findByDatalakeTag).not.toHaveBeenCalled();
  });

  // The admission contract (#1680) opts in by NAMING the files being admitted; delete the `members`
  // argument and the whole contract silently switches off at this door with nothing else changing.
  // These two assertions are what make that deletion fail.
  it('runs the admission contract for the resolved lake before handing out any presigned URL', async () => {
    const { res } = makeRes();
    await run({ files: [file()], dataLakeSlug: 'acme-2026' }, res);

    expect(h.assertLakeAdmission).toHaveBeenCalledWith(
      [LAKE],
      // No FabFile exists yet, so the subject is the uploader as owner-to-be.
      [{ userId: 'u1' }],
      expect.objectContaining({ db: expect.objectContaining({ scopedSettings: expect.anything() }) })
    );
    expect(h.assertLakeAdmission.mock.invocationCallOrder[0]).toBeLessThan(h.createFabFile.mock.invocationCallOrder[0]);
  });

  it('names the uploader as owner-to-be on the smuggled-meta-tag gate too', async () => {
    // The defense-in-depth arm covers a meta-tag for a DIFFERENT lake than the one resolved above,
    // so it needs its own admission subject rather than riding on the call before it.
    const { res } = makeRes();
    await run({ files: [file({ tags: [{ name: 'datalake:other', strength: 1 }] })] }, res);

    expect(h.assertCanWriteDataLakeTags.mock.calls[0][2]).toMatchObject({ members: [{ userId: 'u1' }] });
  });

  it('decides per file, and looks the lake up once for the whole batch', async () => {
    const { res } = makeRes();
    await run(
      {
        files: [
          file({ fileName: 'flat.txt', relativePath: 'flat.txt' }),
          file({ fileName: 'a.txt', relativePath: 'legal/a.txt', tags: [{ name: 'acme:legal', strength: 1 }] }),
        ],
        dataLakeSlug: 'acme-2026',
        batchId: 'b1',
      },
      res
    );

    expect(h.createFabFile).toHaveBeenCalledTimes(2);
    expect(tagNamesOf(0)).toContain('acme:uncategorized');
    expect(tagNamesOf(1)).not.toContain('acme:uncategorized');
    expect(h.findByDatalakeTag).toHaveBeenCalledTimes(1);
    expect(h.appendFiles).toHaveBeenCalled();
  });

  it('does not let a smuggled meta-tag stand in for a content tag', async () => {
    const { res } = makeRes();
    await run(
      {
        files: [file({ tags: [{ name: 'datalake:orga:acme-2026', strength: 1 }] })],
        dataLakeSlug: 'acme-2026',
      },
      res
    );

    // Two things at once: a meta-tag does not count as a content tag (without that exclusion the
    // file would look categorized and get no stamp), and the server's injected copy is deduped
    // against the client's rather than persisted twice.
    const names = tagNamesOf();
    expect(names).toContain('acme:uncategorized');
    expect(names.filter(n => n === 'datalake:orga:acme-2026')).toHaveLength(1);
  });

  it('keeps the server strength on the meta-tag when a client sends its own', async () => {
    const { res } = makeRes();
    await run(
      {
        files: [file({ tags: [{ name: 'datalake:orga:acme-2026', strength: 0.01 }] })],
        dataLakeSlug: 'acme-2026',
      },
      res
    );

    const persisted = (h.createFabFile.mock.calls[0][0] as { tags: { name: string; strength: number }[] }).tags;
    expect(persisted.find(t => t.name === 'datalake:orga:acme-2026')?.strength).toBe(1.0);
  });

  // This route creates each FabFile through the manager's direct FabFile.create(), not the
  // fabFileService.createFabFile door that gates this namespace centrally - it needs its own
  // check, same as the meta-tag one above. assertCanWriteDataLakeTags is mocked to a no-op above,
  // so a throw here can only come from the real assertCanWriteStaticRegistryTags.
  it('refuses a non-admin self-applying a static-registry-prefixed tag (e.g. opti:)', async () => {
    const { res } = makeRes();
    await expect(run({ files: [file({ tags: [{ name: 'opti:report', strength: 1 }] })] }, res)).rejects.toThrow(
      /only an admin can change this data lake/i
    );
    expect(h.createFabFile).not.toHaveBeenCalled();
  });
});

describe('POST /api/files/generate-presigned-urls-batch - lake targeting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue(true);
    h.assertLakeWriteAccess.mockResolvedValue(LAKE);
    h.findByDatalakeTag.mockResolvedValue(LAKE);
    h.lakeFind.mockResolvedValue([]);
    h.createFabFile.mockImplementation(async () => ({ id: `f${h.createFabFile.mock.calls.length}` }));
    h.batchFindById.mockResolvedValue({ id: 'b1', userId: 'u1', dataLakeId: LAKE.id });
    h.appendFiles.mockResolvedValue(null);
  });

  it('refuses files whose batch belongs to a lake other than the one the reference resolves to', async () => {
    // The wizard used to send a slug derived from the lake's NAME, which on a collision resolves
    // to the lake that already held it - so the batch pointed at the new lake while the files
    // were tagged into someone else's. The batch's binding is the authority.
    h.batchFindById.mockResolvedValue({ id: 'b1', userId: 'u1', dataLakeId: 'lake-2' });
    const { res } = makeRes();

    await expect(run({ files: [file()], dataLakeSlug: 'acme-2026', batchId: 'b1' }, res)).rejects.toThrow(
      /must name the data lake its batch belongs to/
    );
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it('refuses a batch that carries no lake binding at all', async () => {
    h.batchFindById.mockResolvedValue({ id: 'b1', userId: 'u1' });
    const { res } = makeRes();

    await expect(run({ files: [file()], dataLakeSlug: 'acme-2026', batchId: 'b1' }, res)).rejects.toThrow(
      /batch is not attached to a data lake/
    );
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it('refuses a batch upload that names no lake, rather than filing untagged files into it', async () => {
    // The batch is the authority, so honoring this would put files in a lake's batch while
    // joining them to no lake at all.
    const { res } = makeRes();

    await expect(run({ files: [file()], batchId: 'b1' }, res)).rejects.toThrow(
      /must name the data lake its batch belongs to/
    );
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.appendFiles).not.toHaveBeenCalled();
  });

  it('presigns when the batch and the lake reference agree', async () => {
    const { res } = makeRes();
    await run({ files: [file()], dataLakeSlug: 'acme-2026', batchId: 'b1' }, res);

    expect(h.createFabFile).toHaveBeenCalledTimes(1);
    expect(h.appendFiles).toHaveBeenCalled();
  });

  it('leaves an upload with neither a lake nor a batch alone', async () => {
    const { res } = makeRes();
    await run({ files: [file()] }, res);

    expect(h.createFabFile).toHaveBeenCalledTimes(1);
    expect(h.assertLakeWriteAccess).not.toHaveBeenCalled();
  });

  it('rejects a client meta-tag that names a lake other than the one being joined', async () => {
    const { res } = makeRes();

    await expect(
      run(
        {
          files: [file({ tags: [{ name: 'datalake:orgb:other-lake', strength: 1 }] })],
          dataLakeSlug: 'acme-2026',
        },
        res
      )
    ).rejects.toThrow(/names a different data lake/);
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it('hands the lake reference to the write gate exactly as received', async () => {
    // The whole fix rests on the reference being resolved id-then-slug by the gate, so the route
    // must not transform it - a slug-only assumption here is what shipped the bug.
    const { res } = makeRes();
    await run({ files: [file()], dataLakeSlug: 'lake-1' }, res);

    expect(h.assertLakeWriteAccess).toHaveBeenCalledWith('lake-1', expect.anything(), expect.anything());
  });

  it('refuses an upload into a lake that is no longer taking files', async () => {
    h.assertLakeWriteAccess.mockResolvedValue({ ...LAKE, status: 'archived' });
    const { res } = makeRes();
    await run({ files: [file()], dataLakeSlug: 'acme-2026' }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  it('logs nothing on a healthy upload', async () => {
    // The two refusal logs are the ops signal for a stale client; they are worthless if the happy
    // path is noisy too.
    const { res } = makeRes();
    const r = req({ files: [file()], dataLakeSlug: 'acme-2026', batchId: 'b1' });
    await (handler as (rq: unknown, rs: unknown) => Promise<void>)(r, res);

    expect((r as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn).not.toHaveBeenCalled();
  });

  it('reports the tag disagreement first when the batch is wrong too', async () => {
    // Both guards would fire; pinning which one answers keeps the message stable for callers.
    h.batchFindById.mockResolvedValue({ id: 'b1', userId: 'u1', dataLakeId: 'lake-2' });
    const { res } = makeRes();

    await expect(
      run(
        {
          files: [file({ tags: [{ name: 'datalake:orgb:other-lake', strength: 1 }] })],
          dataLakeSlug: 'acme-2026',
          batchId: 'b1',
        },
        res
      )
    ).rejects.toThrow(/names a different data lake/);
  });

  it('accepts the joined lake own tag from the client, mixed case included', async () => {
    const { res } = makeRes();
    await run(
      { files: [file({ tags: [{ name: 'DataLake:OrgA:Acme-2026', strength: 1 }] })], dataLakeSlug: 'acme-2026' },
      res
    );

    expect(h.createFabFile).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/files/generate-presigned-urls-batch - MaxFileSize resolution', () => {
  const DEFAULT_MB = settingsMap.MaxFileSize.defaultValue!;
  const mb = (n: number) => n * 1024 * 1024;

  beforeEach(() => {
    vi.clearAllMocks();
    h.createFabFile.mockImplementation(async () => ({ id: 'f1' }));
    h.lakeFind.mockResolvedValue([]);
  });

  // The cap is checked once for the whole batch, so an unusable setting used to lift it for
  // every file at once: parseInt('abc') is NaN and `fileSize >= NaN` is always false.
  it.each([
    ['non-numeric', 'abc'],
    ['cleared', ''],
  ])('still caps at the schema default when the stored setting is %s', async (_label, stored) => {
    vi.mocked(getSettingsMap).mockResolvedValue({ MaxFileSize: stored });
    const { res } = makeRes();

    await expect(run({ files: [file({ fileSize: mb(DEFAULT_MB + 5) })] }, res)).rejects.toMatchObject({
      message: expect.stringMatching(/exceeds maximum file size/i),
      info: {
        errorCode: 'file_too_large',
        owner: 'user',
        used_bytes: 0,
        limit_bytes: mb(DEFAULT_MB),
        requested_bytes: mb(DEFAULT_MB + 5),
      },
    });
    expect(h.createFabFile).not.toHaveBeenCalled();
  });

  // Deliberately a cleared value and a size between the old hardcoded 20MB fallback and the
  // schema default: anything lower passes under both, so it would guard nothing.
  it('accepts a file the old hardcoded fallback would have refused', async () => {
    vi.mocked(getSettingsMap).mockResolvedValue({ MaxFileSize: '' });
    const { res } = makeRes();

    await run({ files: [file({ fileSize: mb(DEFAULT_MB - 5) })] }, res);
    expect(h.createFabFile).toHaveBeenCalledTimes(1);
  });
});
