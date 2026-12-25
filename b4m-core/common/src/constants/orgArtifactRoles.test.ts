import { describe, expect, it } from 'vitest';
import { orgArtifactRoleAtLeast, resolveOrgArtifactRole, type OrgArtifactRoleInput } from './orgArtifactRoles';

const organization = {
  id: 'org1',
  userId: 'owner',
  adminUserIds: ['manager', 'removed-manager', 'no-permissions'],
  billingManagerUserIds: ['billing'],
  users: [
    { userId: 'manager', permissions: ['read'] },
    { userId: 'billing', permissions: ['read'] },
    { userId: 'member', permissions: ['read'] },
    { userId: 'no-permissions', permissions: [] },
  ],
};

const resolve = (userId: string, overrides: Partial<OrgArtifactRoleInput> = {}) =>
  resolveOrgArtifactRole({
    user: { id: userId, isAccountActive: true },
    organization,
    artifact: { organizationId: 'org1', everyoneRole: null },
    ...overrides,
  });

describe('resolveOrgArtifactRole', () => {
  it.each(['owner', 'manager'])('gives the %s Can manage without a role row', userId => {
    expect(resolve(userId)).toBe('manage');
  });

  it.each(['member', 'billing'])('gives a %s nothing by default', userId => {
    expect(resolve(userId)).toBeNull();
  });

  it.each([
    ['view', null, 'view'],
    ['view', 'edit', 'edit'],
    ['edit', 'view', 'edit'],
    ['manage', 'view', 'manage'],
    [null, 'view', 'view'],
  ] as const)('takes the higher of own role %s and everyone %s', (memberRole, everyoneRole, expected) => {
    expect(resolve('member', { memberRole, artifact: { organizationId: 'org1', everyoneRole } })).toBe(expected);
  });

  it.each(['outsider', 'removed-manager', 'no-permissions'])(
    'refuses %s, who is not a member, whatever rows are left',
    userId => {
      expect(
        resolve(userId, { memberRole: 'manage', artifact: { organizationId: 'org1', everyoneRole: 'edit' } })
      ).toBe(null);
    }
  );

  it('gives a platform admin who is not a member nothing', () => {
    const user = { id: 'platform-admin', isAccountActive: true, isAdmin: true };
    expect(resolve('platform-admin', { user, artifact: { organizationId: 'org1', everyoneRole: 'edit' } })).toBeNull();
  });

  it('refuses the owner when the account is not active', () => {
    expect(resolve('owner', { user: { id: 'owner', isAccountActive: false } })).toBeNull();
  });

  it.each([
    ['missing', null],
    ['deleted', { ...organization, deletedAt: new Date() }],
    ['personal', { ...organization, personal: true }],
    ['a different one', { ...organization, id: 'org2' }],
  ])('refuses the owner when the organization is %s', (_label, org) => {
    expect(resolve('owner', { organization: org })).toBeNull();
  });

  it('keeps a deleted artifact visible to managers only', () => {
    const artifact = { organizationId: 'org1', everyoneRole: 'edit' as const, deletedAt: new Date() };
    expect(resolve('member', { artifact })).toBeNull();
    expect(resolve('member', { artifact, memberRole: 'manage' })).toBe('manage');
    expect(resolve('owner', { artifact })).toBe('manage');
  });
});

describe('orgArtifactRoleAtLeast', () => {
  it('orders view, edit, manage and refuses no role', () => {
    expect(orgArtifactRoleAtLeast('edit', 'view')).toBe(true);
    expect(orgArtifactRoleAtLeast('edit', 'edit')).toBe(true);
    expect(orgArtifactRoleAtLeast('edit', 'manage')).toBe(false);
    expect(orgArtifactRoleAtLeast(null, 'view')).toBe(false);
  });
});
