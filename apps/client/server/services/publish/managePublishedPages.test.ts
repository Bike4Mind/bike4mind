import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HTTPError } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  findOne: vi.fn(),
  updateOne: vi.fn(),
  aggregate: vi.fn(),
  projectFind: vi.fn(),
  assertOutbound: vi.fn(async (_user: unknown, _req: unknown) => undefined as void),
  loadLivePublisher: vi.fn(async (_ownerId: string) => ({ name: 'Owner' }) as { name: string } | null),
  excludeNonLiveOwners: vi.fn(async () => null as unknown),
  resolveVisibility: vi.fn((_tier: string, _v: string) => ({ ok: true }) as Record<string, unknown>),
  validateEmbedOrigins: vi.fn(
    (_o: string[], _opts: unknown) => ({ ok: true, value: [] as string[] }) as Record<string, unknown>
  ),
  invalidatePublishCdn: vi.fn(async () => undefined),
  restrictDuplicatePublications: vi.fn(async () => undefined),
  deletePublishThumbnails: vi.fn(async () => 0),
  assertPublicationPublicLink: vi.fn(async () => undefined),
  refund: vi.fn(async () => undefined),
  consume: vi.fn(),
  exploreEnabled: vi.fn(async (_key: string) => true),
  createConfirmation: vi.fn(async () => ({ _id: 'conf-1', expiresAt: new Date('2026-01-01T01:00:00Z') })),
  organizationAudience: vi.fn(),
}));
mocks.consume.mockImplementation(async () => ({ refund: mocks.refund }));

const recordListing = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/services/publish/exploreListingLog', () => ({
  recordExploreListingChange: recordListing,
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: mocks.assertOutbound }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ isFeatureEnabled: mocks.exploreEnabled }));
vi.mock('@bike4mind/server-utils/utils/publishThumbnails', () => ({
  deletePublishThumbnails: mocks.deletePublishThumbnails,
}));
vi.mock('@bike4mind/database', () => ({
  PERSONAL_PUBLICATION_FILTER: { publishedAs: { $ne: 'organization' } },
  PublishedArtifact: { findOne: mocks.findOne, aggregate: mocks.aggregate, updateOne: mocks.updateOne },
  Project: { find: mocks.projectFind },
  Organization: {
    find: () => ({ select: () => ({ lean: async () => [] }) }),
    // The owner is a member of every org here, so org-tier pages stay theirs (publicationControl).
    findById: () => ({ select: () => ({ lean: async () => ({ userId: 'owner-1', users: [] }) }) }),
  },
  mcpConfirmationRepository: { create: mocks.createConfirmation },
  liveShareTokens: (artifact: { shareTokens?: { token?: string }[] }) =>
    (artifact.shareTokens ?? []).filter(t => t.token),
  liveShareTokenMatch: () => ({ revokedAt: null }),
}));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: mocks.consume }));
// listPublishedPages (re-exported from ./listPublishedPages) imports these per file.
vi.mock('@bike4mind/database/models/content/PublishedArtifactModel', () => ({
  PERSONAL_PUBLICATION_FILTER: { publishedAs: { $ne: 'organization' } },
  PublishedArtifact: { aggregate: mocks.aggregate },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findMembershipOrgIds: async () => [] },
}));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ Project: { find: mocks.projectFind } }));
vi.mock('./loadLiveOwner', () => ({
  excludeNonLiveOwners: mocks.excludeNonLiveOwners,
  loadLivePublisher: mocks.loadLivePublisher,
}));
vi.mock('./organizationPolicy', () => ({ assertPublicationPublicLink: mocks.assertPublicationPublicLink }));
vi.mock('./organizationAudience', () => ({
  organizationAudience: mocks.organizationAudience.mockImplementation(
    async (page: { tier: string; visibility: string }) => ({
      ok: true,
      organizationId: page.visibility === 'organization' && page.tier !== 'organization' ? 'org_owner' : null,
    })
  ),
}));
vi.mock('./thumbnailUrl', () => ({ signOwnerThumbnailUrl: vi.fn(async () => 'https://thumb.test/x') }));
vi.mock('@server/services/publish', async () => {
  const filter = await import('./buildListFilter');
  const query = await import('./buildListQuery');
  return {
    buildListVisibilityFilter: filter.buildListVisibilityFilter,
    buildListQuery: query.buildListQuery,
    excludeNonLiveOwners: mocks.excludeNonLiveOwners,
    loadLivePublisher: mocks.loadLivePublisher,
    resolveVisibility: mocks.resolveVisibility,
    validateEmbedOrigins: mocks.validateEmbedOrigins,
    invalidatePublishCdn: mocks.invalidatePublishCdn,
    restrictDuplicatePublications: mocks.restrictDuplicatePublications,
    toCacheTarget: vi.fn(() => ({})),
  };
});

import {
  deletePublishedPage,
  getPublishedPage,
  isManagePublishedPageError,
  listPublishedPages,
  setAgentUpdatePermission,
  toLegacyErrorBody,
  updatePublishedPage,
} from './managePublishedPages';

const OWNER = { id: 'owner-1' };
const OTHER = { id: 'other-1' };
const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as never;

function makeArtifact(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: 'owner-1',
    publicId: 'pub-1',
    tier: 'user',
    title: 'Old',
    visibility: 'public' as string,
    accessGate: null as unknown,
    embedOrigins: undefined as string[] | undefined,
    save: vi.fn().mockResolvedValue(undefined),
    softDelete: vi.fn().mockResolvedValue(undefined),
    markModified: vi.fn(),
    toJSON() {
      return {
        publicId: this.publicId,
        title: this.title,
        thumbnail: { key: 'k' },
        accessGate: this.accessGate && { ...(this.accessGate as object) },
      };
    },
    ...overrides,
  };
}

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(isManagePublishedPageError(error)).toBe(true);
    return error as { statusCode: number; message: string; additionalInfo: Record<string, unknown> };
  }
  throw new Error('expected a rejection');
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadLivePublisher.mockResolvedValue({ name: 'Owner' });
  mocks.resolveVisibility.mockReturnValue({ ok: true });
  mocks.validateEmbedOrigins.mockReturnValue({ ok: true, value: [] });
  mocks.projectFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
});

describe('listPublishedPages', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const row = (overrides: Record<string, unknown>) => ({ publicId: 'p', title: 'T', ownerId: 'owner-1', ...overrides });

  it.each(['previous-owner', 'owner-1'])(
    'serializes only the current owner standing permission in the list (%s)',
    async grantedBy => {
      const grant = { visibility: 'organization', grantedBy, grantedAt: new Date('2026-01-01T00:00:00Z') };
      // Same-owner paused permission remains stored even while the page is public.
      mocks.aggregate.mockResolvedValueOnce([
        { rows: [row({ visibility: 'public', agentUpdatePermission: grant })], total: [{ n: 1 }] },
      ]);
      const result = await listPublishedPages({ user: OWNER, mine: true });
      expect(result.items[0].agentUpdatePermission).toEqual(grantedBy === OWNER.id ? grant : null);
    }
  );

  it('preserves an absent permission field in the list', async () => {
    mocks.aggregate.mockResolvedValueOnce([{ rows: [row({})], total: [{ n: 1 }] }]);
    const result = await listPublishedPages({ user: OWNER, mine: true });
    expect(result.items[0]).not.toHaveProperty('agentUpdatePermission');
  });

  it('returns the page, total and paging data, clamping limit and skip', async () => {
    mocks.aggregate.mockResolvedValueOnce([{ rows: [row({})], total: [{ n: 5 }] }]);
    const result = await listPublishedPages({ user: OWNER, mine: true, limit: 0, skip: -3 });
    expect(result).toMatchObject({ total: 5, limit: 1, skip: 0, nextSkip: 1 });
    expect(result.items).toHaveLength(1);
    expect(result.facets).toEqual({ kind: {}, visibility: {}, gate: {}, comments: 0, tag: {} });
  });

  it('has no next page when the page reaches the total', async () => {
    mocks.aggregate.mockResolvedValueOnce([{ rows: [row({})], total: [{ n: 1 }] }]);
    const result = await listPublishedPages({ user: OWNER, mine: true });
    expect(result).toMatchObject({ limit: 200, nextSkip: null });
  });

  it('trims other owners rows to display fields and leaves admins untouched', async () => {
    const rows = [row({ ownerId: 'someone', scopeId: 's', viewCount: 2 })];
    mocks.aggregate.mockResolvedValueOnce([{ rows, total: [{ n: 1 }] }]);
    const member = await listPublishedPages({ user: OWNER });
    expect(member.items[0]).not.toHaveProperty('ownerId');
    expect(member.items[0]).toMatchObject({ publicId: 'p', viewCount: 2 });

    mocks.aggregate.mockResolvedValueOnce([{ rows, total: [{ n: 1 }] }]);
    const admin = await listPublishedPages({ user: { id: 'admin', isAdmin: true } });
    expect(admin.items[0]).toHaveProperty('ownerId', 'someone');
  });

  it('gives owner-scoped rows the 7-day view trend and last view, never the raw buckets', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`));
    const today = new Date().toISOString().slice(0, 10);
    const lastViewedAt = new Date('2026-01-02T03:04:05Z');
    mocks.aggregate.mockResolvedValueOnce([
      { rows: [row({ dailyViews: [{ day: today, count: 4 }], lastViewedAt })], total: [{ n: 1 }] },
    ]);
    const result = await listPublishedPages({ user: OWNER, sourceArtifactId: 'a-1' });
    expect(result.items[0]).toMatchObject({
      viewsLast7Days: [0, 0, 0, 0, 0, 0, 4],
      lastViewedAt: lastViewedAt.toISOString(),
    });
    expect(result.items[0]).not.toHaveProperty('dailyViews');
    const [pipeline] = mocks.aggregate.mock.calls[0] as [Array<Record<string, Record<string, unknown>>>];
    const projection = (pipeline[1].$facet.rows as Array<Record<string, Record<string, unknown>>>).find(
      stage => stage.$project
    )?.$project;
    expect(projection).toMatchObject({ dailyViews: 1, lastViewedAt: 1 });
  });

  it('leaves the view trend off a browse listing', async () => {
    mocks.aggregate.mockResolvedValueOnce([{ rows: [row({ ownerId: 'someone' })], total: [{ n: 1 }] }]);
    const result = await listPublishedPages({ user: OWNER });
    expect(result.items[0]).not.toHaveProperty('viewsLast7Days');
    expect(result.items[0]).not.toHaveProperty('lastViewedAt');
    const [pipeline] = mocks.aggregate.mock.calls[0] as [Array<Record<string, Record<string, unknown>>>];
    const projection = (pipeline[1].$facet.rows as Array<Record<string, Record<string, unknown>>>).find(
      stage => stage.$project
    )?.$project;
    expect(projection).not.toHaveProperty('dailyViews');
  });

  it('leaves the view trend off an admin browse listing too', async () => {
    mocks.aggregate.mockResolvedValueOnce([
      { rows: [row({ ownerId: 'someone', dailyViews: [{ day: '2026-01-01', count: 3 }] })], total: [{ n: 1 }] },
    ]);
    const result = await listPublishedPages({ user: { id: 'admin', isAdmin: true } });
    expect(result.items[0]).not.toHaveProperty('viewsLast7Days');
    expect(result.items[0]).not.toHaveProperty('dailyViews');
  });

  it('signs a thumbnail only for the callers own rows on mine and computes facets', async () => {
    mocks.aggregate
      .mockResolvedValueOnce([{ rows: [{ ...row({}), thumbnailKey: 'k' }], total: [{ n: 1 }] }])
      .mockResolvedValueOnce([{ byKind: [{ _id: 'bundle', n: 2 }], withComments: [{ n: 4 }], byTag: [] }]);
    const result = await listPublishedPages({ user: OWNER, mine: true, facets: true });
    expect(result.items[0]).toHaveProperty('thumbnailUrl', 'https://thumb.test/x');
    expect(result.facets).toMatchObject({ kind: { bundle: 2 }, comments: 4 });
  });
});

describe('getPublishedPage', () => {
  const lean = (doc: unknown) => ({ select: () => ({ lean: async () => doc }) });
  const publicRow = () => ({ publicId: 'pub-1', ownerId: 'owner-1', visibility: 'public', title: 'T' });

  it.each(['previous-owner', 'owner-1'])(
    'serializes only the current owner standing permission in management GET (%s)',
    async grantedBy => {
      const grant = { visibility: 'organization', grantedBy, grantedAt: new Date('2026-01-01T00:00:00Z') };
      mocks.findOne.mockReturnValue(lean({ ...publicRow(), agentUpdatePermission: grant }));
      const result = await getPublishedPage({ user: OWNER, publicId: 'pub-1' });
      expect(result.isManager).toBe(true);
      expect(result.artifact.agentUpdatePermission).toEqual(grantedBy === OWNER.id ? grant : null);
    }
  );

  it('preserves an absent permission field in management GET', async () => {
    mocks.findOne.mockReturnValue(lean(publicRow()));
    const result = await getPublishedPage({ user: OWNER, publicId: 'pub-1' });
    expect(result.isManager).toBe(true);
    expect(result.artifact).not.toHaveProperty('agentUpdatePermission');
  });

  it('returns the management document with secrets stripped for the owner', async () => {
    mocks.findOne.mockReturnValue(
      lean({ ...publicRow(), renderedBody: 'x', accessGate: { kind: 'passphrase', passphraseHash: 'h' } })
    );
    const { artifact, isManager } = await getPublishedPage({ user: OWNER, publicId: 'pub-1' });
    expect(isManager).toBe(true);
    expect(artifact).not.toHaveProperty('renderedBody');
    expect(artifact.accessGate).toEqual({ kind: 'passphrase' });
  });

  it('returns the record to an anonymous viewer of an ungated public page', async () => {
    mocks.findOne.mockReturnValue(lean(publicRow()));
    expect(await getPublishedPage({ publicId: 'pub-1' })).toMatchObject({ isManager: false });
  });

  it('throws not_found (404) for a missing page', async () => {
    mocks.findOne.mockReturnValue(lean(null));
    const error = await errorOf(getPublishedPage({ user: OWNER, publicId: 'x' }));
    expect(error).toMatchObject({ statusCode: 404, message: 'Artifact not found' });
    expect(error.additionalInfo.errorCode).toBe('not_found');
  });

  it('throws authentication_required (401) for an anonymous viewer of a private page', async () => {
    mocks.findOne.mockReturnValue(lean({ ...publicRow(), visibility: 'private' }));
    const error = await errorOf(getPublishedPage({ publicId: 'pub-1' }));
    expect(error.statusCode).toBe(401);
    expect(error.additionalInfo.errorCode).toBe('authentication_required');
  });

  it('throws forbidden (403) for a non-manager of a private page', async () => {
    mocks.findOne.mockReturnValue(lean({ ...publicRow(), visibility: 'private' }));
    const error = await errorOf(getPublishedPage({ user: OTHER, publicId: 'pub-1' }));
    expect(error.statusCode).toBe(403);
    expect(error.additionalInfo.errorCode).toBe('forbidden');
  });

  it('hides a gated public page and a page of a non-live owner from non-managers', async () => {
    mocks.findOne.mockReturnValue(lean({ ...publicRow(), accessGate: { kind: 'passphrase' } }));
    expect((await errorOf(getPublishedPage({ user: OTHER, publicId: 'pub-1' }))).statusCode).toBe(404);

    mocks.findOne.mockReturnValue(lean(publicRow()));
    mocks.loadLivePublisher.mockResolvedValue(null);
    expect((await errorOf(getPublishedPage({ user: OTHER, publicId: 'pub-1' }))).statusCode).toBe(404);
  });
});

describe('updatePublishedPage', () => {
  const run = (patch: Parameters<typeof updatePublishedPage>[0]['patch'], artifact = makeArtifact(), user = OWNER) => {
    mocks.findOne.mockResolvedValue(artifact);
    return updatePublishedPage({ user, logger, publicId: 'pub-1', patch });
  };

  it('records the org a personal page is shared with when it moves to organization visibility', async () => {
    const artifact = makeArtifact({ visibility: 'private', organizationId: null });
    await run({ visibility: 'organization' }, artifact);
    expect(mocks.organizationAudience).toHaveBeenCalledWith({
      tier: 'user',
      visibility: 'organization',
      ownerId: 'owner-1',
      current: null,
    });
    expect(artifact.organizationId).toBe('org_owner');
    expect(artifact.save).toHaveBeenCalled();
  });

  it.each([
    ['without organization visibility', { organizationId: 'org_a' }],
    ['with another visibility', { visibility: 'private' as const, organizationId: 'org_a' }],
    ['other than the one the page keeps', { visibility: 'organization' as const, organizationId: 'org_b' }],
  ])('refuses an organizationId %s', async (_label, patch) => {
    const artifact = makeArtifact({ visibility: 'organization', organizationId: 'org_a' });
    await expect(run(patch, artifact)).rejects.toMatchObject({ statusCode: 400 });
    expect(artifact.save).not.toHaveBeenCalled();
  });

  it('offers the current org only while the page is organization-visible, and clears it on leaving', async () => {
    const shared = makeArtifact({ visibility: 'organization', organizationId: 'org_a' });
    await run({ visibility: 'organization' }, shared);
    expect(mocks.organizationAudience).toHaveBeenLastCalledWith(expect.objectContaining({ current: 'org_a' }));

    const stale = makeArtifact({ visibility: 'private', organizationId: 'org_a' });
    await run({ visibility: 'organization' }, stale);
    expect(mocks.organizationAudience).toHaveBeenLastCalledWith(expect.objectContaining({ current: null }));

    const leaving = makeArtifact({ visibility: 'organization', organizationId: 'org_a' });
    await run({ visibility: 'private' }, leaving);
    expect(leaving.organizationId).toBeNull();
  });

  it('refuses organization visibility with 400 invalid_override when the owner has no org, saving nothing', async () => {
    mocks.organizationAudience.mockResolvedValueOnce({ ok: false, code: 'invalid_override', error: 'no org' });
    const artifact = makeArtifact({ visibility: 'private' });
    const error = await errorOf(run({ visibility: 'organization' }, artifact));
    expect(error.statusCode).toBe(400);
    expect(error.additionalInfo.errorCode).toBe('invalid_override');
    expect(artifact.visibility).toBe('private');
    expect(artifact.save).not.toHaveBeenCalled();
  });

  it('applies the patch, saves and returns the document without the thumbnail', async () => {
    const artifact = makeArtifact();
    const json = await run({ title: 'New', tags: ['B', 'b'] }, artifact);
    expect(artifact.title).toBe('New');
    expect(artifact.save).toHaveBeenCalled();
    expect(json).not.toHaveProperty('thumbnail');
    expect(mocks.invalidatePublishCdn).toHaveBeenCalled();
  });

  it('hashes a passphrase and never echoes the hash', async () => {
    const artifact = makeArtifact();
    const json = await run({ accessGate: { kind: 'passphrase', passphrase: 'correct horse' } }, artifact);
    expect((artifact.accessGate as { passphraseHash: string }).passphraseHash).toMatch(/^\$2[aby]\$/);
    expect(JSON.stringify(json)).not.toContain('$2');
    expect(mocks.assertOutbound).not.toHaveBeenCalled();
  });

  it('checks the outbound gate and the public-link policy when exposure widens', async () => {
    await run({ visibility: 'public' }, makeArtifact({ visibility: 'private' }));
    expect(mocks.assertPublicationPublicLink).toHaveBeenCalled();
    expect(mocks.assertOutbound).toHaveBeenCalledTimes(1);
    expect(mocks.restrictDuplicatePublications).toHaveBeenCalled();
    expect(mocks.consume).toHaveBeenCalledTimes(1);
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it.each([
    ['user-bound', { tier: 'user', scopeId: 'owner-1' }],
    ['tier-bound', { tier: 'organization', scopeId: '65a0000000000000000000f1' }],
    ['source-bound', { tier: 'user', scopeId: 'owner-1', source: { artifactId: 'art-1' } }],
  ])('checks a %s page against the owner and the credential when a key widens it', async (_, binding) => {
    const credential = { billingOrganizationId: 'key-org' };
    mocks.findOne.mockResolvedValue(makeArtifact({ visibility: 'private', ...binding }));
    await updatePublishedPage({ user: OWNER, logger, publicId: 'pub-1', patch: { visibility: 'public' }, credential });
    expect(mocks.assertPublicationPublicLink).toHaveBeenCalledWith({
      tier: binding.tier,
      scopeId: binding.scopeId,
      source: (binding as { source?: unknown }).source,
      ownerId: 'owner-1',
      credential,
    });
  });

  it('passes no credential for a session widening', async () => {
    await run({ visibility: 'public' }, makeArtifact({ visibility: 'private' }));
    expect(mocks.assertPublicationPublicLink).toHaveBeenCalledWith(expect.objectContaining({ credential: undefined }));
  });

  it('saves nothing when the policy refuses a key widening', async () => {
    const artifact = makeArtifact({ visibility: 'private' });
    mocks.findOne.mockResolvedValue(artifact);
    mocks.assertPublicationPublicLink.mockRejectedValueOnce(new Error('blocked'));
    await expect(
      updatePublishedPage({
        user: OWNER,
        logger,
        publicId: 'pub-1',
        patch: { visibility: 'public' },
        credential: { billingOrganizationId: null },
      })
    ).rejects.toThrow('blocked');
    expect(artifact.save).not.toHaveBeenCalled();
  });

  it('does not charge a non-widening edit', async () => {
    await run({ title: 'x' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('throws not_found (404)', async () => {
    mocks.findOne.mockResolvedValue(null);
    const error = await errorOf(updatePublishedPage({ user: OWNER, logger, publicId: 'x', patch: {} }));
    expect(error.statusCode).toBe(404);
    expect(error.additionalInfo.errorCode).toBe('not_found');
  });

  it('throws forbidden (403) for a non-owner and lets an admin through', async () => {
    const error = await errorOf(run({ title: 'x' }, makeArtifact(), OTHER));
    expect(error).toMatchObject({ statusCode: 403, message: 'Not authorized to update this artifact' });
    expect(error.additionalInfo.errorCode).toBe('forbidden');
    await expect(run({ title: 'x' }, makeArtifact(), { id: 'a', isAdmin: true })).resolves.toBeDefined();
  });

  it('throws invalid_override (400) with the legacy code', async () => {
    mocks.resolveVisibility.mockReturnValue({ ok: false, error: 'nope', code: 'invalid_override' });
    const error = await errorOf(run({ visibility: 'org' }));
    expect(error.statusCode).toBe(400);
    expect(error.additionalInfo.errorCode).toBe('invalid_override');
    expect(toLegacyErrorBody(error as never)).toEqual({ error: 'nope', code: 'invalid_override' });
  });

  it('throws invalid_domain (400) for a bare public suffix', async () => {
    const error = await errorOf(run({ accessGate: { kind: 'domain', allowedDomains: ['co.uk'] } }));
    expect(error.statusCode).toBe(400);
    expect(error.additionalInfo.errorCode).toBe('invalid_domain');
    expect(toLegacyErrorBody(error as never).code).toBe('INVALID_DOMAIN');
  });

  it('throws gate_requires_enforcing_surface (400) for a gate on a private page without a live link', async () => {
    const error = await errorOf(
      run({ accessGate: { kind: 'passphrase', passphrase: 'correct horse' } }, makeArtifact({ visibility: 'private' }))
    );
    expect(error.statusCode).toBe(400);
    expect(error.additionalInfo.errorCode).toBe('gate_requires_enforcing_surface');
    expect(toLegacyErrorBody(error as never).code).toBe('GATE_REQUIRES_ENFORCING_SURFACE');
  });

  it('maps a rejected embed allowlist to its lowercased errorCode and legacy code', async () => {
    mocks.validateEmbedOrigins.mockReturnValue({ ok: false, error: 'bad origin', code: 'EMBED_ORIGIN_INVALID' });
    const error = await errorOf(run({ embedOrigins: ['http://x'] }));
    expect(error.statusCode).toBe(400);
    expect(error.additionalInfo.errorCode).toBe('embed_origin_invalid');
    expect(toLegacyErrorBody(error as never)).toEqual({ error: 'bad origin', code: 'EMBED_ORIGIN_INVALID' });
  });

  it('does not classify foreign errors as its own', async () => {
    const trust = Object.assign(new Error('x'), {
      statusCode: 403,
      additionalInfo: { errorCode: 'account_trust_required' },
    });
    expect(isManagePublishedPageError(trust)).toBe(false);
    mocks.assertOutbound.mockRejectedValueOnce(trust);
    await expect(run({ discoverable: true }, makeArtifact())).rejects.toBe(trust);
  });
});

describe('listing a page in Explore', () => {
  const patchPage = async (
    patch: Record<string, unknown>,
    page: Record<string, unknown> = {},
    user: object = OWNER
  ) => {
    const artifact = makeArtifact({ listedInExplore: false, ...page }) as ReturnType<typeof makeArtifact> & {
      listedInExplore: boolean;
    };
    mocks.findOne.mockResolvedValue(artifact);
    await updatePublishedPage({ user: user as never, logger, publicId: 'pub-1', patch: patch as never });
    return artifact;
  };

  it('lists and unlists a public ungated page', async () => {
    expect((await patchPage({ listedInExplore: true })).listedInExplore).toBe(true);
    expect((await patchPage({ listedInExplore: false }, { listedInExplore: true })).listedInExplore).toBe(false);
  });

  it.each([
    ['private', { visibility: 'private' }],
    ['project', { visibility: 'project' }],
    ['organization', { visibility: 'organization' }],
    ['passphrase-gated', { accessGate: { kind: 'passphrase' } }],
    ['domain-gated', { accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } }],
  ])('does not list a %s page', async (_label, page) => {
    expect((await patchPage({ listedInExplore: true }, page)).listedInExplore).toBe(false);
  });

  it.each([
    ['leaves public', { visibility: 'private' }],
    ['gains a passphrase', { accessGate: { kind: 'passphrase', passphrase: 'long-enough' } }],
    ['gains a domain gate', { accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } }],
    [
      'gains a gate in the request that lists it',
      { listedInExplore: true, accessGate: { kind: 'passphrase', passphrase: 'long-enough' } },
    ],
  ])('clears the listing in the same save when the page %s', async (_label, patch) => {
    const artifact = await patchPage(patch, { listedInExplore: true });
    expect(artifact.listedInExplore).toBe(false);
    expect(artifact.save).toHaveBeenCalledOnce();
  });

  it('keeps the listing through an unrelated edit', async () => {
    expect((await patchPage({ title: 'New' }, { listedInExplore: true })).listedInExplore).toBe(true);
  });

  it('does not restore the listing when the page goes private and then public again', async () => {
    const artifact = await patchPage({ visibility: 'private' }, { listedInExplore: true });
    await updatePublishedPage({ user: OWNER, logger, publicId: 'pub-1', patch: { visibility: 'public' } });
    expect(artifact.visibility).toBe('public');
    expect(artifact.listedInExplore).toBe(false);
  });

  it.each([
    ['the owner lists it', { listedInExplore: true }, {}, OWNER, 'added', 'owner'],
    ['the owner unlists it', { listedInExplore: false }, { listedInExplore: true }, OWNER, 'removed', 'owner'],
    [
      'a manager unlists it',
      { listedInExplore: false },
      { listedInExplore: true },
      { id: 'admin-1', isAdmin: true },
      'removed',
      'manager',
    ],
    ['it leaves public', { visibility: 'private' }, { listedInExplore: true }, OWNER, 'removed', 'not_public'],
  ])('logs one listing change when %s', async (_label, patch, page, user, change, reason) => {
    await patchPage(patch, page, user);
    expect(recordListing.mock.calls).toEqual([[{ publicId: 'pub-1', change, reason, userId: String(user.id) }]]);
  });

  it.each([
    ['an unrelated edit', { title: 'New' }, { listedInExplore: true }],
    ['listing a listed page', { listedInExplore: true }, { listedInExplore: true }],
    ['listing a private page', { listedInExplore: true }, { visibility: 'private' }],
  ])('logs no listing change for %s', async (_label, patch, page) => {
    await patchPage(patch, page);
    expect(recordListing).not.toHaveBeenCalled();
  });

  it('treats listing as widening exposure, and unlisting as not', async () => {
    await patchPage({ listedInExplore: true });
    expect(mocks.assertOutbound).toHaveBeenCalledOnce();
    expect(mocks.consume).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    await patchPage({ listedInExplore: false }, { listedInExplore: true });
    expect(mocks.assertOutbound).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('lets only the owner list a page, while any manager may unlist it', async () => {
    const admin = { id: 'admin-1', isAdmin: true };
    const artifact = makeArtifact({ listedInExplore: false });
    mocks.findOne.mockResolvedValue(artifact);
    const error = await errorOf(
      updatePublishedPage({ user: admin as never, logger, publicId: 'pub-1', patch: { listedInExplore: true } })
    );
    expect(error.statusCode).toBe(403);
    expect(artifact.save).not.toHaveBeenCalled();

    expect((await patchPage({ listedInExplore: false }, { listedInExplore: true }, admin)).listedInExplore).toBe(false);
  });

  it("refuses the owner's API key, which may still unlist", async () => {
    const credential = { keyId: 'key-1' } as never;
    mocks.findOne.mockResolvedValue(makeArtifact({ listedInExplore: false }));
    const patchWithKey = (listedInExplore: boolean) =>
      updatePublishedPage({ user: OWNER, logger, publicId: 'pub-1', patch: { listedInExplore }, credential });
    expect((await errorOf(patchWithKey(true))).statusCode).toBe(403);

    const listed = makeArtifact({ listedInExplore: true });
    mocks.findOne.mockResolvedValue(listed);
    await patchWithKey(false);
    expect(listed).toMatchObject({ listedInExplore: false });
  });

  it('answers 409 and refunds the allowance when the page changed under the save', async () => {
    const artifact = makeArtifact({
      listedInExplore: false,
      save: vi.fn().mockRejectedValue(Object.assign(new Error('gone'), { name: 'DocumentNotFoundError' })),
    });
    mocks.findOne.mockResolvedValue(artifact);
    const error = await errorOf(
      updatePublishedPage({ user: OWNER, logger, publicId: 'pub-1', patch: { listedInExplore: true } })
    );
    expect(error.statusCode).toBe(409);
    expect(mocks.refund).toHaveBeenCalledOnce();
  });

  it('refuses to list a page while Explore is switched off, but still unlists one', async () => {
    mocks.exploreEnabled.mockResolvedValue(false);
    try {
      mocks.findOne.mockResolvedValue(makeArtifact({ listedInExplore: false }));
      const error = await errorOf(
        updatePublishedPage({ user: OWNER, logger, publicId: 'pub-1', patch: { listedInExplore: true } })
      );
      expect(error.statusCode).toBe(403);
      expect(error.additionalInfo.errorCode).toBe('feature_disabled');
      expect(mocks.exploreEnabled).toHaveBeenCalledWith('EnableExplore');
      expect((await patchPage({ listedInExplore: false }, { listedInExplore: true })).listedInExplore).toBe(false);
    } finally {
      mocks.exploreEnabled.mockResolvedValue(true);
    }
  });

  it('lets an admin list their own page while Explore is switched off, to seed it', async () => {
    mocks.exploreEnabled.mockResolvedValue(false);
    try {
      const admin = { id: 'owner-1', isAdmin: true };
      expect((await patchPage({ listedInExplore: true }, {}, admin)).listedInExplore).toBe(true);
    } finally {
      mocks.exploreEnabled.mockResolvedValue(true);
    }
  });
});

describe('who Explore shows a page to', () => {
  type Page = ReturnType<typeof makeArtifact> & { listedInExplore?: boolean; exploreAudience?: string };
  const LISTED = { listedInExplore: true };
  const load = (page: Record<string, unknown>) => {
    const artifact = makeArtifact({ listedInExplore: false, ...page }) as Page;
    mocks.findOne.mockResolvedValue(artifact);
    return artifact;
  };
  const patchAs = (patch: Record<string, unknown>, user: object = OWNER, credential?: unknown) =>
    updatePublishedPage({
      user: user as never,
      logger,
      publicId: 'pub-1',
      patch: patch as never,
      credential: credential as never,
    });
  const patchPage = async (patch: Record<string, unknown>, page: Record<string, unknown> = {}) => {
    const artifact = load(page);
    await patchAs(patch);
    return artifact;
  };
  const withSettings = async (on: string[], run: () => Promise<void>) => {
    mocks.exploreEnabled.mockImplementation(async key => on.includes(key));
    try {
      await run();
    } finally {
      mocks.exploreEnabled.mockReset().mockResolvedValue(true);
    }
  };

  it('stores the audience the owner lists it for', async () => {
    expect(await patchPage({ listedInExplore: true, exploreAudience: 'everyone' })).toMatchObject({
      listedInExplore: true,
      exploreAudience: 'everyone',
    });
  });

  it('stores members when a request lists a page without naming an audience', async () => {
    expect((await patchPage({ listedInExplore: true })).exploreAudience).toBe('members');
  });

  it('widens an already listed page, as one counted publish action behind the trust gate', async () => {
    expect((await patchPage({ exploreAudience: 'everyone' }, LISTED)).exploreAudience).toBe('everyone');
    expect(mocks.assertOutbound).toHaveBeenCalledOnce();
    expect(mocks.consume).toHaveBeenCalledOnce();
  });

  it('leaves the audience alone on an unrelated edit or a repeated listing', async () => {
    const page = { ...LISTED, exploreAudience: 'everyone' };
    expect((await patchPage({ title: 'New' }, page)).exploreAudience).toBe('everyone');
    expect((await patchPage({ listedInExplore: true }, page)).exploreAudience).toBe('everyone');
    expect((await patchPage({ title: 'New' }, LISTED)).exploreAudience).toBeUndefined();
  });

  it.each([
    ['is unlisted', { listedInExplore: false }],
    ['is made private', { visibility: 'private' }],
    ['is given a passphrase', { accessGate: { kind: 'passphrase', passphrase: 'long-enough' } }],
    [
      'is given a passphrase in the request that widens it',
      {
        exploreAudience: 'everyone',
        accessGate: { kind: 'passphrase', passphrase: 'long-enough' },
      },
    ],
  ])('clears the audience with the listing when the page %s', async (_label, patch) => {
    expect(await patchPage(patch, { ...LISTED, exploreAudience: 'everyone' })).toMatchObject({
      listedInExplore: false,
      exploreAudience: 'members',
    });
  });

  it.each([
    ['an admin', { id: 'admin-1', isAdmin: true }, {}, undefined],
    [
      'a manager of the organization it lives in',
      OWNER,
      { tier: 'organization', scopeId: '65a0000000000000000000f1', ownerId: 'other-1' },
      undefined,
    ],
    ["the owner's API key", OWNER, {}, { keyId: 'key-1' }],
  ])('refuses everyone from %s, who may still narrow it', async (_label, user, page, credential) => {
    const refused = load({ ...LISTED, ...page });
    const error = await errorOf(patchAs({ exploreAudience: 'everyone' }, user, credential));
    expect(error).toMatchObject({
      statusCode: 403,
      message: 'Only the signed-in page owner can show it in Explore',
    });
    expect(refused.save).not.toHaveBeenCalled();

    const narrowed = load({ ...LISTED, exploreAudience: 'everyone', ...page });
    await patchAs({ exploreAudience: 'members' }, user, credential);
    expect(narrowed.exploreAudience).toBe('members');
  });

  it('refuses everyone while Explore is not open to signed-out visitors, and lists for members', async () => {
    await withSettings(['EnableExplore'], async () => {
      const refused = load(LISTED);
      expect(await errorOf(patchAs({ exploreAudience: 'everyone' }))).toMatchObject({
        statusCode: 403,
        additionalInfo: { errorCode: 'feature_disabled' },
      });
      expect(refused.save).not.toHaveBeenCalled();
      expect((await patchPage({ listedInExplore: true })).exploreAudience).toBe('members');
    });
  });

  it('answers 409 when the page is no longer in Explore', async () => {
    const artifact = load({});
    expect((await errorOf(patchAs({ exploreAudience: 'everyone' }))).statusCode).toBe(409);
    expect(artifact.save).not.toHaveBeenCalled();
  });
});

describe('the standing agent permission', () => {
  it('is not something a PATCH can set', async () => {
    const artifact = makeArtifact({ agentUpdatePermission: null });
    mocks.findOne.mockResolvedValue(artifact);
    const patch = { title: 'New', agentUpdatePermission: { visibility: 'public', grantedBy: 'owner-1' } };
    await updatePublishedPage({ user: OWNER, logger, publicId: 'pub-1', patch: patch as never });
    expect(artifact.agentUpdatePermission).toBeNull();
  });

  const grantRun = (on: boolean, user = OWNER, matchedCount = 1, page: Record<string, unknown> = {}) => {
    mocks.findOne.mockReturnValue({
      select: async () => makeArtifact({ _id: 'doc-1', visibility: 'organization', shareTokens: [], ...page }),
    });
    mocks.updateOne.mockResolvedValue({ matchedCount });
    return setAgentUpdatePermission({ user, publicId: 'pub-1', on });
  };
  const noLiveLink = { shareTokens: { $not: { $elemMatch: { revokedAt: null } } } };

  it('grants at the current visibility, pinned to it and to having no live share link, and revokes', async () => {
    const grant = await grantRun(true);
    expect(grant).toMatchObject({ visibility: 'organization', grantedAt: expect.any(Date) });
    expect(mocks.updateOne).toHaveBeenCalledWith(
      { _id: 'doc-1', deletedAt: null, visibility: 'organization', ...noLiveLink },
      {
        $set: { agentUpdatePermission: expect.objectContaining({ visibility: 'organization', grantedBy: 'owner-1' }) },
      },
      { runValidators: true }
    );
    expect(await grantRun(false)).toBeNull();
    expect(mocks.updateOne).toHaveBeenLastCalledWith(
      { _id: 'doc-1', deletedAt: null },
      { $set: { agentUpdatePermission: null } },
      { runValidators: true }
    );
  });

  it('does not pin the link state when the page already reaches link holders or is public', async () => {
    await grantRun(true, OWNER, 1, { shareTokens: [{ token: 't' }] });
    expect(mocks.updateOne).toHaveBeenLastCalledWith(
      { _id: 'doc-1', deletedAt: null, visibility: 'organization' },
      expect.anything(),
      { runValidators: true }
    );
    await grantRun(true, OWNER, 1, { visibility: 'public' });
    expect(mocks.updateOne).toHaveBeenLastCalledWith(
      { _id: 'doc-1', deletedAt: null, visibility: 'public' },
      expect.anything(),
      { runValidators: true }
    );
  });

  it('refuses a non-manager and a page whose visibility moved before the write', async () => {
    expect((await errorOf(grantRun(true, OTHER))).statusCode).toBe(403);
    expect((await errorOf(grantRun(true, OWNER, 0))).statusCode).toBe(404);
  });

  it('lets only the owner grant, while any manager may revoke', async () => {
    const admin = { id: 'admin-1', isAdmin: true };
    const refused = await errorOf(grantRun(true, admin));
    expect(refused).toMatchObject({ statusCode: 403, message: 'Only the page owner can allow agent updates' });
    expect(mocks.updateOne).not.toHaveBeenCalled();
    expect(await grantRun(false, admin)).toBeNull();
    expect(mocks.updateOne).toHaveBeenCalledWith(
      { _id: 'doc-1', deletedAt: null },
      { $set: { agentUpdatePermission: null } },
      { runValidators: true }
    );
  });
});

describe('deletePublishedPage', () => {
  it('soft-deletes, purges the CDN for a public page and removes thumbnails', async () => {
    const artifact = makeArtifact();
    mocks.findOne.mockResolvedValue(artifact);
    await deletePublishedPage({ user: OWNER, logger, publicId: 'pub-1' });
    expect(artifact.softDelete).toHaveBeenCalledWith('owner-1');
    expect(mocks.invalidatePublishCdn).toHaveBeenCalled();
    expect(mocks.deletePublishThumbnails).toHaveBeenCalledWith(['pub-1'], logger);
  });

  it.each([
    ['the owner', OWNER, 'owner'],
    ['a manager', { id: 'admin-1', isAdmin: true }, 'manager'],
  ])('logs that a listed page left Explore when %s unpublishes it', async (_label, user, reason) => {
    recordListing.mockClear();
    mocks.findOne.mockResolvedValue(makeArtifact({ listedInExplore: true }));
    await deletePublishedPage({ user, logger, publicId: 'pub-1' });
    expect(recordListing.mock.calls).toEqual([
      [{ publicId: 'pub-1', change: 'removed', reason, userId: String(user.id) }],
    ]);
  });

  it('logs no listing change when the unpublished page was not in Explore', async () => {
    recordListing.mockClear();
    mocks.findOne.mockResolvedValue(makeArtifact());
    await deletePublishedPage({ user: OWNER, logger, publicId: 'pub-1' });
    expect(recordListing).not.toHaveBeenCalled();
  });

  it('throws not_found (404) and forbidden (403)', async () => {
    mocks.findOne.mockResolvedValue(null);
    const missing = await errorOf(deletePublishedPage({ user: OWNER, logger, publicId: 'x' }));
    expect(missing.statusCode).toBe(404);
    mocks.findOne.mockResolvedValue(makeArtifact());
    const denied = await errorOf(deletePublishedPage({ user: OTHER, logger, publicId: 'pub-1' }));
    expect(denied).toMatchObject({ statusCode: 403, message: 'Not authorized to delete this artifact' });
    expect(denied.additionalInfo.errorCode).toBe('forbidden');
  });
});

describe('exposure ceiling', () => {
  const key = (exposureCeiling: string, extra: Record<string, unknown> = {}) =>
    ({ billingOrganizationId: null, keyId: 'k1', exposureCeiling, ...extra }) as never;
  const update = (
    patch: Parameters<typeof updatePublishedPage>[0]['patch'],
    credential: never,
    artifact = makeArtifact({ visibility: 'private' })
  ) => {
    mocks.findOne.mockResolvedValue(artifact);
    return updatePublishedPage({ user: OWNER, logger, publicId: 'pub-1', patch, credential });
  };

  beforeEach(() => {
    vi.stubEnv('APP_URL', 'https://app.test');
  });

  // Opening comments is judged against who can already see the page: an organization page here.
  it.each([
    ['public', { visibility: 'public' }, 'private'],
    ['organization', { visibility: 'organization' }, 'private'],
    ['comment opening', { commentPolicy: 'open' }, 'organization'],
  ] as const)(
    'holds a %s change above a private ceiling with nothing saved or counted',
    async (_, patch, visibility) => {
      const artifact = makeArtifact({ visibility });
      await expect(update(patch, key('private'), artifact)).rejects.toMatchObject({
        statusCode: 202,
        additionalInfo: { status: 'needs_confirmation', confirmation_id: 'conf-1' },
      });
      expect(mocks.createConfirmation).toHaveBeenCalledTimes(1);
      expect(mocks.createConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'owner-1', credentialKeyId: 'k1', operation: 'updateSettings' })
      );
      expect(artifact.save).not.toHaveBeenCalled();
      expect(mocks.consume).not.toHaveBeenCalled();
    }
  );

  it('lets a change within the ceiling through, and a narrowing or a session without asking', async () => {
    const widened = makeArtifact({ visibility: 'private' });
    await update({ visibility: 'public' }, key('public'), widened);
    expect(widened.save).toHaveBeenCalledTimes(1);
    expect(widened.visibility).toBe('public');

    const narrowed = makeArtifact();
    await update({ visibility: 'private' }, key('private'), narrowed);
    expect(narrowed.save).toHaveBeenCalledTimes(1);
    expect(narrowed.visibility).toBe('private');

    const bySession = makeArtifact({ visibility: 'private' });
    mocks.findOne.mockResolvedValue(bySession);
    await updatePublishedPage({ user: OWNER, logger, publicId: 'pub-1', patch: { visibility: 'public' } });
    expect(bySession.save).toHaveBeenCalledTimes(1);
    expect(bySession.visibility).toBe('public');

    expect(mocks.createConfirmation).not.toHaveBeenCalled();
  });

  it('runs the org policy check again on an approved replay, and saves nothing when it now refuses', async () => {
    await expect(update({ visibility: 'public' }, key('private'))).rejects.toMatchObject({ statusCode: 202 });
    const { operation, frozen } = (mocks.createConfirmation.mock.calls[0] as unknown as [Record<string, never>])[0];
    const credential = key('private', { confirmation: { id: 'conf-1', operation, frozen } });
    mocks.assertPublicationPublicLink.mockRejectedValueOnce(
      new HTTPError(403, 'Your organization does not allow public links', { errorCode: 'public_sharing_blocked' })
    );

    const artifact = makeArtifact({ visibility: 'private' });
    await expect(update({ visibility: 'public' }, credential, artifact)).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: 'public_sharing_blocked' },
    });
    expect(mocks.assertPublicationPublicLink).toHaveBeenCalledWith(expect.objectContaining({ credential }));
    expect(artifact.save).not.toHaveBeenCalled();
  });

  it('runs a replay only on the frozen state it was approved with', async () => {
    await expect(update({ visibility: 'public' }, key('private'))).rejects.toMatchObject({ statusCode: 202 });
    const { operation, frozen } = (mocks.createConfirmation.mock.calls[0] as unknown as [Record<string, never>])[0];
    const confirmation = { id: 'conf-1', operation, frozen };

    const artifact = makeArtifact({ visibility: 'private' });
    await update({ visibility: 'public' }, key('private', { confirmation }), artifact);
    expect(artifact.save).toHaveBeenCalled();

    const moved = makeArtifact({ visibility: 'organization' });
    await expect(update({ visibility: 'public' }, key('private', { confirmation }), moved)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: 'confirmation_stale' },
    });
    expect(moved.save).not.toHaveBeenCalled();
    expect(mocks.createConfirmation).toHaveBeenCalledTimes(1);
  });

  it('holds a move to another organization under the same visibility, naming and freezing both', async () => {
    const artifact = makeArtifact({ visibility: 'organization', organizationId: 'org_a' });
    await expect(update({ visibility: 'organization' }, key('private'), artifact)).rejects.toMatchObject({
      statusCode: 202,
    });
    const created = (mocks.createConfirmation.mock.calls[0] as unknown as [Record<string, Record<string, unknown>>])[0];
    expect(created.summary).toMatchObject({
      from: 'organization',
      to: 'organization',
      from_organization: 'org_a',
      to_organization: 'org_owner',
    });
    expect(created.frozen).toMatchObject({ organizationId: 'org_owner', before: { organizationId: 'org_a' } });
    expect(artifact.save).not.toHaveBeenCalled();
  });

  it('lets an organization page that keeps its organization through without asking', async () => {
    const artifact = makeArtifact({ visibility: 'organization', organizationId: 'org_owner' });
    await update({ visibility: 'organization' }, key('private'), artifact);
    expect(mocks.createConfirmation).not.toHaveBeenCalled();
    expect(artifact.save).toHaveBeenCalled();
  });

  it('runs a replay only while it would reach the organization that was approved', async () => {
    await expect(update({ visibility: 'organization' }, key('private'))).rejects.toMatchObject({ statusCode: 202 });
    const { operation, frozen } = (mocks.createConfirmation.mock.calls[0] as unknown as [Record<string, never>])[0];
    const confirmation = { id: 'conf-1', operation, frozen };

    mocks.organizationAudience.mockResolvedValueOnce({ ok: true, organizationId: 'org_other' });
    const elsewhere = makeArtifact({ visibility: 'private' });
    await expect(
      update({ visibility: 'organization' }, key('private', { confirmation }), elsewhere)
    ).rejects.toMatchObject({ statusCode: 409, additionalInfo: { errorCode: 'confirmation_stale' } });
    expect(elsewhere.save).not.toHaveBeenCalled();

    const same = makeArtifact({ visibility: 'private' });
    await update({ visibility: 'organization' }, key('private', { confirmation }), same);
    expect(same.save).toHaveBeenCalled();
    expect(same.organizationId).toBe('org_owner');
  });

  it('does not hold opening comments on a page only the owner can see', async () => {
    await update({ commentPolicy: 'open' }, key('private'));
    expect(mocks.createConfirmation).not.toHaveBeenCalled();
  });

  it('always holds an unpublish for a key with a ceiling', async () => {
    const artifact = makeArtifact();
    mocks.findOne.mockResolvedValue(artifact);
    await expect(
      deletePublishedPage({ user: OWNER, logger, publicId: 'pub-1', credential: key('public') })
    ).rejects.toMatchObject({ statusCode: 202 });
    expect(mocks.createConfirmation).toHaveBeenCalledWith(expect.objectContaining({ operation: 'unpublish' }));
    expect(artifact.softDelete).not.toHaveBeenCalled();
  });
});
