import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FileEvents, type FabFileChargeState } from '@bike4mind/common';
import { SCOPE_STAGING_ENV_VAR } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { logEventSafe } from '@bike4mind/server-utils/utils/analyticsLog';
import { MCP_KEY_LAKE_JOIN_REFUSED } from '@server/dataLakes/mcpKeyLakeJoin';

const h = vi.hoisted(() => ({
  signUrl: vi.fn(),
  findUpdateAccessById: vi.fn(),
  update: vi.fn(),
  findByDatalakeTag: vi.fn(),
  // `findById` backs reconcileLakeTags' prefix-arm owner resolution; the mutable `store` in
  // makeStatefulFabFile keeps it consistent with what update()/pullTagsByFabFileId do.
  findById: vi.fn(),
  pullTagsByFabFileId: vi.fn(),
  pushTagsByFabFileId: vi.fn(),
  computeDataLakeStats: vi.fn(),
  find: vi.fn(),
  setStats: vi.fn(),
  activateIfDraft: vi.fn(),
  // A fileContent PUT reads the charge state and gets the row's pre-image from the rewrite.
  findChargeState: vi.fn().mockResolvedValue(null),
  commitContentRewrite: vi.fn().mockResolvedValue(null),
  // The config-audit half. Stubbed because this spec spreads the REAL @bike4mind/database, so an
  // un-overridden repository here is a Mongo-backed call with no connection behind it.
  recordConfigChange: vi.fn().mockResolvedValue({}),
  findBySettingNames: vi.fn().mockResolvedValue([]),
  findAll: vi.fn().mockResolvedValue([]),
  // The acting principal's org-admin set, as a test input rather than a Mongo read. The gate that
  // consumes it below is the real one.
  administeredOrgIds: [] as string[],
}));

// Callable chain routed by req.method, same shape as the batch/generate-presigned-urls-batch
// tests: the module registers get/put/delete in sequence and the exported default routes by
// method, so a single import can drive just the PUT handler.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'PUT']?.(req, res), {
      use: () => chain,
      get: (fn: (req: unknown, res: unknown) => unknown) => ((routes.GET = fn), chain),
      put: (fn: (req: unknown, res: unknown) => unknown) => ((routes.PUT = fn), chain),
      delete: (fn: (req: unknown, res: unknown) => unknown) => ((routes.DELETE = fn), chain),
    });
    return chain;
  },
}));

vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEventSafe: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ upload: vi.fn(), delete: vi.fn(), getSignedUrl: h.signUrl, getMetadata: vi.fn() }),
}));

// Only `dataLakeRepository.findByDatalakeTag` and the fabFile persistence collaborators are
// stubbed. `fabFileRepository` here is a bare object (not the real repository) since the route
// only reaches `.shareable.findUpdateAccessById` and `.update` on the PUT path under test.
// Spread the real module first so a transitively-loaded model (Subscription, via the route's
// dataLakes -> entitlements chain) still finds `mongoose`/BaseRepository
// at import time - a full-replace mock omits those and fails the suite to load depending on which
// test in the shard loads the chain first.
vi.mock('@bike4mind/database', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database')>()),
  changeStorageSize: vi.fn(),
  dataLakeRepository: {
    findByDatalakeTags: vi.fn().mockResolvedValue([]),
    findByDatalakeTag: h.findByDatalakeTag,
    find: h.find,
    setStats: h.setStats,
    // Wired so the draft -> active flip is reachable at all; the hoisted spy existed but nothing
    // routed to it, so no test could drive an activation.
    activateIfDraft: h.activateIfDraft,
  },
  // Stubbed (not the real, Mongo-backed repository): the real assertCanWriteDataLakeTags gate
  // reaches this for its grant-supersession check, and a real repository call here has no DB
  // connection to answer against and hangs the suite on a buffering timeout.
  dataLakeAccessGrantRepository: {
    listByLake: vi.fn().mockResolvedValue([]),
    listActiveByLakes: vi.fn().mockResolvedValue([]),
    listByPrincipal: vi.fn().mockResolvedValue([]),
    findGrant: vi.fn().mockResolvedValue(null),
    upsertGrant: vi.fn().mockResolvedValue({}),
    removeGrant: vi.fn().mockResolvedValue(true),
    removeAllForLake: vi.fn().mockResolvedValue(0),
  },
  fabFileChunkRepository: {},
  fabFileRepository: {
    shareable: { findUpdateAccessById: h.findUpdateAccessById },
    update: h.update,
    findById: h.findById,
    pullTagsByFabFileId: h.pullTagsByFabFileId,
    pushTagsByFabFileId: h.pushTagsByFabFileId,
    computeDataLakeStats: h.computeDataLakeStats,
    findChargeState: h.findChargeState,
    commitContentRewrite: h.commitContentRewrite,
  },
  fileTagRepository: {},
  // Retention lookup for the config-audit event. Present as real stubs rather than `{}` so the
  // resolver reads its own no-rows answer instead of failing into the floor default by accident.
  adminSettingsRepository: { findBySettingNames: h.findBySettingNames, findAll: h.findAll },
  lakeConfigChangeEventRepository: { record: h.recordConfigChange },
  sessionRepository: {},
  userRepository: {},
  withTransaction: (fn: () => Promise<unknown>) => fn(),
  User: {},
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  adminSettingsRepository: { findBySettingNames: h.findBySettingNames, findAll: h.findAll },
}));
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  lakeConfigChangeEventRepository: { record: h.recordConfigChange },
}));

vi.mock('@server/files/rebuildPassagesAfterRewrite', () => ({
  markPassagesStale: vi.fn(async () => false),
  queuePassageRebuild: vi.fn(),
}));

// Stubbed so the real one's entitlement + org-admin Mongo reads stay out of this spec; the actor
// identity still comes from req.user, never the body.
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: async (req: { user: { id: string; isAdmin?: boolean } }) => ({
    userId: req.user.id,
    isAdmin: !!req.user.isAdmin,
    userTags: [],
    organizationIds: [],
    entitlementKeys: [],
    administeredOrgIds: h.administeredOrgIds,
  }),
}));

import handler from '../index';

const LAKE = {
  id: 'lake-1',
  // Slug and prefix deliberately differ: deriving the fallback from the slug instead of the
  // lake's fileTagPrefix would otherwise pass unnoticed.
  slug: 'acme-2026',
  createdByUserId: 'u1',
  datalakeTag: 'datalake:orga:acme-2026',
  fileTagPrefix: 'acme:',
};

const META = 'datalake:orga:acme-2026';

const makeRes = () => {
  const json = vi.fn();
  const res = { json, status: vi.fn(() => ({ json })) } as never;
  return { res, json };
};

// The route 404s a non-round-tripping id before anything else runs, so the fixture id has to be
// a real 24-hex ObjectId string rather than a readable slug.
const FILE_ID = '507f1f77bcf86cd799439011';

const req = (
  body: unknown,
  id: string = FILE_ID,
  userId = 'u1',
  apiKeyInfo?: { keyId: string; scopes?: string[]; exposureCeiling?: string }
) =>
  ({
    method: 'PUT',
    user: { id: userId, isAdmin: false },
    ability: {},
    query: { id },
    body,
    apiKeyInfo,
    logger: { updateMetadata: vi.fn(), error: vi.fn(), warn: vi.fn() },
  }) as never;

const run = (body: unknown, res: unknown, id?: string) =>
  (handler as (req: unknown, res: unknown) => Promise<void>)(req(body, id), res);

const runAs = (userId: string, body: unknown, res: unknown) =>
  (handler as (req: unknown, res: unknown) => Promise<void>)(req(body, FILE_ID, userId), res);

const fabFile = (overrides: Record<string, unknown> = {}) => ({
  id: FILE_ID,
  userId: 'u1',
  fileName: 'notes.txt',
  mimeType: 'text/plain',
  moderationStatus: 'clean',
  tags: [],
  ...overrides,
});

const tagNamesOf = (callIndex = 0) => {
  const persisted = h.update.mock.calls[callIndex][0] as { tags?: { name: string }[] };
  return (persisted.tags ?? []).map(t => t.name).sort();
};

// A stateful double for the whole membership pipeline: the first `db.fabFiles.update()` is a
// real whole-array $set in production, so it has to land in the SAME store the atomic pull/push
// pair and the post-commit re-read operate on - otherwise the re-read sees a document that never
// received that write, which is the mock lying about what Mongo would actually return.
const makeStatefulFabFile = (initial: { id: string; userId: string; tags: { name: string; strength: number }[] }) => {
  const store = { ...initial, tags: [...initial.tags] };
  h.findById.mockImplementation(async () => ({ ...store, tags: [...store.tags] }));
  h.update.mockImplementation(async (doc: { tags?: { name: string; strength: number }[] }) => {
    if (doc.tags !== undefined) store.tags = [...doc.tags];
  });
  h.pullTagsByFabFileId.mockImplementation(async (_id: string, names: string[]) => {
    store.tags = store.tags.filter(t => !names.includes(t.name));
    return 1;
  });
  h.pushTagsByFabFileId.mockImplementation(async (_id: string, names: string[], strength = 0) => {
    const toAdd = names.filter(name => !store.tags.some(t => t.name === name));
    store.tags.push(...toAdd.map(name => ({ name, strength })));
    return toAdd.length;
  });
  return store;
};

describe('PUT /api/files/[id] - data-lake tags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findByDatalakeTag.mockResolvedValue(LAKE);
    h.update.mockResolvedValue(undefined);
    h.computeDataLakeStats.mockResolvedValue({ fileCount: 0, totalSizeBytes: 0, totalChunkedChars: 0 });
    h.find.mockResolvedValue([]);
  });

  it('stamps the lake prefix when the update keeps the meta-tag with no tag under that prefix', async () => {
    h.findUpdateAccessById.mockResolvedValue(fabFile({ tags: [{ name: META, strength: 1 }] }));
    makeStatefulFabFile({ id: FILE_ID, userId: 'u1', tags: [{ name: META, strength: 1 }] });
    const { res, json } = makeRes();

    await run({ tags: [{ name: META, strength: 1 }] }, res);

    // First write already carries the backfill: this lake is neither joining nor leaving, so
    // nothing runs in commit() and the array persisted here is the final state.
    expect(tagNamesOf()).toEqual(['acme:uncategorized', META]);
    expect((json.mock.calls[0][0].tags as { name: string }[]).map(t => t.name).sort()).toEqual([
      'acme:uncategorized',
      META,
    ]);
  });

  it('preserves lake membership when a whole-array write drops the meta-tag', async () => {
    h.findUpdateAccessById.mockResolvedValue(
      fabFile({
        tags: [
          { name: META, strength: 1 },
          { name: 'acme:uncategorized', strength: 1 },
        ],
      })
    );
    makeStatefulFabFile({
      id: FILE_ID,
      userId: 'u1',
      tags: [
        { name: META, strength: 1 },
        { name: 'acme:uncategorized', strength: 1 },
      ],
    });
    const { res, json } = makeRes();

    // Simulates a stale client resending a tags array fetched before this file joined the lake:
    // an empty array must never read as "leave".
    await run({ tags: [] }, res);

    expect(h.pullTagsByFabFileId).not.toHaveBeenCalled();
    expect(h.setStats).not.toHaveBeenCalled();
    expect((json.mock.calls[0][0].tags as { name: string }[]).map(t => t.name).sort()).toEqual([
      'acme:uncategorized',
      META,
    ]);
  });

  // A joining file no longer publishes a draft lake as a side effect - it only corrects
  // stats. Publishing is now the explicit, separately-audited `promoteDataLake` door.
  it("corrects a draft lake's stats on join without publishing it", async () => {
    h.findByDatalakeTag.mockResolvedValue({ ...LAKE, status: 'draft' });
    h.findUpdateAccessById.mockResolvedValue(fabFile({ tags: [] }));
    makeStatefulFabFile({ id: FILE_ID, userId: 'u1', tags: [] });
    h.computeDataLakeStats.mockResolvedValue({ fileCount: 1, totalSizeBytes: 12, totalChunkedChars: 0 });
    const { res } = makeRes();

    await run({ tags: [{ name: META, strength: 1 }] }, res);

    expect(h.setStats).toHaveBeenCalledWith('lake-1', expect.anything());
    expect(h.activateIfDraft).not.toHaveBeenCalled();
  });

  it('does not change tags and never looks a lake up when tags is omitted (a rename)', async () => {
    const previousTags = [{ name: 'notes', strength: 1 }];
    h.findUpdateAccessById.mockResolvedValue(fabFile({ tags: previousTags, filePath: 'key.txt' }));
    const { res } = makeRes();

    await run({ fileName: 'renamed.txt' }, res);

    expect(logEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({ type: FileEvents.UPDATE_FILE, metadata: { fileId: FILE_ID, fileContent: 'key.txt' } }),
      expect.anything(),
      expect.anything()
    );

    expect(h.findByDatalakeTag).not.toHaveBeenCalled();
    // The route always sends the `tags` key (see update.ts's `!== undefined` guard comment), so
    // an omitted-tags request arrives as an explicit `tags: undefined` - the repository layer's
    // $set skips an undefined field, leaving the persisted document's tags untouched. That is
    // the "does not change tags" contract this case is asserting, not literal reference equality.
    const persisted = h.update.mock.calls[0][0] as { tags?: { name: string }[] };
    expect(persisted.tags).toBeUndefined();
  });

  it('stamps nothing for a body carrying only primaryTag and no tags', async () => {
    const previousTags = [{ name: 'notes', strength: 1 }];
    h.findUpdateAccessById.mockResolvedValue(fabFile({ tags: previousTags }));
    const { res } = makeRes();

    await run({ primaryTag: META }, res);

    // primaryTag is deliberately not a membership signal: it reaches the write gate (which does
    // look the lake up, asserted below) but never the reconciler, so no stamp is minted and
    // `tags` stays untouched (explicit undefined, same as the omitted-tags rename case above).
    expect(h.findByDatalakeTag).toHaveBeenCalled();
    const persisted = h.update.mock.calls[0][0] as { tags?: { name: string }[]; primaryTag?: string | null };
    expect(persisted.tags).toBeUndefined();
    expect(persisted.primaryTag).toBe(META);
  });

  // null is "unset the primary tag"; coalescing it to undefined would drop it from the $set.
  it('persists primaryTag: null as null, not undefined', async () => {
    h.findUpdateAccessById.mockResolvedValue(fabFile({ tags: [], primaryTag: META }));
    const { res } = makeRes();

    await run({ primaryTag: null }, res);

    const persisted = h.update.mock.calls[0][0] as { primaryTag?: string | null };
    expect(persisted).toHaveProperty('primaryTag', null);
  });

  it('404s a malformed id before the lake write gate or any persistence runs', async () => {
    const { res } = makeRes();

    // 'file-not-real' is not 24 hex characters, so the guard rejects it before any lookup.
    await run({ tags: [{ name: META, strength: 1 }] }, res, 'file-not-real');

    expect(res.status).toHaveBeenCalledWith(404);
    expect(h.findByDatalakeTag).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });
});

/**
 * The route's lake-write gate, run for real against the fake repos above. `canManageLake`'s
 * org-admin rung reads `administeredOrgIds`, which a hand-built `{ userId, isAdmin }` actor does
 * not carry - so without the full `AccessContext` this PUT refuses a caller every other
 * lake-management gate in the app admits.
 */
describe('PUT /api/files/[id] - lake write authorization', () => {
  // Created by someone else and scoped to an org, so neither the creator nor the admin rung can be
  // what admits the caller.
  const ORG_LAKE = { ...LAKE, createdByUserId: 'someone-else', organizationId: 'org-1' };

  beforeEach(() => {
    vi.clearAllMocks();
    h.administeredOrgIds = [];
    h.findByDatalakeTag.mockResolvedValue(ORG_LAKE);
    h.computeDataLakeStats.mockResolvedValue({ fileCount: 0, totalSizeBytes: 0, totalChunkedChars: 0 });
    h.find.mockResolvedValue([]);
    h.findUpdateAccessById.mockResolvedValue(fabFile({ userId: 'u2' }));
    makeStatefulFabFile({ id: FILE_ID, userId: 'u2', tags: [] });
  });

  it('admits an org admin of the lake org who holds no grant and did not create it', async () => {
    h.administeredOrgIds = ['org-1'];
    const { res } = makeRes();

    await runAs('u2', { tags: [{ name: META, strength: 1 }] }, res);

    expect(h.update).toHaveBeenCalled();
    expect(tagNamesOf()).toContain(META);
  });

  it('still refuses a caller with no manage rung at all', async () => {
    const { res } = makeRes();

    await expect(runAs('u2', { tags: [{ name: META, strength: 1 }] }, res)).rejects.toThrow(
      /permission to change this data lake's files/
    );
    expect(h.update).not.toHaveBeenCalled();
  });

  // The org-admin rung joins through the same reconciler as any other caller. Joining a draft
  // lake no longer publishes it - only the explicit promote door does - so this just
  // corrects the lake's stats and touches nothing else.
  it('lets an org admin join a draft org lake without publishing it', async () => {
    h.administeredOrgIds = ['org-1'];
    h.findByDatalakeTag.mockResolvedValue({ ...ORG_LAKE, status: 'draft' });
    h.computeDataLakeStats.mockResolvedValue({ fileCount: 1, totalSizeBytes: 12, totalChunkedChars: 0 });
    const { res } = makeRes();

    await runAs('u2', { tags: [{ name: META, strength: 1 }] }, res);

    expect(h.setStats).toHaveBeenCalledWith(ORG_LAKE.id, expect.anything());
    expect(h.activateIfDraft).not.toHaveBeenCalled();
  });
});

describe('PUT /api/files/[id] - scope gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.update.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env[SCOPE_STAGING_ENV_VAR];
  });

  it('rejects a files:read-only key before any DB/service mock is touched', async () => {
    const { res } = makeRes();

    await expect(
      (handler as (req: unknown, res: unknown) => Promise<void>)(
        req({ fileName: 'renamed.txt' }, FILE_ID, 'u1', { keyId: 'k', scopes: ['files:read'] }),
        res
      )
    ).rejects.toThrow(/files:write is required/);

    expect(h.findUpdateAccessById).not.toHaveBeenCalled();
    expect(h.findByDatalakeTag).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('passes the gate for a files:write key on the happy path (rename, no tag change)', async () => {
    const previousTags = [{ name: 'notes', strength: 1 }];
    h.findUpdateAccessById.mockResolvedValue(fabFile({ tags: previousTags }));
    const { res, json } = makeRes();

    await (handler as (req: unknown, res: unknown) => Promise<void>)(
      req({ fileName: 'renamed.txt' }, FILE_ID, 'u1', { keyId: 'k', scopes: ['files:write'] }),
      res
    );

    expect(h.findByDatalakeTag).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalled();
  });

  it('refuses an MCP key a tag write, and still lets it rename', async () => {
    h.findUpdateAccessById.mockResolvedValue(fabFile({ tags: [{ name: 'notes', strength: 1 }] }));
    const mcpKey = { keyId: 'k', scopes: ['files:write'], exposureCeiling: 'private' };
    const put = (body: unknown, res: unknown) =>
      (handler as (req: unknown, res: unknown) => Promise<void>)(req(body, FILE_ID, 'u1', mcpKey), res);

    await expect(put({ tags: [{ name: 'acme-2026', strength: 1 }] }, makeRes().res)).rejects.toMatchObject({
      statusCode: 403,
      message: MCP_KEY_LAKE_JOIN_REFUSED,
    });
    await expect(put({ primaryTag: 'acme-2026' }, makeRes().res)).rejects.toMatchObject({ statusCode: 403 });
    expect(h.update).not.toHaveBeenCalled();

    const { res, json } = makeRes();
    await put({ fileName: 'renamed.txt' }, res);
    expect(json).toHaveBeenCalled();
  });

  it('honors API_KEY_SCOPE_STAGING, so a files:read-only key is not rejected by the gate', async () => {
    process.env[SCOPE_STAGING_ENV_VAR] = 'files:read,files:write';
    const previousTags = [{ name: 'notes', strength: 1 }];
    h.findUpdateAccessById.mockResolvedValue(fabFile({ tags: previousTags }));
    const { res } = makeRes();

    await (handler as (req: unknown, res: unknown) => Promise<void>)(
      req({ fileName: 'renamed.txt' }, FILE_ID, 'u1', { keyId: 'k', scopes: ['files:read'] }),
      res
    );

    expect(h.findUpdateAccessById).toHaveBeenCalled();
  });
});

const CONTENT_URL = /\/api\/files\/[^/]+\/content\?exp=\d+&sig=[A-Za-z0-9_-]{43}$/;

it('returns the stable content URL after an authorized edit without updating the private cache', async () => {
  vi.stubEnv('S3_PRESIGN_ENDPOINT', 'https://public.test');
  vi.clearAllMocks();
  const saved = fabFile({
    filePath: 'owned/notes.txt',
    fileUrl: 'http://private.test/notes',
    fileUrlExpireAt: new Date(Date.now() + 3600000),
  });
  h.findUpdateAccessById.mockResolvedValue(saved);
  h.find.mockResolvedValue([]);
  h.findByDatalakeTag.mockResolvedValue(null);
  h.signUrl.mockResolvedValue('https://public.test/notes');
  const { res, json } = makeRes();
  await run({ fileName: 'renamed.txt' }, res);
  expect(json.mock.calls[0][0].fileUrl).toMatch(CONTENT_URL);
  expect(saved.fileUrl).toBe('http://private.test/notes');
  expect(h.update).toHaveBeenCalledTimes(1);
  expect(h.update.mock.calls[0][0].fileUrl).toBeUndefined();
  expect(h.signUrl).not.toHaveBeenCalled();
});

afterEach(() => vi.unstubAllEnvs());

describe('PUT response file-read scope', () => {
  const updatedText = 'updated text';
  // Same-size replacement exercises a successful commit without changing the owner's storage counter.
  const chargeState: FabFileChargeState = {
    userId: 'u1',
    fileSize: Buffer.byteLength(updatedText),
    storageChargedAt: new Date(0),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('API_KEY_SCOPE_STAGING', '');
    vi.stubEnv('S3_PRESIGN_ENDPOINT', 'https://public.test');
    h.findUpdateAccessById.mockResolvedValue(
      fabFile({
        ...chargeState,
        filePath: 'owned/notes.txt',
        fileUrl: 'http://private.test/notes',
        fileUrlExpireAt: new Date(Date.now() + 3600000),
      })
    );
    h.findChargeState.mockResolvedValue(chargeState);
    h.commitContentRewrite.mockResolvedValue(chargeState);
    h.find.mockResolvedValue([]);
    h.findByDatalakeTag.mockResolvedValue(null);
    h.update.mockResolvedValue(undefined);
    h.signUrl.mockImplementation(async (_path, _mode, options) =>
      options.audience === 'browser' ? 'https://public.test/notes' : 'http://private.test/notes'
    );
  });

  it.each([{ fileName: 'renamed.txt' }, { fileContent: updatedText }])(
    'returns metadata without a readable URL for a write-only key: %s',
    async body => {
      const { res, json } = makeRes();
      await (handler as (req: unknown, res: unknown) => Promise<void>)(
        req(body, FILE_ID, 'u1', { keyId: 'writer', scopes: ['files:write'] }),
        res
      );
      expect(h.update).toHaveBeenCalled();
      expect(logEventSafe).toHaveBeenCalled();
      expect(json.mock.calls[0][0]).toMatchObject({ id: FILE_ID });
      expect(json.mock.calls[0][0].fileUrl).toBeUndefined();
      expect(json.mock.calls[0][0].fileUrlExpireAt).toBeUndefined();
      expect(h.signUrl.mock.calls.some(call => call[2].audience === 'browser')).toBe(false);
      if ('fileContent' in body)
        expect(h.commitContentRewrite).toHaveBeenCalledWith(FILE_ID, expect.anything(), undefined);
    }
  );

  it.each([{ info: undefined }, { info: { keyId: 'reader-writer', scopes: ['files:read', 'files:write'] } }])(
    'signs the successful edit response for an authorized reader: %s',
    async ({ info }) => {
      const { res, json } = makeRes();
      await (handler as (req: unknown, res: unknown) => Promise<void>)(
        req({ fileName: 'renamed.txt' }, FILE_ID, 'u1', info),
        res
      );
      expect(h.update).toHaveBeenCalled();
      expect(logEventSafe).toHaveBeenCalled();
      expect(json.mock.calls[0][0].fileUrl).toMatch(CONTENT_URL);
      expect(h.signUrl).not.toHaveBeenCalled();
    }
  );

  it.each([{ scopes: [] }, { scopes: undefined }, { scopes: ['files:read'] }])(
    'rejects a key without write scope before any write or response signing: %s',
    async ({ scopes }) => {
      const { res } = makeRes();
      await expect(
        (handler as (req: unknown, res: unknown) => Promise<void>)(
          req({ fileName: 'renamed.txt' }, FILE_ID, 'u1', { keyId: 'no-write', scopes }),
          res
        )
      ).rejects.toThrow('files:write');
      expect(h.update).not.toHaveBeenCalled();
      expect(h.findUpdateAccessById).not.toHaveBeenCalled();
      expect(h.signUrl).not.toHaveBeenCalled();
    }
  );

  it('honors the existing read-staging grace for a held write scope', async () => {
    vi.stubEnv('API_KEY_SCOPE_STAGING', 'files:read');
    const { res, json } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(
      req({ fileName: 'renamed.txt' }, FILE_ID, 'u1', { keyId: 'staged-reader', scopes: ['files:write'] }),
      res
    );
    expect(h.update).toHaveBeenCalled();
    expect(logEventSafe).toHaveBeenCalled();
    expect(json.mock.calls[0][0].fileUrl).toMatch(CONTENT_URL);
    expect(h.signUrl).not.toHaveBeenCalled();
  });

  it('keeps the update-access gate ahead of signing for a read/write key', async () => {
    h.findUpdateAccessById.mockResolvedValue(null);
    const { res } = makeRes();
    await expect(
      (handler as (req: unknown, res: unknown) => Promise<void>)(
        req({ fileName: 'renamed.txt' }, FILE_ID, 'u1', { keyId: 'no-access', scopes: ['files:read', 'files:write'] }),
        res
      )
    ).rejects.toThrow();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.signUrl).not.toHaveBeenCalled();
  });
});
