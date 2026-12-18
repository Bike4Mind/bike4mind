import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  // deleteFabFile runs for real over these, so the 'deleted' vs 'unshared' outcome is produced by
  // the service rather than stubbed - the gate under test keys off exactly that value.
  findByIdAndUserId: vi.fn(),
  findById: vi.fn(),
  update: vi.fn(),
  updateUserShares: vi.fn(),
  deleteManyByFabFileId: vi.fn(),
  findAllWithKnowledgeId: vi.fn(),
  sessionUpdate: vi.fn(),
  userFindById: vi.fn(),
  touchLastActivityBy: vi.fn(),
  findByDatalakeTag: vi.fn(),
  computeDataLakeStats: vi.fn(),
  setStats: vi.fn(),
  activateIfDraft: vi.fn(),
  find: vi.fn(),
  storageDelete: vi.fn(),
  generatedStorageDelete: vi.fn(),
  recordConfigChange: vi.fn(),
  unpublish: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/services/publish/purgeUserPublishedArtifacts', () => ({
  unpublishUserArtifactsBySource: h.unpublish,
}));

// Same callable chain as index.put.test.ts: the module registers get/put/delete in sequence and
// the default export routes by req.method, so one import can drive just the DELETE handler.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: { method?: string }, res: unknown) => routes[req.method ?? 'DELETE']?.(req, res),
      {
        use: () => chain,
        get: (fn: (req: unknown, res: unknown) => unknown) => ((routes.GET = fn), chain),
        put: (fn: (req: unknown, res: unknown) => unknown) => ((routes.PUT = fn), chain),
        delete: (fn: (req: unknown, res: unknown) => unknown) => ((routes.DELETE = fn), chain),
      }
    );
    return chain;
  },
}));

vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ delete: h.storageDelete, upload: vi.fn(), getSignedUrl: vi.fn() }),
  getGeneratedImageStorage: () => ({ delete: h.generatedStorageDelete }),
}));

// Spread the real module first for the same reason index.put.test.ts does: a transitively-loaded
// model still needs mongoose/BaseRepository at import time, and a full-replace mock omits those.
vi.mock('@bike4mind/database', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database')>()),
  dataLakeRepository: {
    findByDatalakeTag: h.findByDatalakeTag,
    setStats: h.setStats,
    find: h.find,
    activateIfDraft: h.activateIfDraft,
  },
  lakeConfigChangeEventRepository: { record: h.recordConfigChange },
  fabFileChunkRepository: { deleteManyByFabFileId: h.deleteManyByFabFileId },
  fabFileRepository: {
    findByIdAndUserId: h.findByIdAndUserId,
    findById: h.findById,
    update: h.update,
    computeDataLakeStats: h.computeDataLakeStats,
    shareable: { updateUserShares: h.updateUserShares },
  },
  fileTagRepository: { touchLastActivityBy: h.touchLastActivityBy },
  adminSettingsRepository: {
    findBySettingNames: vi.fn().mockResolvedValue([]),
    findAll: vi.fn().mockResolvedValue([]),
  },
  sessionRepository: {
    findAllWithKnowledgeId: h.findAllWithKnowledgeId,
    update: h.sessionUpdate,
    findAllByIds: async () => [{ id: 's1' }],
  },
  userRepository: { findById: h.userFindById },
  withTransaction: (fn: (session?: unknown) => Promise<unknown>) => fn(undefined),
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  adminSettingsRepository: {
    findBySettingNames: vi.fn().mockResolvedValue([]),
    findAll: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  lakeConfigChangeEventRepository: { record: h.recordConfigChange },
}));
vi.mock('@bike4mind/database/models/content/QuestModel', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  questRepository: { findSessionIdsByMedia: async () => ['s1'] },
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionRepository: { findAllByIds: async () => [{ id: 's1' }] },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  changeStorageSize: vi.fn(),
  User: { findById: () => ({ session: async () => null }) },
}));

import handler from '../index';

// The route 404s a non-round-tripping id before it reaches anything, so the fixture has to be a
// real 24-hex ObjectId string rather than a readable slug.
const FILE_ID = '507f1f77bcf86cd799439011';
const OWNER = 'u1';

const LAKE = {
  id: 'lake-1',
  createdByUserId: OWNER,
  datalakeTag: 'datalake:orga:acme-2026',
  // Deliberately unlike the tag: a recompute handed a narrowed shape would lose this and the
  // creator anchor, and quietly count the meta-tag arm alone.
  fileTagPrefix: 'acme:',
};
const OTHER_LAKE = {
  id: 'lake-2',
  createdByUserId: OWNER,
  datalakeTag: 'datalake:orga:globex-2026',
  fileTagPrefix: 'globex:',
};

const makeRes = () => {
  const json = vi.fn();
  const res = { json, status: vi.fn(() => ({ json })) } as never;
  return { res, json };
};

const logger = { updateMetadata: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() };

const req = (id: string = FILE_ID, over: Record<string, unknown> = {}) =>
  ({
    method: 'DELETE',
    user: { id: OWNER, isAdmin: false },
    ability: {},
    query: { id },
    logger,
    ...over,
  }) as never;

const run = (res: unknown, id?: string, over?: Record<string, unknown>) =>
  (handler as (req: unknown, res: unknown) => Promise<void>)(req(id, over), res);

const fabFile = (overrides: Record<string, unknown> = {}) => ({
  id: FILE_ID,
  userId: OWNER,
  fileName: 'notes.txt',
  tags: [],
  users: [],
  ...overrides,
});

/** Route the file through the OWNED arm of deleteFabFile, which returns action: 'deleted'. */
const givenOwnedFile = (tags: { name: string; strength: number }[]) => {
  const doc = fabFile({ tags });
  h.findById.mockResolvedValue(doc);
  h.findByIdAndUserId.mockResolvedValue(doc);
  return doc;
};

/** Route it through the SHARED arm instead, which returns action: 'unshared'. */
const givenSharedFile = (tags: { name: string; strength: number }[]) => {
  const doc = fabFile({ userId: 'someone-else', tags, users: [{ userId: OWNER }] });
  h.findById.mockResolvedValue(doc);
  h.findByIdAndUserId.mockResolvedValue(null);
  return doc;
};

describe('DELETE /api/files/[id] - data-lake stats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.userFindById.mockResolvedValue({ id: OWNER });
    h.update.mockResolvedValue(undefined);
    h.deleteManyByFabFileId.mockResolvedValue(undefined);
    h.findAllWithKnowledgeId.mockResolvedValue([]);
    h.findByDatalakeTag.mockResolvedValue(LAKE);
    h.computeDataLakeStats.mockResolvedValue({ fileCount: 3, totalSizeBytes: 300, totalChunkedChars: 0 });
    h.setStats.mockResolvedValue(undefined);
  });

  it('recomputes the lake stats when a file carrying a meta-tag is deleted', async () => {
    givenOwnedFile([{ name: LAKE.datalakeTag, strength: 1 }]);
    const { res, json } = makeRes();

    await run(res);

    expect(json.mock.calls[0][0]).toMatchObject({ action: 'deleted' });
    // The recompute must see the lake's WHOLE membership scope. Asserting the persisted count
    // alone would pass just as well against a meta-tag-only scope writing a different number.
    expect(h.computeDataLakeStats).toHaveBeenCalledWith({
      kind: 'owned',
      datalakeTag: LAKE.datalakeTag,
      fileTagPrefix: LAKE.fileTagPrefix,
      creatorUserId: LAKE.createdByUserId,
    });
    expect(h.setStats).toHaveBeenCalledWith(LAKE.id, { fileCount: 3, totalSizeBytes: 300, totalChunkedChars: 0 });
  });

  it("takes down the owner's pages published from the deleted file", async () => {
    givenOwnedFile([]);
    const { res, json } = makeRes();

    await run(res);

    expect(json.mock.calls[0][0]).toMatchObject({ action: 'deleted' });
    expect(h.unpublish).toHaveBeenCalledWith(
      OWNER,
      { kind: 'fabfile', fabFileIds: [expect.any(String)] },
      expect.anything()
    );
  });

  it('does not recompute when the outcome is unshared', async () => {
    // An unshare edits only the file's `users` array - `tags`, `userId` and `deletedAt` are all
    // untouched, so neither membership arm moves and the stored counts are still correct.
    givenSharedFile([{ name: LAKE.datalakeTag, strength: 1 }]);
    const { res, json } = makeRes();

    await run(res);

    expect(json.mock.calls[0][0]).toMatchObject({ action: 'unshared' });
    expect(h.findByDatalakeTag).not.toHaveBeenCalled();
    expect(h.setStats).not.toHaveBeenCalled();
  });

  it('recomputes the remaining lakes when one lake fails', async () => {
    givenOwnedFile([
      { name: LAKE.datalakeTag, strength: 1 },
      { name: OTHER_LAKE.datalakeTag, strength: 1 },
    ]);
    h.findByDatalakeTag.mockImplementation(async (tag: string) => (tag === LAKE.datalakeTag ? LAKE : OTHER_LAKE));
    h.setStats.mockImplementation(async (lakeId: string) => {
      if (lakeId === LAKE.id) throw new Error('stats write failed');
    });
    const { res, json } = makeRes();

    await run(res);

    expect(h.setStats).toHaveBeenCalledWith(OTHER_LAKE.id, expect.anything());
    expect(logger.error).toHaveBeenCalled();
    // A stats failure must not turn a successful delete into an error response.
    expect(json.mock.calls[0][0]).toMatchObject({ action: 'deleted' });
  });

  it('skips a meta-tag whose lake no longer exists without failing the delete', async () => {
    givenOwnedFile([{ name: LAKE.datalakeTag, strength: 1 }]);
    h.findByDatalakeTag.mockResolvedValue(null);
    const { res, json } = makeRes();

    await run(res);

    expect(h.setStats).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(json.mock.calls[0][0]).toMatchObject({ action: 'deleted' });
  });

  it('looks up no lake for a file carrying no meta-tag, including a malformed tag entry', async () => {
    givenOwnedFile([
      { name: 'notes', strength: 1 },
      { name: null as unknown as string, strength: 1 },
    ]);
    const { res, json } = makeRes();

    await run(res);

    expect(h.findByDatalakeTag).not.toHaveBeenCalled();
    expect(json.mock.calls[0][0]).toMatchObject({ action: 'deleted' });
  });
});

/**
 * A delete can empty a lake's last non-member and, on the other side, leave enough files behind to
 * flip a draft lake active - which writes an append-only config-change row an owner reads. The
 * actor is built HERE, so this is the only place the attribution can be pinned.
 *
 * Silent failure mode: drop the `auditPrincipal` line from the route and every other suite stays
 * green while key-driven deletes are recorded as the owning human's own edit, permanently.
 */
// Deleting a file that leaves a lake with members no longer publishes a draft lake as a
// side effect - only the explicit promoteDataLake door does.
describe('DELETE /api/files/[id] - draft lakes stay draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.userFindById.mockResolvedValue({ id: OWNER });
    h.update.mockResolvedValue(undefined);
    h.deleteManyByFabFileId.mockResolvedValue(undefined);
    h.findAllWithKnowledgeId.mockResolvedValue([]);
    h.findByDatalakeTag.mockResolvedValue({ ...LAKE, status: 'draft' });
    h.computeDataLakeStats.mockResolvedValue({ fileCount: 3, totalSizeBytes: 300, totalChunkedChars: 0 });
    h.setStats.mockResolvedValue(undefined);
    h.recordConfigChange.mockResolvedValue({});
  });

  it("corrects a draft lake's stats on delete without publishing it", async () => {
    givenOwnedFile([{ name: LAKE.datalakeTag, strength: 1 }]);
    const { res } = makeRes();

    await run(res);

    expect(h.setStats).toHaveBeenCalledWith(LAKE.id, expect.anything());
    expect(h.activateIfDraft).not.toHaveBeenCalled();
    expect(h.recordConfigChange).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'auto-activate' }));
  });
});

// Deleting a file changes which files carry its tags, so each is marked as recently used. The
// ownership check is the route's own decision, made independently of the identical one in
// files/bulk-delete: deleting a file shared WITH you is an unshare, which changes nothing about
// your own tags.
describe('DELETE /api/files/[id] - tag activity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.userFindById.mockResolvedValue({ id: OWNER });
    h.update.mockResolvedValue(undefined);
    h.deleteManyByFabFileId.mockResolvedValue(undefined);
    h.findAllWithKnowledgeId.mockResolvedValue([]);
  });

  it('touches every tag on an owned file', async () => {
    givenOwnedFile([
      { name: 'invoices', strength: 0 },
      { name: 'q3', strength: 0 },
    ]);
    const { res } = makeRes();

    await run(res);

    expect(h.touchLastActivityBy).toHaveBeenCalledWith({ name: 'invoices', userId: OWNER });
    expect(h.touchLastActivityBy).toHaveBeenCalledWith({ name: 'q3', userId: OWNER });
    expect(h.touchLastActivityBy).toHaveBeenCalledTimes(2);
  });

  it('touches nothing when the file belongs to someone else', async () => {
    givenSharedFile([{ name: 'invoices', strength: 0 }]);
    const { res } = makeRes();

    await run(res);

    // `invoices` is the owner's tag. Touching it would bump a same-named tag in the actor's own
    // registry that they never changed.
    expect(h.touchLastActivityBy).not.toHaveBeenCalled();
  });

  it('skips a malformed tag entry rather than touching a nameless tag', async () => {
    givenOwnedFile([
      { name: 'invoices', strength: 0 },
      { name: null as unknown as string, strength: 0 },
    ]);
    const { res } = makeRes();

    await run(res);

    expect(h.touchLastActivityBy).toHaveBeenCalledTimes(1);
    expect(h.touchLastActivityBy).toHaveBeenCalledWith({ name: 'invoices', userId: OWNER });
  });
});

// Regression: deleteFabFile's 'denied' action (file exists, caller has no access) must never
// reach the client as-is - that would let this route be used to probe for other users' file ids,
// the same no-enumeration convention bulk-delete.ts follows.
describe('DELETE /api/files/[id] - stored objects', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.userFindById.mockResolvedValue({ id: OWNER });
    h.update.mockResolvedValue(undefined);
    h.deleteManyByFabFileId.mockResolvedValue(undefined);
    h.findAllWithKnowledgeId.mockResolvedValue([]);
  });

  it("removes a generated file's object and its inline chat copy", async () => {
    const doc = fabFile({
      filePath: 'generated-audio/x.mp3',
      sourceMetadata: { sessionId: 's1', generatedCopyKey: 'x.mp3' },
    });
    h.findById.mockResolvedValue(doc);
    h.findByIdAndUserId.mockResolvedValue(doc);

    await run(makeRes().res);

    expect(h.storageDelete).toHaveBeenCalledWith('generated-audio/x.mp3');
    expect(h.generatedStorageDelete).toHaveBeenCalledWith('x.mp3');
  });
});

describe('DELETE /api/files/[id] - denied normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.userFindById.mockResolvedValue({ id: OWNER });
    h.findAllWithKnowledgeId.mockResolvedValue([]);
  });

  it('reports a denied outcome as action "not_found", not "denied"', async () => {
    // Exists, but the caller is neither owner nor in the share list.
    const inaccessible = fabFile({ userId: 'someone-else', users: [] });
    h.findById.mockResolvedValue(inaccessible);
    h.findByIdAndUserId.mockResolvedValue(null);
    const { res, json } = makeRes();

    await run(res);

    expect(json.mock.calls[0][0]).toMatchObject({ action: 'not_found' });
  });
});

describe('DELETE /api/files/[id] - scope gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.userFindById.mockResolvedValue({ id: OWNER });
    h.update.mockResolvedValue(undefined);
    h.deleteManyByFabFileId.mockResolvedValue(undefined);
    h.findAllWithKnowledgeId.mockResolvedValue([]);
  });

  it('rejects a files:read-only key before any DB/service mock is touched', async () => {
    const { res } = makeRes();

    await expect(run(res, undefined, { apiKeyInfo: { keyId: 'k', scopes: ['files:read'] } })).rejects.toThrow(
      /files:write is required/
    );

    expect(h.findById).not.toHaveBeenCalled();
    expect(h.findByIdAndUserId).not.toHaveBeenCalled();
  });

  it('passes the gate for a files:write key on the happy path', async () => {
    givenOwnedFile([{ name: 'invoices', strength: 0 }]);
    const { res, json } = makeRes();

    await run(res, undefined, { apiKeyInfo: { keyId: 'k', scopes: ['files:write'] } });

    expect(json.mock.calls[0][0]).toMatchObject({ action: 'deleted' });
  });
});
