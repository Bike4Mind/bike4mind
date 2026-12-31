import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTERNAL_SHARING_BLOCKED, NotFoundError, PUBLIC_SHARING_BLOCKED } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  memberOrgIds: vi.fn(),
  findOrg: vi.fn(),
  findArtifact: vi.fn(),
  findSession: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({ baseApi: () => ({ get: (handler: unknown) => handler }) }));
vi.mock('@bike4mind/server-utils/dataLakes/requestMembership', () => ({
  getRequestMembershipOrgIds: mocks.memberOrgIds,
}));
vi.mock('@bike4mind/database', () => ({
  artifactRepository: { findOne: mocks.findArtifact },
  sessionRepository: { findByIdAndUserId: mocks.findSession },
  organizationRepository: { findById: mocks.findOrg },
}));

import handler from '../policy';

const ORG = 'a'.repeat(24);

const read = async (query: Record<string, string>) => {
  const json = vi.fn();
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(
    { query, user: { id: 'u1' } },
    { json }
  );
  return json.mock.calls[0][0];
};

describe('GET /api/publish/policy', () => {
  beforeEach(() => {
    Object.values(mocks).forEach(mock => mock.mockReset());
    mocks.memberOrgIds.mockResolvedValue([ORG]);
    mocks.findOrg.mockResolvedValue({ sharingPolicy: { allowPublicLinks: true, allowExternalSharing: true } });
  });

  it.each([
    [{ allowPublicLinks: true, allowExternalSharing: true }, null],
    [{ allowPublicLinks: false, allowExternalSharing: true }, PUBLIC_SHARING_BLOCKED],
    [{ allowPublicLinks: true, allowExternalSharing: false }, EXTERNAL_SHARING_BLOCKED],
  ])('reads the policy %j of an organization the caller is in', async (sharingPolicy, publicLinkBlockedReason) => {
    mocks.findOrg.mockResolvedValue({ sharingPolicy });
    expect(await read({ organizationId: ORG })).toEqual({ publicLinkBlockedReason });
  });

  it('answers a former member as if the organization did not exist, without reading it', async () => {
    mocks.memberOrgIds.mockResolvedValue(['b'.repeat(24)]);
    await expect(read({ organizationId: ORG })).rejects.toThrow(NotFoundError);
    expect(mocks.findOrg).not.toHaveBeenCalled();
  });

  it('rejects a malformed organization id', async () => {
    await expect(read({ organizationId: 'nope' })).rejects.toThrow();
    expect(mocks.findOrg).not.toHaveBeenCalled();
  });

  it('names the organization the content belongs to, with its policy', async () => {
    mocks.findOrg.mockResolvedValue({ sharingPolicy: { allowPublicLinks: false, allowExternalSharing: true } });
    mocks.findArtifact.mockResolvedValue({ organizationId: ORG });
    expect(await read({ artifactId: 'art-1' })).toEqual({
      publicLinkBlockedReason: PUBLIC_SHARING_BLOCKED,
      contentOrganizationId: ORG,
    });
    expect(mocks.findArtifact).toHaveBeenCalledWith({ id: 'art-1', userId: 'u1', deletedAt: null });
  });

  it('reports personal content as belonging to no organization', async () => {
    mocks.findSession.mockResolvedValue({});
    expect(await read({ sessionId: 's1' })).toEqual({ publicLinkBlockedReason: null, contentOrganizationId: null });
  });

  it("does not answer for content that is not the caller's", async () => {
    mocks.findArtifact.mockResolvedValue(null);
    await expect(read({ artifactId: 'art-1' })).rejects.toThrow(NotFoundError);
  });
});
