import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EntitlementRequest } from '../entitlements/index';

// Hoisted so the vi.mock factories (hoisted above imports) can reference them.
const { mockGetRequestEntitlements, mockFindMembershipOrgIds, mockFindIdsWithAdminRights, mockLiveSpaceIds } =
  vi.hoisted(() => ({
    mockGetRequestEntitlements: vi.fn(),
    mockFindMembershipOrgIds: vi.fn(),
    mockFindIdsWithAdminRights: vi.fn(),
    mockLiveSpaceIds: vi.fn(),
  }));
vi.mock('./lakeSpaceMembership', () => ({ liveSpaceIdsForUser: mockLiveSpaceIds }));
vi.mock('../entitlements/index', () => ({ getRequestEntitlements: mockGetRequestEntitlements }));
// toAccessContext resolves the membership set (#1674) and the org-admin set (#1668), both of
// which reach Mongoose - mock them so these tests don't hit a real DB.
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findMembershipOrgIds: mockFindMembershipOrgIds,
    findIdsWithAdminRights: mockFindIdsWithAdminRights,
  },
}));

import { toAccessContext, toMemberAccessContext } from './toAccessContext';

const req = (user: Record<string, unknown>) => ({ user }) as unknown as EntitlementRequest;

describe('toAccessContext - organization membership (#1674)', () => {
  beforeEach(() => {
    mockGetRequestEntitlements.mockReset();
    mockGetRequestEntitlements.mockResolvedValue([]);
    mockFindMembershipOrgIds.mockReset();
    mockFindMembershipOrgIds.mockResolvedValue([]);
    mockFindIdsWithAdminRights.mockReset();
    mockFindIdsWithAdminRights.mockResolvedValue([]);
    mockLiveSpaceIds.mockReset();
    mockLiveSpaceIds.mockResolvedValue([]);
  });

  it('carries the live Space ids for the caller', async () => {
    mockLiveSpaceIds.mockResolvedValue(['s1']);
    const ctx = await toAccessContext(req({ id: 'u1', tags: [] }));

    expect(mockLiveSpaceIds).toHaveBeenCalledWith('u1');
    expect(ctx.spaceIds).toEqual(['s1']);
  });

  it('builds organizationIds from findMembershipOrgIds(user.id), NOT from user.organizationId', async () => {
    // user.organizationId is the "currently selected org" display preference, and must never
    // drive an authorization decision - the real source is the owner + users[] ACL lookup.
    mockFindMembershipOrgIds.mockResolvedValue(['org-a']);
    const ctx = await toAccessContext(req({ id: 'u1', tags: [], organizationId: 'org-b' }));

    expect(mockFindMembershipOrgIds).toHaveBeenCalledWith('u1');
    expect(ctx.organizationIds).toEqual(['org-a']);
  });

  it('yields an empty membership set for a member of no organization', async () => {
    mockFindMembershipOrgIds.mockResolvedValue([]);
    const ctx = await toAccessContext(req({ id: 'u1', tags: [] }));
    expect(ctx.organizationIds).toEqual([]);
  });

  it('reflects membership in multiple organizations', async () => {
    mockFindMembershipOrgIds.mockResolvedValue(['org-a', 'org-b']);
    const ctx = await toAccessContext(req({ id: 'u1', tags: [] }));
    expect(ctx.organizationIds).toEqual(['org-a', 'org-b']);
  });

  it('resolves membership for an admin too (org gates still apply to admins on some paths)', async () => {
    mockFindMembershipOrgIds.mockResolvedValue(['org-a']);
    const ctx = await toAccessContext(req({ id: 'admin', isAdmin: true, tags: [] }));

    expect(ctx.isAdmin).toBe(true);
    expect(ctx.entitlementKeys).toEqual([]);
    expect(ctx.organizationIds).toEqual(['org-a']);
    expect(mockGetRequestEntitlements).not.toHaveBeenCalled();
  });
});

describe('toMemberAccessContext', () => {
  beforeEach(() => {
    mockGetRequestEntitlements.mockReset();
    mockGetRequestEntitlements.mockResolvedValue(['ent-1']);
    mockFindMembershipOrgIds.mockReset();
    mockFindMembershipOrgIds.mockResolvedValue(['org-a']);
    mockFindIdsWithAdminRights.mockReset();
    mockFindIdsWithAdminRights.mockResolvedValue(['org-a']);
    mockLiveSpaceIds.mockReset();
    mockLiveSpaceIds.mockResolvedValue([]);
  });

  it('turns the admin bypass off and resolves the sets an admin context skips', async () => {
    const ctx = await toMemberAccessContext(req({ id: 'admin', isAdmin: true, tags: ['t'] }));
    expect(ctx).toEqual({
      userId: 'admin',
      isAdmin: false,
      userTags: ['t'],
      organizationIds: ['org-a'],
      entitlementKeys: ['ent-1'],
      administeredOrgIds: ['org-a'],
      spaceIds: [],
    });
  });

  it('matches toAccessContext for a non-admin', async () => {
    const user = { id: 'u1', tags: [] };
    expect(await toMemberAccessContext(req(user))).toEqual(await toAccessContext(req(user)));
  });
});
