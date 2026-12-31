import { describe, expect, it } from 'vitest';
import { resolveWorkingOrganization, workingOrganizationId } from './workingOrganization';

describe('resolveWorkingOrganization', () => {
  it('puts the owner of the thing being used ahead of the selected account', () => {
    expect(resolveWorkingOrganization({ owningOrgId: 'a', selectedOrgId: 'b', memberOrgIds: ['a', 'b'] })).toEqual({
      status: 'resolved',
      organizationId: 'a',
    });
  });

  it('does not fall through when the user left the owning organization', () => {
    const input = { owningOrgId: 'a', selectedOrgId: 'b', memberOrgIds: ['b'] };
    expect(resolveWorkingOrganization(input)).toEqual({ status: 'not_member', organizationId: 'a' });
    expect(workingOrganizationId(input)).toBeUndefined();
  });

  it('uses the selected organization, ignoring one the user is no longer in', () => {
    expect(workingOrganizationId({ selectedOrgId: 'b', memberOrgIds: ['a', 'b'] })).toBe('b');
    expect(resolveWorkingOrganization({ selectedOrgId: 'gone', memberOrgIds: ['a', 'b'] })).toEqual({ status: 'ask' });
  });

  it('uses the only organization when Personal is selected', () => {
    expect(workingOrganizationId({ selectedOrgId: null, memberOrgIds: ['a'] })).toBe('a');
  });

  it('asks when several are possible, and is none without a membership', () => {
    expect(resolveWorkingOrganization({ memberOrgIds: ['a', 'b'] })).toEqual({ status: 'ask' });
    expect(workingOrganizationId({ memberOrgIds: ['a', 'b'] })).toBeUndefined();
    expect(resolveWorkingOrganization({ memberOrgIds: [] })).toEqual({ status: 'none' });
  });
});
