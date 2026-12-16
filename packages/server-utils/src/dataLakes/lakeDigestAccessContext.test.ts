import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findMembershipOrgIds: vi.fn(),
  findIdsWithAdminRights: vi.fn(),
  getUserEntitlements: vi.fn(),
}));

vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findMembershipOrgIds: h.findMembershipOrgIds,
    findIdsWithAdminRights: h.findIdsWithAdminRights,
  },
}));
vi.mock('./lakeSpaceMembership', () => ({
  lakeSpaceMembership: { liveSpaceIdsForUser: async () => [] },
  liveSpaceIdsForUser: async () => [],
}));
vi.mock('../entitlements/index', () => ({ getUserEntitlements: h.getUserEntitlements }));

import { buildLakeDigestRecipientContext } from './lakeDigestAccessContext';

const recipient = {
  id: 'u1',
  email: 'u1@example.test',
  isAdmin: true,
  tags: ['t'],
  lastCreditsPurchasedAt: null,
  serviceAccountOrganizationId: null,
};

beforeEach(() => {
  h.findMembershipOrgIds.mockReset().mockResolvedValue(['org1']);
  h.findIdsWithAdminRights.mockReset().mockResolvedValue(['org2']);
  h.getUserEntitlements.mockReset().mockResolvedValue(['key1']);
});

describe('buildLakeDigestRecipientContext', () => {
  it('builds a member context, even for a platform admin', async () => {
    const ctx = await buildLakeDigestRecipientContext(recipient);
    expect(ctx).toMatchObject({
      userId: 'u1',
      isAdmin: false,
      organizationIds: ['org1'],
      entitlementKeys: ['key1'],
      administeredOrgIds: ['org2'],
    });
  });

  it('resolves entitlements as a verified-email user', async () => {
    await buildLakeDigestRecipientContext(recipient);
    expect(h.getUserEntitlements).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1', emailVerified: true }));
  });
});
