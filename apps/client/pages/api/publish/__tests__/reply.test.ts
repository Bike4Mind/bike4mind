import { describe, it, expect, vi, beforeEach } from 'vitest';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: vi.fn() }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));

// reply.ts wires an Express-style handler at module load and imports server-only deps; stub them
// so we can drive the handler (default export) in isolation.
const dbMocks = vi.hoisted(() => ({
  questLean: vi.fn(),
  sessionLean: vi.fn(),
  publishedFindOneLean: vi.fn(),
  publishedFindOne: vi.fn(),
  invalidatePublishCdn: vi.fn(),
  restrictDuplicatePublications: vi.fn(),
  checkPublishQuota: vi.fn(),
  findOneAndUpdate: vi.fn(),
  refund: vi.fn(() => Promise.resolve()),
  consumePublishAction: vi.fn(),
  unpublish: vi.fn(),
  questFindOne: vi.fn(),
  anyTemporarySession: vi.fn(async () => false),
}));
dbMocks.consumePublishAction.mockImplementation(() => Promise.resolve({ refund: dbMocks.refund }));

// baseApi().post(fn) returns fn, so `export default handler` IS the handler function.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    Object.assign(chain, { use: () => chain, post: (...fns: unknown[]) => fns[fns.length - 1] });
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  PERSONAL_PUBLICATION_FILTER: { publishedAs: { $ne: 'organization' } },
  projectRepository: { findAllBySessionId: async () => [] },
  Quest: {
    findOne: (filter: unknown) => {
      dbMocks.questFindOne(filter);
      return { select: () => ({ lean: dbMocks.questLean }) };
    },
  },
  Session: { findById: () => ({ select: () => ({ lean: dbMocks.sessionLean }) }) },
  sessionRepository: { findById: () => dbMocks.sessionLean() },
  PublishedArtifact: {
    findOne: (filter: unknown) => {
      dbMocks.publishedFindOne(filter);
      // `select` is the lookup for a page converted into an official post.
      return { sort: () => ({ lean: dbMocks.publishedFindOneLean, select: () => ({ lean: async () => null }) }) };
    },
    findOneAndUpdate: dbMocks.findOneAndUpdate,
  },
}));
vi.mock('@server/services/publish', () => ({
  resolveVisibility: (_tier: string, visibility?: string) => ({ ok: true, visibility: visibility ?? 'public' }),
  checkScopePermission: () => ({ ok: true }),
}));
vi.mock('@server/services/publish/publicationControl', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/services/publish/publicationControl')>()),
  mayPublishAsOrganization: async () => true,
}));
vi.mock('@server/services/publish/organizationPolicy', () => ({ assertPublicationPublicLink: vi.fn() }));
// The real settlePublication runs; its own collaborators are stubbed here.
vi.mock('@server/services/publish/checkPublishQuota', () => ({ checkPublishQuota: dbMocks.checkPublishQuota }));
vi.mock('@bike4mind/server-utils/services/publish/invalidatePublishCdn', () => ({
  invalidatePublishCdn: dbMocks.invalidatePublishCdn,
  toCacheTarget: (a: { publicId: string }) => ({ publicId: a.publicId }),
}));
vi.mock('@server/services/publish/restrictDuplicatePublications', () => ({
  restrictDuplicatePublications: dbMocks.restrictDuplicatePublications,
}));
vi.mock('@server/services/publish/publishRateLimit', () => ({ consumePublishAction: dbMocks.consumePublishAction }));
vi.mock('@bike4mind/server-utils/sessions/temporarySessionGuard', () => ({
  anyTemporarySession: dbMocks.anyTemporarySession,
}));
vi.mock('@bike4mind/server-utils/services/publish/purgeUserPublishedArtifacts', () => ({
  unpublishUserArtifactsBySource: dbMocks.unpublish,
}));

import handler, { truncateAtWord } from '../reply';

describe('truncateAtWord', () => {
  it('returns short text unchanged', () => {
    expect(truncateAtWord('short title', 120)).toBe('short title');
  });

  it('hard-cuts a single unbroken token that has no usable word boundary', () => {
    expect(truncateAtWord('x'.repeat(200), 20)).toBe(`${'x'.repeat(17)}...`);
  });
});

// Ownership is read from the parent Session (its userId), NOT the Quest - a Quest
// has no top-level userId, so reading it off the Quest silently 403s every
// non-admin (#740).
describe('POST /api/publish/reply - ownership', () => {
  const OWNER = 'owner-user-id';
  type Res = {
    statusCode: number;
    body: unknown;
    status: (code: number) => Res;
    json: (obj: unknown) => Res;
  };
  const makeRes = (): Res => {
    const res = { statusCode: 0, body: undefined as unknown } as Res;
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.json = (obj: unknown) => {
      res.body = obj;
      return res;
    };
    return res;
  };
  const makeReq = (user: Partial<{ id: string; isAdmin: boolean }>) => ({
    user: { id: OWNER, isAdmin: false, organizationId: null, username: 'u', ...user },
    body: { sessionId: 'sess1', messageId: 'msg1' },
    logger: { info: () => {} },
  });
  const run = (req: unknown) => {
    const res = makeRes();
    return (handler as (req: unknown, res: unknown) => Promise<void>)(req, res).then(() => res);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.checkPublishQuota.mockResolvedValue({ ok: true });
    dbMocks.questLean.mockResolvedValue({ _id: 'msg1', reply: 'Hello world' });
    dbMocks.sessionLean.mockResolvedValue({ _id: 'sess1', userId: OWNER });
    dbMocks.publishedFindOneLean.mockResolvedValue(null);
    dbMocks.findOneAndUpdate.mockImplementation(
      async (_filter: unknown, update: { $set: Record<string, unknown> }) => ({
        ...update.$set,
        publicId: 'abc123',
        slug: 'r-abc123',
      })
    );
  });

  it('lets a non-admin publish their OWN reply (session owner)', async () => {
    const res = await run(makeReq({ id: OWNER, isAdmin: false }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ publicId: 'abc123', url: '/p/r/abc123' });
  });

  it('records a first publish but not a re-publish or a refusal', async () => {
    dbMocks.findOneAndUpdate.mockResolvedValueOnce({ publicId: 'abc123', createdAt: new Date(0) });
    await run(makeReq({}));
    dbMocks.sessionLean.mockResolvedValueOnce({ _id: 'sess1', userId: 'someone-else' });
    await run(makeReq({}));
    expect(recordRequestFeatureUsed).not.toHaveBeenCalled();

    dbMocks.findOneAndUpdate.mockImplementationOnce(async () => ({ publicId: 'abc123', createdAt: new Date() }));
    await run(makeReq({}));
    expect(recordRequestFeatureUsed).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'artifact_published');
  });

  it('returns 403 when a non-admin is not the session owner', async () => {
    dbMocks.sessionLean.mockResolvedValue({ _id: 'sess1', userId: 'someone-else' });
    const res = await run(makeReq({ id: OWNER, isAdmin: false }));
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'You can only publish your own replies' });
  });

  it('refuses to publish a reply from a temporary session with 403 before writing anything', async () => {
    dbMocks.anyTemporarySession.mockResolvedValueOnce(true);
    const res = await run(makeReq({ id: OWNER, isAdmin: false }));
    expect(dbMocks.anyTemporarySession).toHaveBeenCalledWith(['sess1']);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'This is a temporary chat, so it cannot be published.' });
    expect(dbMocks.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('lets an admin publish a reply they do not own', async () => {
    dbMocks.sessionLean.mockResolvedValue({ _id: 'sess1', userId: 'someone-else' });
    const res = await run(makeReq({ id: OWNER, isAdmin: true }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ publicId: 'abc123' });
  });

  it('stores the ids as the database spells them, not as the request cased them', async () => {
    const ID = '65a1b2c3d4e5f60718293a4b';
    dbMocks.questLean.mockResolvedValue({ _id: ID, reply: 'Hello world' });
    dbMocks.sessionLean.mockResolvedValue({ _id: 'sess1', userId: OWNER });
    const req = makeReq({ id: OWNER });
    req.body = { sessionId: 'sess1', messageId: ID.toUpperCase() };
    const res = await run(req);
    expect(res.statusCode).toBe(200);
    expect(dbMocks.findOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        $set: expect.objectContaining({ source: { kind: 'reply', sessionId: 'sess1', messageId: ID } }),
      }),
      expect.anything()
    );
  });

  it('stores the organization id of an official post in its database spelling', async () => {
    const ORG = '65a1b2c3d4e5f6071829304c';
    const res = await run({
      ...makeReq({ id: OWNER }),
      body: {
        sessionId: 'sess1',
        messageId: 'msg1',
        tier: 'organization',
        scopeId: ORG.toUpperCase(),
        publishedAs: 'organization',
        visibility: 'public',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ scopeId: ORG });
    expect(dbMocks.findOneAndUpdate.mock.calls[0][1]).toMatchObject({ $set: { scopeId: ORG } });
  });

  it('takes the page back down when the message was deleted while the publish was in flight', async () => {
    dbMocks.questLean.mockResolvedValueOnce({ _id: 'msg1', reply: 'Hello world' }).mockResolvedValueOnce(null);
    const req = makeReq({ id: OWNER });
    const res = await run(req);
    expect(dbMocks.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(dbMocks.unpublish).toHaveBeenCalledWith(
      OWNER,
      { kind: 'replyMessage', sessionId: 'sess1', messageIds: ['msg1'] },
      { logger: req.logger }
    );
    expect(res.statusCode).toBe(404);
  });

  it('re-checks the message with the same session id the lookup matched, not the stored session id', async () => {
    dbMocks.sessionLean.mockResolvedValue({ _id: 'sess1', userId: OWNER });
    const req = makeReq({ id: OWNER });
    req.body = { sessionId: 'SESS1', messageId: 'msg1' };
    const res = await run(req);
    expect(res.statusCode).toBe(200);
    expect(dbMocks.questFindOne).toHaveBeenCalledTimes(2);
    expect(dbMocks.questFindOne).toHaveBeenNthCalledWith(1, { _id: 'msg1', sessionId: 'SESS1' });
    expect(dbMocks.questFindOne).toHaveBeenNthCalledWith(2, { _id: 'msg1', sessionId: 'SESS1' });
  });

  it('leaves the page up when the message is still live after the write', async () => {
    const res = await run(makeReq({ id: OWNER }));
    expect(res.statusCode).toBe(200);
    expect(dbMocks.unpublish).not.toHaveBeenCalled();
  });

  it('returns 404 when the parent session is missing', async () => {
    dbMocks.sessionLean.mockResolvedValue(null);
    const res = await run(makeReq({ id: OWNER, isAdmin: false }));
    expect(res.statusCode).toBe(404);
  });

  it("counts the publish against the caller's daily allowance, by their account age", async () => {
    const createdAt = new Date('2026-10-20T00:00:00.000Z');
    const req = makeReq({ id: OWNER, isAdmin: false });
    await run({ ...req, user: { ...req.user, createdAt } });
    expect(dbMocks.consumePublishAction).toHaveBeenCalledTimes(1);
    expect(dbMocks.consumePublishAction).toHaveBeenCalledWith({ id: OWNER, isAdmin: false, createdAt });
  });

  it('counts an API-key caller against the key owner, the same allowance a browser session uses', async () => {
    const req = makeReq({ id: OWNER, isAdmin: false });
    await run({ ...req, apiKeyInfo: { keyId: 'key1', scopes: [] } });
    expect(dbMocks.consumePublishAction).toHaveBeenCalledWith(expect.objectContaining({ id: OWNER }));
  });

  it('does not count a publish that was refused before it could be written', async () => {
    dbMocks.sessionLean.mockResolvedValue({ _id: 'sess1', userId: 'someone-else' });
    await run(makeReq({ id: OWNER, isAdmin: false }));
    expect(dbMocks.consumePublishAction).not.toHaveBeenCalled();
  });

  // A b4m_map fence in `renderedBody` refers to places by id only - it must resolve against a
  // snapshot of the reply's citables even after the source Quest is edited or deleted, so the
  // snapshot has to be written at publish time (#3250 follow-up).
  it('stores the reply promptMeta citables on the published artifact', async () => {
    const citables = [
      { id: 'place:1', type: 'web_url', title: 'Barr', metadata: { place: { id: '1', name: 'Barr' } } },
    ];
    dbMocks.questLean.mockResolvedValue({ _id: 'msg1', reply: 'Hello world', promptMeta: { citables } });
    await run(makeReq({ id: OWNER, isAdmin: false }));
    expect(dbMocks.findOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ $set: expect.objectContaining({ citables }) }),
      expect.anything()
    );
  });

  it('stores no citables when the reply has none', async () => {
    dbMocks.questLean.mockResolvedValue({ _id: 'msg1', reply: 'Hello world' });
    await run(makeReq({ id: OWNER, isAdmin: false }));
    expect(dbMocks.findOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ $set: expect.objectContaining({ citables: undefined }) }),
      expect.anything()
    );
  });
});

// Reopening Publish & Share on a published answer and picking Private must act on the link the
// owner already handed out: one record per owner+reply, rewritten in place, CDN purged.
describe('POST /api/publish/reply - re-publish updates the owner record in place', () => {
  const OWNER = 'owner-user-id';
  const EXISTING = {
    _id: 'row1',
    publicId: 'live123',
    slug: 'r-live123',
    tier: 'user',
    scopeId: OWNER,
    visibility: 'public',
  };
  type Res = { statusCode: number; body: unknown; status: (c: number) => Res; json: (o: unknown) => Res };
  const makeRes = (): Res => {
    const res = { statusCode: 0, body: undefined as unknown } as Res;
    res.status = (c: number) => ((res.statusCode = c), res);
    res.json = (o: unknown) => ((res.body = o), res);
    return res;
  };
  const run = (user: { id: string; isAdmin?: boolean }, body: Record<string, unknown> = {}) => {
    const res = makeRes();
    const req = {
      user: { isAdmin: false, organizationId: null, username: 'u', ...user },
      body: { sessionId: 'sess1', messageId: 'msg1', ...body },
      logger: { info: () => {}, warn: () => {} },
    };
    return (handler as (req: unknown, res: unknown) => Promise<void>)(req, res).then(() => res);
  };
  const upsertCall = () =>
    dbMocks.findOneAndUpdate.mock.calls[0] as [Record<string, unknown>, { $set: Record<string, unknown> }];

  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.checkPublishQuota.mockResolvedValue({ ok: true });
    dbMocks.questLean.mockResolvedValue({ _id: 'msg1', reply: 'Hello world' });
    dbMocks.sessionLean.mockResolvedValue({ _id: 'sess1', userId: OWNER });
    // Only the owner has a publication of this reply.
    dbMocks.publishedFindOne.mockImplementation(() => undefined);
    dbMocks.publishedFindOneLean.mockImplementation(async () => {
      const filter = dbMocks.publishedFindOne.mock.calls.at(-1)?.[0] as { ownerId?: string } | undefined;
      return filter?.ownerId === OWNER ? EXISTING : null;
    });
    dbMocks.findOneAndUpdate.mockImplementation(
      async (_filter: unknown, update: { $set: Record<string, unknown> }) => ({
        ...update.$set,
        source: { kind: 'reply' },
      })
    );
  });

  it('switching to Private rewrites the existing record and keeps its link', async () => {
    const res = await run({ id: OWNER }, { visibility: 'private' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ publicId: 'live123', url: '/p/r/live123', visibility: 'private' });
    const [filter, update] = upsertCall();
    expect(filter).toEqual({ _id: 'row1', ownerId: OWNER, deletedAt: null, publishedAs: null });
    expect(update.$set).toMatchObject({ publicId: 'live123', visibility: 'private', tier: 'user', scopeId: OWNER });
  });

  it('purges the CDN when a public page is downgraded, so the public copy stops serving', async () => {
    await run({ id: OWNER }, { visibility: 'private' });
    expect(dbMocks.invalidatePublishCdn).toHaveBeenCalledWith({ publicId: 'live123' }, expect.anything());
  });

  it('narrows any older duplicate of the same reply to the saved record', async () => {
    await run({ id: OWNER }, { visibility: 'private' });
    expect(dbMocks.restrictDuplicatePublications).toHaveBeenCalledWith(
      expect.objectContaining({ publicId: 'live123', visibility: 'private' }),
      expect.anything()
    );
  });

  it('answers 409, not a duplicate-key 500, when the page is removed between lookup and write', async () => {
    // Models the store: the row is soft-deleted, so the in-place filter matches nothing, and an
    // upsert would re-insert the same _id over it.
    dbMocks.findOneAndUpdate.mockImplementation(async (_f: unknown, _u: unknown, opts: { upsert?: boolean }) => {
      if (opts.upsert) throw Object.assign(new Error('E11000 duplicate key error collection'), { code: 11000 });
      return null;
    });
    const res = await run({ id: OWNER }, { visibility: 'private' });
    expect(res.statusCode).toBe(409);
    expect(dbMocks.restrictDuplicatePublications).not.toHaveBeenCalled();
    // Nothing was published, so the counted action is handed back.
    expect(dbMocks.refund).toHaveBeenCalledTimes(1);
  });

  it('does not purge when nothing public was or is being served', async () => {
    dbMocks.publishedFindOneLean.mockResolvedValue(null);
    await run({ id: OWNER }, { visibility: 'private' });
    expect(dbMocks.invalidatePublishCdn).not.toHaveBeenCalled();
  });

  it('moves a Team page to Private in place instead of minting a second record', async () => {
    dbMocks.publishedFindOneLean.mockResolvedValue({
      ...EXISTING,
      tier: 'organization',
      scopeId: 'org1',
      visibility: 'organization',
    });
    await run({ id: OWNER }, { visibility: 'private' });
    expect(dbMocks.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = upsertCall();
    expect(filter).toMatchObject({ _id: 'row1' });
    expect(update.$set).toMatchObject({ publicId: 'live123', tier: 'user', scopeId: OWNER, visibility: 'private' });
  });

  it("frees the row's OLD Team tier and scope in the quota check, not the requested ones", async () => {
    dbMocks.publishedFindOneLean.mockResolvedValue({ ...EXISTING, tier: 'organization', scopeId: 'org1' });
    await run({ id: OWNER }, { visibility: 'private' });
    expect(dbMocks.checkPublishQuota).toHaveBeenCalledWith(
      expect.objectContaining({ replacing: { tier: 'organization', scopeId: 'org1', slug: 'r-live123' } })
    );
  });

  it('looks up the existing publication by the CALLER as owner, never across users', async () => {
    await run({ id: OWNER });
    expect(dbMocks.publishedFindOne).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: OWNER, 'source.messageId': 'msg1', deletedAt: null })
    );
  });

  it('an admin publishing the same reply never touches the owner record', async () => {
    const res = await run({ id: 'admin-id', isAdmin: true }, { visibility: 'private' });
    expect(res.statusCode).toBe(200);
    expect(dbMocks.publishedFindOne).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'admin-id' }));
    const [filter, update] = upsertCall();
    expect(filter).not.toHaveProperty('_id');
    expect(filter).toMatchObject({ tier: 'user', scopeId: 'admin-id' });
    expect(update.$set.publicId).not.toBe('live123');
    expect(dbMocks.invalidatePublishCdn).not.toHaveBeenCalled();
  });

  it('a different non-admin user cannot publish (and so cannot change) the owner reply', async () => {
    const res = await run({ id: 'intruder' }, { visibility: 'private' });
    expect(res.statusCode).toBe(403);
    expect(dbMocks.publishedFindOne).not.toHaveBeenCalled();
    expect(dbMocks.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
