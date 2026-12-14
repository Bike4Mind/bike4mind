import { describe, expect, it } from 'vitest';
import { FALLBACK_ROLE_OPTIONS, resolveRoleOptions, roleOptionLabel } from './roleOptions';

describe('resolveRoleOptions', () => {
  it('uses the served list when it has roles', () => {
    const served = [{ role: 'acme-role', description: '' }];
    expect(resolveRoleOptions(served)).toBe(served);
  });

  it.each([
    ['undefined (loading or failed)', undefined],
    ['an empty list', []],
    ['a non-array', { roles: [] }],
  ])('falls back to the built-in roles for %s', (_label, data) => {
    expect(resolveRoleOptions(data)).toBe(FALLBACK_ROLE_OPTIONS);
  });

  it('keeps default first in the fallback', () => {
    expect(FALLBACK_ROLE_OPTIONS.map(o => o.role)).toEqual(['default', 'paper-repro']);
  });
});

describe('roleOptionLabel', () => {
  it('shows the description when there is one, the bare role otherwise', () => {
    expect(roleOptionLabel({ role: 'acme-role', description: 'Acme work' })).toBe('acme-role - Acme work');
    expect(roleOptionLabel({ role: 'acme-role', description: '' })).toBe('acme-role');
  });
});
