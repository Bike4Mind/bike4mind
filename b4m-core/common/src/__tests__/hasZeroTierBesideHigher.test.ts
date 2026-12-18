import { describe, expect, it } from 'vitest';
import { hasZeroTierBesideHigher } from '../models';

describe('hasZeroTierBesideHigher', () => {
  it('flags a 0 key with a higher key, however spelled', () => {
    expect(hasZeroTierBesideHigher(['0', '272000'])).toBe(true);
    expect(hasZeroTierBesideHigher(['00', '1'])).toBe(true);
  });

  it('accepts a lone 0, upper-bound ladders and an empty map', () => {
    expect(hasZeroTierBesideHigher(['0'])).toBe(false);
    expect(hasZeroTierBesideHigher(['272000', '1050000'])).toBe(false);
    expect(hasZeroTierBesideHigher([])).toBe(false);
  });
});
