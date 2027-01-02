import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import type { McpConfirmation } from '@bike4mind/database';
import { ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import {
  BadRequestError,
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  ForbiddenError,
  PUBLISH_LIMITS,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
} from '@bike4mind/common';

const m = vi.hoisted(() => ({
  findOne: vi.fn(),
  findOneAndUpdate: vi.fn(),
  download: vi.fn(),
  upload: vi.fn(),
  scope: vi.fn(),
  quota: vi.fn(),
  refund: vi.fn(),
  policy: vi.fn(),
  liveTokens: vi.fn(),
  createConfirmation: vi.fn(),
  deleteFile: vi.fn(),
  anyTemporarySession: vi.fn(),
  audience: vi.fn(),
}));

const recordListing = vi.hoisted(() => vi.fn());
vi.mock('@server/services/publish/formerAddress', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/services/publish/formerAddress')>()),
  findPostByFormerAddress: async () => null,
  resolveAddressUse: async () => ({ kind: 'ordinary' }),
}));
vi.mock('@bike4mind/server-utils/services/publish/exploreListingLog', () => ({
  recordExploreListingChange: recordListing,
}));
vi.mock('@bike4mind/server-utils/sessions/temporarySessionGuard', () => ({
  anyTemporarySession: m.anyTemporarySession,
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({
    download: m.download,
    upload: m.upload,
    delete: m.deleteFile,
  }),
}));
vi.mock('@bike4mind/database', () => ({
  PublishedArtifact: {
    // Drops the gate's fields a query does not select, so a field dropped from a projection fails a test.
    findOne: () => ({
      select: (fields: string) => ({ lean: () => Promise.resolve(m.findOne()).then(doc => projectGated(doc, fields)) }),
    }),
    updateOne: () => Promise.resolve({ matchedCount: 1 }),
    findOneAndUpdate: (...a: unknown[]) => Promise.resolve(m.findOneAndUpdate(...a)),
  },
  liveShareTokens: (...a: unknown[]) => m.liveTokens(...a),
  mcpConfirmationRepository: { create: (...a: unknown[]) => m.createConfirmation(...a) },
  Organization: {
    findById: (id: string) => ({ select: () => ({ lean: async () => ({ name: id === 'org_a' ? 'Atlas' : 'Acme' }) }) }),
  },
}));
const GATED_FIELDS = [
  'ownerId',
  'ownerOnly',
  'visibility',
  'organizationId',
  'commentPolicy',
  'embedOrigins',
  'gatedToGroupId',
  'agentUpdatePermission',
];
function projectGated(doc: unknown, fields: string): unknown {
  if (!doc || typeof doc !== 'object') return doc;
  const selected = new Set(fields.split(/\s+/));
  return Object.fromEntries(Object.entries(doc).filter(([k]) => !GATED_FIELDS.includes(k) || selected.has(k)));
}
vi.mock('@server/services/publish/organizationPolicy', () => ({
  assertPublicationPublicLink: (...a: unknown[]) => m.policy(...a),
}));
vi.mock('@server/services/publish/exploreAccess', () => ({ isExploreOpenTo: async () => true }));
vi.mock('@server/services/publish/organizationAudience', () => ({ organizationAudience: m.audience }));
vi.mock('@server/services/publish/checkPublishQuota', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, checkPublishQuota: (...a: unknown[]) => m.quota(...a) };
});
vi.mock('@server/services/publish', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    checkScopePermission: (...a: unknown[]) => m.scope(...a),
    checkPublishQuota: (...a: unknown[]) => m.quota(...a),
    consumePublishAction: async () => ({ refund: m.refund }),
    mintDraftUploadUrl: async ({ key }: { key: string }) => ({ url: `https://upload.test/${key}`, method: 'PUT' }),
    buildPublishS3KeyPrefix: () => 'user/owner1/art/',
    buildPublishUrlPath: () => '/p/u/owner1/art',
    invalidatePublishCdn: () => undefined,
    toCacheTarget: () => ({}),
  };
});

import { createBundleUpload, finalizeBundle, toLegacyPublishErrorResponse } from './publishBundle';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const user = { id: 'owner1', isAdmin: false, organizationId: null };
const html = { path: 'index.html', size: 10, mimeType: 'text/html' };
const baseUpload = {
  user,
  logger,
  tier: 'user' as const,
  scopeId: 'owner1',
  slug: 'art',
  title: 'T',
  files: [html],
};

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
// Shaped like S3 GetObject's missing-object error, which isNoSuchKeyError recognizes.
const noSuchKey = () => Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
const codeOf = (err: unknown) => (err as { additionalInfo?: { errorCode?: string } }).additionalInfo?.errorCode;
const failure = async (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error & { statusCode: number }
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.audience.mockImplementation(async (page: { tier: string; visibility: string }) => ({
    ok: true,
    organizationId: page.visibility === 'organization' && page.tier !== 'organization' ? 'org_owner' : null,
  }));
  m.findOne.mockReset().mockReturnValue(null);
  m.findOneAndUpdate.mockReset().mockReturnValue({ visibility: 'private', publicId: 'pub1' });
  m.download.mockReset();
  m.upload.mockReset().mockResolvedValue(undefined);
  m.scope.mockReset().mockResolvedValue({ ok: true });
  m.quota.mockReset().mockResolvedValue({ ok: true });
  m.policy.mockReset().mockResolvedValue(undefined);
  m.liveTokens.mockReset().mockReturnValue([]);
  m.deleteFile.mockReset().mockResolvedValue(undefined);
  m.anyTemporarySession.mockReset().mockResolvedValue(false);
});

const credential = { billingOrganizationId: 'key-org' };

describe('createBundleUpload', () => {
  it('writes the draft manifest and returns the draft id with one target per file', async () => {
    const out = await createBundleUpload(baseUpload);
    expect(out.uploadUrls.map(u => u.path)).toEqual(['index.html']);
    expect(out.uploadUrls[0].url).toContain(`drafts/${out.draftId}/index.html`);
    const [body, key] = m.upload.mock.calls[0] as [Buffer, string];
    expect(key).toBe(`drafts/${out.draftId}/_manifest.json`);
    expect(JSON.parse(body.toString())).toMatchObject({ createdBy: 'owner1', slug: 'art', visibility: 'private' });
  });

  it.each([
    ['too_many_files', { files: Array.from({ length: PUBLISH_LIMITS.maxFiles + 1 }, () => html) }],
    ['invalid_file_path', { files: [html, { path: '../x', size: 1, mimeType: 'text/html' }] }],
    ['file_too_large', { files: [{ ...html, size: PUBLISH_LIMITS.maxFileBytes + 1 }] }],
    ['disallowed_mime_type', { files: [html, { path: 'a.exe', size: 1, mimeType: 'application/x-msdownload' }] }],
    ['missing_index_html', { files: [{ ...html, path: 'home.html' }] }],
  ])('rejects with %s (400)', async (errorCode, over) => {
    const err = await failure(createBundleUpload({ ...baseUpload, ...over }));
    expect(err?.statusCode).toBe(400);
    expect(codeOf(err)).toBe(errorCode);
    expect(toLegacyPublishErrorResponse(err)?.body).toEqual({ error: err!.message });
  });

  it('rejects an oversized bundle with bundle_too_large', async () => {
    const per = PUBLISH_LIMITS.maxFileBytes;
    const n = Math.ceil(PUBLISH_LIMITS.maxBundleBytes / per) + 1;
    const files = [
      html,
      ...Array.from({ length: n }, (_, i) => ({ path: `f${i}.png`, size: per, mimeType: 'image/png' })),
    ];
    const err = await failure(createBundleUpload({ ...baseUpload, files }));
    expect(['bundle_too_large', 'too_many_files']).toContain(codeOf(err));
  });

  it('maps a scope denial to scope_not_permitted with its status', async () => {
    m.scope.mockResolvedValue({ ok: false, status: 403, error: 'nope' });
    const err = await failure(createBundleUpload(baseUpload));
    expect(err?.statusCode).toBe(403);
    expect(codeOf(err)).toBe('scope_not_permitted');
  });

  it('rejects a bad visibility override with invalid_override', async () => {
    const err = await failure(createBundleUpload({ ...baseUpload, visibility: 'project' }));
    expect(err?.statusCode).toBe(400);
    expect(codeOf(err)).toBe('invalid_override');
    expect(toLegacyPublishErrorResponse(err)?.body).toMatchObject({ code: 'invalid_override' });
  });

  it('rejects a republish by a non-owner with slug_owned_by_other (403)', async () => {
    m.findOne.mockReturnValue({ ownerId: 'someone-else' });
    const err = await failure(createBundleUpload(baseUpload));
    expect(err?.statusCode).toBe(403);
    expect(codeOf(err)).toBe('slug_owned_by_other');
  });

  it('carries the quota code and details', async () => {
    const details = { scope: 'user', limit: 1, current: 1, attempted: 1 };
    m.quota.mockResolvedValue({ ok: false, status: 413, code: 'quota_bytes_exceeded', error: 'full', details });
    const err = await failure(createBundleUpload(baseUpload));
    expect(err?.statusCode).toBe(413);
    expect(toLegacyPublishErrorResponse(err)?.body).toEqual({
      error: 'full',
      code: 'quota_bytes_exceeded',
      details,
    });
  });

  it('checks a key publish against the owner and the credential, and writes no draft when refused', async () => {
    m.policy.mockRejectedValueOnce(new Error('blocked'));
    await expect(createBundleUpload({ ...baseUpload, visibility: 'public', credential })).rejects.toThrow('blocked');
    expect(m.policy).toHaveBeenCalledWith(expect.objectContaining({ tier: 'user', ownerId: 'owner1', credential }));
    expect(m.policy.mock.calls[0][0]).not.toHaveProperty('user');
    expect(m.upload).not.toHaveBeenCalled();
  });

  it("checks an admin key republishing another user's slug against that page owner", async () => {
    m.findOne.mockReturnValue({ ownerId: 'page-owner' });
    await createBundleUpload({ ...baseUpload, user: { ...user, isAdmin: true }, visibility: 'public', credential });
    expect(m.policy).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'page-owner', credential }));
  });

  describe('over an owner-only page', () => {
    beforeEach(() => m.findOne.mockReturnValue({ ownerId: 'owner1', ownerOnly: true }));

    it.each([{ visibility: 'public' as const }, { visibility: 'organization' as const }, { gatedToGroupId: 'g1' }])(
      'refuses %o before issuing a draft',
      async over => {
        const err = await failure(createBundleUpload({ ...baseUpload, ...over }));
        expect(err?.statusCode).toBe(400);
        expect(toLegacyPublishErrorResponse(err)?.body).toMatchObject({ code: 'page_owner_only' });
        expect(m.upload).not.toHaveBeenCalled();
      }
    );

    it('refuses a private republish by an admin before issuing a draft', async () => {
      const err = await failure(createBundleUpload({ ...baseUpload, user: { ...user, id: 'admin1', isAdmin: true } }));
      expect(err?.statusCode).toBe(403);
      expect(codeOf(err)).toBe('slug_owned_by_other');
      expect(m.upload).not.toHaveBeenCalled();
    });

    it('accepts a private republish', async () => {
      expect((await createBundleUpload(baseUpload)).uploadUrls).toHaveLength(1);
    });
  });

  describe('create only', () => {
    const admin = { ...user, isAdmin: true };

    it("answers 409 slug_taken on an address another user's page has, though the caller may manage it", async () => {
      m.findOne.mockReturnValue({ ownerId: 'colleague' });
      const err = await failure(createBundleUpload({ ...baseUpload, user: admin, createOnly: true }));
      expect(err?.statusCode).toBe(409);
      expect(codeOf(err)).toBe('slug_taken');
      expect(m.upload).not.toHaveBeenCalled();
      expect(m.quota).not.toHaveBeenCalled();
    });

    it('carries the flag on the draft of a free address, and leaves it off otherwise', async () => {
      await createBundleUpload({ ...baseUpload, createOnly: true });
      await createBundleUpload(baseUpload);
      const drafts = m.upload.mock.calls.map(c => JSON.parse((c[0] as Buffer).toString()));
      expect(drafts[0]).toMatchObject({ createOnly: true });
      expect(drafts[1]).not.toHaveProperty('createOnly');
    });
  });

  it('refunds the publish action when the draft cannot be written', async () => {
    m.upload.mockRejectedValue(new Error('s3 down'));
    await expect(createBundleUpload(baseUpload)).rejects.toThrow('s3 down');
    expect(m.refund).toHaveBeenCalledTimes(1);
  });

  describe('incremental republish', () => {
    const page = {
      ownerId: 'owner1',
      sha256Index: sha('v1'),
      manifest: [
        { path: 'index.html', size: 2, mimeType: 'text/html', sha256: sha('v1') },
        { path: 'app.js', size: 5, mimeType: 'application/javascript', sha256: sha('app') },
      ],
    };
    const js = { path: 'app.js', size: 7, mimeType: 'application/javascript' };
    const draftOf = () => JSON.parse((m.upload.mock.calls[0][0] as Buffer).toString());

    it('mints a target only for the changed file and carries keep and base on the draft', async () => {
      m.findOne.mockReturnValue(page);
      const keep = [{ path: 'index.html', sha256: sha('v1') }];
      const out = await createBundleUpload({ ...baseUpload, files: [js], keep, baseSha256Index: sha('v1') });
      expect(out.uploadUrls.map(u => u.path)).toEqual(['app.js']);
      expect(draftOf()).toMatchObject({ keep, baseSha256Index: sha('v1'), files: [js] });
      expect(m.quota.mock.calls[0][0].incoming).toMatchObject({ bytes: 9, fileCount: 2 });
    });

    it('answers 409 base_version_mismatch on a stale base before the action is consumed', async () => {
      m.findOne.mockReturnValue(page);
      const err = await failure(createBundleUpload({ ...baseUpload, baseSha256Index: sha('old') }));
      expect(err?.statusCode).toBe(409);
      expect(codeOf(err)).toBe('base_version_mismatch');
      expect(m.upload).not.toHaveBeenCalled();
      expect(m.quota).not.toHaveBeenCalled();
    });

    it('answers 409 when keep names a page that does not exist', async () => {
      const keep = [{ path: 'index.html', sha256: sha('v1') }];
      const err = await failure(createBundleUpload({ ...baseUpload, files: [js], keep, baseSha256Index: sha('v1') }));
      expect(err?.statusCode).toBe(409);
      expect(codeOf(err)).toBe('base_version_mismatch');
    });

    it('answers 422 keep_mismatch for a path or sha not in the current version', async () => {
      m.findOne.mockReturnValue(page);
      const keep = [{ path: 'app.js', sha256: sha('other') }];
      const err = await failure(createBundleUpload({ ...baseUpload, keep, baseSha256Index: sha('v1') }));
      expect(err?.statusCode).toBe(422);
      expect(codeOf(err)).toBe('keep_mismatch');
      expect(m.upload).not.toHaveBeenCalled();
      expect(m.quota).not.toHaveBeenCalled();
    });

    it('resolves file sources for size and MIME and mints no target for them', async () => {
      const resolve = vi.fn().mockResolvedValue({ mimeType: 'image/png', size: 4, read: vi.fn() });
      const out = await createBundleUpload({
        ...baseUpload,
        fileSources: { resolve, entries: [{ path: 'logo.png', fileId: 'f1' }] },
      });
      expect(resolve).toHaveBeenCalledWith('f1');
      expect(out.uploadUrls.map(u => u.path)).toEqual(['index.html']);
      expect(draftOf().fileSources).toEqual([{ path: 'logo.png', fileId: 'f1' }]);
    });

    it('refuses an unreadable file source and a disallowed MIME', async () => {
      const entries = [{ path: 'logo.png', fileId: 'f1' }];
      const gone = vi
        .fn()
        .mockRejectedValue(new NotFoundError('File not found', { errorCode: 'file_source_not_found' }));
      expect(
        codeOf(await failure(createBundleUpload({ ...baseUpload, fileSources: { resolve: gone, entries } })))
      ).toBe('file_source_not_found');
      const exe = vi.fn().mockResolvedValue({ mimeType: 'application/x-msdownload', size: 1, read: vi.fn() });
      expect(codeOf(await failure(createBundleUpload({ ...baseUpload, fileSources: { resolve: exe, entries } })))).toBe(
        'disallowed_mime_type'
      );
    });

    it('omits the comment policy from the draft when the request does', async () => {
      await createBundleUpload(baseUpload);
      expect(draftOf()).not.toHaveProperty('commentPolicy');
    });
  });
});

describe('finalizeBundle', () => {
  const DRAFT_ID = '33333333-3333-4333-8333-333333333333';
  const page = '<!doctype html><html lang="en"><head><title>x</title></head><body><h1>Hi</h1></body></html>';
  const manifest = (over: Record<string, unknown> = {}) => ({
    draftId: DRAFT_ID,
    createdAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'owner1',
    tier: 'user',
    scopeId: 'owner1',
    slug: 'art',
    title: 'T',
    visibility: 'private',
    source: { kind: 'bundle' },
    files: [{ path: 'index.html', size: 1, mimeType: 'text/html' }],
    ...over,
  });
  const setDraft = (man: Record<string, unknown>, index = page) =>
    m.download.mockImplementation((key: string) =>
      key.endsWith('_manifest.json')
        ? Promise.resolve(Buffer.from(JSON.stringify(man)))
        : Promise.resolve(Buffer.from(index))
    );
  const run = (over: Partial<Parameters<typeof finalizeBundle>[0]> = {}) =>
    finalizeBundle({ user, logger, draftId: DRAFT_ID, ...over });

  it('promotes the draft and returns the page identity', async () => {
    setDraft(manifest());
    const out = await run();
    expect(out).toMatchObject({
      publicId: 'pub1',
      url: '/p/u/owner1/art',
      tier: 'user',
      scopeId: 'owner1',
      slug: 'art',
      visibility: 'private',
    });
    expect(m.upload.mock.calls.some(c => String(c[1]) === 'user/owner1/art/index.html')).toBe(true);
    expect(m.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('reports a first publish when no page holds the address', async () => {
    setDraft(manifest());
    expect((await run()).firstPublish).toBe(true);
  });

  it('reports an overwrite of an existing page', async () => {
    setDraft(manifest());
    m.findOne.mockReturnValue({ publicId: 'p', ownerId: 'owner1', publishedAt: new Date(), size: {} });
    expect((await run()).firstPublish).toBe(false);
  });

  it.each([
    ['user-bound', { tier: 'user', scopeId: 'owner1' }],
    ['tier-bound', { tier: 'organization', scopeId: 'org1' }],
    ['source-bound', { tier: 'user', scopeId: 'owner1', source: { kind: 'bundle', artifactId: 'art1' } }],
  ])('checks a %s key publish against the owner and the credential', async (_, binding) => {
    setDraft(manifest({ visibility: 'public', ...binding }));
    await run({ credential });
    expect(m.policy).toHaveBeenCalledWith(expect.objectContaining({ ...binding, ownerId: 'owner1', credential }));
  });

  it("checks an admin key finalizing onto another user's page against that page owner", async () => {
    setDraft(manifest({ visibility: 'public' }));
    m.findOne.mockReturnValue({ publicId: 'p', ownerId: 'page-owner', publishedAt: new Date(), size: {} });
    await run({ user: { ...user, isAdmin: true }, credential });
    expect(m.policy).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'page-owner', credential }));
  });

  it('records the org a personal page published at organization visibility is shared with', async () => {
    setDraft(manifest({ visibility: 'organization' }));
    await run();
    expect(m.audience).toHaveBeenCalledWith({
      tier: 'user',
      visibility: 'organization',
      ownerId: 'owner1',
      current: null,
    });
    const set = (m.findOneAndUpdate.mock.calls[0][1] as { $set: Record<string, unknown> }).$set;
    expect(set).toMatchObject({ visibility: 'organization', organizationId: 'org_owner' });
  });

  it('keeps the org of a republished page that is already organization-visible, under its owner', async () => {
    setDraft(manifest({ visibility: 'organization' }));
    m.findOne.mockReturnValue({
      publicId: 'p',
      ownerId: 'page-owner',
      publishedAt: new Date(),
      size: {},
      visibility: 'organization',
      organizationId: 'org_a',
    });
    await run({ user: { ...user, isAdmin: true } });
    expect(m.audience).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'page-owner', current: 'org_a' }));
  });

  it('refuses organization visibility with 400 invalid_override when the owner has no org, writing nothing', async () => {
    m.audience.mockResolvedValueOnce({ ok: false, code: 'invalid_override', error: 'no org' });
    setDraft(manifest({ visibility: 'organization' }));
    const err = await failure(run());
    expect(err?.statusCode).toBe(400);
    expect(codeOf(err)).toBe('invalid_override');
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('answers 409 slug_taken when a create-only draft finds a page that appeared after the upload', async () => {
    setDraft(manifest({ createOnly: true }));
    m.findOne.mockReturnValue({ publicId: 'p', ownerId: 'page-owner', publishedAt: new Date(), size: {} });
    const err = await failure(run({ user: { ...user, isAdmin: true } }));
    expect(err?.statusCode).toBe(409);
    expect(codeOf(err)).toBe('slug_taken');
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
  });

  // An MCP finalize hold refunds only while this manifest exists (executeMcpConfirmation refundAllowance).
  it('deletes the draft manifest first, and awaits it before resolving', async () => {
    setDraft(manifest());
    let release!: () => void;
    m.deleteFile.mockImplementation((key: string) =>
      key.endsWith('_manifest.json') ? new Promise<void>(r => (release = r)) : Promise.resolve()
    );
    let settled = false;
    const done = run().then(() => (settled = true));

    await vi.waitFor(() => expect(m.deleteFile).toHaveBeenCalledWith(`drafts/${DRAFT_ID}/_manifest.json`));
    await new Promise(r => setTimeout(r, 10));
    expect(settled).toBe(false);
    expect(m.deleteFile.mock.calls[0][0]).toBe(`drafts/${DRAFT_ID}/_manifest.json`);

    release();
    await done;
    expect(settled).toBe(true);
  });

  describe('over an owner-only page', () => {
    beforeEach(() =>
      m.findOne.mockReturnValue({
        publicId: 'pub1',
        ownerId: 'owner1',
        ownerOnly: true,
        visibility: 'private',
        publishedAt: new Date(),
        size: { totalBytes: 1, fileCount: 1 },
      })
    );

    it.each([{ visibility: 'public' }, { visibility: 'organization' }, { gatedToGroupId: 'g1' }])(
      'refuses a draft with %o and promotes nothing',
      async over => {
        setDraft(manifest(over));
        const err = await failure(run());
        expect(err?.statusCode).toBe(400);
        expect(codeOf(err)).toBe('page_owner_only');
        expect(m.upload).not.toHaveBeenCalled();
        expect(m.findOneAndUpdate).not.toHaveBeenCalled();
      }
    );

    it('refuses a private draft by an admin and promotes nothing', async () => {
      setDraft(manifest());
      const err = await failure(run({ user: { ...user, id: 'admin1', isAdmin: true } }));
      expect(err?.statusCode).toBe(403);
      expect(codeOf(err)).toBe('slug_owned_by_other');
      expect(m.upload).not.toHaveBeenCalled();
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('republishes privately and leaves the marker as it is', async () => {
      setDraft(manifest());
      await run();
      const [, update] = m.findOneAndUpdate.mock.calls[0] as [unknown, { $set: Record<string, unknown> }];
      expect(update.$set).not.toHaveProperty('ownerOnly');
    });
  });

  describe('a page with live share links', () => {
    const shared = { publicId: 'p', ownerId: 'page-owner', publishedAt: new Date(), size: {}, shareTokens: [{}] };
    beforeEach(() => {
      setDraft(manifest({ visibility: 'private' }));
      m.findOne.mockReturnValue(shared);
      m.liveTokens.mockReturnValue([{}]);
    });

    it('checks new content against the page owner and the credential', async () => {
      await run({ user: { ...user, isAdmin: true }, credential });
      expect(m.liveTokens).toHaveBeenCalledWith(shared);
      expect(m.policy).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'page-owner', credential }));
    });

    it('promotes nothing when the policy refuses', async () => {
      m.policy.mockRejectedValueOnce(new Error('blocked'));
      await expect(run({ user: { ...user, isAdmin: true }, credential })).rejects.toThrow('blocked');
      expect(m.upload).not.toHaveBeenCalled();
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  it('passes no credential for a session finalize', async () => {
    setDraft(manifest({ visibility: 'public' }));
    await run();
    expect(m.policy).toHaveBeenCalledWith(expect.objectContaining({ credential: undefined }));
  });

  describe('under an exposure ceiling', () => {
    const key = (exposureCeiling: string, extra: Record<string, unknown> = {}) =>
      ({ billingOrganizationId: null, keyId: 'k1', exposureCeiling, ...extra }) as never;

    beforeEach(() => {
      vi.stubEnv('APP_URL', 'https://app.test');
      m.createConfirmation.mockResolvedValue({ _id: 'conf-1', expiresAt: new Date('2026-01-01T01:00:00Z') });
      setDraft(manifest({ visibility: 'public', allowanceActionId: 'act-1' }));
    });

    it('holds a publish above the ceiling, freezing the file hashes and the upload allowance', async () => {
      const err = await failure(run({ credential: key('organization') }));
      expect(err).toMatchObject({
        statusCode: 202,
        additionalInfo: { status: 'needs_confirmation', confirmation_id: 'conf-1' },
      });
      expect(m.createConfirmation).toHaveBeenCalledTimes(1);
      const [pending] = m.createConfirmation.mock.calls[0] as [Record<string, Record<string, unknown>>];
      expect(pending).toMatchObject({ operation: 'finalize', credentialKeyId: 'k1', allowanceActionId: 'act-1' });
      expect(pending.frozen).toMatchObject({
        params: { draftId: DRAFT_ID },
        visibility: 'public',
        files: [{ path: 'index.html', sha256: sha(page) }],
      });
      expect(m.upload).not.toHaveBeenCalled();
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('names and freezes the organization an organization publish shares the page with', async () => {
      setDraft(manifest({ visibility: 'organization', allowanceActionId: 'act-1' }));
      expect(await failure(run({ credential: key('private') }))).toMatchObject({ statusCode: 202 });
      const [pending] = m.createConfirmation.mock.calls[0] as [Record<string, Record<string, unknown>>];
      expect(pending.frozen).toMatchObject({ visibility: 'organization', organizationId: 'org_owner' });
      expect(pending.summary).toMatchObject({ to: 'organization', to_organization: 'Acme' });
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('publishes within the ceiling without asking', async () => {
      await run({ credential: key('public') });
      expect(m.createConfirmation).not.toHaveBeenCalled();
      expect(m.findOneAndUpdate).toHaveBeenCalledTimes(1);
    });

    it('replays an organization move only while both confirmed organizations still match', async () => {
      const existing = {
        publicId: 'pub1',
        ownerId: 'owner1',
        visibility: 'organization',
        organizationId: 'org_a',
      };
      setDraft(manifest({ visibility: 'organization', allowanceActionId: 'act-1' }));
      m.findOne.mockReturnValue(existing);

      await expect(run({ credential: key('private') })).rejects.toMatchObject({ statusCode: 202 });
      const [pending] = m.createConfirmation.mock.calls[0] as [
        Pick<McpConfirmation, 'operation' | 'frozen' | 'summary'>,
      ];
      expect(pending.summary).toMatchObject({ from_organization: 'Atlas', to_organization: 'Acme' });
      const { operation, frozen } = pending;
      const credential = key('private', { confirmation: { id: 'conf-1', operation, frozen } });
      const stale = { statusCode: 409, additionalInfo: { errorCode: 'confirmation_stale' } };

      m.findOne.mockReturnValueOnce({ ...existing, organizationId: 'org_other' });
      await expect(run({ credential })).rejects.toMatchObject(stale);

      m.audience.mockResolvedValueOnce({ ok: true, organizationId: 'org_other' });
      await expect(run({ credential })).rejects.toMatchObject(stale);
      expect(m.upload).not.toHaveBeenCalled();
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
      expect(m.createConfirmation).toHaveBeenCalledTimes(1);

      await run({ credential });
      expect(m.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(m.findOneAndUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ $set: expect.objectContaining({ organizationId: 'org_owner' }) }),
        expect.anything()
      );
    });

    describe('onto a page with a standing agent permission', () => {
      const grant = { visibility: 'public', grantedBy: 'owner1', grantedAt: new Date() };
      const existing = { publicId: 'pub1', ownerId: 'owner1', visibility: 'public', commentPolicy: 'none' };

      it('republishes without asking at the page audience', async () => {
        m.findOne.mockReturnValue({ ...existing, agentUpdatePermission: grant });
        await run({ credential: key('private') });
        expect(m.createConfirmation).not.toHaveBeenCalled();
        expect(m.findOneAndUpdate).toHaveBeenCalledTimes(1);
      });

      it('asks when the republish moves an organization page to another organization, not while it keeps it', async () => {
        const orgGrant = { ...grant, visibility: 'organization' };
        const orgPage = { ...existing, visibility: 'organization', agentUpdatePermission: orgGrant };
        setDraft(manifest({ visibility: 'organization', allowanceActionId: 'act-1' }));

        m.findOne.mockReturnValue({ ...orgPage, organizationId: 'org_a' });
        expect(await failure(run({ credential: key('private') }))).toMatchObject({ statusCode: 202 });
        expect(m.findOneAndUpdate).not.toHaveBeenCalled();

        m.findOne.mockReturnValue({ ...orgPage, organizationId: 'org_owner' });
        await run({ credential: key('private') });
        expect(m.createConfirmation).toHaveBeenCalledTimes(1);
        expect(m.findOneAndUpdate).toHaveBeenCalledTimes(1);
      });

      it('still asks when the republish opens comments', async () => {
        m.findOne.mockReturnValue({ ...existing, agentUpdatePermission: grant });
        setDraft(manifest({ visibility: 'public', allowanceActionId: 'act-1', commentPolicy: 'open' }));
        expect(await failure(run({ credential: key('private') }))).toMatchObject({ statusCode: 202 });
        expect(m.findOneAndUpdate).not.toHaveBeenCalled();
      });

      it.each([
        ['adds an embed origin', { embedOrigins: ['https://new.example'] }],
        ['changes the gating group', { gatedToGroupId: 'group-2' }],
      ])('still asks when the republish %s', async (_, change) => {
        m.findOne.mockReturnValue({
          ...existing,
          embedOrigins: [],
          gatedToGroupId: 'group-1',
          agentUpdatePermission: grant,
        });
        setDraft(manifest({ visibility: 'public', allowanceActionId: 'act-1', ...change }));
        expect(await failure(run({ credential: key('private') }))).toMatchObject({ statusCode: 202 });
        expect(m.findOneAndUpdate).not.toHaveBeenCalled();
      });

      // Pins the projection: drop embedOrigins, gatedToGroupId or commentPolicy from the select and the
      // unchanged values read as newly added, so this asks.
      it('republishes without asking when embed origins, group and open comments are unchanged', async () => {
        const settings = { embedOrigins: ['https://kept.example'], gatedToGroupId: 'group-1', commentPolicy: 'open' };
        m.findOne.mockReturnValue({ ...existing, ...settings, agentUpdatePermission: grant });
        setDraft(manifest({ visibility: 'public', allowanceActionId: 'act-1', ...settings }));
        await run({ credential: key('private') });
        expect(m.createConfirmation).not.toHaveBeenCalled();
        expect(m.findOneAndUpdate).toHaveBeenCalledTimes(1);
      });

      it('still asks when a live share link hides a raise of the stored visibility', async () => {
        m.findOne.mockReturnValue({
          ...existing,
          visibility: 'private',
          agentUpdatePermission: { ...grant, visibility: 'private' },
        });
        m.liveTokens.mockReturnValue([{}]);
        expect(await failure(run({ credential: key('private') }))).toMatchObject({ statusCode: 202 });
        expect(m.findOneAndUpdate).not.toHaveBeenCalled();
      });

      it('still asks for a key that is not the page owner', async () => {
        m.findOne.mockReturnValue({ ...existing, agentUpdatePermission: grant });
        const coManager = { ...user, id: 'co-manager', isAdmin: true };
        expect(await failure(run({ user: coManager, credential: key('private') }))).toMatchObject({ statusCode: 202 });
      });

      it('still asks when the grant lapsed with a visibility change', async () => {
        m.findOne.mockReturnValue({ ...existing, agentUpdatePermission: { ...grant, visibility: 'organization' } });
        expect(await failure(run({ credential: key('private') }))).toMatchObject({ statusCode: 202 });
      });
    });

    it('refuses a replay once a draft file changed', async () => {
      await failure(run({ credential: key('private') }));
      const { operation, frozen } = m.createConfirmation.mock.calls[0][0] as Record<string, never>;
      const credential = key('private', { confirmation: { id: 'conf-1', operation, frozen } });

      setDraft(manifest({ visibility: 'public', allowanceActionId: 'act-1' }), page.replace('Hi', 'Bye'));
      const err = await failure(run({ credential }));
      expect(err).toMatchObject({ statusCode: 409, additionalInfo: { errorCode: 'confirmation_stale' } });
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();

      setDraft(manifest({ visibility: 'public', allowanceActionId: 'act-1' }));
      await run({ credential });
      expect(m.findOneAndUpdate).toHaveBeenCalledTimes(1);
    });
  });

  it('promotes nothing when the policy refuses a key publish', async () => {
    setDraft(manifest({ visibility: 'public' }));
    m.policy.mockRejectedValueOnce(new Error('blocked'));
    await expect(run({ credential })).rejects.toThrow('blocked');
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects a malformed draft id (400)', async () => {
    const err = await failure(run({ draftId: 'nope' }));
    expect(err?.statusCode).toBe(400);
    expect(codeOf(err)).toBe('invalid_draft_id');
  });

  it('rejects a missing draft (404)', async () => {
    m.download.mockRejectedValue(noSuchKey());
    const err = await failure(run());
    expect(err?.statusCode).toBe(404);
    expect(codeOf(err)).toBe('draft_not_found');
  });

  it('rejects a draft created by someone else (403)', async () => {
    setDraft(manifest({ createdBy: 'other' }));
    const err = await failure(run());
    expect(err?.statusCode).toBe(403);
    expect(codeOf(err)).toBe('draft_not_owned');
  });

  it('rejects a draft taken from a temporary session (403) and publishes nothing', async () => {
    setDraft(manifest({ source: { kind: 'bundle', sessionId: 'sess-temp' } }));
    m.anyTemporarySession.mockResolvedValue(true);
    const err = await failure(run());
    expect(err?.statusCode).toBe(403);
    expect(codeOf(err)).toBe('draft_from_temporary_session');
    expect(m.anyTemporarySession).toHaveBeenCalledWith(['sess-temp']);
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects a visibility the scope no longer allows (400)', async () => {
    setDraft(manifest({ visibility: 'project' }));
    const err = await failure(run());
    expect(err?.statusCode).toBe(400);
    expect(codeOf(err)).toBe('draft_visibility_invalid');
  });

  it('maps a scope denial to scope_not_permitted', async () => {
    setDraft(manifest());
    m.scope.mockResolvedValue({ ok: false, status: 404, error: 'gone' });
    const err = await failure(run());
    expect(err?.statusCode).toBe(404);
    expect(codeOf(err)).toBe('scope_not_permitted');
  });

  it('reports a missing uploaded file as validation_failed (422) with violations', async () => {
    m.download.mockImplementation((key: string) =>
      key.endsWith('_manifest.json')
        ? Promise.resolve(Buffer.from(JSON.stringify(manifest())))
        : Promise.reject(noSuchKey())
    );
    const err = await failure(run());
    expect(err?.statusCode).toBe(422);
    expect(codeOf(err)).toBe('validation_failed');
    expect(toLegacyPublishErrorResponse(err)?.body).toMatchObject({
      error: 'Validation failed',
      violations: [{ type: 'invalid_asset_url', file: 'index.html' }],
    });
  });

  it('rejects a republish by a non-owner with slug_owned_by_other (403)', async () => {
    setDraft(manifest());
    m.findOne.mockReturnValue({ publicId: 'p', ownerId: 'someone-else', publishedAt: new Date(), size: {} });
    const err = await failure(run());
    expect(err?.statusCode).toBe(403);
    expect(codeOf(err)).toBe('slug_owned_by_other');
  });

  it('answers 409 when another request took the slug', async () => {
    setDraft(manifest());
    m.findOneAndUpdate.mockReturnValue(null);
    const err = await failure(run());
    expect(err?.statusCode).toBe(409);
    expect(toLegacyPublishErrorResponse(err)).toEqual({
      status: 409,
      body: { error: 'This slug was published by another request', code: 'slug_owned_by_other' },
    });
  });

  it('rejects an invalid embed allowlist with its embed code (400)', async () => {
    setDraft(manifest({ visibility: 'private', embedOrigins: ['https://x.test'] }));
    const err = await failure(run());
    expect(err?.statusCode).toBe(400);
    expect(codeOf(err)).toBe('EMBED_REQUIRES_OPEN_PUBLIC');
  });

  describe('incremental republish', () => {
    const v1 = page;
    const prev = (over: Record<string, unknown> = {}) => ({
      publicId: 'pub1',
      ownerId: 'owner1',
      publishedAt: new Date(),
      size: { totalBytes: 1, fileCount: 2 },
      sha256Index: sha(v1),
      manifest: [
        { path: 'index.html', size: v1.length, mimeType: 'text/html', sha256: sha(v1) },
        { path: 'style.css', size: 3, mimeType: 'text/css', sha256: sha('a{}') },
      ],
      ...over,
    });
    // Draft bytes under drafts/, canonical bytes under user/owner1/art/.
    const setStorage = (man: Record<string, unknown>, objects: Record<string, string>) =>
      m.download.mockImplementation((key: string) => {
        if (key.endsWith('_manifest.json')) return Promise.resolve(Buffer.from(JSON.stringify(man)));
        return key in objects ? Promise.resolve(Buffer.from(objects[key])) : Promise.reject(noSuchKey());
      });
    const keepAll = { keep: [{ path: 'index.html', sha256: sha(v1) }], baseSha256Index: sha(v1) };
    const savedSet = () => (m.findOneAndUpdate.mock.calls[0][1] as { $set: Record<string, unknown> }).$set;

    it('writes the changed file from the draft and the kept file from the canonical prefix', async () => {
      m.findOne.mockReturnValue(prev());
      setStorage(manifest({ files: [{ path: 'style.css', size: 4, mimeType: 'text/css' }], ...keepAll }), {
        [`drafts/${DRAFT_ID}/style.css`]: 'b{};',
        'user/owner1/art/index.html': v1,
      });
      await run();
      const written = m.upload.mock.calls.map(c => [String(c[1]), String(c[0])]);
      expect(written).toEqual(
        expect.arrayContaining([
          ['user/owner1/art/style.css', 'b{};'],
          ['user/owner1/art/index.html', v1],
        ])
      );
      expect(savedSet()).toMatchObject({
        sha256Index: sha(v1),
        manifest: expect.arrayContaining([
          { path: 'style.css', size: 4, mimeType: 'text/css', sha256: sha('b{};') },
          { path: 'index.html', size: v1.length, mimeType: 'text/html', sha256: sha(v1) },
        ]),
      });
    });

    it('answers 422 keep_mismatch when the canonical bytes no longer hash to the kept sha', async () => {
      m.findOne.mockReturnValue(prev());
      setStorage(
        manifest({
          files: [{ path: 'index.html', size: 1, mimeType: 'text/html' }],
          keep: [{ path: 'style.css', sha256: sha('a{}') }],
          baseSha256Index: sha(v1),
        }),
        { [`drafts/${DRAFT_ID}/index.html`]: v1, 'user/owner1/art/style.css': 'changed' }
      );
      const err = await failure(run());
      expect(err?.statusCode).toBe(422);
      expect(codeOf(err)).toBe('keep_mismatch');
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
      expect(m.upload).not.toHaveBeenCalled();
    });

    it('carries a kept non-index file over from the canonical prefix', async () => {
      m.findOne.mockReturnValue(prev());
      setStorage(
        manifest({
          files: [{ path: 'index.html', size: 1, mimeType: 'text/html' }],
          keep: [{ path: 'style.css', sha256: sha('a{}') }],
          baseSha256Index: sha(v1),
        }),
        {
          [`drafts/${DRAFT_ID}/index.html`]: v1,
          [`drafts/${DRAFT_ID}/style.css`]: 'wrong',
          'user/owner1/art/style.css': 'a{}',
        }
      );
      await run();
      expect(m.download).toHaveBeenCalledWith('user/owner1/art/style.css');
      const written = m.upload.mock.calls.map(c => [String(c[1]), String(c[0])]);
      expect(written).toContainEqual(['user/owner1/art/style.css', 'a{}']);
      expect(savedSet().manifest).toContainEqual({
        path: 'style.css',
        size: 3,
        mimeType: 'text/css',
        sha256: sha('a{}'),
      });
    });

    it('rethrows a storage error on a kept file instead of answering keep_mismatch', async () => {
      m.findOne.mockReturnValue(prev());
      const throttled = Object.assign(new Error('SlowDown'), { name: 'SlowDown' });
      m.download.mockImplementation((key: string) => {
        if (key.endsWith('_manifest.json'))
          return Promise.resolve(
            Buffer.from(
              JSON.stringify(manifest({ keep: [{ path: 'style.css', sha256: sha('a{}') }], baseSha256Index: sha(v1) }))
            )
          );
        if (key === 'user/owner1/art/style.css') return Promise.reject(throttled);
        return Promise.resolve(Buffer.from(v1));
      });
      const err = await failure(run());
      expect(err).toBe(throttled);
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('answers keep_mismatch when a kept object no longer exists', async () => {
      m.findOne.mockReturnValue(prev());
      const gone = Object.assign(new Error('gone'), { name: 'NoSuchKey' });
      m.download.mockImplementation((key: string) => {
        if (key.endsWith('_manifest.json'))
          return Promise.resolve(
            Buffer.from(
              JSON.stringify(manifest({ keep: [{ path: 'style.css', sha256: sha('a{}') }], baseSha256Index: sha(v1) }))
            )
          );
        if (key === 'user/owner1/art/style.css') return Promise.reject(gone);
        return Promise.resolve(Buffer.from(v1));
      });
      expect(codeOf(await failure(run()))).toBe('keep_mismatch');
    });

    describe('a kept index.html whose first read failed', () => {
      const indexKey = 'user/owner1/art/index.html';
      const keptIndex = (indexReads: Array<() => Promise<Buffer>>) => {
        m.findOne.mockReturnValue(prev());
        m.download.mockImplementation((key: string) => {
          if (key.endsWith('_manifest.json'))
            return Promise.resolve(
              Buffer.from(
                JSON.stringify(manifest({ files: [{ path: 'style.css', size: 4, mimeType: 'text/css' }], ...keepAll }))
              )
            );
          if (key === `drafts/${DRAFT_ID}/style.css`) return Promise.resolve(Buffer.from('b{};'));
          if (key === indexKey) return (indexReads.shift() ?? (() => Promise.reject(noSuchKey())))();
          return Promise.reject(noSuchKey());
        });
      };
      const indexDownloads = () => m.download.mock.calls.filter(c => c[0] === indexKey).length;

      it('re-reads it and promotes the kept bytes after a transient failure', async () => {
        const throttled = Object.assign(new Error('SlowDown'), { name: 'SlowDown' });
        keptIndex([() => Promise.reject(throttled), () => Promise.resolve(Buffer.from(v1))]);
        await run();
        expect(indexDownloads()).toBe(2);
        expect(m.upload.mock.calls.map(c => [String(c[1]), String(c[0])])).toContainEqual([indexKey, v1]);
        expect(savedSet()).toMatchObject({ sha256Index: sha(v1) });
      });

      it('answers keep_mismatch when the re-read finds the object gone', async () => {
        keptIndex([]);
        const err = await failure(run());
        expect(err?.statusCode).toBe(422);
        expect(codeOf(err)).toBe('keep_mismatch');
        expect(indexDownloads()).toBe(2);
        expect(m.findOneAndUpdate).not.toHaveBeenCalled();
      });
    });

    it('answers base_version_mismatch, not slug_owned_by_other, when a based republish loses the write race', async () => {
      m.findOne.mockReturnValue(prev());
      m.findOneAndUpdate.mockReturnValue(null);
      setStorage(manifest({ baseSha256Index: sha(v1) }), { [`drafts/${DRAFT_ID}/index.html`]: v1 });
      const err = await failure(run());
      expect(err?.statusCode).toBe(409);
      expect(codeOf(err)).toBe('base_version_mismatch');

      m.findOneAndUpdate.mockClear();
      setStorage(manifest(), { [`drafts/${DRAFT_ID}/index.html`]: v1 });
      const legacy = await failure(run());
      expect(toLegacyPublishErrorResponse(legacy)?.body).toMatchObject({ code: 'slug_owned_by_other' });
    });

    it('refuses a file source whose MIME type became disallowed after the upload, before reading it', async () => {
      const read = vi.fn().mockResolvedValue(Buffer.from('MZ'));
      const resolveFileSource = vi.fn().mockResolvedValue({ mimeType: 'application/x-msdownload', size: 2, read });
      setStorage(manifest({ fileSources: [{ path: 'logo.png', fileId: 'f1' }] }), {
        [`drafts/${DRAFT_ID}/index.html`]: v1,
      });
      const err = await failure(run({ resolveFileSource }));
      expect(err?.statusCode).toBe(422);
      expect(toLegacyPublishErrorResponse(err)?.body).toMatchObject({
        violations: [{ type: 'invalid_mime_type', file: 'logo.png' }],
      });
      expect(read).not.toHaveBeenCalled();
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('refuses a file source whose size grew past the per-file limit, before reading it', async () => {
      const read = vi.fn();
      const resolveFileSource = vi
        .fn()
        .mockResolvedValue({ mimeType: 'image/png', size: PUBLISH_LIMITS.maxFileBytes + 1, read });
      setStorage(manifest({ fileSources: [{ path: 'logo.png', fileId: 'f1' }] }), {
        [`drafts/${DRAFT_ID}/index.html`]: v1,
      });
      const err = await failure(run({ resolveFileSource }));
      expect(err?.statusCode).toBe(422);
      expect(toLegacyPublishErrorResponse(err)?.body).toMatchObject({
        violations: [{ type: 'size_exceeded', file: 'logo.png' }],
      });
      expect(read).not.toHaveBeenCalled();
    });

    it('reports a file source whose bytes cannot be read as validation_failed', async () => {
      const read = vi.fn().mockRejectedValue(noSuchKey());
      const resolveFileSource = vi.fn().mockResolvedValue({ mimeType: 'image/png', size: 4, read });
      setStorage(manifest({ fileSources: [{ path: 'logo.png', fileId: 'f1' }] }), {
        [`drafts/${DRAFT_ID}/index.html`]: v1,
      });
      const err = await failure(run({ resolveFileSource }));
      expect(err?.statusCode).toBe(422);
      expect(codeOf(err)).toBe('validation_failed');
      expect(toLegacyPublishErrorResponse(err)?.body).toMatchObject({
        violations: [{ type: 'invalid_asset_url', file: 'logo.png' }],
      });
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rethrows a storage error other than a missing object when reading a file source', async () => {
      const read = vi.fn().mockRejectedValue(new Error('SlowDown'));
      const resolveFileSource = vi.fn().mockResolvedValue({ mimeType: 'image/png', size: 4, read });
      setStorage(manifest({ fileSources: [{ path: 'logo.png', fileId: 'f1' }] }), {
        [`drafts/${DRAFT_ID}/index.html`]: v1,
      });
      await expect(run({ resolveFileSource })).rejects.toThrow('SlowDown');
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('answers 409 base_version_mismatch when the page moved on, before any write', async () => {
      m.findOne.mockReturnValue(prev({ sha256Index: sha('v2') }));
      setStorage(manifest({ baseSha256Index: sha(v1) }), { [`drafts/${DRAFT_ID}/index.html`]: v1 });
      const err = await failure(run());
      expect(err?.statusCode).toBe(409);
      expect(codeOf(err)).toBe('base_version_mismatch');
      expect(m.upload).not.toHaveBeenCalled();
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('skips the artifact render for a kept index.html', async () => {
      m.findOne.mockReturnValue(prev());
      setStorage(manifest({ files: [], source: { kind: 'bundle', artifactType: 'html' }, ...keepAll }), {
        'user/owner1/art/index.html': v1,
      });
      await run();
      expect(savedSet().sha256Index).toBe(sha(v1));
    });

    it('copies a file source from its read(), never a URL, and hashes those bytes', async () => {
      const read = vi.fn().mockResolvedValue(Buffer.from('PNG!'));
      // Declared size differs from the bytes, so the manifest size must come from the bytes.
      const resolveFileSource = vi.fn().mockResolvedValue({ mimeType: 'image/png', size: 9, read });
      setStorage(manifest({ fileSources: [{ path: 'logo.png', fileId: 'f1' }] }), {
        [`drafts/${DRAFT_ID}/index.html`]: v1,
      });
      await run({ resolveFileSource });
      expect(resolveFileSource).toHaveBeenCalledWith('f1');
      const promoted = m.upload.mock.calls.find(c => String(c[1]) === 'user/owner1/art/logo.png');
      expect(String(promoted?.[0])).toBe('PNG!');
      expect(savedSet().manifest).toContainEqual({
        path: 'logo.png',
        size: 4,
        mimeType: 'image/png',
        sha256: sha('PNG!'),
      });
    });

    it('refuses a file source whose access was revoked after the upload', async () => {
      const resolveFileSource = vi
        .fn()
        .mockRejectedValue(new NotFoundError('File not found', { errorCode: 'file_source_not_found' }));
      setStorage(manifest({ fileSources: [{ path: 'logo.png', fileId: 'f1' }] }), {
        [`drafts/${DRAFT_ID}/index.html`]: v1,
      });
      const err = await failure(run({ resolveFileSource }));
      expect(err?.statusCode).toBe(404);
      expect(codeOf(err)).toBe('file_source_not_found');
      expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('refuses a draft with file sources when no resolver is given', async () => {
      setStorage(manifest({ fileSources: [{ path: 'logo.png', fileId: 'f1' }] }), {
        [`drafts/${DRAFT_ID}/index.html`]: v1,
      });
      expect((await failure(run()))?.statusCode).toBe(400);
    });

    it('keeps the comment policy on a republish that omits it, and writes none on a first publish', async () => {
      setDraft(manifest());
      m.findOne.mockReturnValue(prev());
      await run();
      expect(savedSet()).not.toHaveProperty('commentPolicy');

      m.findOneAndUpdate.mockClear();
      m.findOne.mockReturnValue(null);
      await run();
      expect(savedSet().commentPolicy).toBe('none');

      m.findOneAndUpdate.mockClear();
      setDraft(manifest({ commentPolicy: 'open' }));
      m.findOne.mockReturnValue(prev());
      await run();
      expect(savedSet().commentPolicy).toBe('open');
    });

    it('clears the Explore listing when a republish leaves public, and leaves it alone on a public one', async () => {
      m.findOne.mockReturnValue(prev());
      setDraft(manifest({ visibility: 'private' }));
      await run();
      expect(savedSet()).toMatchObject({ visibility: 'private', listedInExplore: false, exploreAudience: 'members' });

      m.findOneAndUpdate.mockClear();
      setDraft(manifest({ visibility: 'public' }));
      await run();
      expect(savedSet()).not.toHaveProperty('listedInExplore');
      expect(savedSet()).not.toHaveProperty('exploreAudience');
    });

    it('lists a Team page for the team on its first publish, and only its owner lists one by moving it there', async () => {
      const asTeam = manifest({ tier: 'organization', scopeId: 'org1', visibility: 'organization' });
      const publish = async (previous: unknown, man = asTeam) => {
        m.findOneAndUpdate.mockClear();
        m.findOne.mockReturnValue(previous);
        setDraft(man);
        await run({ user: { ...user, isAdmin: true } });
        return savedSet();
      };

      expect(await publish(null)).toMatchObject({ listedForTeam: true });
      expect(await publish(prev({ visibility: 'private' }))).toMatchObject({ listedForTeam: true });
      expect(await publish(prev({ visibility: 'private', ownerId: 'owner2' }))).toMatchObject({ listedForTeam: false });
      expect(await publish(prev({ visibility: 'organization' }))).not.toHaveProperty('listedForTeam');
      expect(
        await publish(prev({ visibility: 'organization' }), manifest({ ...asTeam, visibility: 'public' }))
      ).toMatchObject({ listedForTeam: false });
    });

    it('logs a listing change only when a republish takes a listed page out of Explore', async () => {
      recordListing.mockClear();
      m.findOne.mockReturnValue(prev({ listedInExplore: true }));
      setDraft(manifest({ visibility: 'public' }));
      await run();
      m.findOne.mockReturnValue(prev());
      setDraft(manifest({ visibility: 'private' }));
      await run();
      expect(recordListing).not.toHaveBeenCalled();

      m.findOne.mockReturnValue(prev({ listedInExplore: true }));
      await run();
      expect(recordListing.mock.calls).toEqual([
        [expect.objectContaining({ change: 'removed', reason: 'not_public' })],
      ]);
    });

    it('maps a ConflictError from the resolver straight through', async () => {
      const resolveFileSource = vi
        .fn()
        .mockRejectedValue(new ConflictError('scanning', { errorCode: 'file_source_not_ready' }));
      setStorage(manifest({ fileSources: [{ path: 'logo.png', fileId: 'f1' }] }), {
        [`drafts/${DRAFT_ID}/index.html`]: v1,
      });
      expect(codeOf(await failure(run({ resolveFileSource })))).toBe('file_source_not_ready');
    });
  });

  it('does not map foreign errors', () => {
    expect(toLegacyPublishErrorResponse(new Error('boom'))).toBeNull();
  });

  it.each([
    new ForbiddenError('blocked', { errorCode: PUBLIC_SHARING_BLOCKED_ERROR_CODE }),
    new ForbiddenError('blocked', { errorCode: EXTERNAL_SHARING_BLOCKED_ERROR_CODE }),
    new BadRequestError('re-mint', { errorCode: BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE }),
  ])('leaves the policy refusal $additionalInfo.errorCode to the shared handler, which keeps it', refusal => {
    expect(toLegacyPublishErrorResponse(refusal)).toBeNull();
  });
});
