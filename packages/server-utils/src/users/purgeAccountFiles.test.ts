import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  find: vi.fn(),
  fileOptions: vi.fn(),
  otherFile: vi.fn(),
  personalWorkspace: vi.fn(),
  personalWorkspaces: vi.fn(),
  workspaceOptions: vi.fn(),
  appFind: vi.fn(),
  appDelete: vi.fn(),
  importFind: vi.fn(),
  importDelete: vi.fn(),
  fileDelete: vi.fn(),
  fileHead: vi.fn(),
  appStorageDelete: vi.fn(),
  importStorageDelete: vi.fn(),
  generatedDelete: vi.fn(),
  deletePrefix: vi.fn(),
  importPrefixDelete: vi.fn(),
  functionDataPurge: vi.fn(async () => 0),
  backupReferenced: vi.fn(),
  hardDelete: vi.fn(),
  indexModels: vi.fn(),
  indexDelete: vi.fn(),
  findLakes: vi.fn(),
  lakeFind: vi.fn(),
  lakeFindOne: vi.fn(),
  pickOwner: vi.fn(),
  deleteObjects: vi.fn(),
  findSessions: vi.fn(),
  openSearchEnabled: vi.fn(),
  cdnAdd: vi.fn(),
  cdnFlush: vi.fn(),
  appPrefixDelete: vi.fn(),
  storagePrefixes: [] as unknown[][],
}));

vi.mock('@bike4mind/database', () => ({
  Organization: {
    exists: (...args: unknown[]) => ({
      setOptions: (options: unknown) => {
        h.workspaceOptions(options);
        return h.personalWorkspace(...args);
      },
    }),
    find: (...args: unknown[]) => ({
      setOptions: (options: unknown) => {
        h.workspaceOptions(options);
        return { select: () => h.personalWorkspaces(...args) };
      },
    }),
  },
  FabFile: {
    find: (...args: unknown[]) => ({
      setOptions: (options: unknown) => {
        h.fileOptions(options);
        return { sort: () => ({ limit: () => h.find(...args) }) };
      },
    }),
    findOne: (...args: unknown[]) => ({ setOptions: () => ({ select: () => h.otherFile(...args) }) }),
    exists: (...args: unknown[]) => ({ setOptions: () => h.backupReferenced(...args) }),
  },
  AppFile: {
    collection: {
      find: (...args: unknown[]) => ({ limit: () => ({ toArray: () => h.appFind(...args) }) }),
      deleteOne: h.appDelete,
    },
  },
  fabFileRepository: { hardDeleteWithChunks: h.hardDelete },
  fabFileChunkRepository: { distinctRetrievalIndexModelsByFabFileIds: h.indexModels },
  DataLakeModel: {
    find: (...args: unknown[]) => ({ setOptions: () => h.lakeFind(...args) }),
    findOne: (...args: unknown[]) => ({ setOptions: () => h.lakeFindOne(...args) }),
  },
  importHistoryJobRepository: {},
  mongoose: {
    isObjectIdOrHexString: (id: unknown) => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id),
    model: () => ({ collection: { name: 'importHistoryJobs' } }),
    connection: {
      db: {
        collection: () => ({
          find: (...args: unknown[]) => ({ limit: () => ({ toArray: () => h.importFind(...args) }) }),
          deleteOne: h.importDelete,
        }),
      },
    },
  },
}));
vi.mock('./accountFilePurgeLease', () => ({
  claimAccountFilePurgeLease: async (_id: string, assertActive: () => Promise<void>) => ({
    assertActive,
    initialize: async () => ({ complete: true }),
    release: async () => {},
  }),
}));
vi.mock('@bike4mind/database/infra', () => ({ OrganizationAuditEventModel: {} }));
vi.mock('../utils/organizationDataExport', () => ({
  organizationExportPrefix: (id: string) => `exports/organization-data/${encodeURIComponent(id)}/`,
  legacyOrganizationExportLocator: {},
  legacyOrganizationExportKey: vi.fn(),
}));
vi.mock('@bike4mind/db-core', () => ({ selfHostOpenSearchEnabled: h.openSearchEnabled }));
vi.mock('@bike4mind/fab-pipeline', () => ({
  FabFileChunkSearchIndex: { deleteByFabFileIdOrThrow: h.indexDelete },
  S3Storage: class {
    deletePermanently = h.importStorageDelete;
    deletePrefixPermanently = h.importPrefixDelete;
  },
}));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: { findMemberLakesForFile: h.findLakes },
  fabFilesService: { pickOwnerOrganizationId: h.pickOwner, deleteStoredObjects: h.deleteObjects },
}));
vi.mock('../utils/storage/index', () => ({
  getFilesStorage: () => ({
    deletePermanently: h.fileDelete,
    deletePrefixPermanently: h.deletePrefix,
    getMetadata: h.fileHead,
  }),
  getGeneratedImageStorage: () => ({ deletePermanently: h.generatedDelete }),
  getAppFilesStorage: () => ({ deletePermanently: h.appStorageDelete, deletePrefixPermanently: h.appPrefixDelete }),
}));
vi.mock('../files/generatedCopyStore', () => ({
  getGeneratedCopyStore: () => ({
    storage: { delete: h.generatedDelete },
    quests: { findSessionIdsByMedia: h.findSessions },
  }),
}));
vi.mock('../services/cdn/invalidateRouterCdn', async importActual => ({
  ...(await importActual<typeof import('../services/cdn/invalidateRouterCdn')>()),
  createCdnInvalidationBatch: () => ({ add: h.cdnAdd, flush: h.cdnFlush }),
}));
vi.mock('sst', () => ({ Resource: { historyImportBucket: { name: 'imports' } } }));
vi.mock('../premium-generated/premiumDataSubjectRegistry.generated', () => ({
  get premiumDataSubjectStoragePrefixes() {
    return h.storagePrefixes;
  },
}));
vi.mock('../callableFunctions/dataPins', () => ({ purgeCallableFunctionDataForUser: h.functionDataPurge }));

import { AccountPurgeAwaitingModerationError } from './accountPurgeAwaitingModeration';
import { findOrganizationFileIds, purgeAccountFiles } from './purgeAccountFiles';

const ownFolder = (id: string) => `overlay-files/custom/${id}/`;

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const assertLease = vi.fn();
const options = { logger, assertLease };
const PERSONAL_WORKSPACE = 'cccccccccccccccccccccccc';
const COMPANY_WORKSPACE = 'dddddddddddddddddddddddd';
const file = { id: 'f1', userId: 'u1', filePath: 'files/current', versions: [{ filePath: 'files/old' }] };

beforeEach(() => {
  vi.resetAllMocks();
  h.storagePrefixes = [];
  h.find.mockResolvedValue([]);
  h.personalWorkspaces.mockResolvedValue([]);
  h.appFind.mockResolvedValue([]);
  h.importFind.mockResolvedValue([]);
  h.findLakes.mockResolvedValue([]);
  h.otherFile.mockResolvedValue(null);
  h.backupReferenced.mockResolvedValue(null);
  h.indexModels.mockResolvedValue(['model-1']);
  h.deleteObjects.mockImplementation(
    async (
      files: { filePath?: string; sourceMetadata?: { generatedCopyKey?: string } }[],
      buckets: {
        files: { delete: (key: string) => Promise<void> };
        generated: { storage: { delete: (key: string) => Promise<void> } };
      }
    ) => {
      for (const row of files) {
        if (row.filePath) await buckets.files.delete(row.filePath);
        if (row.sourceMetadata?.generatedCopyKey)
          await buckets.generated.storage.delete(row.sourceMetadata.generatedCopyKey);
      }
    }
  );
});

describe('purgeAccountFiles', () => {
  it('deletes retained versions before current bytes, then chunks and row; also removes export ZIPs', async () => {
    h.find.mockResolvedValueOnce([file]);
    await purgeAccountFiles('u1', options);
    expect(h.fileDelete.mock.calls).toEqual([['files/old'], ['files/current']]);
    expect(h.hardDelete).toHaveBeenCalledWith('f1', 50, assertLease);
    expect(h.fileOptions).toHaveBeenCalledWith({ includeDeleted: true });
    expect(h.fileDelete.mock.invocationCallOrder[1]).toBeLessThan(h.hardDelete.mock.invocationCallOrder[0]);
    expect(h.deletePrefix.mock.calls).toEqual([
      ['exports/account-data/u1/'],
      ['exports/curated-notebooks/u1/'],
      ['curated-notebooks/u1/'],
      ['text-edit-backups/u1/'],
      ['shared-email-files/u1/'],
      ['files/u1/backups/'],
      ['exports/organization-data/u1/'],
    ]);
    expect(h.importPrefixDelete).toHaveBeenCalledExactlyOnceWith('notebooks/u1/');
    expect(h.find).toHaveBeenCalledWith(
      expect.objectContaining({ $or: [{ userId: 'u1' }, { organizationId: { $in: [] } }] })
    );
  });

  it("permanently deletes the user's own overlay folders", async () => {
    h.storagePrefixes = [[{ bucket: 'appFilesBucket', holds: 'overlay files', prefixFor: ownFolder }]];
    h.appPrefixDelete.mockResolvedValue(0);
    await purgeAccountFiles('u1', options);
    expect(h.appPrefixDelete.mock.calls).toEqual([['overlay-files/custom/u1/']]);
    expect(h.functionDataPurge).toHaveBeenCalled();
  });

  it('fails the purge, deleting no overlay folder, when an overlay declares a malformed one', async () => {
    h.storagePrefixes = [
      [
        { bucket: 'appFilesBucket', holds: 'overlay files', prefixFor: ownFolder },
        { bucket: 'appFilesBucket', holds: 'malformed', prefixFor: () => 'overlay-files/defaults/' },
      ],
    ];
    await expect(purgeAccountFiles('u1', options)).rejects.toThrow('Invalid overlay storage prefix for: malformed');
    expect(h.appPrefixDelete).not.toHaveBeenCalled();
    expect(h.functionDataPurge).not.toHaveBeenCalled();
  });

  it('stops before deleting an overlay folder when the purge lease is lost', async () => {
    h.storagePrefixes = [[{ bucket: 'appFilesBucket', holds: 'overlay files', prefixFor: ownFolder }]];
    assertLease.mockResolvedValue(undefined);
    h.importPrefixDelete.mockImplementationOnce(async () => {
      assertLease.mockRejectedValue(new Error('lease lost'));
      return 0;
    });
    await expect(purgeAccountFiles('u1', options)).rejects.toThrow('lease lost');
    expect(h.appPrefixDelete).not.toHaveBeenCalled();
  });

  it("purges the account's callable function data", async () => {
    await purgeAccountFiles('u1', options);
    expect(h.functionDataPurge).toHaveBeenCalledWith('u1');
  });

  it('looks up surviving references to legacy edit backups by an anchored path prefix', async () => {
    await purgeAccountFiles('u1', options);
    expect(h.backupReferenced).toHaveBeenCalledExactlyOnceWith({ filePath: { $regex: '^files/u1/backups/' } });
  });

  it('keeps legacy edit backups when a surviving file points under that prefix', async () => {
    h.backupReferenced.mockResolvedValue({ _id: 'org-file' });
    await purgeAccountFiles('u1', options);
    expect(h.deletePrefix).not.toHaveBeenCalledWith('files/u1/backups/');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('legacy edit backups'), {
      prefix: 'files/u1/backups/',
    });
    expect(h.importPrefixDelete).toHaveBeenCalledWith('notebooks/u1/');
  });

  it('keeps the metadata retry locator when a retained version cannot be deleted', async () => {
    h.find.mockResolvedValueOnce([file]);
    h.fileDelete.mockRejectedValue(new Error('storage denied'));
    await expect(purgeAccountFiles('u1', options)).rejects.toThrow('storage denied');
    expect(h.deleteObjects).not.toHaveBeenCalled();
    expect(h.hardDelete).not.toHaveBeenCalled();
  });

  it('preserves moderation-held and legacy organization files', async () => {
    h.find.mockResolvedValueOnce([
      { ...file, moderationStatus: 'blocked' },
      { ...file, id: 'legacy' },
    ]);
    h.findLakes.mockResolvedValue([{ organizationId: 'org' }]);
    h.pickOwner.mockReturnValue('org');
    await purgeAccountFiles('u1', options);
    expect(h.fileDelete).not.toHaveBeenCalled();
    expect(h.hardDelete).not.toHaveBeenCalled();
    expect(h.findLakes).toHaveBeenCalledTimes(1);
    expect(h.find).toHaveBeenLastCalledWith(expect.objectContaining({ _id: { $gt: 'legacy' } }));
  });

  it('retains blocked file content, revision bytes, generated copies, chunks and metadata as moderation evidence', async () => {
    h.find.mockResolvedValueOnce([
      {
        ...file,
        moderationStatus: 'blocked',
        blockReason: 'illegal-content',
        sourceMetadata: { generatedCopyKey: 'held/generated' },
      },
    ]);
    await purgeAccountFiles('u1', options);
    expect(h.fileDelete).not.toHaveBeenCalled();
    expect(h.generatedDelete).not.toHaveBeenCalled();
    expect(h.deleteObjects).not.toHaveBeenCalled();
    expect(h.indexModels).not.toHaveBeenCalled();
    expect(h.indexDelete).not.toHaveBeenCalled();
    expect(h.hardDelete).not.toHaveBeenCalled();
  });

  it('purges files stamped to the personal workspace but preserves genuine organization files', async () => {
    h.find.mockResolvedValueOnce([
      { ...file, userId: 'other-uploader', organizationId: PERSONAL_WORKSPACE },
      { ...file, id: 'org-file', organizationId: COMPANY_WORKSPACE },
    ]);
    // The purge's own workspace lookup and each file's ownership check share this mock.
    h.personalWorkspaces.mockResolvedValue([{ _id: PERSONAL_WORKSPACE, deletedAt: new Date() }]);
    await purgeAccountFiles('u1', options);
    expect(h.hardDelete).toHaveBeenCalledExactlyOnceWith('f1', 50, assertLease);
    expect(h.personalWorkspaces).toHaveBeenCalledWith({
      _id: { $in: [PERSONAL_WORKSPACE] },
      userId: 'u1',
      personal: true,
    });
    expect(h.workspaceOptions).toHaveBeenCalledWith({ includeDeleted: true });
    expect(h.workspaceOptions).toHaveBeenCalledTimes(3);
  });

  describe('a file awaiting moderation', () => {
    const DAY_MS = 24 * 60 * 60_000;
    const notFound = Object.assign(new Error('missing'), { name: 'NotFound' });
    // An ordinary presigned upload row: bare key, no revisions.
    const pending = (ageDays: number, extra: Record<string, unknown> = {}) => ({
      ...file,
      id: 'pending-file',
      versions: [],
      moderationStatus: 'pending',
      createdAt: new Date(Date.now() - ageDays * DAY_MS),
      ...extra,
    });

    it('defers a recent one before destroying possible evidence, without probing storage', async () => {
      h.find.mockResolvedValueOnce([pending(1)]);
      await expect(purgeAccountFiles('u1', options)).rejects.toThrow(AccountPurgeAwaitingModerationError);
      expect(h.fileHead).not.toHaveBeenCalled();
      expect(h.fileDelete).not.toHaveBeenCalled();
      expect(h.hardDelete).not.toHaveBeenCalled();
    });

    it("defers an old one whose bytes are stored, after purging the account's other files", async () => {
      h.find.mockResolvedValueOnce([pending(15), { ...file, id: 'f2' }]);
      h.fileHead.mockResolvedValue({ size: 10 });
      const purge = purgeAccountFiles('u1', options);
      await expect(purge).rejects.toThrow(AccountPurgeAwaitingModerationError);
      await expect(purge).rejects.toMatchObject({ fileIds: ['pending-file'] });
      expect(h.fileHead).toHaveBeenCalledWith('files/current');
      expect(h.hardDelete).toHaveBeenCalledExactlyOnceWith('f2', 50, assertLease);
      expect(h.cdnFlush).toHaveBeenCalledTimes(1);
    });

    it('purges an abandoned upload whose bytes never arrived', async () => {
      h.find.mockResolvedValueOnce([pending(15)]);
      h.fileHead.mockRejectedValue(notFound);
      await purgeAccountFiles('u1', options);
      expect(h.hardDelete).toHaveBeenCalledExactlyOnceWith('pending-file', 50, assertLease);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('never arrived'), { fileId: 'pending-file' });
    });

    it('purges an old one with no stored key at all', async () => {
      h.find.mockResolvedValueOnce([pending(15, { filePath: undefined })]);
      await purgeAccountFiles('u1', options);
      expect(h.fileHead).not.toHaveBeenCalled();
      expect(h.hardDelete).toHaveBeenCalledExactlyOnceWith('pending-file', 50, assertLease);
    });

    it('defers an old one whose earlier revisions hold bytes', async () => {
      h.find.mockResolvedValueOnce([pending(15, { versions: [{ filePath: 'files/old' }] })]);
      await expect(purgeAccountFiles('u1', options)).rejects.toThrow(AccountPurgeAwaitingModerationError);
      expect(h.fileHead).not.toHaveBeenCalled();
      expect(h.hardDelete).not.toHaveBeenCalled();
    });

    it('fails, rather than purging, when storage cannot say whether the bytes exist', async () => {
      h.find.mockResolvedValueOnce([pending(15)]);
      h.fileHead.mockRejectedValue(new Error('AccessDenied'));
      await expect(purgeAccountFiles('u1', options)).rejects.toThrow('AccessDenied');
      expect(h.hardDelete).not.toHaveBeenCalled();
    });
  });

  it('preserves original, revision and generated objects referenced by surviving files', async () => {
    h.find.mockResolvedValueOnce([{ ...file, sourceMetadata: { generatedCopyKey: 'generated/shared' } }]);
    h.otherFile.mockResolvedValue({ _id: 'other' });
    await purgeAccountFiles('u1', options);
    expect(h.fileDelete).not.toHaveBeenCalled();
    expect(h.generatedDelete).not.toHaveBeenCalled();
    expect(h.hardDelete).toHaveBeenCalledWith('f1', 50, assertLease);
  });

  it('queues the CDN paths of erased app files only, flushed once after deletion', async () => {
    h.find.mockResolvedValueOnce([{ ...file, sourceMetadata: { generatedCopyKey: 'gen-1.png' } }]);
    h.appFind.mockResolvedValueOnce([{ _id: 'app', path: 'profile-photos/u1/avatar.png' }]);
    await purgeAccountFiles('u1', options);
    expect(h.generatedDelete).toHaveBeenCalledWith('gen-1.png');
    expect(h.cdnAdd.mock.calls).toEqual([['/profile-photos/u1/avatar.png']]);
    expect(h.cdnFlush).toHaveBeenCalledTimes(1);
    expect(h.appStorageDelete.mock.invocationCallOrder[0]).toBeLessThan(h.cdnFlush.mock.invocationCallOrder[0]);
  });

  it('still flushes the CDN paths already erased when a later step throws', async () => {
    h.appFind.mockResolvedValueOnce([
      { _id: 'app-1', path: 'profile-photos/u1/avatar.png' },
      { _id: 'app-2', path: 'profile-photos/u1/second.png' },
    ]);
    h.appStorageDelete.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('app storage down'));
    await expect(purgeAccountFiles('u1', options)).rejects.toThrow('app storage down');
    expect(h.cdnAdd).toHaveBeenCalledWith('/profile-photos/u1/avatar.png');
    expect(h.cdnFlush).toHaveBeenCalledTimes(1);
  });

  it('keeps file metadata when strict self-host index cleanup fails', async () => {
    h.find.mockResolvedValueOnce([file]);
    h.openSearchEnabled.mockReturnValue(true);
    h.indexDelete.mockRejectedValue(new Error('index down'));
    await expect(purgeAccountFiles('u1', options)).rejects.toThrow('index down');
    expect(h.hardDelete).not.toHaveBeenCalled();
  });

  it('deletes AppFile and import ZIP bytes before their metadata, including import tombstones', async () => {
    h.appFind.mockResolvedValueOnce([{ _id: 'app', path: 'photos/avatar' }]);
    h.importFind.mockResolvedValueOnce([
      { _id: 'job', s3Bucket: 'imports', s3Key: 'u1/history.zip', deletedAt: new Date() },
    ]);
    await purgeAccountFiles('u1', options);
    expect(h.appStorageDelete).toHaveBeenCalledWith('photos/avatar');
    expect(h.importStorageDelete).toHaveBeenCalledWith('u1/history.zip');
    expect(h.appStorageDelete.mock.invocationCallOrder[0]).toBeLessThan(h.appDelete.mock.invocationCallOrder[0]);
    expect(h.importStorageDelete.mock.invocationCallOrder[0]).toBeLessThan(h.importDelete.mock.invocationCallOrder[0]);
  });

  it('keeps AppFile metadata on object deletion failure', async () => {
    h.appFind.mockResolvedValueOnce([{ _id: 'app', path: 'photos/avatar' }]);
    h.appStorageDelete.mockRejectedValue(new Error('app storage down'));
    await expect(purgeAccountFiles('u1', options)).rejects.toThrow('app storage down');
    expect(h.appDelete).not.toHaveBeenCalled();
  });

  it('stops before deleting objects when the purge lease is lost', async () => {
    assertLease.mockRejectedValue(new Error('lease lost'));
    await expect(purgeAccountFiles('u1', options)).rejects.toThrow('lease lost');
    expect(h.fileDelete).not.toHaveBeenCalled();
    expect(h.deletePrefix).not.toHaveBeenCalled();
  });
});

describe('findOrganizationFileIds', () => {
  const PERSONAL = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const COMPANY = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const lake = (fields: Record<string, unknown>) => ({ toObject: () => fields });
  const asFiles = (files: Record<string, unknown>[]) =>
    files as unknown as Parameters<typeof findOrganizationFileIds>[0];

  beforeEach(() => {
    // The member-lake rule itself: each meta tag by name, then the uploader's own lakes.
    h.findLakes.mockImplementation(
      async (
        file: { userId: string; tags?: { name: string }[] },
        lakes: {
          findByDatalakeTag: (tag: string) => Promise<unknown>;
          find: (filter: unknown) => Promise<unknown[]>;
        }
      ) => [
        ...(await Promise.all((file.tags ?? []).map(tag => lakes.findByDatalakeTag(tag.name)))).filter(Boolean),
        ...((file.tags ?? []).some(tag => tag.name.includes(':'))
          ? await lakes.find({ createdByUserId: file.userId })
          : []),
      ]
    );
    h.pickOwner.mockImplementation((lakes: { organizationId?: string }[]) => lakes[0]?.organizationId);
  });

  it('reads the lakes and workspaces of a whole batch with one query each', async () => {
    h.lakeFind.mockImplementation(async (filter: Record<string, unknown>) =>
      'datalakeTag' in filter
        ? [lake({ id: 'l1', datalakeTag: 'lake:company', organizationId: COMPANY })]
        : [lake({ id: 'l2', createdByUserId: 'u2', organizationId: PERSONAL })]
    );
    h.personalWorkspaces.mockResolvedValue([{ _id: PERSONAL }]);

    const ids = await findOrganizationFileIds(
      asFiles([
        { id: 'stamped-company', userId: 'u1', organizationId: COMPANY },
        { id: 'stamped-personal', userId: 'u1', organizationId: PERSONAL },
        { id: 'legacy-company', userId: 'u1', tags: [{ name: 'lake:company' }] },
        { id: 'legacy-personal', userId: 'u2', tags: [{ name: 'other:tag' }] },
        { id: 'no-lake', userId: 'u1' },
        { id: 'legacy-id', userId: 'u1', organizationId: 'legacy-org' },
      ]),
      'u1'
    );

    expect([...ids].sort()).toEqual(['legacy-company', 'legacy-id', 'stamped-company']);
    expect(h.lakeFind).toHaveBeenCalledTimes(2);
    expect(h.lakeFind).toHaveBeenCalledWith({ datalakeTag: { $in: ['lake:company', 'other:tag'] } });
    expect(h.lakeFind).toHaveBeenCalledWith({ createdByUserId: { $in: ['u1', 'u2'] } });
    expect(h.personalWorkspaces).toHaveBeenCalledExactlyOnceWith({
      _id: { $in: [COMPANY, PERSONAL] },
      userId: 'u1',
      personal: true,
    });
    expect(h.personalWorkspace).not.toHaveBeenCalled();
    expect(h.workspaceOptions).toHaveBeenCalledWith({ includeDeleted: true });
  });

  it('finds a lake by its lowercased meta tag, and reads a tag the batch did not prefetch', async () => {
    h.lakeFind.mockResolvedValue([lake({ id: 'l1', datalakeTag: 'datalake:companykb', organizationId: COMPANY })]);
    h.lakeFindOne.mockResolvedValue(lake({ id: 'l3', datalakeTag: 'datalake:derived', organizationId: COMPANY }));
    h.findLakes.mockImplementation(
      async (file: { tags: { name: string }[] }, lakes: { findByDatalakeTag: (tag: string) => Promise<unknown> }) =>
        (
          await Promise.all([
            ...file.tags.map(tag => lakes.findByDatalakeTag(tag.name.toLowerCase())),
            lakes.findByDatalakeTag('datalake:derived'),
          ])
        ).filter(Boolean)
    );

    const ids = await findOrganizationFileIds(
      asFiles([{ id: 'mixed-case', userId: 'u1', tags: [{ name: 'datalake:CompanyKB' }] }]),
      'u1'
    );

    expect([...ids]).toEqual(['mixed-case']);
    expect(h.lakeFind).toHaveBeenCalledWith({ datalakeTag: { $in: ['datalake:CompanyKB', 'datalake:companykb'] } });
    expect(h.lakeFindOne).toHaveBeenCalledExactlyOnceWith({ datalakeTag: 'datalake:derived' });
  });

  describe('platform lakes', () => {
    const platform = (fields: Record<string, unknown>) => ({ ...fields, ownerKind: 'platform' });

    it('keeps a file in a platform lake by its meta tag, a lake with no organization', async () => {
      h.lakeFind.mockResolvedValue([lake(platform({ id: 'p1', datalakeTag: 'datalake:kb', createdByUserId: 'c1' }))]);

      const ids = await findOrganizationFileIds(
        asFiles([
          { id: 'member', userId: 'u1', tags: [{ name: 'datalake:kb' }] },
          { id: 'other', userId: 'u1', tags: [{ name: 'datalake:elsewhere' }] },
        ]),
        'u1'
      );

      expect([...ids]).toEqual(['member']);
    });

    it('keeps a creator prefix member whose lake the creator made', async () => {
      h.lakeFind.mockResolvedValue([lake(platform({ id: 'p1', createdByUserId: 'c1', fileTagPrefix: 'kb:' }))]);

      const ids = await findOrganizationFileIds(
        asFiles([{ id: 'prefixed', userId: 'c1', tags: [{ name: 'kb:topic' }] }]),
        'c1'
      );

      expect([...ids]).toEqual(['prefixed']);
    });

    it('keeps a prefix member after erasure cleared the creator, from the lakes read before it', async () => {
      h.lakeFind.mockResolvedValue([]);
      h.findLakes.mockImplementation(
        async (file: { userId: string }, lakes: { find: (f: unknown) => Promise<unknown[]> }) =>
          lakes.find({ createdByUserId: file.userId })
      );
      const before = [platform({ id: 'p1', createdByUserId: 'c1' }), { id: 'o1', createdByUserId: 'c1' }];

      const withLakes = await findOrganizationFileIds(
        asFiles([{ id: 'prefixed', userId: 'c1', tags: [{ name: 'kb:topic' }] }]),
        'c1',
        before as never
      );
      h.pickOwner.mockReset();
      const without = await findOrganizationFileIds(
        asFiles([{ id: 'prefixed', userId: 'c1', tags: [{ name: 'kb:topic' }] }]),
        'c1'
      );

      expect([...withLakes]).toEqual(['prefixed']);
      expect(without.size).toBe(0);
    });

    it('does not keep a file for a prior lake that is not a platform lake', async () => {
      h.lakeFind.mockResolvedValue([]);
      h.findLakes.mockImplementation(
        async (file: { userId: string }, lakes: { find: (f: unknown) => Promise<unknown[]> }) =>
          lakes.find({ createdByUserId: file.userId })
      );

      const ids = await findOrganizationFileIds(
        asFiles([{ id: 'prefixed', userId: 'c1', tags: [{ name: 'kb:topic' }] }]),
        'c1',
        [{ id: 'p1', createdByUserId: 'c1' }] as never
      );

      expect(ids.size).toBe(0);
    });
  });

  it('queries nothing when no file has an owning organization', async () => {
    const ids = await findOrganizationFileIds(asFiles([{ id: 'f', userId: 'u1' }]), 'u1');

    expect(ids.size).toBe(0);
    expect(h.lakeFind).not.toHaveBeenCalled();
    expect(h.personalWorkspaces).not.toHaveBeenCalled();
  });
});
