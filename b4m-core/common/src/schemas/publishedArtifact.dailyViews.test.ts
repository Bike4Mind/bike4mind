import { describe, it, expect } from 'vitest';
import { utcDayKey, viewsForLastDays } from './publishedArtifact';

describe('utcDayKey', () => {
  it('keys by the UTC day, not the local one', () => {
    expect(utcDayKey(new Date('2026-12-15T23:59:59Z'))).toBe('2026-12-15');
    expect(utcDayKey(new Date('2026-12-16T00:00:00Z'))).toBe('2026-12-16');
  });
});

describe('viewsForLastDays', () => {
  const now = new Date('2026-12-15T08:00:00Z');

  it('returns the window oldest first, zero-filling missing days and ignoring older buckets', () => {
    const buckets = [
      { day: '2026-12-01', count: 99 },
      { day: '2026-12-09', count: 3 },
      { day: '2026-12-12', count: 5 },
      { day: '2026-12-15', count: 1 },
    ];

    expect(viewsForLastDays(buckets, now, 7)).toEqual([3, 0, 0, 5, 0, 0, 1]);
  });

  it('is all zeros with no buckets', () => {
    expect(viewsForLastDays(undefined, now, 7)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(viewsForLastDays([], now, 3)).toEqual([0, 0, 0]);
  });
});
