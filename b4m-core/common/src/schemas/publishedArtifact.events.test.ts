import { describe, it, expect } from 'vitest';
import { normalizeSearchTerm, PublishedArtifactEventNameSchema, topSearchTerms } from './publishedArtifact';

describe('normalizeSearchTerm', () => {
  it('trims, collapses whitespace and lowercases', () => {
    expect(normalizeSearchTerm('  Oakland,\t\n  CA ')).toBe('oakland, ca');
  });

  it('caps the term at 60 characters', () => {
    expect(normalizeSearchTerm('a'.repeat(80))).toBe('a'.repeat(60));
  });

  it('rejects empty, non-string and control-character input', () => {
    expect(normalizeSearchTerm('   ')).toBeNull();
    expect(normalizeSearchTerm(42)).toBeNull();
    expect(normalizeSearchTerm('bad\u0007term')).toBeNull();
    expect(normalizeSearchTerm('bad\u0085term')).toBeNull();
  });
});

describe('PublishedArtifactEventNameSchema', () => {
  it('accepts only the fixed event names', () => {
    expect(PublishedArtifactEventNameSchema.safeParse('save_image').success).toBe(true);
    expect(PublishedArtifactEventNameSchema.safeParse('search').success).toBe(true);
    expect(PublishedArtifactEventNameSchema.safeParse('click').success).toBe(false);
  });
});

describe('topSearchTerms', () => {
  it('returns the highest counts first, ties by term, capped at the limit', () => {
    const terms = [
      { term: 'b', count: 2 },
      { term: 'a', count: 2 },
      { term: 'c', count: 9 },
      { term: 'd', count: 1 },
    ];
    expect(topSearchTerms(terms, 3)).toEqual([
      { term: 'c', count: 9 },
      { term: 'a', count: 2 },
      { term: 'b', count: 2 },
    ]);
  });

  it('tolerates a missing or malformed list', () => {
    expect(topSearchTerms(undefined)).toEqual([]);
    expect(topSearchTerms([{ term: 1 }, null])).toEqual([]);
  });
});
