import { describe, expect, it } from 'vitest';
import { fitsUsernamePattern, patternPrefixes, usernamePatterns } from './usernamePattern';

const pair = (a: string, b: string) => fitsUsernamePattern(b, usernamePatterns(a));

describe('usernamePatterns', () => {
  it.each([
    ['numeric suffixes', 'drift719345', 'drift775018'],
    ['mixed case and separators', 'Drift_719345', 'drift.775018'],
    ['hex suffixes, one starting with a letter', 'drift7f3a91', 'driftc04b77'],
  ])('pairs names with %s', (_, a, b) => {
    expect(pair(a, b)).toBe(true);
    expect(pair(b, a)).toBe(true);
  });

  it.each([
    ['different suffix lengths', 'drift7f3a91', 'driftc04b77e'],
    ['different prefixes', 'drift719345', 'stone775018'],
    ['short suffixes, such as a year', 'drift1990', 'drift1984'],
    ['ordinary names', 'marketa', 'markham'],
    ['full names with a year', 'christopher1990', 'christianna1985'],
    ['full names with a separator', 'maria.gonzalez', 'maria.robinson'],
    ['a full birth date, year first', 'maria19900412', 'maria19851103'],
    ['a full birth date, year last', 'maria_12041990', 'maria_03111985'],
    ['a short birth date', 'maria120490', 'maria031185'],
    ['a birth date after a letter that is also hex', 'jada19900412', 'jada19851103'],
    ['a year after letters that are also hex', 'rebecca1990', 'rebecca1984'],
    ['a phone-like number', 'maria5550142', 'maria5550187'],
    ['a long phone-like number', 'maria2025550142', 'maria2025550187'],
    ['a run of consonants', 'knightsbridge', 'knightsbrooke'],
    ['a run of consonants after a separator', 'maria.knightsbridge', 'maria.hirschsprung'],
    ['a run of consonants and a year', 'maria.knightsbridge90', 'maria.hirschsprunger85'],
  ])('does not pair names with %s', (_, a, b) => {
    expect(pair(a, b)).toBe(false);
  });

  it('ignores a name longer than any real one, so it stays cheap', () => {
    expect(patternPrefixes(`${'lo'.repeat(61)}410923`)).toEqual(['lo'.repeat(61)]);
    expect(patternPrefixes(`${'lo'.repeat(62)}410923`)).toEqual([]);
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
