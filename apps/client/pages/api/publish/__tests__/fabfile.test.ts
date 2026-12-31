import { describe, it, expect, vi, beforeEach } from 'vitest';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: vi.fn() }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));

// fabfile.ts wires an Express-style handler at module load and imports server-only deps; stub them
// so we can drive the handler (default export) in isolation. @bike4mind/common is NOT mocked - the
// handler relies on the real PublishFabFileRequestSchema + SupportedFabFileMimeTypes.
const mocks = vi.hoisted(() => ({
  fileLean: vi.fn(),
  publishedFindOneLean: vi.fn(),
  publishedFindOne: vi.fn(),
  invalidatePublishCdn: vi.fn(),
  restrictDuplicatePublications: vi.fn(),
  checkPublishQuota: vi.fn(),
  findOneAndUpdate: vi.fn(),
  download: vi.fn(),
  refund: vi.fn(() => Promise.resolve()),
  consumePublishAction: vi.fn(),
}));
mocks.consumePublishAction.mockImplementation(() => Promise.resolve({ refund: mocks.refund }));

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
  FabFile: { findById: () => ({ select: () => ({ lean: mocks.fileLean }) }) },
  fabFileRepository: { findById: () => mocks.fileLean() },
  PublishedArtifact: {
    findOne: (filter: unknown) => {
      mocks.publishedFindOne(filter);
      // `select` is the lookup for a page converted into an official post.
      return { sort: () => ({ lean: mocks.publishedFindOneLean, select: () => ({ lean: async () => null }) }) };
    },
    findOneAndUpdate: mocks.findOneAndUpdate,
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
vi.mock('@server/services/publish/checkPublishQuota', () => ({ checkPublishQuota: mocks.checkPublishQuota }));
vi.mock('@bike4mind/server-utils/services/publish/invalidatePublishCdn', () => ({
  invalidatePublishCdn: mocks.invalidatePublishCdn,
  toCacheTarget: (a: { publicId: string }) => ({ publicId: a.publicId }),
}));
vi.mock('@server/services/publish/restrictDuplicatePublications', () => ({
  restrictDuplicatePublications: mocks.restrictDuplicatePublications,
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ download: mocks.download }),
}));
vi.mock('@server/services/publish/publishRateLimit', () => ({ consumePublishAction: mocks.consumePublishAction }));

import handler from '../fabfile';

const OWNER = 'owner-user-id';

type Res = {
  statusCode: number;
  body: unknown;
  status: (code: number) => Res;
  json: (obj: unknown) => Res;
};
const makeRes = (): Res => {
  const res = { statusCode: 0, body: undefined as unknown } as Res;
  res.status = (code: number) => ((res.statusCode = code), res);
  res.json = (obj: unknown) => ((res.body = obj), res);
  return res;
};
const makeReq = () => ({
  user: { id: OWNER, isAdmin: false, organizationId: null, username: 'u' },
  body: { fabFileId: 'fab1', tier: 'user', visibility: 'public' },
  logger: { info: () => {} },
});
const run = (req: unknown) => {
  const res = makeRes();
  return (handler as (req: unknown, res: unknown) => Promise<void>)(req, res).then(() => res);
};

// The renderedBody the handler snapshotted, read off the findOneAndUpdate $set.
const snapshottedBody = (): string => {
  const [, update] = mocks.findOneAndUpdate.mock.calls[0];
  return (update as { $set: { renderedBody: string } }).$set.renderedBody;
};

describe('POST /api/publish/fabfile - body sourcing (#722)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkPublishQuota.mockResolvedValue({ ok: true });
    mocks.publishedFindOneLean.mockResolvedValue(null);
    mocks.findOneAndUpdate.mockImplementation(async (_filter: unknown, update: { $set: Record<string, unknown> }) => ({
      ...update.$set,
      publicId: 'f-abc',
      slug: 'f-abc',
    }));
  });

  it('sources a text file body from S3 (filePath), not the empty file.text', async () => {
    mocks.fileLean.mockResolvedValue({
      userId: OWNER,
      moderationStatus: 'clean',
      fileName: 'notes.md',
      text: '', // "Save as Text" leaves this empty; real content is in S3
      mimeType: 'text/markdown',
      filePath: 'user/fab1/notes.md',
    });
    mocks.download.mockResolvedValue(Buffer.from('# Real content\nfrom S3', 'utf-8'));

    const res = await run(makeReq());
    expect(res.statusCode).toBe(200);
    expect(mocks.download).toHaveBeenCalledWith('user/fab1/notes.md');
    expect(snapshottedBody()).toBe('# Real content\nfrom S3');
  });

  it('falls back to file.text when the S3 download fails', async () => {
    mocks.fileLean.mockResolvedValue({
      userId: OWNER,
      moderationStatus: 'clean',
      mimeType: 'text/plain',
      text: 'already extracted text',
      filePath: 'user/fab1/x.txt',
    });
    mocks.download.mockRejectedValue(new Error('NoSuchKey'));

    const res = await run(makeReq());
    expect(res.statusCode).toBe(200);
    expect(snapshottedBody()).toBe('already extracted text');
  });

  it("counts the publish against the caller's daily allowance, by their account age", async () => {
    mocks.fileLean.mockResolvedValue({ userId: OWNER, moderationStatus: 'clean', mimeType: 'text/plain', text: 'hi' });
    const createdAt = new Date('2026-10-20T00:00:00.000Z');
    const req = makeReq();

    const res = await run({ ...req, user: { ...req.user, createdAt } });

    expect(res.statusCode).toBe(200);
    expect(mocks.consumePublishAction).toHaveBeenCalledTimes(1);
    expect(mocks.consumePublishAction).toHaveBeenCalledWith({ id: OWNER, isAdmin: false, createdAt });
  });

  it('stores the organization id of an official post in its database spelling', async () => {
    const ORG = '65a1b2c3d4e5f6071829304c';
    mocks.fileLean.mockResolvedValue({ userId: OWNER, moderationStatus: 'clean', mimeType: 'text/plain', text: 'hi' });
    const res = await run({
      ...makeReq(),
      body: {
        fabFileId: 'fab1',
        tier: 'organization',
        scopeId: ORG.toUpperCase(),
        publishedAs: 'organization',
        visibility: 'public',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ scopeId: ORG });
    expect(mocks.findOneAndUpdate.mock.calls[0][1]).toMatchObject({ $set: { scopeId: ORG } });
  });

  it('rejects a non-text (binary) file with no extracted text (415)', async () => {
    mocks.fileLean.mockResolvedValue({
      userId: OWNER,
      moderationStatus: 'clean',
      mimeType: 'application/pdf',
      text: '',
      filePath: 'user/fab1/doc.pdf',
    });

    const res = await run(makeReq());
    expect(res.statusCode).toBe(415);
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.findOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.consumePublishAction).not.toHaveBeenCalled();
  });

  it('publishes a binary file using its already-extracted text when present', async () => {
    mocks.fileLean.mockResolvedValue({
      userId: OWNER,
      moderationStatus: 'clean',
      mimeType: 'application/pdf',
      text: 'text extracted from the pdf at ingest',
      filePath: 'user/fab1/doc.pdf',
    });

    const res = await run(makeReq());
    expect(res.statusCode).toBe(200);
    // Binary bytes are never decoded as UTF-8; the pre-extracted text is used verbatim.
    expect(mocks.download).not.toHaveBeenCalled();
    expect(snapshottedBody()).toBe('text extracted from the pdf at ingest');
  });

  it('rejects a text file whose S3 object is empty and has no fallback text (422)', async () => {
    mocks.fileLean.mockResolvedValue({
      userId: OWNER,
      moderationStatus: 'clean',
      mimeType: 'text/markdown',
      text: '',
      filePath: 'user/fab1/empty.md',
    });
    mocks.download.mockResolvedValue(Buffer.from('   \n', 'utf-8')); // 0-byte/whitespace-only object

    const res = await run(makeReq());
    expect(res.statusCode).toBe(422);
    expect(mocks.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects a text file that has neither filePath nor text (422)', async () => {
    mocks.fileLean.mockResolvedValue({
      userId: OWNER,
      moderationStatus: 'clean',
      mimeType: 'text/markdown',
      text: '',
    });

    const res = await run(makeReq());
    expect(res.statusCode).toBe(422);
    expect(mocks.findOneAndUpdate).not.toHaveBeenCalled();
  });

  // Hold-until-scanned: never publish (serve) a file that has not cleared moderation.
  it('refuses to publish a file still being scanned (409)', async () => {
    mocks.fileLean.mockResolvedValue({
      userId: OWNER,
      moderationStatus: 'pending',
      mimeType: 'text/markdown',
      text: 'content',
      filePath: 'user/fab1/notes.md',
    });

    const res = await run(makeReq());
    expect(res.statusCode).toBe(409);
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses to publish a moderation-blocked file (403)', async () => {
    mocks.fileLean.mockResolvedValue({
      userId: OWNER,
      moderationStatus: 'blocked',
      mimeType: 'text/markdown',
      text: 'content',
      filePath: 'user/fab1/notes.md',
    });

    const res = await run(makeReq());
    expect(res.statusCode).toBe(403);
    expect(mocks.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('POST /api/publish/fabfile - re-publish updates the owner record in place', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkPublishQuota.mockResolvedValue({ ok: true });
    mocks.fileLean.mockResolvedValue({ userId: OWNER, moderationStatus: 'clean', mimeType: 'text/plain', text: 'hi' });
    mocks.publishedFindOneLean.mockResolvedValue({
      _id: 'row1',
      publicId: 'live1',
      slug: 'f-live1',
      tier: 'user',
      scopeId: OWNER,
      visibility: 'public',
    });
    mocks.findOneAndUpdate.mockImplementation(async (_f: unknown, update: { $set: Record<string, unknown> }) => ({
      ...update.$set,
      source: { kind: 'fabfile' },
    }));
  });

  it('switching to Private rewrites the existing owner-scoped record and purges the CDN', async () => {
    const req = makeReq();
    req.body.visibility = 'private';
    const res = await run(req);
    expect(res.statusCode).toBe(200);
    expect(mocks.publishedFindOne).toHaveBeenCalledWith(expect.objectContaining({ ownerId: OWNER }));
    const [filter, update] = mocks.findOneAndUpdate.mock.calls[0] as [unknown, { $set: Record<string, unknown> }];
    expect(filter).toEqual({ _id: 'row1', ownerId: OWNER, deletedAt: null, publishedAs: null });
    expect(update.$set).toMatchObject({ publicId: 'live1', visibility: 'private' });
    expect(mocks.invalidatePublishCdn).toHaveBeenCalledWith({ publicId: 'live1' }, expect.anything());
  });

  it('answers 409, not a duplicate-key 500, when the page is removed between lookup and write', async () => {
    mocks.findOneAndUpdate.mockImplementation(async (_f: unknown, _u: unknown, opts: { upsert?: boolean }) => {
      if (opts.upsert) throw Object.assign(new Error('E11000 duplicate key error collection'), { code: 11000 });
      return null;
    });
    const res = await run(makeReq());
    expect(res.statusCode).toBe(409);
    expect(mocks.invalidatePublishCdn).not.toHaveBeenCalled();
    // Nothing was published, so the counted action is handed back.
    expect(mocks.refund).toHaveBeenCalledTimes(1);
  });

  it('records a first publish but not a re-publish or a refused write', async () => {
    mocks.findOneAndUpdate.mockResolvedValueOnce({ publicId: 'live1', createdAt: new Date(0) });
    await run(makeReq());
    mocks.findOneAndUpdate.mockResolvedValueOnce(null);
    await run(makeReq());
    expect(recordRequestFeatureUsed).not.toHaveBeenCalled();

    mocks.publishedFindOneLean.mockResolvedValue(null);
    mocks.findOneAndUpdate.mockImplementationOnce(async () => ({ publicId: 'new1', createdAt: new Date() }));
    await run(makeReq());
    expect(recordRequestFeatureUsed).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'artifact_published');
  });

  it('narrows any older duplicate of the same file to the saved record', async () => {
    const req = makeReq();
    req.body.visibility = 'private';
    await run(req);
    expect(mocks.restrictDuplicatePublications).toHaveBeenCalledWith(
      expect.objectContaining({ publicId: 'live1', visibility: 'private' }),
      expect.anything()
    );
  });

  it('moves a Team page to Private in place instead of minting a second record', async () => {
    mocks.publishedFindOneLean.mockResolvedValue({
      _id: 'row1',
      publicId: 'live1',
      slug: 'f-live1',
      tier: 'organization',
      scopeId: 'org1',
      visibility: 'organization',
    });
    const req = makeReq();
    req.body.visibility = 'private';
    const res = await run(req);
    expect(res.statusCode).toBe(200);
    expect(mocks.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = mocks.findOneAndUpdate.mock.calls[0] as [unknown, { $set: Record<string, unknown> }];
    expect(filter).toMatchObject({ _id: 'row1' });
    expect(update.$set).toMatchObject({ publicId: 'live1', tier: 'user', scopeId: OWNER, visibility: 'private' });
    expect(mocks.checkPublishQuota).toHaveBeenCalledWith(
      expect.objectContaining({ replacing: { tier: 'organization', scopeId: 'org1', slug: 'f-live1' } })
    );
  });
});
