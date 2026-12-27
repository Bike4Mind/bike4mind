import { describe, expect, it } from 'vitest';
import { fitsUsernamePattern, patternPrefixes, usernamePatterns } from './usernamePattern';

const pair = (a: string, b: string) => fitsUsernamePattern(b, usernamePatterns(a));

describe('usernamePatterns', () => {
  it.each([
    ['numeric suffixes', 'drift410923', 'drift775018'],
    ['mixed case and separators', 'Drift_410923', 'drift.775018'],
    ['hex suffixes, one starting with a letter', 'drift7f3a91', 'driftc04b77'],
  ])('pairs names with %s', (_, a, b) => {
    expect(pair(a, b)).toBe(true);
    expect(pair(b, a)).toBe(true);
  });

  it.each([
    ['different suffix lengths', 'drift410923', 'drift7750184'],
    ['different prefixes', 'drift410923', 'stone775018'],
    ['short suffixes, such as a year', 'drift1990', 'drift1984'],
    ['ordinary names', 'marketa', 'markham'],
    ['full names with a year', 'christopher1990', 'christianna1985'],
    ['full names with a separator', 'maria.gonzalez', 'maria.robinson'],
  ])('does not pair names with %s', (_, a, b) => {
    expect(pair(a, b)).toBe(false);
  });

  it('stops looking after 64 letters, so a very long name stays cheap', () => {
    expect(patternPrefixes(`${'lo'.repeat(32)}410923`)).toEqual(['lo'.repeat(32)]);
    expect(patternPrefixes(`${'lo'.repeat(100_000)}410923`)).toEqual([]);
  });

  it.each(['user-0a1b2c3d', 'ada-0a1b2c', 'persona-analyst-100001', 'org-service-account-0a1b2c3d4e5f6071'])(
    'ignores the product-made name %s',
    username => {
      expect(patternPrefixes(username)).toEqual([]);
      expect(usernamePatterns(username)).toEqual([]);
    }
  );
});
