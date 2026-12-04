import { describe, expect, it } from 'vitest';
import {
  UNHELD_HOLDER_GRANTED_HINT,
  describeProvenance,
  permissionProvenance,
  roleGrantBlockedReason,
  roleRemovalBlockedReason,
} from './adminAccessModel';

const SUPPORT_AGENT = {
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  name: 'Support agent',
  permissions: ['support:read', 'users:moderate'] as const,
};
const BILLING = {
  id: 'BBBBBBBBBBBBBBBBBBBBBBBB',
  name: 'Billing',
  permissions: ['support:read', 'credits:adjust'] as const,
};
const ROLES = [
  { ...SUPPORT_AGENT, permissions: [...SUPPORT_AGENT.permissions] },
  { ...BILLING, permissions: [...BILLING.permissions] },
];

describe('permissionProvenance', () => {
  it('unions direct grants and role permissions in canonical order, naming every source', () => {
    expect(permissionProvenance(['users:moderate', 'keys:revoke'], [SUPPORT_AGENT.id, BILLING.id], ROLES)).toEqual([
      { id: 'support:read', direct: false, roleNames: ['Support agent', 'Billing'] },
      { id: 'credits:adjust', direct: false, roleNames: ['Billing'] },
      { id: 'users:moderate', direct: true, roleNames: ['Support agent'] },
      { id: 'keys:revoke', direct: true, roleNames: [] },
    ]);
  });

  it('grants nothing for a role id that names no role', () => {
    expect(permissionProvenance([], ['cccccccccccccccccccccccc'], ROLES)).toEqual([]);
  });

  it('matches role ids case-insensitively', () => {
    expect(permissionProvenance([], [BILLING.id.toLowerCase()], ROLES).map(entry => entry.id)).toEqual([
      'support:read',
      'credits:adjust',
    ]);
  });
});

describe('describeProvenance', () => {
  it('says where each permission comes from, both sources included', () => {
    expect(describeProvenance({ direct: false, roleNames: ['Support agent'] })).toBe('from Support agent');
    expect(describeProvenance({ direct: true, roleNames: [] })).toBe('granted directly');
    expect(describeProvenance({ direct: true, roleNames: ['Support agent', 'Billing'] })).toBe(
      'from Support agent, Billing; granted directly'
    );
  });
});

describe('roleGrantBlockedReason', () => {
  it('does not block a full admin from a role of ordinary permissions', () => {
    expect(roleGrantBlockedReason({ isAdmin: true }, ROLES[1])).toBeNull();
  });

  it('blocks a delegate from a role carrying a holder-granted permission they lack, but not a full admin', () => {
    const approvers = { permissions: ['support:read', 'credits:approve_self_grant'] as const };
    const delegate = { adminPermissions: ['support:read'] };
    expect(roleGrantBlockedReason(delegate, approvers)).toBe('You do not hold Approve self-grants');
    expect(
      roleGrantBlockedReason({ adminPermissions: ['support:read', 'credits:approve_self_grant'] }, approvers)
    ).toBeNull();
    expect(roleGrantBlockedReason({ isAdmin: true }, approvers)).toBeNull();
  });

  it('blocks a delegate from a role carrying a permission they lack, counting their own roles', () => {
    const delegate = { adminPermissions: ['support:read'], roleAdminPermissions: ['users:moderate'] };
    expect(roleGrantBlockedReason(delegate, ROLES[0])).toBeNull();
    expect(roleGrantBlockedReason(delegate, ROLES[1])).toBe('You do not hold Adjust credits');
  });
});

describe('roleRemovalBlockedReason', () => {
  const role = { permissions: ['support:read', 'credits:approve_self_grant'] };

  const delegate = { adminPermissions: ['support:read'] };

  it('blocks removing a role whose holder-granted permission the actor lacks', () => {
    expect(roleRemovalBlockedReason(delegate, role, [])).toBe(UNHELD_HOLDER_GRANTED_HINT);
  });

  it('allows it for a holder or full admin, or when the permission stays through another source', () => {
    expect(roleRemovalBlockedReason({ adminPermissions: ['credits:approve_self_grant'] }, role, [])).toBeNull();
    expect(roleRemovalBlockedReason({ isAdmin: true }, role, [])).toBeNull();
    expect(roleRemovalBlockedReason(delegate, role, ['credits:approve_self_grant'])).toBeNull();
  });

  it('never blocks removing a role of ordinary permissions', () => {
    expect(roleRemovalBlockedReason({ isAdmin: true }, ROLES[1], [])).toBeNull();
  });
});
