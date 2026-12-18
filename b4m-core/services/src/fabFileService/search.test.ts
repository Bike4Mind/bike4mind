import { describe, it, expect, vi, type Mock } from 'vitest';
import { search } from './search';

// The ids/projectId filters express restriction ("only these files"), and used to be fed
// into the fileIds EXCLUSION filter - inverting them. These tests pin the corrected mapping
// onto restrictToFileIds, including the fail-closed empty scope for an unresolvable project.
function adapters(project: { fileIds: string[] } | null = null, starredIds: string[] = []) {
  const fabFilesSearch = vi.fn().mockResolvedValue({ data: [], hasMore: false, total: 0 });
  const favoritesFind = vi.fn().mockResolvedValue(starredIds.map(documentId => ({ documentId })));
  return {
    adapters: {
      db: {
        fabFiles: { search: fabFilesSearch },
        projects: { findById: vi.fn().mockResolvedValue(project) },
        favorites: { find: favoritesFind },
        // any: signed-url generation is not reached with an empty result set.
        users: { findById: vi.fn() } as any,
      },
      storage: { generateSignedUrl: vi.fn() },
    } as any,
    fabFilesSearch,
    favoritesFind,
  };
}

function filtersArgOf(searchMock: Mock) {
  return searchMock.mock.calls[0][2] as Record<string, unknown>;
}

function optionsArgOf(searchMock: Mock) {
  return searchMock.mock.calls[0][5] as Record<string, unknown>;
}

describe('fabFileService search - restriction filters', () => {
  it('maps filters.ids onto the restrictToFileIds allow-list, not the fileIds exclusion', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', { filters: { ids: ['a', 'b'] } }, a);

    const filters = filtersArgOf(fabFilesSearch);
    expect(filters.restrictToFileIds).toEqual(['a', 'b']);
    expect(filters.fileIds).toBeUndefined();
  });

  it('maps projectId onto restrictToFileIds = the project file set', async () => {
    const { adapters: a, fabFilesSearch } = adapters({ fileIds: ['p1', 'p2'] });

    await search('u1', { filters: { projectId: 'proj-1' } }, a);

    expect(filtersArgOf(fabFilesSearch).restrictToFileIds).toEqual(['p1', 'p2']);
  });

  it('fail-closed: a project that cannot be found restricts to [] instead of searching unscoped', async () => {
    const { adapters: a, fabFilesSearch } = adapters(null);

    await search('u1', { filters: { projectId: 'missing' } }, a);

    expect(filtersArgOf(fabFilesSearch).restrictToFileIds).toEqual([]);
  });

  it('fail-closed: a project with no files restricts to []', async () => {
    const { adapters: a, fabFilesSearch } = adapters({ fileIds: [] });

    await search('u1', { filters: { projectId: 'empty' } }, a);

    expect(filtersArgOf(fabFilesSearch).restrictToFileIds).toEqual([]);
  });

  it('no ids and no projectId leaves the search unrestricted', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', {}, a);

    expect(filtersArgOf(fabFilesSearch).restrictToFileIds).toBeUndefined();
  });
});

/**
 * Every option that widens which files a search returns reaches an arm of
 * buildOwnershipConditions that relaxes ownership - dataLakeTagPrefixes is an un-ANDed bypass, and
 * restrictToDataLake drops the ownership arms outright. They are therefore server-supplied only,
 * and this is the layer where that boundary exists: params are zod-parsed from request input,
 * serverOptions are not. The hostile VALUES are asserted, not just the shape, because a scope that
 * arrives under a different key is the failure being guarded against.
 */
describe('fabFileService search - the access scope cannot come from request input', () => {
  // `datalake:` is the namespace every lake's membership meta-tag lives in, so honoring it as a
  // prefix would match every data-lake file in the database regardless of owner or tenant.
  const HOSTILE = {
    includeShared: true,
    userGroups: ['some-group-the-caller-is-not-in'],
    dataLakeTags: ['datalake:someone-else:private'],
    dataLakeTagPrefixes: ['datalake:'],
    scopedTagPrefixes: ['acme:'],
    lakeMemberships: [
      { datalakeTag: 'datalake:someone-else:private', fileTagPrefix: 'acme:', creatorUserId: 'anyone' },
    ],
    restrictToDataLake: true,
  };

  it('drops every scope key a caller puts in params.options', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    // any: the point is a payload the parsed type no longer admits.
    await search('u1', { options: HOSTILE } as any, a);

    const options = optionsArgOf(fabFilesSearch);
    expect(options.dataLakeTagPrefixes).toBeUndefined();
    expect(options.scopedTagPrefixes).toBeUndefined();
    expect(options.lakeMemberships).toBeUndefined();
    expect(options.dataLakeTags).toBeUndefined();
    expect(options.userGroups).toBeUndefined();
    expect(options.restrictToDataLake).toBeUndefined();
    expect(options.includeShared).toBe(false);
    // Nothing hostile survived under any key.
    expect(JSON.stringify(options)).not.toContain('datalake:');
    expect(JSON.stringify(options)).not.toContain('acme:');
    expect(JSON.stringify(options)).not.toContain('anyone');
  });

  it('still honors the presentation options a caller is allowed to set', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', { options: { textSearch: true, excludeContent: true } }, a);

    const options = optionsArgOf(fabFilesSearch);
    expect(options.textSearch).toBe(true);
    expect(options.excludeContent).toBe(true);
  });

  it('passes the same scope through when the SERVER supplies it', async () => {
    const { adapters: a, fabFilesSearch } = adapters();
    const membershipScope = {
      datalakeTag: 'datalake:org1:handbook',
      fileTagPrefix: 'acme:',
      creatorUserId: 'creator-1',
    };

    await search('u1', {}, a, {
      includeShared: true,
      userGroups: ['group-a'],
      dataLakeTags: ['datalake:org1:handbook'],
      dataLakeTagPrefixes: ['acme:'],
      lakeMemberships: [membershipScope],
      restrictToDataLake: true,
    });

    const options = optionsArgOf(fabFilesSearch);
    expect(options.includeShared).toBe(true);
    expect(options.userGroups).toEqual(['group-a']);
    expect(options.dataLakeTags).toEqual(['datalake:org1:handbook']);
    expect(options.dataLakeTagPrefixes).toEqual(['acme:']);
    // Mirrors the forwarding regression fabFileSearchQuery.test.ts guards - a second named-hop
    // (R4) that can just as easily drop the field silently (see search.ts's forward at :119).
    expect(options.lakeMemberships).toEqual([membershipScope]);
    expect(options.restrictToDataLake).toBe(true);
  });

  // A caller-supplied value must not win over the server's, whichever way a future merge is written.
  it('lets the server scope stand even when params carry a conflicting one', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', { options: HOSTILE } as any, a, { includeShared: true, dataLakeTags: ['datalake:org1:mine'] });

    const options = optionsArgOf(fabFilesSearch);
    expect(options.dataLakeTags).toEqual(['datalake:org1:mine']);
    expect(options.dataLakeTagPrefixes).toBeUndefined();
  });

  it('searches owner-only when neither side supplies a scope', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', {}, a);

    const options = optionsArgOf(fabFilesSearch);
    expect(options.includeShared).toBe(false);
    expect(options.userGroups).toBeUndefined();
    expect(options.dataLakeTags).toBeUndefined();
  });
});

describe('fabFileService search - type filter', () => {
  it('passes the video type filter through to the repository', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', { filters: { type: 'video' } }, a);

    expect(filtersArgOf(fabFilesSearch).type).toBe('video');
  });

  it('rejects a type filter the Files browser does not offer', async () => {
    const { adapters: a } = adapters();
    const params = { filters: { type: 'hologram' } } as unknown as Parameters<typeof search>[1];

    await expect(search('u1', params, a)).rejects.toThrow();
  });
});

describe('fabFileService search - generated filter', () => {
  it.each([
    [true, true],
    ['true', true],
    ['false', false],
    [false, false],
  ])('reads %j as %j', async (sent, expected) => {
    const { adapters: a, fabFilesSearch } = adapters();
    const params = { filters: { generated: sent } } as unknown as Parameters<typeof search>[1];

    await search('u1', params, a);

    expect(filtersArgOf(fabFilesSearch).generated).toBe(expected);
  });

  it('rejects a value that is not a boolean', async () => {
    const { adapters: a } = adapters();
    const params = { filters: { generated: 'yes' } } as unknown as Parameters<typeof search>[1];

    await expect(search('u1', params, a)).rejects.toThrow();
  });
});

describe('fabFileService search - Library filters', () => {
  it('passes uploaded and model through to the repository', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', { filters: { uploaded: 'true', model: 'flux-pro' } } as Parameters<typeof search>[1], a);

    expect(filtersArgOf(fabFilesSearch)).toMatchObject({ uploaded: true, generationModelId: 'flux-pro' });
  });

  it("restricts a starred search to the caller's file stars", async () => {
    const { adapters: a, fabFilesSearch, favoritesFind } = adapters(null, ['s1', 's2']);

    await search('u1', { filters: { starred: true } }, a);

    expect(favoritesFind).toHaveBeenCalledWith({ userId: 'u1', documentType: 'files' });
    expect(filtersArgOf(fabFilesSearch).restrictToFileIds).toEqual(['s1', 's2']);
  });

  it('intersects starred with an existing allow-list instead of widening it', async () => {
    const { adapters: a, fabFilesSearch } = adapters(null, ['s1', 's2']);

    await search('u1', { filters: { ids: ['s2', 'x'], starred: true } }, a);

    expect(filtersArgOf(fabFilesSearch).restrictToFileIds).toEqual(['s2']);
  });

  it('fail-closed: starred with no stars matches nothing', async () => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', { filters: { starred: true } }, a);

    expect(filtersArgOf(fabFilesSearch).restrictToFileIds).toEqual([]);
  });

  it('fails loudly when a caller without the favorites adapter is asked for stars', async () => {
    const { adapters: a } = adapters();
    delete a.db.favorites;

    await expect(search('u1', { filters: { starred: true } }, a)).rejects.toThrow('favorites adapter');
  });

  it('does not read favorites when starred is off', async () => {
    const { adapters: a, favoritesFind } = adapters();

    await search('u1', { filters: { starred: 'false' } } as unknown as Parameters<typeof search>[1], a);

    expect(favoritesFind).not.toHaveBeenCalled();
  });
});

describe('fabFileService search - search term', () => {
  it.each([
    [' pdf ', 'pdf'],
    ['   ', ''],
  ])('trims %j to %j before querying', async (raw, expected) => {
    const { adapters: a, fabFilesSearch } = adapters();

    await search('u1', { search: raw }, a);

    expect(fabFilesSearch.mock.calls[0][1]).toBe(expected);
  });
});
