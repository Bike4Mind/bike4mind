import { describe, expect, it } from 'vitest';
import {
  ORG_PERMISSIONS,
  ORG_ROLE_PERMISSIONS,
  hasOrgPermission,
  hasTeamOrgPermission,
  isPlatformRosterAdmin,
  listedOrgRole,
  orgMemberHasPermission,
  orgMemberIdsWithPermission,
  organizationMemberRole,
  type OrgPermission,
  type OrgRoleSubject,
} from './orgRoles';

const org: OrgRoleSubject = {
  userId: 'owner',
  coOwnerUserIds: ['co-owner', 'stale-co-owner'],
  adminUserIds: ['manager', 'stale-manager'],
  billingManagerUserIds: ['billing'],
  users: [{ userId: 'co-owner' }, { userId: 'manager' }, { userId: 'billing' }, { userId: 'member' }],
};

type Actor = { id: string; isAdmin?: boolean };

const actors: Record<string, Actor> = {
  owner: { id: 'owner' },
  coOwner: { id: 'co-owner' },
  staleCoOwner: { id: 'stale-co-owner' },
  manager: { id: 'manager' },
  staleManager: { id: 'stale-manager' },
  billingManager: { id: 'billing' },
  member: { id: 'member' },
  outsider: { id: 'outsider' },
  platformAdmin: { id: 'outsider', isAdmin: true },
};

/**
 * The two gates every org-admin route used before roles existed, copied verbatim so this file pins
 * that the role table reproduces them: `verifyOrgOwner` / `isOrgOwnerOrPlatformAdmin`, and
 * `verifyOrgAccess` / `isOrgOwnerOrCurrentAdmin`.
 */
const legacyOwnerTier = (actor: Actor) => actor.isAdmin === true || org.userId === actor.id;
const legacyManagerTier = (actor: Actor) =>
  legacyOwnerTier(actor) ||
  ((org.adminUserIds ?? []).includes(actor.id) && (org.users ?? []).some(member => member.userId === actor.id));

/** Which pre-roles tier gated each permission's routes. */
const LEGACY_TIER: Record<OrgPermission, (actor: Actor) => boolean> = {
  manageMembers: legacyManagerTier,
  managePolicies: legacyManagerTier,
  manageKeys: legacyManagerTier,
  manageContent: legacyManagerTier,
  // The audit routes call orgMemberHasPermission (no admin arm); hasOrgPermission adds one uniformly.
  viewAudit: legacyManagerTier,
  manageBilling: legacyOwnerTier,
  // Usage and ledger reads moved from verifyOrgOwner to verifyOrgAccess just before roles landed.
  viewUsage: legacyManagerTier,
  manageIntegrations: legacyOwnerTier,
  manageRoles: legacyOwnerTier,
  exportData: legacyOwnerTier,
};

describe('organizationMemberRole', () => {
  it.each([
    ['owner', 'owner'],
    ['co-owner', 'coOwner'],
    ['stale-co-owner', null],
    ['manager', 'manager'],
    ['billing', 'billingManager'],
    ['member', 'member'],
    ['stale-manager', null],
    ['outsider', null],
  ])('%s -> %s', (userId, role) => {
    expect(organizationMemberRole(org, userId)).toBe(role);
  });

  it('resolves the owner first even when listed in a role list', () => {
    expect(organizationMemberRole({ ...org, adminUserIds: ['owner'], users: [] }, 'owner')).toBe('owner');
  });

  it('resolves Co-owner first if the lists ever overlap', () => {
    expect(organizationMemberRole({ ...org, adminUserIds: ['co-owner'] }, 'co-owner')).toBe('coOwner');
  });

  it('resolves Manager before Billing manager if the lists ever overlap', () => {
    expect(organizationMemberRole({ ...org, billingManagerUserIds: ['manager'] }, 'manager')).toBe('manager');
  });
});

describe('hasOrgPermission', () => {
  // The before/after matrix: for every role that existed before (owner, manager, member, platform
  // admin, outsider), each permission answers exactly what its route's old gate answered.
  const existingRoles = ['owner', 'manager', 'staleManager', 'member', 'outsider', 'platformAdmin'] as const;
  const matrix = existingRoles.flatMap(name => ORG_PERMISSIONS.map(permission => [name, permission] as const));

  it.each(matrix)('%s / %s matches the pre-roles gate', (name, permission) => {
    const actor = actors[name];
    expect(hasOrgPermission(actor, org, permission)).toBe(LEGACY_TIER[permission](actor));
  });

  it.each(ORG_PERMISSIONS)('billing manager / %s follows the role table', permission => {
    expect(hasOrgPermission(actors.billingManager, org, permission)).toBe(
      ['manageBilling', 'viewUsage'].includes(permission)
    );
  });

  it.each(ORG_PERMISSIONS)('co-owner holds %s only with a roster row', permission => {
    expect(hasOrgPermission(actors.coOwner, org, permission)).toBe(true);
    expect(hasOrgPermission(actors.staleCoOwner, org, permission)).toBe(false);
  });

  it('gives a billing manager without a roster row nothing', () => {
    expect(hasOrgPermission(actors.billingManager, { ...org, users: [] }, 'manageBilling')).toBe(false);
  });

  it('pins the built-in role table', () => {
    expect(ORG_ROLE_PERMISSIONS).toEqual({
      owner: ORG_PERMISSIONS,
      coOwner: ORG_PERMISSIONS,
      manager: ['manageMembers', 'viewUsage', 'managePolicies', 'manageKeys', 'manageContent', 'viewAudit'],
      billingManager: ['manageBilling', 'viewUsage'],
      member: [],
    });
  });
});

describe('orgs:manage delegates', () => {
  const delegate = { id: 'outsider', adminPermissions: ['orgs:manage'] };

  it.each(ORG_PERMISSIONS)('hold %s on any org only when it is manageMembers', permission => {
    expect(hasOrgPermission(delegate, org, permission)).toBe(permission === 'manageMembers');
  });

  it('counts a role grant the same as a direct one', () => {
    expect(hasOrgPermission({ id: 'outsider', roleAdminPermissions: ['orgs:manage'] }, org, 'manageMembers')).toBe(
      true
    );
  });

  it('gives other delegated admins no org authority', () => {
    const other = {
      id: 'outsider',
      adminPermissions: ['support:read', 'users:moderate', 'settings:manage', 'credits:adjust'],
    };
    for (const permission of ORG_PERMISSIONS) expect(hasOrgPermission(other, org, permission)).toBe(false);
  });

  it('holds no team permission through hasTeamOrgPermission, which full admins and team roles still pass', () => {
    for (const permission of ORG_PERMISSIONS) {
      expect(hasTeamOrgPermission(delegate, org, permission)).toBe(false);
      expect(hasTeamOrgPermission(actors.platformAdmin, org, permission)).toBe(true);
      expect(hasTeamOrgPermission(actors.manager, org, permission)).toBe(
        hasOrgPermission(actors.manager, org, permission)
      );
    }
  });

  it('marks full admins and orgs:manage holders as platform roster admins, and no one else', () => {
    expect(isPlatformRosterAdmin(delegate)).toBe(true);
    expect(isPlatformRosterAdmin(actors.platformAdmin)).toBe(true);
    expect(isPlatformRosterAdmin(actors.owner)).toBe(false);
    expect(isPlatformRosterAdmin({ id: 'x', adminPermissions: ['users:moderate'] })).toBe(false);
  });
});

describe('orgMemberHasPermission', () => {
  it('has no platform-admin arm', () => {
    expect(orgMemberHasPermission(org, actors.platformAdmin.id, 'manageBilling')).toBe(false);
    expect(hasOrgPermission(actors.platformAdmin, org, 'manageBilling')).toBe(true);
  });

  it('admits the owner and a billing manager to billing', () => {
    expect(orgMemberHasPermission(org, 'owner', 'manageBilling')).toBe(true);
    expect(orgMemberHasPermission(org, 'billing', 'manageBilling')).toBe(true);
    expect(orgMemberHasPermission(org, 'manager', 'manageBilling')).toBe(false);
  });
});

describe('role list readers', () => {
  it('names the listed role even without a roster row, which confers nothing', () => {
    expect(listedOrgRole(org, 'stale-co-owner')).toBe('coOwner');
    expect(listedOrgRole(org, 'stale-manager')).toBe('manager');
    expect(listedOrgRole(org, 'member')).toBeNull();
  });

  it('lists only current holders of a permission, owner first', () => {
    expect(orgMemberIdsWithPermission(org, 'manageContent')).toEqual(['owner', 'co-owner', 'manager']);
    expect(orgMemberIdsWithPermission(org, 'manageBilling')).toEqual(['owner', 'co-owner', 'billing']);
  });
});
