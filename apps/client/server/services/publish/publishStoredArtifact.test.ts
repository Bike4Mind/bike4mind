import { createHash } from 'node:crypto';
// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  create: vi.fn(),
  remove: vi.fn(),
  findOne: vi.fn(),
  exists: vi.fn(),
  findOneAndUpdate: vi.fn(),
  upload: vi.fn(),
  download: vi.fn(),
  checkPublishQuota: vi.fn(),
  consumePublishAction: vi.fn(),
  refund: vi.fn(),
  assertPublicationPublicLink: vi.fn(),
  invalidatePublishCdn: vi.fn(),
  enqueuePublishThumbnail: vi.fn(),
  deletePublishThumbnails: vi.fn(),
  softDelete: vi.fn().mockResolvedValue(undefined),
  recordListing: vi.fn(),
  buildReactArtifactBundle: vi.fn(),
  createConfirmation: vi.fn(),
  organizationAudience: vi.fn(),
}));

/** A query that resolves when awaited and also supports the `.sort().select().lean()` chain. */
const query = (value: unknown) => ({
  sort: () => query(value),
  select: () => ({ lean: () => Promise.resolve(value) }),
  then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(value).then(resolve, reject),
});

vi.mock('@server/services/publish/formerAddress', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/services/publish/formerAddress')>()),
  findPostByFormerAddress: async () => null,
  resolveAddressUse: async () => ({ kind: 'ordinary' }),
}));
vi.mock('@bike4mind/database', () => ({
  liveShareTokens: (page: { shareTokens?: unknown[] }) => page.shareTokens ?? [],
  mcpConfirmationRepository: { create: (...a: unknown[]) => m.createConfirmation(...a) },
  Organization: { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Acme' }) }) }) },
  PublishedArtifact: {
    create: (...a: unknown[]) => m.create(...a),
    findOne: (...a: unknown[]) => m.findOne(...a),
    exists: (...a: unknown[]) => m.exists(...a),
    findOneAndUpdate: (...a: unknown[]) => m.findOneAndUpdate(...a),
  },
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({ upload: m.upload, download: m.download, delete: m.remove }),
}));
vi.mock('@bike4mind/server-utils/utils/publishThumbnails', () => ({
  enqueuePublishThumbnail: (...a: unknown[]) => m.enqueuePublishThumbnail(...a),
  deletePublishThumbnails: (...a: unknown[]) => m.deletePublishThumbnails(...a),
}));
vi.mock('@bike4mind/server-utils/services/publish/invalidatePublishCdn', () => ({
  invalidatePublishCdn: (...a: unknown[]) => m.invalidatePublishCdn(...a),
  toCacheTarget: (doc: unknown) => doc,
}));
vi.mock('@bike4mind/server-utils/services/publish/exploreListingLog', () => ({
  recordExploreListingChange: (...a: unknown[]) => m.recordListing(...a),
}));
vi.mock('./organizationPolicy', () => ({
  assertPublicationPublicLink: (...a: unknown[]) => m.assertPublicationPublicLink(...a),
}));
vi.mock('./organizationAudience', () => ({ organizationAudience: m.organizationAudience }));
vi.mock('./checkPublishQuota', () => ({
  archivedVersionBytes: () => 0,
  checkPublishQuota: (...a: unknown[]) => m.checkPublishQuota(...a),
}));
vi.mock('./publishRateLimit', () => ({
  consumePublishAction: (...a: unknown[]) => m.consumePublishAction(...a),
}));
vi.mock('@bike4mind/server-utils/services/publish/reactBundleRunner', () => ({
  buildReactArtifactBundle: (...a: unknown[]) => m.buildReactArtifactBundle(...a),
}));

import {
  absolutePublishUrl,
  publishStoredArtifact,
  republishStoredArtifact,
  unpublishStoredArtifact,
} from './publishStoredArtifact';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const user = { id: 'user-1', isAdmin: false, createdAt: new Date('2025-01-01') };
const artifact = { id: 'art-1', type: 'code' as const, title: 'Signup flow', version: 3 };

const oldSha = createHash('sha256').update('old').digest('hex');
const previousPage = {
  publicId: 'abc123def456',
  tier: 'user',
  scopeId: 'user-1',
  slug: 'signup-flow',
  publishedAt: new Date('2026-10-01'),
  ownerId: 'user-1',
  visibility: 'public',
  size: { totalBytes: 10, fileCount: 1 },
  sha256Index: oldSha,
  versions: [{ sha256Index: oldSha, indexBytes: 10 }],
};

function savedDoc(overrides: Record<string, unknown> = {}) {
  return { publicId: 'abc123def456', visibility: 'public', accessGate: null, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.APP_URL = 'https://app.example.com/';
  m.findOne.mockReturnValue(query(null));
  m.exists.mockResolvedValue(null);
  m.checkPublishQuota.mockResolvedValue({ ok: true });
  m.consumePublishAction.mockResolvedValue({ refund: m.refund });
  m.assertPublicationPublicLink.mockResolvedValue(undefined);
  m.upload.mockResolvedValue(undefined);
  m.remove.mockResolvedValue(undefined);
  m.refund.mockResolvedValue(undefined);
  m.create.mockImplementation(() => Promise.resolve(savedDoc()));
  m.download.mockResolvedValue(Buffer.from('old'));
  m.findOneAndUpdate.mockImplementation(() => Promise.resolve(savedDoc()));
  m.invalidatePublishCdn.mockResolvedValue(undefined);
  m.enqueuePublishThumbnail.mockResolvedValue(undefined);
  m.organizationAudience.mockImplementation(async (page: { tier: string; visibility: string }) => ({
    ok: true,
    organizationId: page.visibility === 'organization' && page.tier !== 'organization' ? 'org_owner' : null,
  }));
});

describe('absolutePublishUrl', () => {
  it('joins the app origin and the path without doubling the slash', () => {
    expect(absolutePublishUrl('/p/u/user-1/signup-flow')).toBe('https://app.example.com/p/u/user-1/signup-flow');
  });
});

describe('publishStoredArtifact', () => {
  const base = { user, artifact, content: 'graph TD; A-->B', logger, slug: 'signup-flow' } as const;

  it('inserts on a first publish', async () => {
    await publishStoredArtifact({ ...base, visibility: 'public' });
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.create.mock.calls[0][0]).toMatchObject({ tier: 'user', scopeId: user.id, slug: base.slug });
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('checks a key publish against the owner and the credential, and writes nothing when refused', async () => {
    const credential = { billingOrganizationId: null };
    m.assertPublicationPublicLink.mockRejectedValueOnce(new Error('blocked'));
    await expect(publishStoredArtifact({ ...base, visibility: 'public', credential })).rejects.toThrow('blocked');
    expect(m.assertPublicationPublicLink).toHaveBeenCalledWith(
      expect.objectContaining({ tier: 'user', scopeId: user.id, ownerId: user.id, credential })
    );
    expect(m.create).not.toHaveBeenCalled();
  });

  it('records the org a page published at organization visibility is shared with', async () => {
    await publishStoredArtifact({ ...base, visibility: 'organization' });
    expect(m.organizationAudience).toHaveBeenCalledWith({ tier: 'user', visibility: 'organization', ownerId: user.id });
    expect(m.create.mock.calls[0][0]).toMatchObject({ visibility: 'organization', organizationId: 'org_owner' });
  });

  it('refuses organization visibility with 422 when the owner has no org, writing nothing', async () => {
    m.organizationAudience.mockResolvedValueOnce({ ok: false, code: 'invalid_override', error: 'no org' });
    await expect(publishStoredArtifact({ ...base, visibility: 'organization' })).rejects.toMatchObject({
      statusCode: 422,
      message: 'no org',
    });
    expect(m.create).not.toHaveBeenCalled();
    expect(m.upload).not.toHaveBeenCalled();
  });

  it('marks the new page with the artifact id that its unique index keys on', async () => {
    await publishStoredArtifact({ ...base, visibility: 'public' });
    expect(m.create.mock.calls[0][0]).toMatchObject({ v1ArtifactId: artifact.id });
  });

  it('writes the access gate in the same record write as the visibility', async () => {
    const page = await publishStoredArtifact({
      ...base,
      visibility: 'public',
      accessGate: { kind: 'passphrase', passphrase: 'correct-horse' },
    });

    expect(m.create).toHaveBeenCalledTimes(1);
    const update = m.create.mock.calls[0][0];
    expect(update.visibility).toBe('public');
    expect(update.accessGate.kind).toBe('passphrase');
    expect(update.accessGate.passphraseHash).toMatch(/^\$2[aby]\$/);
    expect(JSON.stringify(update)).not.toContain('correct-horse');
    expect(update.source).toEqual({ kind: 'bundle', artifactId: 'art-1', artifactType: 'code' });
    expect(page).toMatchObject({ slug: 'signup-flow', path: '/p/u/user-1/signup-flow', publishedVersion: 3 });
  });

  it('refuses a gate on a page that is not public, before anything is written', async () => {
    await expect(
      publishStoredArtifact({
        ...base,
        visibility: 'private',
        accessGate: { kind: 'passphrase', passphrase: 'correct-horse' },
      })
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    expect(m.consumePublishAction).not.toHaveBeenCalled();
  });

  it('rejects a domain that is a public suffix', async () => {
    await expect(
      publishStoredArtifact({
        ...base,
        visibility: 'public',
        accessGate: { kind: 'domain', allowed_domains: ['co.uk'] },
      })
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects a reserved slug', async () => {
    await expect(publishStoredArtifact({ ...base, slug: 'admin', visibility: 'public' })).rejects.toMatchObject({
      statusCode: 422,
    });
  });

  it('generates a valid slug from the title when none is sent', async () => {
    const { slug: _omit, ...withoutSlug } = base;
    const page = await publishStoredArtifact({ ...withoutSlug, visibility: 'public' });
    expect(page.slug).toMatch(/^signup-flow-[0-9a-f]{6}$/);
  });

  it('answers 409 when the artifact already has a page, and writes nothing', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    await expect(publishStoredArtifact({ ...base, visibility: 'public' })).rejects.toMatchObject({ statusCode: 409 });
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.consumePublishAction).not.toHaveBeenCalled();
  });

  it('answers 409 when the slug belongs to another of the caller pages', async () => {
    m.exists.mockResolvedValue({ _id: 'other' });
    await expect(publishStoredArtifact({ ...base, visibility: 'public' })).rejects.toMatchObject({ statusCode: 409 });
    expect(m.upload).not.toHaveBeenCalled();
  });

  it('answers 400 storage_limit_exceeded without spending the daily allowance', async () => {
    m.checkPublishQuota.mockResolvedValue({ ok: false, status: 413, code: 'quota_bytes_exceeded', error: 'full' });
    await expect(publishStoredArtifact({ ...base, visibility: 'public' })).rejects.toMatchObject({
      statusCode: 400,
      additionalInfo: { errorCode: 'storage_limit_exceeded' },
    });
    expect(m.consumePublishAction).not.toHaveBeenCalled();
  });

  it('hands the daily allowance back when the write fails after it was counted', async () => {
    m.upload.mockRejectedValue(new Error('s3 down'));
    await expect(publishStoredArtifact({ ...base, visibility: 'public' })).rejects.toThrow('s3 down');
    expect(m.refund).toHaveBeenCalledTimes(1);
  });

  it('answers 409 when another request took the slug between the check and the write', async () => {
    m.create.mockImplementation(() => Promise.reject(Object.assign(new Error('dup'), { code: 11000 })));
    await expect(publishStoredArtifact({ ...base, visibility: 'public' })).rejects.toMatchObject({ statusCode: 409 });
    expect(m.refund).toHaveBeenCalledTimes(1);
  });

  it('purges the CDN for a public page', async () => {
    await publishStoredArtifact({ ...base, visibility: 'public' });
    expect(m.invalidatePublishCdn).toHaveBeenCalledTimes(1);
  });
});

describe('publishStoredArtifact generated slug', () => {
  const noSlug = { user, artifact, content: 'graph TD; A-->B', logger, visibility: 'public' } as const;

  it('derives the slug from the title and the artifact id, so it is stable across calls', async () => {
    await publishStoredArtifact(noSlug);
    await publishStoredArtifact(noSlug);
    const slugs = m.create.mock.calls.map(c => c[0].slug);
    expect(slugs[0]).toMatch(/^signup-flow-[0-9a-f]{6}$/);
    expect(slugs[1]).toBe(slugs[0]);
  });

  it('gives different artifacts with the same title different slugs', async () => {
    await publishStoredArtifact(noSlug);
    await publishStoredArtifact({ ...noSlug, artifact: { ...artifact, id: 'art-2' } });
    const slugs = m.create.mock.calls.map(c => c[0].slug);
    expect(slugs[1]).not.toBe(slugs[0]);
  });

  it('answers 409 for the loser of two concurrent slugless publishes of one artifact', async () => {
    m.create.mockImplementation(() => Promise.reject(Object.assign(new Error('dup'), { code: 11000 })));
    await expect(publishStoredArtifact(noSlug)).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('republishStoredArtifact', () => {
  const base = { user, artifact, content: 'graph TD; A-->B; B-->C', logger } as const;

  it('answers 404 when the artifact has no page', async () => {
    await expect(republishStoredArtifact(base)).rejects.toMatchObject({ statusCode: 404 });
    expect(m.upload).not.toHaveBeenCalled();
  });

  it('keeps the slug and leaves visibility and the gate out of the write', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    const page = await republishStoredArtifact(base);

    const filter = m.findOneAndUpdate.mock.calls[0][0];
    expect(filter.slug).toBe('signup-flow');
    const set = m.findOneAndUpdate.mock.calls[0][1].$set;
    expect(set).not.toHaveProperty('visibility');
    expect(set).not.toHaveProperty('accessGate');
    expect(set).not.toHaveProperty('v1ArtifactId');
    expect(set.previousVersionMeta.sha256Index).toBe(oldSha);
    expect(page.slug).toBe('signup-flow');
  });

  it('looks up exactly the page named, and freezes it for a confirmation', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    await republishStoredArtifact({ ...base, publicId: previousPage.publicId });
    expect(m.findOne.mock.calls[0][0]).toMatchObject({
      'source.artifactId': artifact.id,
      ownerId: user.id,
      publicId: previousPage.publicId,
    });
  });

  it('answers 404 when the page named is not one of the caller pages for the artifact', async () => {
    await expect(republishStoredArtifact({ ...base, publicId: 'someone-elses' })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(m.findOne.mock.calls[0][0]).toMatchObject({ publicId: 'someone-elses', ownerId: user.id });
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('runs the public-link policy check for a public page', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    await republishStoredArtifact(base);
    expect(m.assertPublicationPublicLink).toHaveBeenCalledTimes(1);
  });

  it('runs the public-link policy check for a private page with a live share link', async () => {
    m.findOne.mockReturnValue(query({ ...previousPage, visibility: 'private', shareTokens: [{ tokenHash: 'h' }] }));
    await republishStoredArtifact(base);
    expect(m.assertPublicationPublicLink).toHaveBeenCalledTimes(1);
  });

  it('forwards the credential and owner to the policy on republish', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    const credential = { billingOrganizationId: 'key-org' };
    await republishStoredArtifact({ ...base, credential });
    expect(m.assertPublicationPublicLink).toHaveBeenCalledWith(
      expect.objectContaining({ tier: 'user', ownerId: user.id, credential, source: { artifactId: artifact.id } })
    );
  });

  it('skips the policy check for a private page with no share link', async () => {
    m.findOne.mockReturnValue(query({ ...previousPage, visibility: 'private' }));
    await republishStoredArtifact(base);
    expect(m.assertPublicationPublicLink).not.toHaveBeenCalled();
  });

  it('never inserts: a page changed since lookup answers 409 instead of being recreated', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    m.findOneAndUpdate.mockImplementation(() => Promise.resolve(null));
    await expect(republishStoredArtifact(base)).rejects.toMatchObject({ statusCode: 409 });
    expect(m.findOneAndUpdate.mock.calls[0][2]).toMatchObject({ upsert: false });
    expect(m.refund).toHaveBeenCalledTimes(1);
  });

  it('archives the replaced index.html before overwriting it', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    await republishStoredArtifact(base);
    const keys = m.upload.mock.calls.map(c => c[1]);
    expect(keys[0]).toBe(`user/user-1/signup-flow/versions/${oldSha}.html`);
    expect(keys[1]).toMatch(/^user\/user-1\/signup-flow\/revisions\/[0-9a-f-]{36}\/index\.html$/);
  });
});

describe('unpublishStoredArtifact', () => {
  it('answers 404 when there is no page', async () => {
    await expect(unpublishStoredArtifact({ user, artifactId: 'art-1', logger })).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('soft-deletes the page and purges the cached public copy', async () => {
    m.findOne.mockReturnValue(query({ publicId: 'abc123def456', visibility: 'public', softDelete: m.softDelete }));
    await unpublishStoredArtifact({ user, artifactId: 'art-1', logger });
    expect(m.softDelete).toHaveBeenCalledWith('user-1');
    expect(m.invalidatePublishCdn).toHaveBeenCalledTimes(1);
    expect(m.deletePublishThumbnails).toHaveBeenCalledWith(['abc123def456'], logger);
  });

  it.each([
    [
      'logs that a listed page left Explore',
      true,
      [[{ publicId: 'p1', change: 'removed', reason: 'owner', userId: 'user-1' }]],
    ],
    ['logs no listing change for a page that was not listed', false, []],
  ])('%s', async (_label, listedInExplore, calls) => {
    m.recordListing.mockClear();
    m.findOne.mockReturnValue(
      query({ publicId: 'p1', visibility: 'public', listedInExplore, softDelete: m.softDelete })
    );
    await unpublishStoredArtifact({ user, artifactId: 'art-1', logger });
    expect(m.recordListing.mock.calls).toEqual(calls);
  });

  it('does not purge the CDN for a page that was never public', async () => {
    m.findOne.mockReturnValue(query({ publicId: 'p1', visibility: 'private', softDelete: m.softDelete }));
    await unpublishStoredArtifact({ user, artifactId: 'art-1', logger });
    expect(m.invalidatePublishCdn).not.toHaveBeenCalled();
  });
});

describe('exposure ceiling', () => {
  const key = (exposureCeiling: string, extra: Record<string, unknown> = {}) =>
    ({ billingOrganizationId: null, keyId: 'k1', exposureCeiling, ...extra }) as never;
  const publish = { user, artifact, content: 'graph TD; A-->B', logger, slug: 'signup-flow' } as const;
  const pendingOf = () => m.createConfirmation.mock.calls[0][0] as Record<string, never>;

  beforeEach(() => {
    m.createConfirmation.mockResolvedValue({ _id: 'conf-1', expiresAt: new Date('2026-01-01T01:00:00Z') });
  });

  it('holds a publish above the ceiling, writing and counting nothing', async () => {
    await expect(
      publishStoredArtifact({ ...publish, visibility: 'public', credential: key('organization') })
    ).rejects.toMatchObject({
      statusCode: 202,
      additionalInfo: { status: 'needs_confirmation', confirmation_id: 'conf-1' },
    });
    expect(pendingOf()).toMatchObject({ operation: 'publishStored', credentialKeyId: 'k1' });
    expect(m.create).not.toHaveBeenCalled();
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.consumePublishAction).not.toHaveBeenCalled();
  });

  it('names and freezes the organization an organization publish shares the page with', async () => {
    await expect(
      publishStoredArtifact({ ...publish, visibility: 'organization', credential: key('private') })
    ).rejects.toMatchObject({ statusCode: 202 });
    expect(pendingOf()).toMatchObject({
      frozen: { organizationId: 'org_owner' },
      summary: { to: 'organization', to_organization: 'Acme' },
    });
    expect(m.create).not.toHaveBeenCalled();
  });

  it('publishes within the ceiling without asking', async () => {
    await publishStoredArtifact({ ...publish, visibility: 'public', credential: key('public') });
    expect(m.createConfirmation).not.toHaveBeenCalled();
    expect(m.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a publish replay once the artifact content changed', async () => {
    await publishStoredArtifact({ ...publish, visibility: 'public', credential: key('private') }).catch(() => {});
    const { operation, frozen } = pendingOf();
    const credential = key('private', { confirmation: { id: 'conf-1', operation, frozen } });
    await expect(
      publishStoredArtifact({ ...publish, content: 'graph TD; X-->Y', visibility: 'public', credential })
    ).rejects.toMatchObject({ statusCode: 409, additionalInfo: { errorCode: 'confirmation_stale' } });
    expect(m.create).not.toHaveBeenCalled();
    await publishStoredArtifact({ ...publish, visibility: 'public', credential });
    expect(m.create).toHaveBeenCalledTimes(1);
  });

  it('holds a republish of a page seen more widely than the ceiling', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    await expect(
      republishStoredArtifact({ user, artifact, content: 'graph TD; A-->C', logger, credential: key('private') })
    ).rejects.toMatchObject({ statusCode: 202 });
    expect(pendingOf()).toMatchObject({
      operation: 'republishStored',
      publicId: previousPage.publicId,
      frozen: { params: { artifactId: artifact.id, publicId: previousPage.publicId } },
    });
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    expect(m.consumePublishAction).not.toHaveBeenCalled();
  });

  it('republishes without asking under a live standing permission', async () => {
    const grant = { visibility: 'public', grantedBy: 'user-1', grantedAt: new Date() };
    // Hands the grant back only to a query that selects it, so a dropped field in the projection fails here.
    const page = { ...previousPage, agentUpdatePermission: grant };
    m.findOne.mockReturnValue({
      sort: () => ({
        select: (fields: string) => ({
          lean: () =>
            Promise.resolve(fields.includes('agentUpdatePermission') ? page : { ...page, agentUpdatePermission: null }),
        }),
      }),
    });
    await republishStoredArtifact({ user, artifact, content: 'graph TD; A-->C', logger, credential: key('private') });
    expect(m.createConfirmation).not.toHaveBeenCalled();
    expect(m.findOneAndUpdate).toHaveBeenCalled();
  });

  it('always holds an unpublish for a key with a ceiling', async () => {
    m.findOne.mockReturnValue(query({ publicId: 'p1', visibility: 'private', softDelete: m.softDelete }));
    await expect(
      unpublishStoredArtifact({ user, artifactId: 'art-1', logger, credential: key('public') })
    ).rejects.toMatchObject({ statusCode: 202 });
    expect(pendingOf()).toMatchObject({ operation: 'unpublishStored', publicId: 'p1' });
    expect(m.softDelete).not.toHaveBeenCalled();
  });
});

describe('publication write outcomes', () => {
  const base = {
    user,
    artifact,
    content: 'graph TD; A-->B',
    logger,
    slug: 'signup-flow',
    visibility: 'public',
  } as const;
  it('retains payload and allowance when the database acknowledgement is ambiguous', async () => {
    m.create.mockRejectedValue(new Error('connection lost after write'));
    await expect(publishStoredArtifact(base)).rejects.toThrow('connection lost after write');
    expect(m.remove).not.toHaveBeenCalled();
    expect(m.refund).not.toHaveBeenCalled();
  });
  it('retains a committed payload and allowance if follow-up thumbnail work throws', async () => {
    m.enqueuePublishThumbnail.mockRejectedValueOnce(new Error('unexpected follow-up error'));
    await expect(publishStoredArtifact(base)).rejects.toThrow('unexpected follow-up error');
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.remove).not.toHaveBeenCalled();
    expect(m.refund).not.toHaveBeenCalled();
  });
  it('does not replace the live pointer if archiving the prior version fails', async () => {
    m.findOne.mockReturnValue(query(previousPage));
    m.upload.mockRejectedValueOnce(new Error('archive unavailable'));
    await expect(republishStoredArtifact(base)).rejects.toThrow('archive unavailable');
    expect(m.findOneAndUpdate).not.toHaveBeenCalled();
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.remove).toHaveBeenCalledTimes(1);
  });
});
