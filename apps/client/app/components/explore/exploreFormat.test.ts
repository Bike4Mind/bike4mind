import { describe, expect, it } from 'vitest';
import { formatCompactCount, formatGrowth, initialsOf, periodLabel, publisherName } from './exploreFormat';

describe('formatCompactCount', () => {
  it.each([
    [0, '0'],
    [880, '880'],
    [999, '999'],
    [1000, '1k'],
    [3100, '3.1k'],
    [14_200, '14.2k'],
    [999_960, '1M'],
    [1_200_000, '1.2M'],
  ])('formats %d as %s', (count, expected) => {
    expect(formatCompactCount(count)).toBe(expected);
  });
});

describe('periodLabel', () => {
  it('names each period', () => {
    expect(periodLabel('day')).toBe('today');
    expect(periodLabel('week')).toBe('this week');
    expect(periodLabel('month')).toBe('this month');
  });
});

describe('formatGrowth', () => {
  it('signs positive growth and keeps the minus on a drop', () => {
    expect(formatGrowth(38)).toBe('+38%');
    expect(formatGrowth(-12)).toBe('-12%');
    expect(formatGrowth(0)).toBe('0%');
  });
});

describe('publisher helpers', () => {
  it('names a user and an organization', () => {
    expect(publisherName({ type: 'user', id: 'u', displayName: 'Ada Lovelace', avatarUrl: null })).toBe('Ada Lovelace');
    expect(
      publisherName({ type: 'organization', id: 'o', slug: 'acme', name: 'Acme', logoUrl: null, verified: true })
    ).toBe('Acme');
  });

  it('takes up to two initials', () => {
    expect(initialsOf('Ada Lovelace King')).toBe('AL');
    expect(initialsOf('acme')).toBe('A');
    expect(initialsOf('  ')).toBe('?');
  });
});
