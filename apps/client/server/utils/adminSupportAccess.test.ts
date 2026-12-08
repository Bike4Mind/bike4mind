import { describe, expect, it } from 'vitest';
import { authorizeSupportCase } from './adminSupportAccess';

const reqAs = (adminPermissions: string[]) => ({
  query: {},
  user: { id: 'delegate1', isAdmin: false, adminPermissions },
});

describe('authorizeSupportCase', () => {
  it('requires support:read by default', () => {
    expect(authorizeSupportCase(reqAs(['support:read']), 'ZD-4821')).toMatchObject({
      supportCase: 'ZD-4821',
      actorUserId: 'delegate1',
    });
    expect(() => authorizeSupportCase(reqAs(['logs:read_restricted']), 'ZD-4821')).toThrow(/missing permission/i);
  });

  it('checks the requirement a caller passes instead of support:read', () => {
    expect(() => authorizeSupportCase(reqAs(['support:read']), 'ZD-4821', 'logs:read_restricted')).toThrow(
      /missing permission: logs:read_restricted/i
    );
    expect(authorizeSupportCase(reqAs(['logs:read_restricted']), 'ZD-4821', 'logs:read_restricted')).toMatchObject({
      supportCase: 'ZD-4821',
    });
  });

  it('checks the permission before parsing the case', () => {
    expect(() => authorizeSupportCase(reqAs([]), undefined, 'logs:read_restricted')).toThrow(/missing permission/i);
  });
});
