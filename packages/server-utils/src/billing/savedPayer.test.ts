import { beforeEach, describe, expect, it, vi } from 'vitest';

const organizations = vi.hoisted(() => ({ findMembershipOrgIds: vi.fn(), findById: vi.fn() }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ organizationRepository: organizations }));

import { savedPayerOrg, savedPayerOrgId } from './savedPayer';

describe('saved payer', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    organizations.findMembershipOrgIds.mockResolvedValue(['org-1']);
    organizations.findById.mockImplementation(async (id: string) => ({ id }));
  });

  it('is the saved organization while the user is a member', async () => {
    await expect(savedPayerOrgId({ id: 'u', organizationId: 'org-1' })).resolves.toBe('org-1');
    await expect(savedPayerOrg({ id: 'u', organizationId: 'org-1' })).resolves.toEqual({ id: 'org-1' });
  });

  it('compares an ObjectId pointer by value', async () => {
    await expect(savedPayerOrgId({ id: 'u', organizationId: { toString: () => 'org-1' } })).resolves.toBe('org-1');
  });

  it('is personal credits for a former member, platform admins included', async () => {
    const formerMember = { id: 'u', organizationId: 'org-2', isAdmin: true };
    await expect(savedPayerOrgId(formerMember)).resolves.toBeUndefined();
    await expect(savedPayerOrg(formerMember)).resolves.toBeNull();
    expect(organizations.findById).not.toHaveBeenCalled();
  });

  it('is personal credits without a lookup when nothing is saved', async () => {
    await expect(savedPayerOrgId({ id: 'u', organizationId: null })).resolves.toBeUndefined();
    expect(organizations.findMembershipOrgIds).not.toHaveBeenCalled();
  });

  it('surfaces a failed membership read instead of charging personally', async () => {
    organizations.findMembershipOrgIds.mockRejectedValue(new Error('db down'));
    await expect(savedPayerOrgId({ id: 'u', organizationId: 'org-1' })).rejects.toThrow('db down');
  });
});
