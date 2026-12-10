import { describe, expect, it } from 'vitest';
import { buildProfile, buildProtectedOnlyProfile, registerProtectedWrite } from './sandbox';

describe('registerProtectedWrite', () => {
  const store = '/Users/test/Library/Application Support/b4m/sandbox-network.json';
  const rule = `(deny file-write* (prefix "${store}"))`;

  it('is absent until a file is registered', () => {
    expect(buildProfile([], [])).not.toContain('sandbox-network.json');
    expect(buildProtectedOnlyProfile([])).not.toContain('sandbox-network.json');
  });

  it.each([
    ['the full profile', () => buildProfile([], [])],
    ['the protected-locations profile', () => buildProtectedOnlyProfile([])],
  ])('is denied writes by %s even when its folder is not listed as protected', (_name, build) => {
    registerProtectedWrite(store);
    expect(build()).toContain(rule);
  });
});
