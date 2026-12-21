import { describe, expect, it } from 'vitest';
import { isSensitivePermission, SENSITIVE_ROLE_PERMISSIONS } from './roleModel';

describe('roleModel sensitive permissions', () => {
  it('flags exactly the data, identity and mass-email permissions', () => {
    expect([...SENSITIVE_ROLE_PERMISSIONS].sort()).toEqual([
      'email:send',
      'identity:manage',
      'logs:read_restricted',
      'orgs:manage',
      'users:delete',
      'users:export',
      'users:impersonate',
    ]);
    for (const id of SENSITIVE_ROLE_PERMISSIONS) expect(isSensitivePermission(id)).toBe(true);
    expect(isSensitivePermission('support:read')).toBe(false);
  });
});
