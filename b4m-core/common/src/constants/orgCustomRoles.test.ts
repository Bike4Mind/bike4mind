import { describe, expect, it } from 'vitest';
import { canAssignOrgRole, canManageOrgCustomRole, canRevokeOrgMember, canViewOrgRoleDetails } from './organization';
import {
  isOrgRoleNameTaken,
  orgCustomRoleInputSchema,
  orgRolesView,
  withoutOrgCustomRoleHolders,
} from './orgCustomRoles';
import type { OrgCustomRole } from './orgCustomRoles';
import {
  customRolePermissions,
  hasOrgPermission,
  ORG_PERMISSIONS,
  orgCustomRoleOf,
  orgMemberIdsWithPermission,
  organizationMemberRole,
  type OrgPermission,
} from './orgRoles';

const role = (id: string, permissions: OrgPermission[], memberUserIds: string[]): OrgCustomRole => ({
  id,
  name: `Role ${id}`,
  description: '',
  permissions,
  memberUserIds,
});

const org = {
  userId: 'owner',
  coOwnerUserIds: ['co'],
  adminUserIds: ['manager', 'both'],
  billingManagerUserIds: ['billing'],
  customRoles: [
    role('lead', ['manageMembers', 'manageRoles', 'viewUsage'], ['lead', 'both', 'former']),
    role('audit', ['viewAudit'], ['auditor']),
    role('empty', ['viewUsage'], []),
  ],
  users: ['co', 'manager', 'both', 'billing', 'lead', 'auditor', 'member'].map(userId => ({ userId })),
};

describe('custom role resolution', () => {
  it('grants a holder exactly the permissions of the role', () => {
    expect(organizationMemberRole(org, 'lead')).toBe('custom');
    expect(orgCustomRoleOf(org, 'lead')?.id).toBe('lead');
    expect(ORG_PERMISSIONS.filter(permission => hasOrgPermission({ id: 'lead' }, org, permission))).toEqual([
      'manageMembers',
      'manageRoles',
      'viewUsage',
    ]);
  });

  it('gives a former member still on the holder list nothing', () => {
    expect(organizationMemberRole(org, 'former')).toBeNull();
    for (const permission of ORG_PERMISSIONS) expect(hasOrgPermission({ id: 'former' }, org, permission)).toBe(false);
    expect(orgMemberIdsWithPermission(org, 'manageMembers')).toEqual(['owner', 'co', 'manager', 'both', 'lead']);
  });

  it('reads someone on a built-in list and a custom one as the built-in role', () => {
    expect(organizationMemberRole(org, 'both')).toBe('manager');
    expect(orgCustomRoleOf(org, 'both')).toBeNull();
    expect(hasOrgPermission({ id: 'both' }, org, 'manageRoles')).toBe(false);
  });

  it('ignores a stored permission this version does not know', () => {
    expect(customRolePermissions({ permissions: ['viewUsage', 'launchRockets'] })).toEqual(['viewUsage']);
  });

  it('counts current holders only', () => {
    const view = orgRolesView(org);
    expect(view.builtInCounts).toEqual({ owner: 1, coOwner: 1, manager: 2, billingManager: 1, member: 1 });
    expect(view.customRoles.map(({ id, memberCount }) => [id, memberCount])).toEqual([
      ['lead', 1],
      ['audit', 1],
      ['empty', 0],
    ]);
    expect(JSON.stringify(view)).not.toContain('memberUserIds');
  });
});

describe('who may manage and assign custom roles', () => {
  it('needs manageRoles and every permission of the role', () => {
    const manage = (id: string, permissions: OrgPermission[]) => canManageOrgCustomRole({ id }, org, { permissions });
    expect(manage('owner', [...ORG_PERMISSIONS])).toBe(true);
    expect(manage('co', [...ORG_PERMISSIONS])).toBe(true);
    expect(manage('lead', ['viewUsage', 'manageMembers'])).toBe(true);
    expect(manage('lead', ['viewUsage', 'manageBilling'])).toBe(false);
    expect(manage('manager', ['viewUsage'])).toBe(false);
    expect(manage('former', ['viewUsage'])).toBe(false);
  });

  it('does not let an orgs:manage delegate manage or assign roles', () => {
    const delegate = { id: 'staff', adminPermissions: ['orgs:manage'] };
    expect(canManageOrgCustomRole(delegate, org, { permissions: ['viewUsage'] })).toBe(false);
    expect(canAssignOrgRole(delegate, org, 'member', 'empty')).toBe(false);
  });

  it('checks the permissions of the team role alone when the actor is also an orgs:manage delegate', () => {
    const withNarrowLead = { ...org, customRoles: [role('narrow', ['manageRoles', 'viewUsage'], ['member'])] };
    const actor = { id: 'member', adminPermissions: ['orgs:manage'] };
    expect(canManageOrgCustomRole(actor, withNarrowLead, { permissions: ['viewUsage'] })).toBe(true);
    expect(canManageOrgCustomRole(actor, withNarrowLead, { permissions: ['manageMembers'] })).toBe(false);
  });

  it('refuses an unknown role for everyone, the owner included', () => {
    expect(canAssignOrgRole({ id: 'owner' }, org, 'member', 'gone')).toBe(false);
    expect(canAssignOrgRole({ id: 'x', isAdmin: true }, org, 'member', 'gone')).toBe(false);
  });

  it('protects the holder of a permission the actor lacks from changes and removal', () => {
    expect(canAssignOrgRole({ id: 'lead' }, org, 'auditor', 'member')).toBe(false);
    expect(canRevokeOrgMember({ id: 'lead' }, org, 'auditor')).toBe(false);
    expect(canRevokeOrgMember({ id: 'manager' }, org, 'auditor')).toBe(false);
    expect(canRevokeOrgMember({ id: 'co' }, org, 'auditor')).toBe(true);
  });

  it('shows role details to whoever manages members or roles', () => {
    const allowed = ['owner', 'co', 'manager', 'lead', 'billing', 'auditor', 'member', 'former'].filter(id =>
      canViewOrgRoleDetails({ id }, org)
    );
    expect(allowed).toEqual(['owner', 'co', 'manager', 'lead']);
  });
});

describe('custom role input', () => {
  const input = { name: ' Ops ', permissions: ['viewUsage'] };

  it('trims the name', () => {
    expect(orgCustomRoleInputSchema.parse(input).name).toBe('Ops');
  });

  it.each([
    ['a blank name', { name: '   ' }],
    ['a name over 60 characters', { name: 'x'.repeat(61) }],
    ['a description over 500 characters', { description: 'x'.repeat(501) }],
    ['no permissions', { permissions: [] }],
    ['an unknown permission', { permissions: ['deleteTeam'] }],
  ])('refuses %s', (_label, over) => {
    expect(orgCustomRoleInputSchema.safeParse({ ...input, ...over }).success).toBe(false);
  });

  it('compares names without case or spacing, against built-in and custom roles', () => {
    const roles = [{ id: 'a', name: 'Team Lead' }];
    expect(isOrgRoleNameTaken(roles, 'team  lead')).toBe(true);
    expect(isOrgRoleNameTaken(roles, 'TEAM LEAD', 'a')).toBe(false);
    expect(isOrgRoleNameTaken(roles, 'co-OWNER')).toBe(true);
    expect(isOrgRoleNameTaken(roles, 'billingManager')).toBe(true);
    expect(isOrgRoleNameTaken(undefined, 'Ops')).toBe(false);
  });

  it('takes people off every role without touching anything else', () => {
    expect(withoutOrgCustomRoleHolders(org.customRoles, ['lead', 'auditor'])).toEqual([
      role('lead', ['manageMembers', 'manageRoles', 'viewUsage'], ['both', 'former']),
      role('audit', ['viewAudit'], []),
      role('empty', ['viewUsage'], []),
    ]);
  });
});
