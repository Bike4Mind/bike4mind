/**
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest';
import { splitContributedForEcs } from '../contributedSecretRouting';

describe('splitContributedForEcs', () => {
  it('routes env specs and plain specs apart, keeping order', () => {
    const specs = [{ name: 'EXAMPLE_A' }, { name: 'EXAMPLE_B', env: true }, { name: 'EXAMPLE_C', env: false }];
    expect(splitContributedForEcs(specs)).toEqual({ plain: ['EXAMPLE_A', 'EXAMPLE_C'], env: ['EXAMPLE_B'] });
  });

  it('never lists a name on both sides', () => {
    const { plain, env } = splitContributedForEcs([{ name: 'EXAMPLE_A', env: true }, { name: 'EXAMPLE_B' }]);
    expect(plain.filter(n => env.includes(n))).toEqual([]);
  });

  it('returns empty groups when nothing is registered', () => {
    expect(splitContributedForEcs([])).toEqual({ plain: [], env: [] });
  });
});
