import { describe, expect, it } from 'vitest';
import { compactExploreSearch, resolveExploreView, validateExploreSearch } from './exploreSearch';

describe('validateExploreSearch', () => {
  it('keeps every known param', () => {
    expect(validateExploreSearch({ tab: 'views', period: 'week', lens: 'useful', tag: 'maps', q: 'chess' })).toEqual({
      tab: 'views',
      period: 'week',
      lens: 'useful',
      tag: 'maps',
      q: 'chess',
    });
  });

  it('drops unknown and malformed values so a stale link still opens', () => {
    expect(
      validateExploreSearch({ tab: 'top', period: 'year', lens: 'like', tag: ['a'], q: '   ', extra: 'x' })
    ).toEqual({ tab: undefined, period: undefined, lens: undefined, tag: undefined, q: undefined });
  });

  it('drops text longer than the API accepts', () => {
    expect(validateExploreSearch({ q: 'x'.repeat(101) }).q).toBeUndefined();
    expect(validateExploreSearch({ q: 'x'.repeat(100) }).q).toHaveLength(100);
    expect(validateExploreSearch({ tag: 't'.repeat(61) }).tag).toBeUndefined();
    expect(validateExploreSearch({ tag: 't'.repeat(60) }).tag).toHaveLength(60);
  });

  it('round-trips through compactExploreSearch', () => {
    const search = { tab: 'views', period: 'month', lens: 'hot', tag: 'maps', q: 'chess' } as const;
    expect(validateExploreSearch(compactExploreSearch(search))).toMatchObject(search);
  });
});

describe('resolveExploreView', () => {
  it('opens Discover with no params', () => {
    expect(resolveExploreView(validateExploreSearch({}))).toBe('discover');
    expect(resolveExploreView(validateExploreSearch({ tab: 'discover' }))).toBe('discover');
  });

  it.each([{ period: 'week' }, { period: 'day' }, { lens: 'hot' }, { tag: 'maps' }, { q: 'chess' }])(
    'opens Trending for a link from before Discover (%o)',
    link => {
      expect(validateExploreSearch(link)).toMatchObject({ ...link, tab: 'trending' });
      expect(validateExploreSearch({ ...link, tab: 'discover' }).tab).toBe('trending');
    }
  );

  it('does not count a malformed or empty filter as one', () => {
    expect(resolveExploreView(validateExploreSearch({ period: 'year', q: '  ' }))).toBe('discover');
    expect(resolveExploreView({ q: ' ', tag: '' })).toBe('discover');
  });
});

describe('compactExploreSearch', () => {
  it('leaves defaults out of the URL', () => {
    expect(compactExploreSearch({ tab: 'discover' })).toEqual({});
    expect(compactExploreSearch({ tab: 'trending', period: 'day' })).toEqual({ tab: 'trending' });
  });

  it.each(['new', 'team'] as const)('drops the period on %s, which lists newest first', tab => {
    expect(compactExploreSearch({ tab, period: 'week' })).toEqual({ tab });
  });

  it('trims text and drops it when empty', () => {
    expect(compactExploreSearch({ q: '  chess ', tag: ' ' })).toEqual({ tab: 'trending', q: 'chess' });
  });
});
