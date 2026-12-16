import { describe, it, expect, vi } from 'vitest';
import { BadRequestError } from '@bike4mind/utils';
import { PLATFORM_LAKES_SYSTEM_USER_ID, type IFabFileRepository } from '@bike4mind/common';
import { cleanupDeletedDataLake } from './cleanupDeletedDataLake';
import { withStorageOwnerFakes } from '../__tests__/utils/storageOwnerTransferFakes';

const LAKE = {
  id: 'lake-1',
  datalakeTag: 'datalake:sales',
  fileTagPrefix: 'sales',
  createdByUserId: 'owner-1',
  organizationId: undefined,
  status: 'purging' as const,
};

// isAdmin:true short-circuits canManageLake, so the grant lookup below only needs to resolve, not
// to carry a real grant.
const ADMIN = { userId: 'admin-1', isAdmin: true };

const makeDb = (fileIds: string[] = ['f1', 'f2']) => {
  const db = withStorageOwnerFakes({
    dataLakes: {
      findById: vi.fn(async () => ({ ...LAKE })),
      delete: vi.fn(async () => {}),
      find: vi.fn(async () => [] as never),
    },
    dataLakeAccessGrants: {
      listByLake: vi.fn(async () => [] as never),
      removeAllForLake: vi.fn(async () => {}),
    },
    dataLakeFindings: {
      deleteForLake: vi.fn(async () => 0),
      deleteForPurgedDocuments: vi.fn(async () => 0),
    },
    dataLakeCorpusActions: {
      deleteForLake: vi.fn(async () => 0),
    },
    lakeSkippedFiles: {
      deleteForLake: vi.fn(async () => 0),
    },
    lakeConfigSnapshots: {
      deleteForLake: vi.fn(async () => 0),
    },
    lakeConfigUndoClaims: {
      deleteForLake: vi.fn(async () => 0),
    },
    lakeDigestSubscriptions: {
      deleteAllForLake: vi.fn(async () => 0),
    },
    batches: {
      find: vi.fn(async () => [] as never),
      delete: vi.fn(async () => {}),
    },
    fabFiles: {
      findTeardownIdsByDataLakeTag: vi.fn(async () => fileIds),
      // The survivor re-check (step 2b). A real DB finds nothing left once the ids above are
      // hard-deleted.
      findIdsByDataLakeTag: vi.fn(async () => [] as string[]),
      hardDeleteOneById: vi.fn(async () => true),
      findById: vi.fn(async () => undefined as never),
      findAllByIds: vi.fn<IFabFileRepository['findAllByIds']>(),
      pullTagsByFabFileId: vi.fn(async () => {}),
      findStorageKeysByIds: vi.fn(async () => [] as never),
    },
    fabFileChunks: {
      deleteManyByFabFileId: vi.fn(async () => {}),
      clearRetrievalIndexConfirmedByFabFileIds: vi.fn(async () => {}),
    },
  });
  db.fabFiles.findAllByIds.mockImplementation(async ids => {
    const readFile: IFabFileRepository['findById'] = db.fabFiles.findById;
    const files = await Promise.all(ids.map(id => readFile(id)));
    return files.filter((file): file is NonNullable<typeof file> => file != null);
  });
  return db;
};

/** Records every row/chunk delete as `<kind>:<id>` so both ORDER and PAIRING are assertable. */
const traceDeletes = (db: ReturnType<typeof makeDb>) => {
  const order: string[] = [];
  db.fabFiles.hardDeleteOneById = vi.fn(async (id: string) => {
    order.push(`row:${id}`);
    return true;
  });
  db.fabFileChunks.deleteManyByFabFileId = vi.fn(async (id: string) => {
    order.push(`chunks:${id}`);
  });
  return order;
};

describe('cleanupDeletedDataLake', () => {
  it("shreds a platform lake's memory under the platform principal, not its creator", async () => {
    const db = makeDb([]);
    db.dataLakes.findById = vi.fn(async () => ({ ...LAKE, ownerKind: 'platform' })) as never;
    const shredMemory = vi.fn(async () => {});

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, shredMemory });

    expect(shredMemory).toHaveBeenCalledWith({
      datalakeTag: LAKE.datalakeTag,
      ownerUserId: PLATFORM_LAKES_SYSTEM_USER_ID,
    });
  });

  it("shreds a person-owned lake's memory under its creator", async () => {
    const db = makeDb([]);
    const shredMemory = vi.fn(async () => {});

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, shredMemory });

    expect(shredMemory).toHaveBeenCalledWith({ datalakeTag: LAKE.datalakeTag, ownerUserId: 'owner-1' });
  });

  it("hard-deletes each file's row immediately before its own chunks, so an interruption orphans chunks rather than stranding a row (#2583)", async () => {
    const db = makeDb();
    const order = traceDeletes(db);

    // chunkSize:1 makes the fan-out strictly sequential. At the default size `inChunks` runs the
    // slice under Promise.all, so the two files' awaits interleave and the recorded order stops
    // distinguishing pairing from a bulk-then-bulk sweep - which is the exact thing under test.
    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, chunkSize: 1 });

    // Row-before-its-chunks (#2583): a crash between the two must strand only orphaned chunks -
    // unreachable without their file - never a row reporting a stale vectorizedChunkCount over
    // chunks that no longer exist.
    //
    // Interleaved, NOT ['row:f1','row:f2','chunks:f1','chunks:f2']: the pairing is the retry
    // contract, not a style choice. `fileIds` is derived from the rows, so a bulk row delete
    // followed by a separate chunk fan-out leaves a DLQ replay re-resolving an EMPTY id list and
    // skipping the chunk sweep for the whole lake. Flattening this back would restore that.
    expect(order).toEqual(['row:f1', 'chunks:f1', 'row:f2', 'chunks:f2']);
  });

  it('leaves the ids it has not reached still resolvable when a chunk delete is interrupted, so a DLQ retry resumes (#2583)', async () => {
    const db = makeDb();
    const order = traceDeletes(db);
    db.fabFileChunks.deleteManyByFabFileId = vi.fn(async (id: string) => {
      order.push(`chunks:${id}`);
      if (id === 'f1') throw new Error('simulated crash');
    });

    await expect(cleanupDeletedDataLake(ADMIN, 'lake-1', { db, chunkSize: 1 })).rejects.toThrow('simulated crash');

    // f1's row committed before its chunk delete threw, so f1 leaks orphaned chunks - the harmless
    // direction. f2 was never touched at all: its row survives, so the replay's
    // `findTeardownIdsByDataLakeTag` still names it and the sweep resumes there rather than no-opping.
    expect(order).toEqual(['row:f1', 'chunks:f1']);
    expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalledWith('f2');
  });

  it('destroys only the effective owner files no other lake holds, resolved under the owner grant', async () => {
    const db = makeDb(['owned']);
    db.dataLakeAccessGrants.listByLake = vi.fn(async () => [
      { principalType: 'user', principalId: 'new-owner', role: 'owner' },
    ]) as never;

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.fabFiles.findTeardownIdsByDataLakeTag).toHaveBeenCalledWith(
      expect.objectContaining({ datalakeTag: LAKE.datalakeTag }),
      expect.objectContaining({ ownerUserIds: ['new-owner'] })
    );
    expect(db.fabFiles.hardDeleteOneById.mock.calls.map(([id]) => id)).toEqual(['owned']);
  });

  it("keeps a file another of the owner's lakes holds through its prefix arm", async () => {
    const db = makeDb(['owned']);
    db.dataLakes.find = vi.fn(async () => [
      { ...LAKE },
      { ...LAKE, id: 'lake-2', datalakeTag: 'datalake:beta', fileTagPrefix: 'beta:' },
    ]) as never;

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    const teardown = db.fabFiles.findTeardownIdsByDataLakeTag.mock.calls[0][1];
    expect(teardown.otherLakes).toContainEqual({
      kind: 'owned',
      datalakeTag: 'datalake:beta',
      fileTagPrefix: 'beta:',
      creatorUserId: 'owner-1',
    });
    expect(teardown.otherLakes.map((l: { datalakeTag: string }) => l.datalakeTag)).not.toContain(LAKE.datalakeTag);
  });

  it("lets another user's member leave the lake instead of destroying it", async () => {
    const db = makeDb(['owned']);
    db.fabFiles.findIdsByDataLakeTag = vi.fn(async () => ['curator-upload']);
    db.fabFiles.findById = vi.fn(async () => ({
      id: 'curator-upload',
      userId: 'curator-1',
      tags: [{ name: LAKE.datalakeTag, strength: 1 }],
    })) as never;

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalledWith('curator-upload');
    expect(db.fabFileChunks.deleteManyByFabFileId).not.toHaveBeenCalledWith('curator-upload');
    expect(db.fabFiles.pullTagsByFabFileId).toHaveBeenCalledWith('curator-upload', [LAKE.datalakeTag]);
  });

  it('sends a spared survivor back to its uploader once it is stripped of the last org lake it was in', async () => {
    const db = makeDb([]);
    db.dataLakes.findById = vi.fn(async () => ({ ...LAKE, organizationId: 'org-sales' }));
    db.fabFiles.findIdsByDataLakeTag = vi.fn(async () => ['s1']);
    const survivor = {
      id: 's1',
      userId: 'u1',
      organizationId: 'org-sales',
      fileSize: 500,
      storageChargedAt: new Date('2026-10-10'),
      status: 'complete',
      createdAt: new Date('2026-10-09'),
    };
    db.fabFiles.findById = vi
      .fn()
      .mockResolvedValueOnce({
        ...survivor,
        tags: [
          { name: 'datalake:sales', strength: 1 },
          { name: 'datalake:mine', strength: 1 },
        ],
      })
      .mockResolvedValue({ ...survivor, tags: [{ name: 'datalake:mine', strength: 1 }] });
    db.fabFiles.pullTagsByFabFileId = vi.fn(async () => 1 as never);
    db.dataLakes.findByDatalakeTags.mockResolvedValue([{ id: 'lake-mine', datalakeTag: 'datalake:mine' }]);

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.fabFiles.setOwnerOrganizationIfUnchanged).toHaveBeenCalledWith('s1', expect.anything(), undefined);
    expect(db.organizations.incrementCurrentStorage).toHaveBeenCalledWith('org-sales', -500);
    expect(db.users.incrementCurrentStorage).toHaveBeenCalledWith('u1', 500);
  });

  it('recomputes the owner even when stripping the lake signals changes nothing', async () => {
    const db = makeDb([]);
    db.dataLakes.findById = vi.fn(async () => ({ ...LAKE, organizationId: 'org-sales' }));
    db.fabFiles.findIdsByDataLakeTag = vi.fn(async () => ['s1']);
    const survivor = {
      id: 's1',
      userId: 'u1',
      organizationId: 'org-sales',
      fileSize: 500,
      storageChargedAt: new Date('2026-10-10'),
      status: 'complete',
      createdAt: new Date('2026-10-09'),
    };
    db.fabFiles.findById = vi
      .fn()
      .mockResolvedValueOnce({
        ...survivor,
        tags: [
          { name: 'datalake:sales', strength: 1 },
          { name: 'datalake:mine', strength: 1 },
        ],
      })
      // The pull matched nothing: a concurrent removal cleared the tags between the survivor
      // listing and this write. The owner still has to be recomputed from the tags the row
      // carries now.
      .mockResolvedValue({ ...survivor, tags: [{ name: 'datalake:mine', strength: 1 }] });
    db.fabFiles.pullTagsByFabFileId = vi.fn(async () => 0 as never);
    db.dataLakes.findByDatalakeTags.mockResolvedValue([{ id: 'lake-mine', datalakeTag: 'datalake:mine' }]);

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.fabFiles.setOwnerOrganizationIfUnchanged).toHaveBeenCalledWith('s1', expect.anything(), undefined);
    expect(db.organizations.incrementCurrentStorage).toHaveBeenCalledWith('org-sales', -500);
    expect(db.users.incrementCurrentStorage).toHaveBeenCalledWith('u1', 500);
  });

  it('restamps a survivor before its pull, so a throw after the pull does not strand the old owner', async () => {
    const db = makeDb([]);
    const purgingLake = { ...LAKE, organizationId: 'org-sales' };
    db.dataLakes.findById = vi.fn(async () => purgingLake);
    db.fabFiles.findIdsByDataLakeTag = vi.fn(async () => ['s1']);
    const survivor = {
      id: 's1',
      userId: 'u1',
      organizationId: 'org-sales',
      fileSize: 500,
      storageChargedAt: new Date('2026-10-10'),
      status: 'complete',
      createdAt: new Date('2026-10-09'),
      tags: [
        { name: 'datalake:sales', strength: 1 },
        { name: 'datalake:mine', strength: 1 },
      ],
    };
    db.fabFiles.findById = vi
      .fn()
      .mockResolvedValueOnce({ ...survivor })
      .mockResolvedValueOnce({ ...survivor })
      .mockRejectedValue(new Error('simulated crash after the pull'));
    db.fabFiles.pullTagsByFabFileId = vi.fn(async () => 1 as never);
    // The purging lake still resolves by tag, as it does until its record is deleted.
    db.dataLakes.findByDatalakeTags.mockResolvedValue([
      { ...purgingLake, createdAt: new Date('2026-01-01') },
      { id: 'lake-mine', datalakeTag: 'datalake:mine', status: 'active' },
    ]);

    await expect(cleanupDeletedDataLake(ADMIN, 'lake-1', { db })).rejects.toThrow('simulated crash after the pull');

    expect(db.fabFiles.setOwnerOrganizationIfUnchanged).toHaveBeenCalledWith('s1', expect.anything(), undefined);
    expect(db.fabFiles.setOwnerOrganizationIfUnchanged.mock.invocationCallOrder[0]).toBeLessThan(
      db.fabFiles.pullTagsByFabFileId.mock.invocationCallOrder[0]
    );
    expect(db.organizations.incrementCurrentStorage).toHaveBeenCalledWith('org-sales', -500);
    expect(db.users.incrementCurrentStorage).toHaveBeenCalledWith('u1', 500);
  });

  it('is a no-op when the lake is already gone', async () => {
    const db = makeDb();
    db.dataLakes.findById = vi.fn(async () => undefined as never);

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalled();
  });

  it('clears the stale residency confirm for every swept file BEFORE the strict index removal, so a sweep aborted between the removal and the chunk hard-delete does not leave a stranded confirm', async () => {
    const order: string[] = [];
    const db = makeDb(['f1', 'f2']);
    db.fabFileChunks.clearRetrievalIndexConfirmedByFabFileIds = vi.fn(async () => {
      order.push('clear');
    });
    const removeForDataLake = vi.fn(async () => {
      order.push('index');
    });

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, retrievalIndex: { removeForDataLake } });

    expect(order).toEqual(['clear', 'index']);
    expect(db.fabFileChunks.clearRetrievalIndexConfirmedByFabFileIds).toHaveBeenCalledWith(['f1', 'f2']);
  });

  it('aborts the sweep with zero progress when the residency-confirm clear fails, rather than over-claiming', async () => {
    const db = makeDb();
    db.fabFileChunks.clearRetrievalIndexConfirmedByFabFileIds = vi.fn(async () => {
      throw new Error('mongo down');
    });
    const removeForDataLake = vi.fn(async () => {});

    await expect(
      cleanupDeletedDataLake(ADMIN, 'lake-1', { db, retrievalIndex: { removeForDataLake } })
    ).rejects.toThrow('mongo down');

    expect(removeForDataLake).not.toHaveBeenCalled();
    expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalled();
  });

  it('still aborts the sweep with zero progress when the index removal itself throws, even though the confirm was already cleared', async () => {
    const db = makeDb();
    const removeForDataLake = vi.fn(async () => {
      throw new Error('index down');
    });

    await expect(
      cleanupDeletedDataLake(ADMIN, 'lake-1', { db, retrievalIndex: { removeForDataLake } })
    ).rejects.toThrow('index down');
    expect(db.fabFileChunks.clearRetrievalIndexConfirmedByFabFileIds).toHaveBeenCalledWith(['f1', 'f2']);
    expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalled();
  });
  it('cascade-drops the lake findings, whose excerpts would otherwise outlive their corpus', async () => {
    const db = makeDb();

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    // Not just tidiness: a finding stores excerpts of the documents this sweep just hard-deleted,
    // so leaving the rows behind would keep quoting a corpus that no longer exists.
    expect(db.dataLakeFindings.deleteForLake).toHaveBeenCalledWith('lake-1');
  });

  it("cascade-drops the lake's curator corpus-action trail (#3046), before the lake record itself", async () => {
    const db = makeDb();
    const order: string[] = [];
    db.dataLakeCorpusActions.deleteForLake = vi.fn(async () => {
      order.push('corpusActions');
      return 0;
    });
    db.dataLakes.delete = vi.fn(async () => {
      order.push('lake');
    });

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.dataLakeCorpusActions.deleteForLake).toHaveBeenCalledWith('lake-1');
    expect(order).toEqual(['corpusActions', 'lake']);
  });

  it("cascade-drops the lake's not-ingested list, before the lake record itself", async () => {
    const db = makeDb();
    const order: string[] = [];
    db.lakeSkippedFiles.deleteForLake = vi.fn(async () => {
      order.push('skippedFiles');
      return 0;
    });
    db.dataLakes.delete = vi.fn(async () => {
      order.push('lake');
    });

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.lakeSkippedFiles.deleteForLake).toHaveBeenCalledWith('lake-1');
    expect(order).toEqual(['skippedFiles', 'lake']);
  });

  it("cascade-drops the lake's config snapshots, before the lake record itself", async () => {
    const db = makeDb();
    const order: string[] = [];
    db.lakeConfigSnapshots.deleteForLake = vi.fn(async () => {
      order.push('configSnapshots');
      return 0;
    });
    db.dataLakes.delete = vi.fn(async () => {
      order.push('lake');
    });

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.lakeConfigSnapshots.deleteForLake).toHaveBeenCalledWith('lake-1');
    expect(order).toEqual(['configSnapshots', 'lake']);
  });

  it("cascade-drops the lake's undo claims, before the lake record itself", async () => {
    const db = makeDb();
    const order: string[] = [];
    db.lakeConfigUndoClaims.deleteForLake = vi.fn(async () => {
      order.push('undoClaims');
      return 0;
    });
    db.dataLakes.delete = vi.fn(async () => {
      order.push('lake');
    });

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.lakeConfigUndoClaims.deleteForLake).toHaveBeenCalledWith('lake-1');
    expect(order).toEqual(['undoClaims', 'lake']);
  });

  it("cascade-drops the lake's digest subscriptions, before the lake record itself", async () => {
    const db = makeDb();
    const order: string[] = [];
    db.lakeDigestSubscriptions.deleteAllForLake = vi.fn(async () => {
      order.push('digestSubscriptions');
      return 0;
    });
    db.dataLakes.delete = vi.fn(async () => {
      order.push('lake');
    });

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(db.lakeDigestSubscriptions.deleteAllForLake).toHaveBeenCalledWith('lake-1');
    expect(order).toEqual(['digestSubscriptions', 'lake']);
  });

  it("sweeps each destroyed document's findings GLOBALLY, so a co-tagged lake keeps no excerpt of it", async () => {
    const db = makeDb(['f1', 'f2']);

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    // `deleteForLake('lake-1')` above cannot reach this case. A file can carry two lakes' meta-tags
    // - `addFileToLake` has no exclusivity check - and step 2 hard-deletes the FabFile GLOBALLY.
    // Lake B's finding would otherwise survive quoting a 240-char excerpt of a document that no
    // longer exists anywhere, unresolvable by anyone and never re-detectable to be rewritten.
    // One `$in` for the slice, not one round trip per file: the fan-out is already chunked for the
    // Lambda budget, and the sweep is idempotent and independent of whether the row still exists.
    expect(db.dataLakeFindings.deleteForPurgedDocuments).toHaveBeenCalledWith(['f1', 'f2']);
    expect(db.dataLakeFindings.deleteForPurgedDocuments).toHaveBeenCalledTimes(1);
  });

  it('batches the sweep PER SLICE, so a large lake does not pay a round trip per file', async () => {
    // chunkSize:2 over three files gives two slices. Asserting the slices rather than the call
    // count is what catches a regression back to per-id: that shape would call this three times
    // with single-element arrays and still satisfy a naive "was it called" assertion.
    const db = makeDb(['f1', 'f2', 'f3']);

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, chunkSize: 2 });

    expect(db.dataLakeFindings.deleteForPurgedDocuments.mock.calls).toEqual([[['f1', 'f2']], [['f3']]]);
  });

  it("sweeps a slice's findings BEFORE any of its rows, so an interruption cannot strand them", async () => {
    // Once a row is gone its id is no longer resolvable by `findTeardownIdsByDataLakeTag`, so a DLQ retry
    // could never name it again - the findings would be stranded permanently. This order fails the
    // recoverable way instead: findings lost early are still re-detectable from documents that
    // still exist. Two files in ONE slice, so the assertion is that the batch precedes BOTH rows,
    // not merely that it precedes the row it happens to be paired with.
    const db = makeDb(['f1', 'f2']);
    const order: string[] = [];
    db.dataLakeFindings.deleteForPurgedDocuments = vi.fn(async (ids: string[]) => {
      order.push(`findings:${ids.join('+')}`);
      return 0;
    });
    db.fabFiles.hardDeleteOneById = vi.fn(async (id: string) => {
      order.push(`row:${id}`);
      return true;
    });

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db });

    expect(order).toEqual(['findings:f1+f2', 'row:f1', 'row:f2']);
  });

  it('aborts before deleting the lake record when the LAKE-SCOPED findings sweep rejects', async () => {
    // Ordering is the retry door. The lake record is what a DLQ replay re-reads to re-enter the
    // sweep, so deleting it after a failed sweep would strand the rows permanently - nothing left
    // would name the lake. Failing with the lake still present is the recoverable direction.
    const db = makeDb();
    db.dataLakeFindings.deleteForLake = vi.fn(async () => {
      throw new Error('findings sweep failed');
    });

    await expect(cleanupDeletedDataLake(ADMIN, 'lake-1', { db })).rejects.toThrow('findings sweep failed');
    expect(db.dataLakes.delete).not.toHaveBeenCalled();
  });

  it('aborts the slice when the PER-DOCUMENT findings sweep rejects, leaving every id resolvable', async () => {
    // This is the entire reason `deleteForPurgedDocuments` runs BEFORE the slice's rows, and the
    // case the `deleteForLake` test above does NOT cover. Swallow-and-continue here - the natural
    // "don't fail a whole teardown over a findings sweep" reflex - destroys the FabFiles with
    // their findings unswept, and a co-tagged sibling lake is then left quoting a 240-char excerpt
    // of a document that no longer exists, unresolvable and never re-detectable. Rejecting leaves
    // every row in the slice present, so the replay's `findTeardownIdsByDataLakeTag` still names them all.
    const db = makeDb(['f1', 'f2']);
    db.dataLakeFindings.deleteForPurgedDocuments = vi.fn(async () => {
      throw new Error('per-document findings sweep failed');
    });

    await expect(cleanupDeletedDataLake(ADMIN, 'lake-1', { db })).rejects.toThrow('per-document findings sweep failed');
    expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalled();
    expect(db.fabFileChunks.deleteManyByFabFileId).not.toHaveBeenCalled();
    expect(db.dataLakes.delete).not.toHaveBeenCalled();
  });

  it('still hard-deletes the files when no findings repo is wired, but says so once', async () => {
    // The port is optional (a host that never ran detection has no rows), and reaching it through
    // `?.` must not make the file sweep itself conditional on it. It must not be SILENT either:
    // without the warning an unwired host destroys documents with no sweep and no symptom, which
    // is indistinguishable from a lake that genuinely carried no findings.
    const db = makeDb(['f1', 'f2']);
    const { dataLakeFindings: _unwired, ...dbWithoutFindings } = db;
    const warn = vi.fn();

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db: dbWithoutFindings, logger: { warn } });

    expect(db.fabFiles.hardDeleteOneById).toHaveBeenCalledWith('f1');
    // Once for the teardown, NOT once per destroyed document - a large lake would otherwise emit
    // thousands of lines for a single wiring fact.
    const unwiredWarnings = warn.mock.calls.filter(([msg]) => String(msg).includes('no findings repo wired'));
    expect(unwiredWarnings).toHaveLength(1);
  });

  it('stays quiet about the unwired port when the lake had no files to destroy', async () => {
    // Nothing was destroyed, so nothing went unswept. Warning here would train the reader to
    // ignore the line that matters.
    const db = makeDb([]);
    const { dataLakeFindings: _unwired, ...dbWithoutFindings } = db;
    const warn = vi.fn();

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db: dbWithoutFindings, logger: { warn } });

    expect(warn.mock.calls.filter(([msg]) => String(msg).includes('no findings repo wired'))).toHaveLength(0);
  });

  // Regression guard for the invariant the docblock states: every file this sweep destroys was
  // already debited at soft-delete time, so this door must never touch storage a second time.
  // `users` isn't part of `CleanupDeletedDataLakeAdapters` at all - the cast below is what a future
  // change would need to bypass to wire it in, and this test exists so that change trips here.
  it('never adjusts owner storage, even if a future change wires a users adapter in', async () => {
    const incrementCurrentStorage = vi.fn();
    const db = { ...makeDb(), users: { incrementCurrentStorage } };

    await cleanupDeletedDataLake(ADMIN, 'lake-1', { db } as never);

    expect(incrementCurrentStorage).not.toHaveBeenCalled();
  });

  describe('storage object deletion (#3258)', () => {
    const withFile = (
      db: ReturnType<typeof makeDb>,
      files: Record<string, { filePath?: string; versions?: { filePath?: string }[] }>
    ) => {
      db.fabFiles.findStorageKeysByIds = vi.fn(
        async (ids: string[]) => ids.filter(id => files[id]).map(id => ({ id, ...files[id] })) as never
      );
      return db;
    };

    it("reads each slice's keys through the include-deleted batch read, never findById", async () => {
      // Every id this sweep sees is soft-deleted, and the soft-delete plugin hides those rows from
      // findById - reading keys through it returns null for all of them and deletes nothing.
      const db = withFile(makeDb(['f1', 'f2', 'f3']), {
        f1: { filePath: 'org/f1.bin' },
        f2: { filePath: 'org/f2.bin' },
        f3: { filePath: 'org/f3.bin' },
      });
      const storage = { delete: vi.fn(async () => {}) };

      await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, storage, chunkSize: 2 });

      expect(db.fabFiles.findStorageKeysByIds.mock.calls).toEqual([[['f1', 'f2']], [['f3']]]);
      expect(db.fabFiles.findById).not.toHaveBeenCalled();
      expect(storage.delete).toHaveBeenCalledTimes(3);
    });

    it("deletes each purged file's stored object", async () => {
      const db = withFile(makeDb(['f1', 'f2']), {
        f1: { filePath: 'org/f1.bin' },
        f2: { filePath: 'org/f2.bin' },
      });
      const storage = { delete: vi.fn(async () => {}) };

      await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, storage });

      expect(storage.delete).toHaveBeenCalledTimes(2);
      expect(storage.delete).toHaveBeenCalledWith('org/f1.bin');
      expect(storage.delete).toHaveBeenCalledWith('org/f2.bin');
    });

    it('deletes every prior version key too, before the current one, deduping a version that repeats it', async () => {
      const db = withFile(makeDb(['f1']), {
        f1: {
          filePath: 'org/f1-v3.bin',
          versions: [{ filePath: 'org/f1-v1.bin' }, { filePath: 'org/f1-v2.bin' }, { filePath: 'org/f1-v3.bin' }],
        },
      });
      const order: string[] = [];
      const storage = {
        delete: vi.fn(async (path: string) => {
          order.push(path);
        }),
      };

      await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, storage });

      // The current key is deduped out of versionKeys and attempted last, mirroring
      // purgeDataLakeDocument.ts - not just called, in this exact order.
      expect(order).toEqual(['org/f1-v1.bin', 'org/f1-v2.bin', 'org/f1-v3.bin']);
    });

    it('deletes storage BEFORE the row, and aborts the sweep without hard-deleting when the object delete fails', async () => {
      const db = withFile(makeDb(['f1', 'f2']), {
        f1: { filePath: 'org/f1.bin' },
        f2: { filePath: 'org/f2.bin' },
      });
      const storage = {
        delete: vi.fn(async () => {
          throw new Error('bucket unreachable');
        }),
      };

      await expect(cleanupDeletedDataLake(ADMIN, 'lake-1', { db, chunkSize: 1, storage })).rejects.toThrow(
        'bucket unreachable'
      );

      // f1's storage delete failed before its row was ever touched - the id stays resolvable by
      // findTeardownIdsByDataLakeTag on a DLQ retry, rather than hard-deleting a row over a live object.
      expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalled();
      expect(db.fabFileChunks.deleteManyByFabFileId).not.toHaveBeenCalled();
    });

    it('skips the storage call for a file with no stored keys, but still hard-deletes its row', async () => {
      const db = withFile(makeDb(['f1']), { f1: {} });
      const storage = { delete: vi.fn(async () => {}) };

      await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, storage });

      expect(storage.delete).not.toHaveBeenCalled();
      expect(db.fabFiles.hardDeleteOneById).toHaveBeenCalledWith('f1');
    });

    it('still hard-deletes every file when no storage adapter is wired, but warns once', async () => {
      const db = makeDb(['f1', 'f2']);
      const warn = vi.fn();

      await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, logger: { warn } });

      expect(db.fabFiles.hardDeleteOneById).toHaveBeenCalledTimes(2);
      const unwiredWarnings = warn.mock.calls.filter(([msg]) => String(msg).includes('no storage adapter wired'));
      expect(unwiredWarnings).toHaveLength(1);
    });

    it('stays quiet about the unwired storage adapter when the lake had no files to destroy', async () => {
      const db = makeDb([]);
      const warn = vi.fn();

      await cleanupDeletedDataLake(ADMIN, 'lake-1', { db, logger: { warn } });

      expect(warn.mock.calls.filter(([msg]) => String(msg).includes('no storage adapter wired'))).toHaveLength(0);
    });
  });
});

describe('cleanup execution admission and atomic deletion adapter', () => {
  it('refuses stale generation before index, storage or database effects', async () => {
    const db = makeDb();
    const beginPurge = vi.fn(async () => false);
    const storage = { delete: vi.fn() };
    await expect(cleanupDeletedDataLake(ADMIN, LAKE.id, { db, beginPurge, storage })).rejects.toBeInstanceOf(
      BadRequestError
    );
    expect(db.fabFiles.findTeardownIdsByDataLakeTag).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
    expect(db.dataLakes.delete).not.toHaveBeenCalled();
  });

  it('uses the atomic deletion adapter after object removal and retains lake on failure', async () => {
    const db = makeDb(['f1']);
    const deleteFileAndChunks = vi.fn(async () => {
      throw new Error('transaction aborted');
    });
    await expect(
      cleanupDeletedDataLake(ADMIN, LAKE.id, {
        db,
        beginPurge: async () => true,
        deleteFileAndChunks,
      })
    ).rejects.toThrow('transaction aborted');
    expect(deleteFileAndChunks).toHaveBeenCalledWith('f1');
    expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalled();
    expect(db.dataLakes.delete).not.toHaveBeenCalled();
  });
});

describe('started generation recovery', () => {
  it.each(['generation-a', undefined])(
    'resumes a granted manager after the same %s purge removed its grants',
    async claimId => {
      const db = makeDb([]);
      const lake = { ...LAKE, purgeClaimId: claimId, purgeStartedAt: undefined as Date | undefined };
      db.dataLakes.findById.mockImplementation(async () => lake);
      let grants = [{ principalType: 'user', principalId: 'curator', role: 'curator' }];
      db.dataLakeAccessGrants.listByLake.mockImplementation(async () => grants as never);
      db.dataLakeAccessGrants.removeAllForLake.mockImplementation(async () => {
        grants = [];
      });
      db.dataLakes.delete.mockRejectedValueOnce(new Error('late write interrupted'));
      const beginPurge = vi.fn(async () => {
        lake.purgeStartedAt = new Date();
        return true;
      });
      const actor = { userId: 'curator', isAdmin: false };
      const options = { db, beginPurge, purgeClaimId: claimId };
      await expect(cleanupDeletedDataLake(actor, LAKE.id, options)).rejects.toThrow('late write interrupted');
      expect(grants).toEqual([]);
      await expect(cleanupDeletedDataLake(actor, LAKE.id, options)).resolves.toBeUndefined();
      expect(db.dataLakes.delete).toHaveBeenCalledTimes(2);
    }
  );

  it.each([undefined, 'other-generation'])('does not bypass authorization for claim %s', async purgeClaimId => {
    const db = makeDb([]);
    db.dataLakes.findById.mockResolvedValue({ ...LAKE, purgeClaimId: 'generation-a', purgeStartedAt: new Date() });
    const beginPurge = vi.fn(async () => true);
    await expect(
      cleanupDeletedDataLake({ userId: 'outsider', isAdmin: false }, LAKE.id, { db, beginPurge, purgeClaimId })
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(beginPurge).not.toHaveBeenCalled();
    expect(db.dataLakes.delete).not.toHaveBeenCalled();
  });

  it('uses the atomic adapter after storage and never invokes fallback writes', async () => {
    const db = makeDb(['f1']);
    db.fabFiles.findStorageKeysByIds.mockResolvedValue([{ id: 'f1', filePath: 'file-key' }] as never);
    const order: string[] = [];
    await cleanupDeletedDataLake(ADMIN, LAKE.id, {
      db,
      beginPurge: async () => true,
      storage: {
        delete: async () => {
          order.push('storage');
        },
      },
      deleteFileAndChunks: async id => {
        order.push(`atomic:${id}`);
      },
    });
    expect(order).toEqual(['storage', 'atomic:f1']);
    expect(db.fabFiles.hardDeleteOneById).not.toHaveBeenCalled();
    expect(db.fabFileChunks.deleteManyByFabFileId).not.toHaveBeenCalled();
    expect(db.dataLakes.delete).toHaveBeenCalledWith(LAKE.id);
  });
});

it('does not resume a started generation without the admission adapter', async () => {
  const db = makeDb([]);
  const lake = { ...LAKE, purgeClaimId: 'a', purgeStartedAt: new Date() };
  db.dataLakes.findById.mockResolvedValue(lake);
  await expect(
    cleanupDeletedDataLake({ userId: 'outsider', isAdmin: false }, LAKE.id, { db, purgeClaimId: 'a' })
  ).rejects.toBeInstanceOf(BadRequestError);
  expect(db.dataLakes.delete).not.toHaveBeenCalled();
});

it.each(['', null])('does not resume a malformed claim %s', async malformedClaim => {
  const db = makeDb([]);
  db.dataLakes.findById.mockResolvedValue({ ...LAKE, purgeClaimId: malformedClaim, purgeStartedAt: new Date() });
  const beginPurge = vi.fn().mockResolvedValue(true);
  await expect(
    cleanupDeletedDataLake({ userId: 'outsider', isAdmin: false }, LAKE.id, {
      db,
      beginPurge,
      // Exercise malformed values at the runtime boundary.
      purgeClaimId: malformedClaim as unknown as string,
    })
  ).rejects.toBeInstanceOf(BadRequestError);
  expect(beginPurge).not.toHaveBeenCalled();
  expect(db.dataLakes.delete).not.toHaveBeenCalled();
});
