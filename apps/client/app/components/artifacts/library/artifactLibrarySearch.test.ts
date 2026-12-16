import { describe, it, expect } from 'vitest';
import { apiTypesFor, compactArtifactLibrarySearch, validateArtifactLibrarySearch } from './artifactLibrarySearch';

describe('validateArtifactLibrarySearch', () => {
  it('keeps valid values', () => {
    expect(
      validateArtifactLibrarySearch({
        show: 'notPublished',
        access: ['public', 'passphrase'],
        type: ['html', 'reply'],
        q: 'pricing',
        sortKey: 'title',
      })
    ).toEqual({
      show: 'notPublished',
      access: ['public', 'passphrase'],
      type: ['html', 'reply'],
      q: 'pricing',
      sortKey: 'title',
    });
  });

  it('drops invalid values instead of rejecting the link', () => {
    expect(
      validateArtifactLibrarySearch({
        show: 'bogus',
        access: ['nope', 'private'],
        type: ['nope'],
        q: 42,
        sortKey: 'sideways',
      })
    ).toEqual({
      show: undefined,
      access: ['private'],
      type: undefined,
      q: undefined,
      sortKey: undefined,
    });
  });

  it('accepts a single string where an array is expected', () => {
    const result = validateArtifactLibrarySearch({ access: 'public', type: 'file' });
    expect(result.access).toEqual(['public']);
    expect(result.type).toEqual(['file']);
  });

  it('deduplicates repeated values', () => {
    expect(validateArtifactLibrarySearch({ type: ['html', 'html'] }).type).toEqual(['html']);
  });

  it('reads ?status= as an alias of show, and lets show win', () => {
    expect(validateArtifactLibrarySearch({ status: 'live' }).show).toBe('live');
    expect(validateArtifactLibrarySearch({ show: 'all', status: 'live' }).show).toBe('all');
    expect(validateArtifactLibrarySearch({ show: 'bogus', status: 'live' }).show).toBe('live');
  });

  it('treats a blank q as absent', () => {
    expect(validateArtifactLibrarySearch({ q: '   ' }).q).toBeUndefined();
    expect(validateArtifactLibrarySearch({ q: '' }).q).toBeUndefined();
  });
});

describe('compactArtifactLibrarySearch', () => {
  it('drops empties and the default sort', () => {
    expect(
      compactArtifactLibrarySearch({ show: undefined, access: [], type: [], q: '  ', sortKey: 'updated' })
    ).toEqual({});
  });

  it('keeps what the user chose', () => {
    const search = { show: 'live', access: ['public'], type: ['code'], q: 'x', sortKey: 'newest' } as const;
    expect(compactArtifactLibrarySearch({ ...search, access: [...search.access], type: [...search.type] })).toEqual({
      show: 'live',
      access: ['public'],
      type: ['code'],
      q: 'x',
      sortKey: 'newest',
    });
  });

  it('keeps an explicit show of all, which is not the same as no show', () => {
    expect(compactArtifactLibrarySearch({ show: 'all' })).toEqual({ show: 'all' });
  });
});

describe('apiTypesFor', () => {
  it('expands chips to API types', () => {
    expect(apiTypesFor(['code', 'reply'])).toEqual(['code', 'python', 'reply']);
    expect(apiTypesFor(['diagram', 'chart'])).toEqual(['mermaid', 'recharts']);
  });

  it('returns nothing for no chips', () => {
    expect(apiTypesFor(undefined)).toEqual([]);
    expect(apiTypesFor([])).toEqual([]);
  });
});
