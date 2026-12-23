import { describe, it, expect, beforeEach, afterEach, vi, Mock } from 'vitest';
import {
  BadRequestError,
  FAB_FILE_CONTENT_REWRITE_PATCH,
  IFabFileDocument,
  IUserDocument,
  isStorageLimitError,
  StorageLimitError,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { updateFabFile } from './update';
import { withStorageOwnerFakes } from '../__tests__/utils/storageOwnerTransferFakes';

const afterCommit = vi.hoisted(() => [] as (() => Promise<unknown>)[]);
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  runAfterCommit: (_session: unknown, _key: string, work: () => Promise<unknown>) => afterCommit.push(work) > 0,
}));

describe('updateFabFile (upload moderation gate)', () => {
  const mockUser = { id: 'user-123' } as IUserDocument;

  let findUpdateAccessById: Mock;
  let dbUpdate: Mock;
  let mockAdapters: {
    db: { fabFiles: { shareable: { findUpdateAccessById: Mock }; update: Mock } };
    storage: { upload: Mock; generateSignedUrl: Mock };
  };

  const baseFile = (overrides: Partial<IFabFileDocument> = {}): IFabFileDocument =>
    ({
      id: 'file-1',
      userId: 'user-123',
      fileName: 'photo.png',
      mimeType: 'image/png',
      filePath: 'uploads/photo.png',
      fileSize: 1024,
      fileUrl: 'https://s3.example.com/stale-signed-url',
      fileUrlExpireAt: new Date(Date.now() + 3600000),
      users: [],
      groups: [],
      isGlobalRead: false,
      isGlobalWrite: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    }) as IFabFileDocument;

  beforeEach(() => {
    vi.clearAllMocks();
    findUpdateAccessById = vi.fn();
    dbUpdate = vi.fn().mockResolvedValue(undefined);

    mockAdapters = {
      db: withStorageOwnerFakes({
        fabFiles: {
          shareable: { findUpdateAccessById },
          update: dbUpdate,
        },
      }),
      storage: {
        upload: vi.fn().mockResolvedValue(undefined),
        delete: vi.fn().mockResolvedValue(undefined),
        generateSignedUrl: vi.fn().mockResolvedValue('https://s3.example.com/new-signed-url'),
      },
    };
  });

  it('strips fileUrl/fileUrlExpireAt on an edit when the image is still pending moderation', async () => {
    findUpdateAccessById.mockResolvedValue(baseFile({ moderationStatus: 'pending' }));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await updateFabFile(mockUser, { id: 'file-1', notes: 'a note' }, mockAdapters as any);

    expect(result.fileUrl).toBeUndefined();
    expect(result.fileUrlExpireAt).toBeUndefined();
    // Metadata is preserved so the client can still render a "Scanning..." placeholder.
    expect(result.fileName).toBe('photo.png');
    expect(result.notes).toBe('a note');
  });

  it('persists the cleared fileUrl (not the stale one) — clear must happen BEFORE the write', async () => {
    findUpdateAccessById.mockResolvedValue(baseFile({ moderationStatus: 'pending' }));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await updateFabFile(mockUser, { id: 'file-1', notes: 'a note' }, mockAdapters as any);

    // Assert on what was actually PERSISTED, not just what was returned - a prior bug
    // cleared the returned object but wrote the stale fileUrl to the DB first, so a
    // subsequent read would resurrect a working URL for a non-serveable image.
    expect(dbUpdate).toHaveBeenCalledOnce();
    const [persisted, options] = dbUpdate.mock.calls[0];
    expect(persisted).toEqual({
      id: 'file-1',
      notes: 'a note',
      systemPriority: undefined,
      updatedAt: expect.any(Date),
    });
    // A `$set` of undefined is dropped by Mongoose, so the clear has to travel as an explicit unset.
    expect(options).toEqual({ unset: ['fileUrl', 'fileUrlExpireAt'] });
  });

  it('strips fileUrl/fileUrlExpireAt on an edit for a blocked image', async () => {
    findUpdateAccessById.mockResolvedValue(baseFile({ moderationStatus: 'blocked' }));

    const result = await updateFabFile(
      mockUser,
      { id: 'file-1', fileName: 'renamed.png' },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockAdapters as any
    );

    expect(result.fileUrl).toBeUndefined();
    expect(result.fileUrlExpireAt).toBeUndefined();
    expect(result.fileName).toBe('renamed.png');
  });

  it('keeps fileUrl on an edit for a clean image (unaffected)', async () => {
    findUpdateAccessById.mockResolvedValue(baseFile({ moderationStatus: 'clean' }));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await updateFabFile(mockUser, { id: 'file-1', notes: 'ok' }, mockAdapters as any);

    expect(result.fileUrl).toBe('https://s3.example.com/stale-signed-url');
    expect(result.fileUrlExpireAt).toBeInstanceOf(Date);
    expect(dbUpdate.mock.calls[0][1]).toBeUndefined();
  });

  // isImageServeable now gates on moderationStatus alone (no mimeType special-case):
  // a non-image that hasn't cleared moderation is held identically to an image, since
  // the declared mimeType is client-controlled and only corrected by the async scan.
  it('strips fileUrl on an edit for a non-image file that has not cleared moderation (pending)', async () => {
    findUpdateAccessById.mockResolvedValue(
      baseFile({ mimeType: 'text/plain', fileName: 'notes.txt', moderationStatus: 'pending' })
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await updateFabFile(mockUser, { id: 'file-1', notes: 'ok' }, mockAdapters as any);

    expect(result.fileUrl).toBeUndefined();
    expect(result.fileUrlExpireAt).toBeUndefined();
  });

  it('keeps fileUrl on an edit for a non-image file once moderationStatus is clean', async () => {
    findUpdateAccessById.mockResolvedValue(
      baseFile({ mimeType: 'text/plain', fileName: 'notes.txt', moderationStatus: 'clean' })
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await updateFabFile(mockUser, { id: 'file-1', notes: 'ok' }, mockAdapters as any);

    expect(result.fileUrl).toBe('https://s3.example.com/stale-signed-url');
  });

  // A whole-array write cannot distinguish an intentional lake-leave from a stale client's copy,
  // so the meta-tag is force-carried back into the persisted (and returned) array rather than
  // clearing membership - the response IS the true persisted state, no separate re-read needed.
  it('preserves lake membership when the caller drops the meta-tag but keeps the folder tag', async () => {
    const inLake = baseFile({
      mimeType: 'text/plain',
      fileName: 'notes.txt',
      moderationStatus: 'clean',
      tags: [
        { name: 'datalake:qa-lake', strength: 1 },
        { name: 'qa:invoices', strength: 1 },
      ],
    } as Partial<IFabFileDocument>);
    findUpdateAccessById.mockResolvedValue(inLake);

    const lake = {
      id: 'lake1',
      datalakeTag: 'datalake:qa-lake',
      fileTagPrefix: 'qa:',
      createdByUserId: 'user-123',
      status: 'active',
    };

    const adapters = {
      db: withStorageOwnerFakes({
        fabFiles: {
          shareable: { findUpdateAccessById },
          update: dbUpdate,
          findById: vi.fn().mockResolvedValue(inLake),
          pullTagsByFabFileId: vi.fn().mockResolvedValue(1),
          computeDataLakeStats: vi.fn().mockResolvedValue({ fileCount: 0, totalSizeBytes: 0, totalChunkedChars: 0 }),
        },
        dataLakes: { findByDatalakeTag: vi.fn().mockResolvedValue(lake), setStats: vi.fn(), activateIfDraft: vi.fn() },
      }),
      storage: mockAdapters.storage,
    };

    // The caller drops the meta-tag but asks to keep the folder tag.
    const result = await updateFabFile(
      mockUser,
      { id: 'file-1', tags: [{ name: 'qa:invoices', strength: 1 }] },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      adapters as any
    );

    expect(adapters.db.fabFiles.pullTagsByFabFileId).not.toHaveBeenCalled();
    expect(adapters.db.dataLakes.setStats).not.toHaveBeenCalled();
    expect(result.tags).toEqual(
      expect.arrayContaining([
        { name: 'qa:invoices', strength: 1 },
        { name: 'datalake:qa-lake', strength: 1 },
      ])
    );
  });
});

// The lake-tag reconciliation itself (joins, leaves, casing, the fallback content-tag backfill)
// is `reconcileLakeTags`'s own contract and is tested exhaustively in reconcileLakeTags.test.ts.
// These pin only that updateFabFile WIRES it in correctly: skipped on an omitted `tags` field,
// triggered by an explicit `[]`, and its recommendation reaching the persisted document.
describe('updateFabFile (lake-tag reconciliation wiring)', () => {
  const mockUser = { id: 'user-123' } as IUserDocument;

  let findUpdateAccessById: Mock;
  let dbUpdate: Mock;
  let findByDatalakeTag: Mock;
  let mockAdapters: {
    db: {
      fabFiles: {
        shareable: { findUpdateAccessById: Mock };
        update: Mock;
        findById: Mock;
        pullTagsByFabFileId: Mock;
        computeDataLakeStats: Mock;
        setOwnerOrganizationIfUnchanged: Mock;
      };
      dataLakes: { findByDatalakeTag: Mock; findByDatalakeTags: Mock; find: Mock; setStats: Mock };
      users: { findById: Mock; incrementCurrentStorage: Mock };
      organizations: { findById: Mock; incrementCurrentStorage: Mock };
    };
    storage: { upload: Mock; generateSignedUrl: Mock };
  };

  const baseFile = (overrides: Partial<IFabFileDocument> = {}): IFabFileDocument =>
    ({
      id: 'file-1',
      userId: 'user-123',
      fileName: 'photo.png',
      mimeType: 'image/png',
      filePath: 'uploads/photo.png',
      fileSize: 1024,
      moderationStatus: 'clean',
      tags: [],
      users: [],
      groups: [],
      isGlobalRead: false,
      isGlobalWrite: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    }) as IFabFileDocument;

  beforeEach(() => {
    vi.clearAllMocks();
    findUpdateAccessById = vi.fn();
    dbUpdate = vi.fn().mockResolvedValue(undefined);
    findByDatalakeTag = vi.fn().mockResolvedValue(null);

    mockAdapters = {
      db: withStorageOwnerFakes({
        fabFiles: {
          shareable: { findUpdateAccessById },
          update: dbUpdate,
          findById: vi.fn().mockResolvedValue(null),
          pullTagsByFabFileId: vi.fn().mockResolvedValue(1),
          computeDataLakeStats: vi.fn().mockResolvedValue({ fileCount: 0, totalSizeBytes: 0, totalChunkedChars: 0 }),
        },
        dataLakes: {
          findByDatalakeTag,
          find: vi.fn().mockResolvedValue([]),
          setStats: vi.fn(),
          activateIfDraft: vi.fn(),
        },
      }),
      storage: {
        upload: vi.fn().mockResolvedValue(undefined),
        delete: vi.fn().mockResolvedValue(undefined),
        generateSignedUrl: vi.fn().mockResolvedValue('https://s3.example.com/new-signed-url'),
      },
    };
  });

  it('does not touch data lakes when tags is omitted (a rename)', async () => {
    findUpdateAccessById.mockResolvedValue(baseFile({ tags: [{ name: 'design', strength: 1 }] }));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await updateFabFile(mockUser, { id: 'file-1', fileName: 'renamed.png' }, mockAdapters as any);

    expect(findByDatalakeTag).not.toHaveBeenCalled();
    // Untouched tags array proves the rename never routed through the reconciler.
    expect(result.tags).toEqual([{ name: 'design', strength: 1 }]);
  });

  it('preserves membership when tags: [] is passed explicitly (a real replacement, not an omission)', async () => {
    const lake = {
      id: 'lake1',
      datalakeTag: 'datalake:acme',
      fileTagPrefix: 'acme:',
      createdByUserId: 'user-123',
      status: 'active',
    };
    findUpdateAccessById.mockResolvedValue(baseFile({ tags: [{ name: 'datalake:acme', strength: 1 }] }));
    findByDatalakeTag.mockResolvedValue(lake);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await updateFabFile(mockUser, { id: 'file-1', tags: [] }, mockAdapters as any);

    // An explicit [] still requires resolving the lake (to confirm membership stands), which an
    // omitted `tags` field never would - but a whole-array write can never leave a lake, so the
    // meta-tag is force-carried back and the fallback tagger backfills a folder stamp for it.
    expect(findByDatalakeTag).toHaveBeenCalledWith('datalake:acme');
    expect(mockAdapters.db.fabFiles.pullTagsByFabFileId).not.toHaveBeenCalled();
    expect(result.tags).toEqual(
      expect.arrayContaining([
        { name: 'datalake:acme', strength: 1 },
        { name: 'acme:uncategorized', strength: 1 },
      ])
    );
  });

  it('persists a backfilled content tag from a join, proving the fallback tagger is wired through', async () => {
    const lake = {
      id: 'lake1',
      datalakeTag: 'datalake:acme',
      fileTagPrefix: 'acme:',
      createdByUserId: 'user-123',
      status: 'active',
    };
    findUpdateAccessById.mockResolvedValue(baseFile({ tags: [] }));
    findByDatalakeTag.mockResolvedValue(lake);

    const result = await updateFabFile(
      mockUser,
      { id: 'file-1', tags: [{ name: 'datalake:acme', strength: 1 }] },
      mockAdapters as any
    );

    // The join stamps only the meta-tag; the file has no other tag under the lake's prefix, so
    // the fallback tagger backfills one into the array this door actually persists.
    expect(result.tags).toEqual(
      expect.arrayContaining([
        { name: 'datalake:acme', strength: 1 },
        { name: 'acme:uncategorized', strength: 1 },
      ])
    );
    const persisted = dbUpdate.mock.calls[0][0];
    expect(persisted.tags).toEqual(result.tags);
  });

  describe('storage owner', () => {
    const orgLake = {
      id: 'lake1',
      datalakeTag: 'datalake:acme',
      fileTagPrefix: 'acme:',
      createdByUserId: 'user-123',
      organizationId: 'org-acme',
      createdAt: new Date('2026-01-01'),
      status: 'active',
    };
    const charged = { storageChargedAt: new Date('2026-10-10'), status: 'complete' as const };

    // The persisted row the post-write owner transfer re-reads, already carrying the joined tag.
    const joinOrgLake = () => {
      findUpdateAccessById.mockResolvedValue(baseFile({ tags: [], ...charged }));
      findByDatalakeTag.mockResolvedValue(orgLake);
      mockAdapters.db.dataLakes.findByDatalakeTags.mockResolvedValue([orgLake]);
      mockAdapters.db.fabFiles.findById.mockResolvedValue(
        baseFile({ tags: [{ name: 'datalake:acme', strength: 1 }], ...charged })
      );
      mockAdapters.db.users.findById.mockResolvedValue({ id: 'user-123', currentStorageSize: 0 });
    };

    it("moves the file's charged bytes onto the org when a tag replacement joins an org lake", async () => {
      joinOrgLake();
      mockAdapters.db.organizations.findById.mockResolvedValue({ id: 'org-acme', currentStorageSize: 0 });

      const result = await updateFabFile(
        mockUser,
        { id: 'file-1', tags: [{ name: 'datalake:acme', strength: 1 }] },
        mockAdapters as any
      );

      expect(mockAdapters.db.fabFiles.setOwnerOrganizationIfUnchanged).toHaveBeenCalledWith(
        'file-1',
        expect.anything(),
        'org-acme'
      );
      expect(mockAdapters.db.users.incrementCurrentStorage).toHaveBeenCalledWith('user-123', -1024);
      expect(mockAdapters.db.organizations.incrementCurrentStorage).toHaveBeenCalledWith('org-acme', 1024);
      expect(result.organizationId).toBe('org-acme');
    });

    it("refuses the join before writing when the org's pool has no room", async () => {
      joinOrgLake();
      // storageLimit is in MB: a full 1 MB pool.
      mockAdapters.db.organizations.findById.mockResolvedValue({
        id: 'org-acme',
        currentStorageSize: 1024 * 1024,
        storageLimit: 1,
      });

      await expect(
        updateFabFile(mockUser, { id: 'file-1', tags: [{ name: 'datalake:acme', strength: 1 }] }, mockAdapters as any)
      ).rejects.toBeInstanceOf(StorageLimitError);
      expect(dbUpdate).not.toHaveBeenCalled();
      expect(mockAdapters.db.organizations.incrementCurrentStorage).not.toHaveBeenCalled();
    });

    it("does not grade a rewrite's growth against the old owner when the edit moves the file to an org", async () => {
      const textRow = baseFile({ mimeType: 'text/plain', fileSize: 10, tags: [], ...charged });
      findUpdateAccessById.mockResolvedValue(textRow);
      findByDatalakeTag.mockResolvedValue(orgLake);
      mockAdapters.db.dataLakes.findByDatalakeTags.mockResolvedValue([orgLake]);
      // The uploader's personal pool is full; the destination org has room.
      mockAdapters.db.users.findById.mockResolvedValue({
        id: 'user-123',
        currentStorageSize: 1024 * 1024,
        storageLimit: 1,
      });
      mockAdapters.db.organizations.findById.mockResolvedValue({
        id: 'org-acme',
        currentStorageSize: 0,
        storageLimit: 1,
      });
      const fabFiles = mockAdapters.db.fabFiles as typeof mockAdapters.db.fabFiles & Record<string, Mock>;
      fabFiles.findChargeState = vi.fn().mockResolvedValue(textRow);
      fabFiles.commitContentRewrite = vi.fn().mockResolvedValue(textRow);

      await updateFabFile(
        mockUser,
        { id: 'file-1', fileContent: 'x'.repeat(100), tags: [{ name: 'datalake:acme', strength: 1 }] },
        mockAdapters as any
      );

      expect(mockAdapters.storage.upload).toHaveBeenCalled();
      expect(fabFiles.findChargeState).not.toHaveBeenCalled();
    });

    it("charges a pending file's rewrite to the uploader, then moves the full new size onto the org", async () => {
      const pendingRow = baseFile({
        mimeType: 'text/plain',
        fileSize: 10,
        tags: [],
        status: 'pending',
        createdAt: new Date('2026-10-10'),
      });
      findUpdateAccessById.mockResolvedValue(pendingRow);
      findByDatalakeTag.mockResolvedValue(orgLake);
      mockAdapters.db.dataLakes.findByDatalakeTags.mockResolvedValue([orgLake]);
      mockAdapters.db.users.findById.mockResolvedValue({ id: 'user-123', currentStorageSize: 0 });
      // The gate grades the rewrite's 100 bytes as if already charged; this 1 MB pool has room for them.
      mockAdapters.db.organizations.findById.mockResolvedValue({
        id: 'org-acme',
        currentStorageSize: 999_800,
        storageLimit: 1,
      });
      const fabFiles = mockAdapters.db.fabFiles as typeof mockAdapters.db.fabFiles & Record<string, Mock>;
      // The rewrite returns the uncharged pre-image and stamps the row; the reassign then re-reads it.
      fabFiles.commitContentRewrite = vi.fn().mockResolvedValue(pendingRow);
      mockAdapters.db.fabFiles.findById.mockResolvedValue({
        ...pendingRow,
        fileSize: 100,
        storageChargedAt: new Date(),
        tags: [{ name: 'datalake:acme', strength: 1 }],
      });

      await updateFabFile(
        mockUser,
        { id: 'file-1', fileContent: 'x'.repeat(100), tags: [{ name: 'datalake:acme', strength: 1 }] },
        mockAdapters as any
      );

      const net = (mock: Mock, id: string) =>
        mock.mock.calls.filter(([owner]) => owner === id).reduce((sum, [, bytes]) => sum + (bytes as number), 0);
      expect(mockAdapters.db.users.incrementCurrentStorage.mock.calls).toEqual([
        ['user-123', 100],
        ['user-123', -100],
      ]);
      expect(net(mockAdapters.db.users.incrementCurrentStorage, 'user-123')).toBe(0);
      expect(net(mockAdapters.db.organizations.incrementCurrentStorage, 'org-acme')).toBe(100);
      expect(mockAdapters.db.organizations.findById).toHaveBeenCalledWith('org-acme');
    });

    it('grades a join against the rewritten size before the upload commits', async () => {
      // A text file, so the content block runs; unstamped, so its current charged bytes are 0.
      findUpdateAccessById.mockResolvedValue(
        baseFile({ mimeType: 'text/plain', fileSize: 10, tags: [], createdAt: new Date('2026-10-10') })
      );
      findByDatalakeTag.mockResolvedValue(orgLake);
      mockAdapters.db.dataLakes.findByDatalakeTags.mockResolvedValue([orgLake]);
      // 1 MB pool with 12 bytes of headroom: the stored size fits, the rewritten body does not.
      mockAdapters.db.organizations.findById.mockResolvedValue({
        id: 'org-acme',
        currentStorageSize: 999_988,
        storageLimit: 1,
      });
      mockAdapters.db.users.findById.mockResolvedValue({ id: 'user-123', currentStorageSize: 0 });

      await expect(
        updateFabFile(
          mockUser,
          { id: 'file-1', fileContent: 'x'.repeat(100), tags: [{ name: 'datalake:acme', strength: 1 }] },
          mockAdapters as any
        )
      ).rejects.toBeInstanceOf(StorageLimitError);

      expect(mockAdapters.storage.upload).not.toHaveBeenCalled();
      expect(dbUpdate).not.toHaveBeenCalled();
    });
  });
});

describe('updateFabFile (narrowed write pins)', () => {
  const NOW = new Date('2026-01-01T00:00:00Z');
  const NEW_KEY = /^files\/user-123\/file-1\/v1_.+_notes\.txt$/;
  const mockUser = { id: 'user-123' } as IUserDocument;

  let findUpdateAccessById: Mock;
  let dbUpdate: Mock;
  let mockAdapters: {
    db: {
      fabFiles: {
        shareable: { findUpdateAccessById: Mock };
        update: Mock;
        findById: Mock;
        pullTagsByFabFileId: Mock;
        computeDataLakeStats: Mock;
        commitContentRewrite: Mock;
        findChargeState: Mock;
      };
      users: { findById: Mock; incrementCurrentStorage: Mock };
      dataLakes: { findByDatalakeTag: Mock; find: Mock; setStats: Mock; activateIfDraft: Mock };
    };
    storage: { upload: Mock; delete: Mock; generateSignedUrl: Mock; getMetadata?: Mock };
  };

  const textFile = (overrides: Partial<IFabFileDocument> = {}): IFabFileDocument =>
    ({
      id: 'file-1',
      userId: 'user-123',
      fileName: 'notes.txt',
      mimeType: 'text/plain',
      filePath: 'uploads/notes.txt',
      moderationStatus: 'clean',
      tags: [],
      fileUrl: 'https://s3.example.com/stale-signed-url',
      users: [],
      groups: [],
      ...overrides,
    }) as IFabFileDocument;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    findUpdateAccessById = vi.fn();
    dbUpdate = vi.fn().mockResolvedValue(undefined);
    mockAdapters = {
      db: withStorageOwnerFakes({
        fabFiles: {
          shareable: { findUpdateAccessById },
          update: dbUpdate,
          findById: vi.fn().mockResolvedValue(null),
          pullTagsByFabFileId: vi.fn().mockResolvedValue(1),
          computeDataLakeStats: vi.fn().mockResolvedValue({ fileCount: 0, totalSizeBytes: 0, totalChunkedChars: 0 }),
          commitContentRewrite: vi
            .fn()
            .mockResolvedValue({ userId: 'user-123', fileSize: 3, storageChargedAt: new Date('2025-12-01T00:00:00Z') }),
          findChargeState: vi.fn(() => findUpdateAccessById()),
        },
        users: { findById: vi.fn(), incrementCurrentStorage: vi.fn() },
        dataLakes: {
          findByDatalakeTag: vi.fn().mockResolvedValue(null),
          find: vi.fn().mockResolvedValue([]),
          setStats: vi.fn(),
          activateIfDraft: vi.fn(),
        },
      }),
      storage: {
        upload: vi.fn().mockResolvedValue(undefined),
        delete: vi.fn().mockResolvedValue(undefined),
        generateSignedUrl: vi.fn().mockResolvedValue('https://s3.example.com/new-signed-url'),
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes only the changed fields and no unset option for a serveable file (notes)', async () => {
    findUpdateAccessById.mockResolvedValue(textFile());

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await updateFabFile(mockUser, { id: 'file-1', notes: 'a note' }, mockAdapters as any);

    expect(dbUpdate).toHaveBeenCalledTimes(1);
    expect(dbUpdate.mock.calls[0]).toStrictEqual([
      { id: 'file-1', notes: 'a note', systemPriority: undefined, updatedAt: NOW },
      undefined,
    ]);
  });

  it('writes the reconciled tags array and no other file fields when tags change', async () => {
    findUpdateAccessById.mockResolvedValue(textFile());

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await updateFabFile(mockUser, { id: 'file-1', tags: [{ name: 'design', strength: 1 }] }, mockAdapters as any);

    expect(dbUpdate).toHaveBeenCalledTimes(1);
    expect(dbUpdate.mock.calls[0]).toStrictEqual([
      {
        id: 'file-1',
        tags: [{ name: 'design', strength: 1 }],
        systemPriority: undefined,
        updatedAt: NOW,
      },
      undefined,
    ]);
  });

  it('writes the lake meta-tag and backfilled folder tag in the persisted array on a join', async () => {
    mockAdapters.db.dataLakes.findByDatalakeTag.mockResolvedValue({
      id: 'lake1',
      datalakeTag: 'datalake:acme',
      fileTagPrefix: 'acme:',
      createdByUserId: 'user-123',
      status: 'active',
    });
    findUpdateAccessById.mockResolvedValue(textFile());

    await updateFabFile(
      mockUser,
      { id: 'file-1', tags: [{ name: 'datalake:acme', strength: 1 }] },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockAdapters as any
    );

    expect(dbUpdate).toHaveBeenCalledTimes(1);
    expect(dbUpdate.mock.calls[0]).toStrictEqual([
      {
        id: 'file-1',
        tags: [
          { name: 'datalake:acme', strength: 1 },
          { name: 'acme:uncategorized', strength: 1 },
        ],
        systemPriority: undefined,
        updatedAt: NOW,
      },
      undefined,
    ]);
  });

  it('defaults systemPriority to 999 when system is set without one', async () => {
    findUpdateAccessById.mockResolvedValue(textFile());

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await updateFabFile(mockUser, { id: 'file-1', system: true }, mockAdapters as any);

    expect(dbUpdate.mock.calls[0]).toStrictEqual([
      { id: 'file-1', system: true, systemPriority: 999, updatedAt: NOW },
      undefined,
    ]);
  });

  it('writes the content-rewrite patch, with the new url on the response only, when fileContent changes', async () => {
    findUpdateAccessById.mockResolvedValue(textFile());

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await updateFabFile(mockUser, { id: 'file-1', fileContent: 'new body' }, mockAdapters as any);

    // The size is persisted only by commitContentRewrite, so the trailing write cannot clobber it.
    expect(result.fileSize).toBe(8);
    expect(result.fileUrl).toBe('https://s3.example.com/new-signed-url');
    expect(result.fileUrlExpireAt).toBeInstanceOf(Date);
    expect(mockAdapters.db.fabFiles.commitContentRewrite).toHaveBeenCalledWith(
      'file-1',
      { filePath: expect.stringMatching(NEW_KEY), fileSize: 8 },
      undefined
    );
    expect(dbUpdate).toHaveBeenCalledTimes(1);
    expect(dbUpdate.mock.calls[0]).toStrictEqual([
      {
        id: 'file-1',
        ...FAB_FILE_CONTENT_REWRITE_PATCH,
        systemPriority: undefined,
        updatedAt: NOW,
      },
      undefined,
    ]);
  });

  it('keeps fileSize out of the trailing write when storage reports metadata', async () => {
    mockAdapters.storage.getMetadata = vi.fn().mockResolvedValue({ size: 8 });
    findUpdateAccessById.mockResolvedValue(textFile());

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await updateFabFile(mockUser, { id: 'file-1', fileContent: 'new body' }, mockAdapters as any);

    // The size is persisted only by commitContentRewrite, so the trailing write cannot clobber it.
    expect(result.fileSize).toBe(8);
    expect(mockAdapters.db.fabFiles.commitContentRewrite).toHaveBeenCalledWith(
      'file-1',
      { filePath: expect.stringMatching(NEW_KEY), fileSize: 8 },
      undefined
    );
    expect(dbUpdate).toHaveBeenCalledTimes(1);
    expect(dbUpdate.mock.calls[0]).toStrictEqual([
      {
        id: 'file-1',
        ...FAB_FILE_CONTENT_REWRITE_PATCH,
        systemPriority: undefined,
        updatedAt: NOW,
      },
      undefined,
    ]);
  });

  it('sends the unset option, and no url fields in the partial, for a file held by moderation', async () => {
    findUpdateAccessById.mockResolvedValue(textFile({ moderationStatus: 'pending' }));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await updateFabFile(mockUser, { id: 'file-1', fileName: 'renamed.txt' }, mockAdapters as any);

    expect(dbUpdate).toHaveBeenCalledTimes(1);
    expect(dbUpdate.mock.calls[0]).toStrictEqual([
      { id: 'file-1', fileName: 'renamed.txt', systemPriority: undefined, updatedAt: NOW },
      { unset: ['fileUrl', 'fileUrlExpireAt'] },
    ]);
  });

  describe('replaced storage object', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = () => updateFabFile(mockUser, { id: 'file-1', fileContent: 'new body' }, mockAdapters as any);

    beforeEach(() => {
      findUpdateAccessById.mockResolvedValue(textFile());
    });

    it('writes the new bytes under the owner at a new key, then deletes the old object', async () => {
      const result = await run();

      expect(result.filePath).toMatch(NEW_KEY);
      expect(mockAdapters.storage.upload).toHaveBeenCalledExactlyOnceWith(
        result.filePath,
        'new body',
        expect.anything()
      );
      expect(mockAdapters.storage.generateSignedUrl).toHaveBeenCalledWith(result.filePath, expect.any(Number));
      expect(mockAdapters.storage.delete).toHaveBeenCalledExactlyOnceWith('uploads/notes.txt');
    });

    it('never touches the live object when the commit fails after the upload', async () => {
      mockAdapters.db.fabFiles.commitContentRewrite.mockRejectedValue(new Error('db down'));

      await expect(run()).rejects.toThrow('db down');

      expect(mockAdapters.storage.upload).toHaveBeenCalledOnce();
      expect(mockAdapters.storage.upload.mock.calls[0][0]).not.toBe('uploads/notes.txt');
      expect(mockAdapters.storage.delete).not.toHaveBeenCalled();
    });

    it('waits for the commit of the transaction it runs in before deleting', async () => {
      afterCommit.length = 0;
      Object.assign(mockAdapters, { session: {} });

      await run();

      expect(mockAdapters.storage.delete).not.toHaveBeenCalled();
      expect(afterCommit).toHaveLength(1);
      await afterCommit[0]();
      expect(mockAdapters.storage.delete).toHaveBeenCalledExactlyOnceWith('uploads/notes.txt');
    });

    it('still saves when the old object cannot be deleted', async () => {
      const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
      mockAdapters.storage.delete.mockRejectedValue(new Error('S3 down'));

      expect((await run()).filePath).toMatch(NEW_KEY);
      expect(mockAdapters.storage.delete).toHaveBeenCalledOnce();
      warn.mockRestore();
    });

    it('keeps an object the version history still lists', async () => {
      findUpdateAccessById.mockResolvedValue(
        textFile({
          versions: [
            { version: 1, filePath: 'uploads/notes.txt', fileSize: 3, mimeType: 'text/plain', createdAt: NOW },
          ],
        })
      );

      await run();

      expect(mockAdapters.storage.delete).not.toHaveBeenCalled();
    });

    it.each([
      ['explicit', false],
      ['unsupported_format', true],
    ])('applies the storage keep rule to a file blocked for %s', async (blockReason, deletesOldObject) => {
      findUpdateAccessById.mockResolvedValue(textFile({ moderationStatus: 'blocked', blockReason }));
      afterCommit.length = 0;
      Object.assign(mockAdapters, { session: {} });

      await run();

      expect(afterCommit).toHaveLength(1);
      await afterCommit[0]();
      expect(mockAdapters.storage.delete).toHaveBeenCalledTimes(deletesOldObject ? 1 : 0);
    });

    it('refuses the save and deletes nothing when the row is gone', async () => {
      mockAdapters.db.fabFiles.commitContentRewrite.mockResolvedValue(null);

      await expect(run()).rejects.toThrow('Invalid ID');

      expect(mockAdapters.storage.generateSignedUrl).not.toHaveBeenCalled();
      expect(mockAdapters.storage.delete).not.toHaveBeenCalled();
    });
  });

  describe('storage accounting', () => {
    const run = (user: IUserDocument = mockUser) =>
      updateFabFile(user, { id: 'file-1', fileContent: 'new body' }, mockAdapters as any);

    it('stamps the rewrite and charges the owner only the growth', async () => {
      findUpdateAccessById.mockResolvedValue(textFile({ fileSize: 3, storageChargedAt: NOW }));

      await run();

      expect(mockAdapters.db.fabFiles.commitContentRewrite).toHaveBeenCalledWith(
        'file-1',
        { filePath: expect.stringMatching(NEW_KEY), fileSize: 8 },
        undefined
      );
      expect(mockAdapters.db.users.incrementCurrentStorage).toHaveBeenCalledWith('user-123', 5);
    });

    it('falls back to the content length when the stored size cannot be read', async () => {
      mockAdapters.storage.getMetadata = vi.fn().mockRejectedValue(new Error('head failed'));
      findUpdateAccessById.mockResolvedValue(textFile({ fileSize: 3, storageChargedAt: NOW }));

      await run();

      expect(dbUpdate.mock.calls[0][0]).not.toHaveProperty('fileSize');
      expect(mockAdapters.db.fabFiles.commitContentRewrite).toHaveBeenCalledWith(
        'file-1',
        { filePath: expect.stringMatching(NEW_KEY), fileSize: 8 },
        undefined
      );
    });

    it('charges nothing when the row is gone by the time the rewrite commits', async () => {
      mockAdapters.db.fabFiles.commitContentRewrite.mockResolvedValue(null);
      findUpdateAccessById.mockResolvedValue(textFile({ fileSize: 3, storageChargedAt: NOW }));

      await expect(run()).rejects.toThrow('Invalid ID');

      expect(mockAdapters.db.users.incrementCurrentStorage).not.toHaveBeenCalled();
    });

    it('mints a filePath, with nothing to delete, on the first content write', async () => {
      findUpdateAccessById.mockResolvedValue(textFile({ filePath: undefined }));

      const result = await run();

      expect(result.filePath).toMatch(NEW_KEY);
      expect(mockAdapters.storage.upload).toHaveBeenCalledWith(result.filePath, 'new body', expect.anything());
      expect(mockAdapters.storage.delete).not.toHaveBeenCalled();
    });

    it('charges the owner, not an update-share editor, and refuses growth past the owner quota', async () => {
      findUpdateAccessById.mockResolvedValue(textFile({ fileSize: 3, storageChargedAt: NOW }));
      mockAdapters.db.users.findById.mockResolvedValue({ id: 'user-123', storageLimit: 0, currentStorageSize: 0 });
      const editor = { id: 'editor', storageLimit: 1000, currentStorageSize: 0 } as unknown as IUserDocument;

      await expect(run(editor)).rejects.toMatchObject({ info: { errorCode: 'storage_limit_exceeded' } });

      expect(mockAdapters.db.users.findById).toHaveBeenCalledWith('user-123');
      expect(mockAdapters.storage.upload).not.toHaveBeenCalled();
      expect(mockAdapters.db.fabFiles.commitContentRewrite).not.toHaveBeenCalled();
      expect(dbUpdate).not.toHaveBeenCalled();
    });

    it('refuses an update-share editor with the storage code but none of the owner usage numbers', async () => {
      findUpdateAccessById.mockResolvedValue(textFile({ fileSize: 3, storageChargedAt: NOW }));
      mockAdapters.db.users.findById.mockResolvedValue({ id: 'user-123', storageLimit: 0, currentStorageSize: 4321 });
      const editor = { id: 'editor', storageLimit: 1000, currentStorageSize: 0 } as unknown as IUserDocument;

      const error = await run(editor).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestError);
      expect(isStorageLimitError(error)).toBe(true);
      expect((error as BadRequestError).additionalInfo).toStrictEqual({
        errorCode: 'storage_limit_exceeded',
        owner: 'user',
      });
      expect(mockAdapters.storage.upload).not.toHaveBeenCalled();
    });

    it('still gives the owner their own usage numbers on a refusal', async () => {
      const owner = { id: 'user-123', storageLimit: 0, currentStorageSize: 4321 } as unknown as IUserDocument;
      findUpdateAccessById.mockResolvedValue(textFile({ fileSize: 3, storageChargedAt: NOW }));

      const error = await run(owner).catch((e: unknown) => e);

      expect(isStorageLimitError(error) && error.info).toMatchObject({ owner: 'user', used_bytes: 4321 });
    });
  });
});
