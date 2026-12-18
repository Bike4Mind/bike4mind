import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DATA_LAKES } from '@bike4mind/common';
import type { EntitlementRequest } from '@bike4mind/server-utils/entitlements/index';

// Hoisted so the vi.mock factories (hoisted above imports) can reference them.
const { mockListDataLakes, mockListAllDataLakes, mockGetRequestEntitlements, mockFindMembershipOrgIds } = vi.hoisted(
  () => ({
    mockListDataLakes: vi.fn(),
    mockListAllDataLakes: vi.fn(),
    mockGetRequestEntitlements: vi.fn(),
    mockFindMembershipOrgIds: vi.fn(),
  })
);

// toAccessContext is deliberately NOT mocked - the point of these tests is that
// resolveAccessibleLakes goes through it, so the entitlement keys reach the DB filter.
vi.mock('@bike4mind/services/dataLakeService/listDataLakes', () => ({
  listDataLakes: mockListDataLakes,
  listAllDataLakes: mockListAllDataLakes,
}));
vi.mock('@bike4mind/services/fabFileService/search', () => ({ search: vi.fn() }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: { settings: true },
}));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({
  dataLakeAccessGrantRepository: { grants: true },
}));
vi.mock('@bike4mind/database/models/ai/DataLakeModel', () => ({ dataLakeRepository: {} }));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ fabFileRepository: {} }));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ projectRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  userRepository: {},
}));
// toAccessContext resolves the membership set and the org-admin set here.
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findMembershipOrgIds: mockFindMembershipOrgIds,
    findIdsWithAdminRights: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({
  getRequestEntitlements: mockGetRequestEntitlements,
  getCompleteRequestEntitlements: mockGetRequestEntitlements,
}));
vi.mock('@bike4mind/server-utils/dataLakes/lakeSpaceMembership', () => ({
  lakeSpaceMembership: { liveSpaceIdsForUser: async () => [] },
  liveSpaceIdsForUser: async () => [],
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: () => ({ getSignedUrl: vi.fn() }) }));

import { resolveAccessibleLakes, adminBypassLakeIds } from '@bike4mind/server-utils/dataLakes/index';

const asReq = (user: Record<string, unknown>) => ({ user }) as unknown as EntitlementRequest;

describe('resolveAccessibleLakes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListDataLakes.mockResolvedValue([]);
    mockListAllDataLakes.mockResolvedValue([]);
    mockGetRequestEntitlements.mockResolvedValue([]);
    mockFindMembershipOrgIds.mockResolvedValue([]);
  });

  it('threads the resolved entitlement keys into the DB filter, and scopes static lakes by the same keys', async () => {
    // Building the AccessContext inline used to drop entitlementKeys, so findAccessible got no
    // entitlement arm and browse lost a lake gated by requiredEntitlement alone - a lake
    // retrieval kept, inverting the documented "browse is the wider surface" invariant. This is
    // the assertion that discriminates: the old inline literal carried no keys at all.
    // A test-only registry lake gated by tag OR entitlement, so the assertion does not depend on
    // which key (if any) a shipped registry lake carries.
    const fixtureLake = {
      id: 'test-only-entitled-lake',
      slug: 'test-only-entitled-lake',
      name: 'Test-only entitled lake',
      requiredUserTag: 'TestOnlyTag',
      requiredEntitlement: 'meetings:pro',
      fileTagPrefix: 'testonlyentitled:',
      datalakeTag: 'datalake:test-only-entitled-lake',
    };
    DATA_LAKES.push(fixtureLake);
    try {
      mockGetRequestEntitlements.mockResolvedValue(['meetings:pro']);
      mockFindMembershipOrgIds.mockResolvedValue(['org1']);

      const lakes = await resolveAccessibleLakes(asReq({ id: 'u1', tags: [], organizationId: 'org1' }));

      expect(mockListDataLakes).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'u1',
          isAdmin: false,
          entitlementKeys: ['meetings:pro'],
          organizationIds: ['org1'],
        }),
        expect.anything()
      );
      // The same keys drive the static filter, so the two halves of the merge cannot disagree about
      // what the caller holds - an entitlement-gated registry lake needs no tag.
      expect(lakes.map(l => l.id)).toContain(fixtureLake.id);
    } finally {
      const idx = DATA_LAKES.indexOf(fixtureLake);
      if (idx !== -1) DATA_LAKES.splice(idx, 1);
    }
  });

  it('skips the entitlement read for an admin and takes the list-all path', async () => {
    // A regression pin rather than coverage of the context change: the admin path behaved this
    // way before it too, and must keep doing so - the entitlement read is pure overhead for an
    // admin, whose gates grant regardless.
    await resolveAccessibleLakes(asReq({ id: 'admin', tags: [], isAdmin: true }));

    expect(mockListAllDataLakes).toHaveBeenCalledTimes(1);
    expect(mockListDataLakes).not.toHaveBeenCalled();
    expect(mockGetRequestEntitlements).not.toHaveBeenCalled();
  });

  // listDataLakes degrades both grant reads to empty when the repo is absent, so a lake held by
  // an owner or curator grant was missing from every browse surface - articles, tag-counts, the
  // rlm-answer gate, and the file-access check in pages/api/files/[id] - while the read gate
  // admitted it. Non-admin only: listAllDataLakes never calls resolveEnforceReadGrants or
  // grantedLakeReachFor, so an admin already sees every draft/active lake with or without either
  // adapter - passing them would just discard a wasted grant read (see the admin case below).
  it('threads the grants and settings adapters on the non-admin path', async () => {
    await resolveAccessibleLakes(asReq({ id: 'u1', tags: [] }));

    expect(mockListDataLakes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        db: expect.objectContaining({
          dataLakeAccessGrants: { grants: true },
          // Settings too, unlike the Slack `list` reply which omits it on purpose: browse is a READ
          // surface, so it must follow the EnforceLakeReadGrants cutover instead of freezing at
          // owner/curator and hiding a reader-granted lake the gate would admit.
          settings: { settings: true },
        }),
      })
    );
  });

  // The admin branch gets neither adapter: listAllDataLakes can't be "silently degraded" by their
  // absence because it never narrows by grant or settings in the first place (find() over every
  // draft/active lake). Pinned so a well-meant "add them for consistency" doesn't reintroduce a
  // wide indexed grants read whose result is never used on this branch.
  it('passes no grants or settings adapter on the admin path', async () => {
    await resolveAccessibleLakes(asReq({ id: 'admin', tags: [], isAdmin: true }));

    expect(mockListAllDataLakes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        db: { dataLakes: expect.anything() },
      })
    );
  });

  it('still passes no `users` adapter, which browse must not pay for', async () => {
    // The owner-name lookup exists for the manager list, which renders an owner; browse never does.
    // Pinned because the grants/settings addition edits exactly this adapter object.
    await resolveAccessibleLakes(asReq({ id: 'u1', tags: [] }));

    const [, adapters] = mockListDataLakes.mock.calls[0] as [unknown, { db: Record<string, unknown> }];
    expect(adapters.db).not.toHaveProperty('users');
  });

  it('asMember resolves through the member context for an admin: listDataLakes, not listAllDataLakes', async () => {
    mockListDataLakes.mockResolvedValue([{ id: 'member-lake' }]);

    const lakes = await resolveAccessibleLakes(asReq({ id: 'admin', tags: [], isAdmin: true }), { asMember: true });

    expect(mockListDataLakes).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: false }), expect.anything());
    expect(mockListAllDataLakes).not.toHaveBeenCalled();
    expect(lakes.map(l => l.id)).toContain('member-lake');
  });
});

describe('adminBypassLakeIds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListDataLakes.mockResolvedValue([]);
    mockListAllDataLakes.mockResolvedValue([]);
    mockGetRequestEntitlements.mockResolvedValue([]);
    mockFindMembershipOrgIds.mockResolvedValue([]);
  });

  it('returns [] for a non-admin without resolving any lakes', async () => {
    await expect(adminBypassLakeIds(asReq({ id: 'u1', tags: [] }), ['lake-a'])).resolves.toEqual([]);
    expect(mockListDataLakes).not.toHaveBeenCalled();
    expect(mockListAllDataLakes).not.toHaveBeenCalled();
  });

  it('returns [] for an admin with no lake ids, without resolving lakes', async () => {
    await expect(adminBypassLakeIds(asReq({ id: 'admin', tags: [], isAdmin: true }), [])).resolves.toEqual([]);
    expect(mockListDataLakes).not.toHaveBeenCalled();
  });

  it('returns only the ids an admin could not reach as a member', async () => {
    mockListDataLakes.mockResolvedValue([{ id: 'member-lake' }]);

    const result = await adminBypassLakeIds(asReq({ id: 'admin', tags: [], isAdmin: true }), [
      'member-lake',
      'other-lake',
    ]);

    expect(result).toEqual(['other-lake']);
    expect(mockListAllDataLakes).not.toHaveBeenCalled();
  });
});
