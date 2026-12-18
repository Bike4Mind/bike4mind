import { describe, expect, it } from 'vitest';
import {
  EXPLORE_REACTION_WEIGHT,
  ExploreQuerySchema,
  ExplorePublisherSchema,
  computeExploreStats,
  type ExploreReactionType,
} from './explore';

const NOW = new Date('2026-12-17T15:00:00Z');
const day = (key: string, count: number) => ({ day: key, count });
const reaction = (type: ExploreReactionType, iso: string) => ({ type, createdAt: new Date(iso) });

describe('computeExploreStats', () => {
  it('counts today and yesterday for day, 7 days for week, 30 for month, and days 8-14 as the previous week', () => {
    const stats = computeExploreStats({
      now: NOW,
      dailyViews: [
        day('2026-12-17', 10), // today
        day('2026-12-16', 5), // yesterday
        day('2026-12-15', 3), // day 3
        day('2026-12-11', 2), // day 7
        day('2026-12-10', 100), // day 8: previous week
        day('2026-12-04', 7), // day 14: previous week
        day('2026-12-03', 1000), // day 15: neither week
        day('2026-11-18', 4), // day 30
        day('2026-11-17', 9999), // day 31: outside every window
      ],
      reactions: [],
    });

    expect(stats.day.views).toBe(15);
    expect(stats.week.views).toBe(20);
    expect(stats.month.views).toBe(20 + 100 + 7 + 1000 + 4);
    expect(stats.previousWeekViews).toBe(107);
    expect(stats.computedAt).toEqual(NOW);
  });

  it('counts reactions by type inside each window and adds them to the score', () => {
    const stats = computeExploreStats({
      now: NOW,
      dailyViews: [day('2026-12-17', 10)],
      reactions: [
        reaction('useful', '2026-12-17T01:00:00Z'),
        reaction('useful', '2026-12-16T00:00:00Z'), // start of yesterday: still day
        reaction('hot', '2026-12-15T23:59:59Z'), // week only
        reaction('mindblown', '2026-11-18T00:00:00Z'), // month only
        reaction('beautiful', '2026-11-17T23:59:59Z'), // outside
      ],
    });

    expect(stats.day).toEqual({
      views: 10,
      score: 10 + 2 * EXPLORE_REACTION_WEIGHT,
      hot: 0,
      useful: 2,
      beautiful: 0,
      mindblown: 0,
    });
    expect(stats.week).toMatchObject({ hot: 1, useful: 2, score: 10 + 3 * EXPLORE_REACTION_WEIGHT });
    expect(stats.month).toMatchObject({ hot: 1, useful: 2, mindblown: 1, beautiful: 0 });
  });

  it('gives zeros, never NaN, for a page with no views or reactions', () => {
    const stats = computeExploreStats({ now: NOW, dailyViews: undefined, reactions: [] });
    for (const period of [stats.day, stats.week, stats.month]) {
      expect(period).toEqual({ views: 0, score: 0, hot: 0, useful: 0, beautiful: 0, mindblown: 0 });
    }
    expect(stats.previousWeekViews).toBe(0);
  });
});

describe('ExploreQuerySchema', () => {
  it('defaults to trending today, 24 rows from the start', () => {
    expect(ExploreQuerySchema.parse({})).toEqual({ tab: 'trending', period: 'day', limit: 24, skip: 0 });
  });

  it('coerces query-string numbers and trims the search', () => {
    expect(ExploreQuerySchema.parse({ limit: '48', skip: '24', q: '  chess ' })).toMatchObject({
      limit: 48,
      skip: 24,
      q: 'chess',
    });
  });

  it('drops an empty search and tag', () => {
    const parsed = ExploreQuerySchema.parse({ q: '   ', tag: '' });
    expect(parsed.q).toBeUndefined();
    expect(parsed.tag).toBeUndefined();
  });

  it.each([
    ['limit 49', { limit: '49' }],
    ['limit 0', { limit: '0' }],
    ['negative skip', { skip: '-1' }],
    ['unknown tab', { tab: 'top' }],
    ['unknown lens', { lens: 'likes' }],
    ['a search over 100 characters', { q: 'x'.repeat(101) }],
  ])('rejects %s', (_label, raw) => {
    expect(ExploreQuerySchema.safeParse(raw).success).toBe(false);
  });
});

describe('ExplorePublisherSchema', () => {
  it('accepts a user and an organization byline', () => {
    expect(
      ExplorePublisherSchema.safeParse({ type: 'user', id: 'u1', displayName: 'Ana', avatarUrl: null }).success
    ).toBe(true);
    expect(
      ExplorePublisherSchema.safeParse({
        type: 'organization',
        id: 'o1',
        slug: 'acme',
        name: 'Acme',
        logoUrl: null,
        verified: true,
        author: { id: 'u1', displayName: 'Ana' },
      }).success
    ).toBe(true);
  });
});
