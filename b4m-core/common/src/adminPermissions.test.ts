import { describe, expect, it } from 'vitest';
import {
  ADMIN_PERMISSIONS,
  ANALYTICS_PAGE_READ,
  AdminPermissionsSchema,
  CREDITS_ANALYTICS_READ,
  HOLDER_GRANTED_ADMIN_PERMISSIONS,
  STATUS_PAGE_READ,
  assertCanActOnAdminTarget,
  assertCanChangeHolderGrantedPermissions,
  assertCanGrantAdminAccess,
  canAccessAdmin,
  hasAdminPermission,
  isFullAdmin,
  MODEL_LOGS_READ,
  MODERATION_INCIDENTS_READ,
  meetsAdminPermissionRequirement,
  missingAdminPermissionMessage,
} from './adminPermissions';
import { ForbiddenError } from './errors';

describe('admin permissions', () => {
  const ADMIN_ACCESS_PERMISSIONS = ADMIN_PERMISSIONS.filter(
    permission => !(HOLDER_GRANTED_ADMIN_PERMISSIONS as readonly string[]).includes(permission)
  );

  it.each(ADMIN_PERMISSIONS)('gives the full-admin flag %s', permission => {
    expect(hasAdminPermission({ isAdmin: true }, permission)).toBe(true);
  });

  it.each(HOLDER_GRANTED_ADMIN_PERMISSIONS)('does not give a delegated admin %s without a grant', permission => {
    expect(hasAdminPermission({ isAdmin: false }, permission)).toBe(false);
    expect(hasAdminPermission({ adminPermissions: ['credits:adjust'] }, permission)).toBe(false);
    expect(hasAdminPermission({ adminPermissions: [permission] }, permission)).toBe(true);
    expect(hasAdminPermission({ roleAdminPermissions: [permission] }, permission)).toBe(true);
  });

  it.each(HOLDER_GRANTED_ADMIN_PERMISSIONS)('grants no admin access from %s alone', permission => {
    expect(canAccessAdmin({ adminPermissions: [permission] })).toBe(false);
  });

  it.each(ADMIN_PERMISSIONS)('grants only the explicit permission %s', permission => {
    const user = { isAdmin: false, adminPermissions: [permission] };
    for (const candidate of ADMIN_PERMISSIONS) {
      expect(hasAdminPermission(user, candidate)).toBe(candidate === permission);
    }
    expect(isFullAdmin(user)).toBe(false);
  });

  it.each(ADMIN_ACCESS_PERMISSIONS)('opens the admin area with %s', permission => {
    expect(canAccessAdmin({ adminPermissions: [permission] })).toBe(true);
  });

  it('keeps gears:reset_claims apart from credits:adjust, and grantable like any common permission', () => {
    expect(hasAdminPermission({ adminPermissions: ['credits:adjust'] }, 'gears:reset_claims')).toBe(false);
    expect(HOLDER_GRANTED_ADMIN_PERMISSIONS).not.toContain('gears:reset_claims');
    expect(canAccessAdmin({ adminPermissions: ['gears:reset_claims'] })).toBe(true);
  });

  it('lets logs:read_restricted alone open the admin area and the restricted log reads', () => {
    const reader = { adminPermissions: ['logs:read_restricted'] };
    expect(canAccessAdmin(reader)).toBe(true);
    expect(meetsAdminPermissionRequirement(reader, MODEL_LOGS_READ)).toBe(true);
    expect(meetsAdminPermissionRequirement(reader, MODERATION_INCIDENTS_READ)).toBe(true);
    expect(MODEL_LOGS_READ).toEqual(['support:read', 'logs:read_restricted']);
    expect(MODERATION_INCIDENTS_READ).toEqual(['support:read', 'users:moderate', 'logs:read_restricted']);
  });

  it.each([null, undefined, {}, { isAdmin: false }, { adminPermissions: [] }])(
    'fails closed for identities without permissions: %j',
    user => {
      expect(canAccessAdmin(user)).toBe(false);
      expect(isFullAdmin(user)).toBe(false);
      for (const permission of ADMIN_PERMISSIONS) expect(hasAdminPermission(user, permission)).toBe(false);
    }
  );

  it('treats only the legacy flag as full admin, not a complete explicit grant set', () => {
    expect(isFullAdmin({ isAdmin: true })).toBe(true);
    expect(isFullAdmin({ adminPermissions: [...ADMIN_PERMISSIONS] })).toBe(false);
    expect(canAccessAdmin({ adminPermissions: [...ADMIN_PERMISSIONS] })).toBe(true);
  });

  describe('assertCanActOnAdminTarget', () => {
    const delegated = { adminPermissions: [...ADMIN_PERMISSIONS] };

    it('refuses a delegated actor against a target with admin access', () => {
      expect(() => assertCanActOnAdminTarget(delegated, { adminPermissions: ['support:read'] }, 'delete')).toThrow(
        'Only full administrators can delete users with admin access'
      );
      expect(() => assertCanActOnAdminTarget(delegated, { isAdmin: true }, 'delete')).toThrow(ForbiddenError);
    });

    it('allows a full admin against a privileged target and anyone against a regular user', () => {
      expect(() => assertCanActOnAdminTarget({ isAdmin: true }, { isAdmin: true }, 'delete')).not.toThrow();
      expect(() => assertCanActOnAdminTarget(delegated, { isAdmin: false }, 'delete')).not.toThrow();
    });
  });

  describe('assertCanGrantAdminAccess', () => {
    const manager = { adminPermissions: ['settings:manage', 'support:read'] };

    it('lets a delegated manager grant only permissions it holds', () => {
      expect(() =>
        assertCanGrantAdminAccess(manager, { isAdmin: false, adminPermissions: ['support:read'] })
      ).not.toThrow();
      expect(() =>
        assertCanGrantAdminAccess(manager, { isAdmin: false, adminPermissions: ['support:read', 'users:delete'] })
      ).toThrow('Cannot grant permissions you do not hold: users:delete');
    });

    it('refuses the full-admin flag to anyone but a full admin', () => {
      expect(() => assertCanGrantAdminAccess({ adminPermissions: [...ADMIN_PERMISSIONS] }, { isAdmin: true })).toThrow(
        'Only full administrators can grant full admin access'
      );
      expect(() =>
        assertCanGrantAdminAccess({ isAdmin: true }, { isAdmin: true, adminPermissions: [...ADMIN_PERMISSIONS] })
      ).not.toThrow();
    });
  });

  it('builds the shared missing-permission message', () => {
    expect(missingAdminPermissionMessage('users:delete')).toBe('Missing permission: users:delete');
    expect(missingAdminPermissionMessage(['support:read', 'settings:manage'])).toBe(
      'Missing permission: support:read or settings:manage'
    );
  });

  it('meets an any-of requirement with any one listed permission', () => {
    const requirement = ['support:read', 'settings:manage'] as const;
    expect(meetsAdminPermissionRequirement({ adminPermissions: ['settings:manage'] }, requirement)).toBe(true);
    expect(meetsAdminPermissionRequirement({ adminPermissions: ['support:read'] }, requirement)).toBe(true);
    expect(meetsAdminPermissionRequirement({ adminPermissions: ['users:moderate'] }, requirement)).toBe(false);
    expect(meetsAdminPermissionRequirement({ isAdmin: true }, 'users:delete')).toBe(true);
    expect(meetsAdminPermissionRequirement({ isAdmin: true }, [])).toBe(false);
  });

  it('does not grant access from arbitrary persisted values', () => {
    expect(canAccessAdmin({ adminPermissions: ['admin', '*', 'SUPPORT:READ'] })).toBe(false);
  });

  it('rejects unknown permissions at the input boundary', () => {
    expect(AdminPermissionsSchema.safeParse(['support:read', 'users:write']).success).toBe(false);
    expect(AdminPermissionsSchema.parse([...ADMIN_PERMISSIONS])).toEqual(ADMIN_PERMISSIONS);
  });

  it('rejects repeated permissions at the input boundary', () => {
    expect(AdminPermissionsSchema.safeParse(['support:read', 'support:read']).success).toBe(false);
  });

  describe('assertCanChangeHolderGrantedPermissions', () => {
    const DELEGATED_ADMIN = { isAdmin: false, adminPermissions: ['credits:adjust'] };
    const FULL_ADMIN = { isAdmin: true };
    const HOLDER = { isAdmin: false, adminPermissions: ['credits:approve_self_grant'] };

    it('refuses a delegated admin without the permission adding it', () => {
      expect(() =>
        assertCanChangeHolderGrantedPermissions(DELEGATED_ADMIN, [], ['credits:approve_self_grant'])
      ).toThrow(ForbiddenError);
    });

    it('refuses a delegated admin without the permission removing it', () => {
      expect(() =>
        assertCanChangeHolderGrantedPermissions(DELEGATED_ADMIN, ['credits:approve_self_grant'], [])
      ).toThrow(ForbiddenError);
    });

    it('lets a full admin add or remove either permission, since they hold both', () => {
      for (const permission of HOLDER_GRANTED_ADMIN_PERMISSIONS) {
        expect(() => assertCanChangeHolderGrantedPermissions(FULL_ADMIN, [], [permission])).not.toThrow();
        expect(() => assertCanChangeHolderGrantedPermissions(FULL_ADMIN, [permission], [])).not.toThrow();
      }
    });

    it('lets a holder add or remove it', () => {
      expect(() => assertCanChangeHolderGrantedPermissions(HOLDER, [], ['credits:approve_self_grant'])).not.toThrow();
      expect(() => assertCanChangeHolderGrantedPermissions(HOLDER, ['credits:approve_self_grant'], [])).not.toThrow();
    });

    it('counts a permission held through a role', () => {
      const viaRole = { isAdmin: false, roleAdminPermissions: ['credits:approve_self_grant'] };
      expect(() => assertCanChangeHolderGrantedPermissions(viaRole, [], ['credits:approve_self_grant'])).not.toThrow();
    });

    it('passes unrelated changes and unchanged holder-granted permissions', () => {
      expect(() =>
        assertCanChangeHolderGrantedPermissions(FULL_ADMIN, ['support:read'], ['credits:adjust'])
      ).not.toThrow();
      expect(() =>
        assertCanChangeHolderGrantedPermissions(
          DELEGATED_ADMIN,
          ['credits:self_grant'],
          ['credits:self_grant', 'support:read']
        )
      ).not.toThrow();
    });
  });

  describe('analytics:read', () => {
    it('opens the shared analytics reads to either analytics:read or support:read, and to no other delegate', () => {
      expect(meetsAdminPermissionRequirement({ adminPermissions: ['analytics:read'] }, ANALYTICS_PAGE_READ)).toBe(true);
      expect(meetsAdminPermissionRequirement({ adminPermissions: ['support:read'] }, ANALYTICS_PAGE_READ)).toBe(true);
      expect(meetsAdminPermissionRequirement({ adminPermissions: ['credits:adjust'] }, ANALYTICS_PAGE_READ)).toBe(
        false
      );
    });

    it('opens the credit reads to credits:adjust and analytics:read as well as support:read', () => {
      for (const permission of ['support:read', 'credits:adjust', 'analytics:read'] as const) {
        expect(meetsAdminPermissionRequirement({ adminPermissions: [permission] }, CREDITS_ANALYTICS_READ)).toBe(true);
      }
      expect(meetsAdminPermissionRequirement({ adminPermissions: ['settings:manage'] }, CREDITS_ANALYTICS_READ)).toBe(
        false
      );
    });

    it('is not held by a support reader, so strict analytics routes refuse one', () => {
      expect(hasAdminPermission({ adminPermissions: ['support:read'] }, 'analytics:read')).toBe(false);
    });
  });
});

describe('orgs:manage', () => {
  it('is a delegated permission, never holder-granted', () => {
    expect(ADMIN_PERMISSIONS).toContain('orgs:manage');
    expect(HOLDER_GRANTED_ADMIN_PERMISSIONS as readonly string[]).not.toContain('orgs:manage');
    expect(AdminPermissionsSchema.parse(['orgs:manage'])).toEqual(['orgs:manage']);
  });

  it('is held by full admins and opens admin access on its own', () => {
    expect(hasAdminPermission({ isAdmin: true }, 'orgs:manage')).toBe(true);
    const delegate = { adminPermissions: ['orgs:manage'] };
    expect(canAccessAdmin(delegate)).toBe(true);
    expect(isFullAdmin(delegate)).toBe(false);
    expect(hasAdminPermission(delegate, 'users:moderate')).toBe(false);
    expect(hasAdminPermission({ adminPermissions: ['users:moderate'] }, 'orgs:manage')).toBe(false);
  });
});

describe('identity:manage', () => {
  it('is a delegated permission, never holder-granted', () => {
    expect(ADMIN_PERMISSIONS).toContain('identity:manage');
    expect(HOLDER_GRANTED_ADMIN_PERMISSIONS as readonly string[]).not.toContain('identity:manage');
    expect(AdminPermissionsSchema.parse(['identity:manage'])).toEqual(['identity:manage']);
  });

  it('is held by full admins and opens admin access on its own', () => {
    expect(hasAdminPermission({ isAdmin: true }, 'identity:manage')).toBe(true);
    const delegate = { adminPermissions: ['identity:manage'] };
    expect(canAccessAdmin(delegate)).toBe(true);
    expect(isFullAdmin(delegate)).toBe(false);
    expect(hasAdminPermission(delegate, 'settings:manage')).toBe(false);
    expect(hasAdminPermission({ adminPermissions: ['settings:manage'] }, 'identity:manage')).toBe(false);
  });
});

describe('status:manage', () => {
  it('is a delegated permission, never holder-granted', () => {
    expect(ADMIN_PERMISSIONS).toContain('status:manage');
    expect(HOLDER_GRANTED_ADMIN_PERMISSIONS as readonly string[]).not.toContain('status:manage');
    expect(AdminPermissionsSchema.parse(['status:manage'])).toEqual(['status:manage']);
  });

  it('opens admin access on its own without being a full admin', () => {
    const delegate = { adminPermissions: ['status:manage'] };
    expect(canAccessAdmin(delegate)).toBe(true);
    expect(isFullAdmin(delegate)).toBe(false);
    expect(hasAdminPermission(delegate, 'support:read')).toBe(false);
    expect(hasAdminPermission({ roleAdminPermissions: ['status:manage'] }, 'status:manage')).toBe(true);
  });

  it('lets support:read and status:manage readers into the status page reads, and nobody else', () => {
    expect(STATUS_PAGE_READ).toEqual(['support:read', 'status:manage']);
    for (const permission of STATUS_PAGE_READ) {
      expect(meetsAdminPermissionRequirement({ adminPermissions: [permission] }, STATUS_PAGE_READ)).toBe(true);
    }
    expect(meetsAdminPermissionRequirement({ adminPermissions: ['settings:manage'] }, STATUS_PAGE_READ)).toBe(false);
    expect(meetsAdminPermissionRequirement({ isAdmin: true }, STATUS_PAGE_READ)).toBe(true);
  });
});
