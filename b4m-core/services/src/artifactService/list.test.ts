import { describe, it, expect, vi } from 'vitest';
import type { ArtifactLiveState, IArtifactDocument, IArtifactRepository } from '@bike4mind/common';
import { list, type ArtifactLibraryEntry, type ArtifactLibraryQuery, type ArtifactLivePublication } from './list';

type Row = Pick<IArtifactDocument, 'id'> & Partial<IArtifactDocument>;

const liveState = (over: Partial<ArtifactLiveState> = {}): ArtifactLiveState => ({
  publicId: 'pub-1',
  url: '/p/u/user-1/page',
  visibility: 'public',
  gateKind: null,
  access: 'public',
  viewCount: 3,
  thumbnailUrl: null,
  publishedAt: '2026-01-01T00:00:00.000Z',
  liveCount: 1,
  ...over,
});

const makeAdapters = ({
  rows = [] as Row[],
  total = rows.length,
  publications = [] as ArtifactLivePublication[],
  states = new Map<string, ArtifactLiveState>(),
  existingSessions = new Map<string, string | null>(),
  existingProjects = new Map<string, string | null>(),
  liveRowIds = [] as string[],
  library = { rows: [] as ArtifactLibraryEntry[], total: 0 } as Awaited<
    ReturnType<ArtifactLibraryQuery['listLibrary']>
  >,
  typeCounts = {} as Record<string, number>,
} = {}) => {
  // The facet query projects `{ id: 1 }`; every other find returns the page.
  const find = vi.fn(async (_filter: Record<string, unknown>, options?: Record<string, unknown>) =>
    options && 'id' in options ? liveRowIds.map(id => ({ id })) : rows
  );
  const count = vi.fn().mockResolvedValue(total);
  const searchByText = vi.fn();
  const listLivePublications = vi.fn().mockResolvedValue(publications);
  const findLiveStates = vi.fn().mockResolvedValue(states);
  const findSessionNames = vi.fn().mockResolvedValue(existingSessions);
  const findProjectNames = vi.fn().mockResolvedValue(existingProjects);
  const listLibrary = vi.fn().mockResolvedValue(library);
  const countArtifactsByType = vi.fn().mockResolvedValue(typeCounts);
  return {
    adapters: {
      db: { artifacts: { find, count, searchByText } as unknown as IArtifactRepository },
      liveState: { listLivePublications, findLiveStates },
      sources: { findSessionNames, findProjectNames },
      library: { listLibrary, countArtifactsByType },
    },
    find,
    count,
    searchByText,
    listLivePublications,
    findLiveStates,
    findSessionNames,
    findProjectNames,
    listLibrary,
    countArtifactsByType,
  };
};

const params = (over: Record<string, unknown> = {}) =>
  ({ limit: 20, offset: 0, sortBy: 'updatedAt', sortOrder: 'desc', includeDeleted: false, ...over }) as Parameters<
    typeof list
  >[1];

/** The filter of the page query (the first find call). */
const pageFilter = (find: ReturnType<typeof makeAdapters>['find']) => find.mock.calls[0][0];
const pageOptions = (find: ReturnType<typeof makeAdapters>['find']) => find.mock.calls[0][1];

describe('artifactService - list includeDeleted', () => {
  it('excludes deleted rows by default', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params(), adapters);

    expect(pageFilter(find)).toMatchObject({ userId: 'user-1', deletedAt: null });
  });

  it('leaves the deletedAt clause off when includeDeleted is set', async () => {
    const { adapters, find, count } = makeAdapters();

    await list('user-1', params({ includeDeleted: true }), adapters);

    expect(pageFilter(find)).not.toHaveProperty('deletedAt');
    expect(count.mock.calls[0][0]).not.toHaveProperty('deletedAt');
  });

  it('runs the text search in the same paged query, honouring includeDeleted', async () => {
    const { adapters, find, count, searchByText } = makeAdapters();

    await list('user-1', params({ search: 'needle', includeDeleted: true }), adapters);

    expect(pageFilter(find)).toEqual({ userId: 'user-1', $text: { $search: 'needle' } });
    expect(count.mock.calls[0][0]).toEqual(pageFilter(find));
    expect(searchByText).not.toHaveBeenCalled();
  });

  it('excludes deleted rows from the text search by default', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ search: 'needle' }), adapters);

    expect(pageFilter(find)).toMatchObject({ deletedAt: null, $text: { $search: 'needle' } });
  });
});

describe('artifactService - list identifier filter', () => {
  const identifierParams = (over: Record<string, unknown> = {}) =>
    params({ limit: 1, sortBy: 'createdAt', sessionId: 's1', type: 'react', ...over });

  it('matches the identifier field, or metadata.originalIdentifier on rows written before the field', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', identifierParams({ identifier: 'todo_app' }), adapters);

    expect(pageFilter(find)).toEqual({
      userId: 'user-1',
      sessionId: 's1',
      type: 'react',
      deletedAt: null,
      $or: [{ identifier: 'todo_app' }, { identifier: { $exists: false }, 'metadata.originalIdentifier': 'todo_app' }],
    });
  });

  it('adds no identifier clause when none is given', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', identifierParams(), adapters);

    expect(pageFilter(find)).not.toHaveProperty('$or');
  });

  it.each([{ $ne: 'x' }, ['a', 'b'], ''])('rejects a non-string or empty identifier (%j)', async identifier => {
    const { adapters, find } = makeAdapters();

    await expect(list('user-1', identifierParams({ identifier }), adapters)).rejects.toThrow(/identifier/);
    expect(find).not.toHaveBeenCalled();
  });
});

describe('artifactService - list tag filters', () => {
  it('leaves out rows carrying an excluded tag', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ excludeTags: ['desktop'] }), adapters);

    expect(pageFilter(find)).toMatchObject({ tags: { $nin: ['desktop'] } });
  });

  it('combines included and excluded tags on the same field', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ tags: ['ai-generated'], excludeTags: ['desktop'] }), adapters);

    expect(pageFilter(find).tags).toEqual({ $in: ['ai-generated'], $nin: ['desktop'] });
  });

  it('applies the exclusion on the text-search path too', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ search: 'chart', excludeTags: ['desktop'] }), adapters);

    expect(pageFilter(find)).toMatchObject({ $text: { $search: 'chart' }, tags: { $nin: ['desktop'] } });
  });

  it('adds no tag clause when neither list is given or both are empty', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ tags: [], excludeTags: [] }), adapters);

    expect(pageFilter(find)).not.toHaveProperty('tags');
  });
});

describe('artifactService - list sort and paging', () => {
  it.each([
    ['updatedAt', 'desc', { updatedAt: -1, _id: -1 }],
    ['createdAt', 'asc', { createdAt: 1, _id: 1 }],
    ['type', 'desc', { type: -1, _id: -1 }],
  ])('sorts by %s %s in the query, with an _id tiebreak', async (sortBy, sortOrder, sort) => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ sortBy, sortOrder }), adapters);

    expect(pageOptions(find)).toEqual({ sort, skip: 0, limit: 20 });
  });

  it('sorts by title with a case-insensitive collation', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ sortBy: 'title', sortOrder: 'asc' }), adapters);

    expect(pageOptions(find)).toEqual({
      sort: { title: 1, _id: 1 },
      skip: 0,
      limit: 20,
      collation: { locale: 'en', strength: 2 },
    });
  });

  it('defaults to newest edit first', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', { limit: 5 }, adapters);

    expect(pageOptions(find)).toEqual({ sort: { updatedAt: -1, _id: -1 }, skip: 0, limit: 5 });
  });

  it('pushes skip and limit into the query and counts the total separately', async () => {
    const { adapters, find, count } = makeAdapters({ rows: [{ id: 'a' }, { id: 'b' }], total: 7 });

    const result = await list('user-1', params({ type: 'html', limit: 2, offset: 4 }), adapters);

    expect(pageOptions(find)).toMatchObject({ skip: 4, limit: 2 });
    expect(count).toHaveBeenCalledWith(pageFilter(find));
    expect(result.pagination).toEqual({ total: 7, limit: 2, offset: 4, hasMore: true });
  });

  it.each([
    [0, 5, 10, true],
    [5, 5, 10, false],
    [8, 5, 10, false],
    [0, 20, 0, false],
  ])('offset %i limit %i of %i reports hasMore=%s', async (offset, limit, total, hasMore) => {
    const { adapters } = makeAdapters({ total });

    const result = await list('user-1', params({ offset, limit }), adapters);

    expect(result.pagination.hasMore).toBe(hasMore);
  });

  it.each([{ limit: 0 }, { limit: 101 }, { offset: -1 }, { sortBy: 'viewCount' }])(
    'rejects out-of-range paging or an unknown sort (%j)',
    async over => {
      const { adapters, find } = makeAdapters();

      await expect(list('user-1', params(over), adapters)).rejects.toThrow();
      expect(find).not.toHaveBeenCalled();
    }
  );
});

describe('artifactService - list live status and access filters', () => {
  const publications: ArtifactLivePublication[] = [
    { artifactId: 'a', access: 'public' },
    { artifactId: 'a', access: 'passphrase' },
    { artifactId: 'b', access: 'organization' },
  ];

  it('reads no published pages when no live filter or facets are asked for', async () => {
    const { adapters, listLivePublications } = makeAdapters({ publications });

    await list('user-1', params(), adapters);

    expect(listLivePublications).not.toHaveBeenCalled();
  });

  it('limits `live` to artifacts with a live page, each id once', async () => {
    const { adapters, find, count, listLivePublications } = makeAdapters({ publications });

    await list('user-1', params({ liveStatus: 'live' }), adapters);

    expect(listLivePublications).toHaveBeenCalledWith('user-1');
    expect(pageFilter(find).id).toEqual({ $in: ['a', 'b'] });
    expect(count.mock.calls[0][0].id).toEqual({ $in: ['a', 'b'] });
  });

  it('excludes every live artifact for `notPublished`', async () => {
    const { adapters, find } = makeAdapters({ publications });

    await list('user-1', params({ liveStatus: 'notPublished' }), adapters);

    expect(pageFilter(find).id).toEqual({ $nin: ['a', 'b'] });
  });

  it('matches an artifact when any of its live pages has the access level', async () => {
    const { adapters, find } = makeAdapters({ publications });

    await list('user-1', params({ access: 'passphrase' }), adapters);

    expect(pageFilter(find).id).toEqual({ $in: ['a'] });
  });

  it('matches any of several access levels', async () => {
    const { adapters, find } = makeAdapters({ publications });

    await list('user-1', params({ access: ['passphrase', 'organization'] }), adapters);

    expect(pageFilter(find).id).toEqual({ $in: ['a', 'b'] });
  });

  it('matches any of several types', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ type: ['code', 'python'] }), adapters);

    expect(pageFilter(find).type).toEqual({ $in: ['code', 'python'] });
  });

  it('keeps a single type as an exact match', async () => {
    const { adapters, find } = makeAdapters();

    await list('user-1', params({ type: 'html' }), adapters);

    expect(pageFilter(find).type).toBe('html');
  });

  it('combines `live` with an access level', async () => {
    const { adapters, find } = makeAdapters({ publications });

    await list('user-1', params({ liveStatus: 'live', access: 'organization' }), adapters);

    expect(pageFilter(find).id).toEqual({ $in: ['b'] });
  });

  it('matches nothing for `notPublished` with an access level', async () => {
    const { adapters, find } = makeAdapters({ publications });

    await list('user-1', params({ liveStatus: 'notPublished', access: 'public' }), adapters);

    expect(pageFilter(find).id).toEqual({ $in: [] });
  });

  it('keeps the other filters alongside the live filter', async () => {
    const { adapters, find } = makeAdapters({ publications });

    await list('user-1', params({ liveStatus: 'live', type: 'html', projectId: 'p1', search: 'x' }), adapters);

    expect(pageFilter(find)).toMatchObject({
      userId: 'user-1',
      type: 'html',
      projectId: 'p1',
      $text: { $search: 'x' },
      id: { $in: ['a', 'b'] },
    });
  });

  it.each(['published', 'everything'])('rejects an unknown live status (%s)', async liveStatus => {
    const { adapters, find } = makeAdapters();

    await expect(list('user-1', params({ liveStatus }), adapters)).rejects.toThrow();
    expect(find).not.toHaveBeenCalled();
  });
});

describe('artifactService - list facets', () => {
  const publications: ArtifactLivePublication[] = [
    { artifactId: 'a', access: 'public' },
    { artifactId: 'a', access: 'passphrase' },
    { artifactId: 'b', access: 'organization' },
    // Live, but filtered out of this library view by the other filters (not in liveRowIds).
    { artifactId: 'z', access: 'domain' },
  ];

  it('returns no facets unless asked', async () => {
    const { adapters } = makeAdapters();

    const result = await list('user-1', params(), adapters);

    expect(result).not.toHaveProperty('facets');
  });

  it('counts all / live / not published and per access level over the filtered library', async () => {
    const { adapters, count, countArtifactsByType } = makeAdapters({
      publications,
      liveRowIds: ['a', 'b'],
      typeCounts: { html: 10, react: 3 },
    });
    count.mockImplementation(async (filter: Record<string, unknown>) => ('id' in filter ? 1 : 10));

    const result = await list('user-1', params({ facets: true, type: 'html' }), adapters);

    expect(result.facets).toEqual({
      all: 10,
      live: 2,
      notPublished: 8,
      byAccess: { public: 1, passphrase: 1, organization: 1, project: 0, private: 0, domain: 0 },
      byType: { html: 10, react: 3 },
    });
    // The type chips ignore the type filter itself.
    expect(countArtifactsByType).toHaveBeenCalledWith({ userId: 'user-1', deletedAt: null });
  });

  it('ignores the live and access filters themselves, so each chip shows what it would return', async () => {
    const { adapters, find, count } = makeAdapters({ publications, liveRowIds: ['a'] });

    await list('user-1', params({ facets: true, type: 'html', liveStatus: 'live', access: 'public' }), adapters);

    const facetFind = find.mock.calls.find(([, options]) => options && 'id' in options);
    expect(facetFind?.[0]).toEqual({
      userId: 'user-1',
      type: 'html',
      deletedAt: null,
      id: { $in: ['a', 'b', 'z'] },
    });
    expect(count).toHaveBeenCalledWith({ userId: 'user-1', type: 'html', deletedAt: null });
  });

  it('uses a constant number of queries whatever the library size', async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ artifactId: `x${i}`, access: 'public' as const }));
    const { adapters, find, count, listLivePublications } = makeAdapters({
      publications: many,
      liveRowIds: many.map(p => p.artifactId),
    });

    await list('user-1', params({ facets: true, liveStatus: 'live' }), adapters);

    expect(listLivePublications).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledTimes(2);
    expect(count).toHaveBeenCalledTimes(2);
  });
});

describe('artifactService - list row state', () => {
  it('looks up live state for the whole page in one batched call', async () => {
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const { adapters, findLiveStates } = makeAdapters({ rows });

    await list('user-1', params(), adapters);

    expect(findLiveStates).toHaveBeenCalledTimes(1);
    expect(findLiveStates).toHaveBeenCalledWith('user-1', ['a', 'b', 'c']);
  });

  it('attaches live state to published rows and null to the rest', async () => {
    const state = liveState({ gateKind: 'passphrase', access: 'passphrase' });
    const { adapters } = makeAdapters({ rows: [{ id: 'a' }, { id: 'b' }], states: new Map([['a', state]]) });

    const result = await list('user-1', params(), adapters);

    expect(result.artifacts.map(row => [row.id, row.live])).toEqual([
      ['a', state],
      ['b', null],
    ]);
  });

  it('reports every row as not published when nothing is live', async () => {
    const { adapters } = makeAdapters({ rows: [{ id: 'a' }, { id: 'b' }] });

    const result = await list('user-1', params(), adapters);

    expect(result.artifacts.every(row => row.live === null)).toBe(true);
  });

  it('makes no row lookups for an empty page', async () => {
    const { adapters, findLiveStates, findSessionNames, findProjectNames } = makeAdapters();

    const result = await list('user-1', params(), adapters);

    expect(result.artifacts).toEqual([]);
    expect(findLiveStates).not.toHaveBeenCalled();
    expect(findSessionNames).not.toHaveBeenCalled();
    expect(findProjectNames).not.toHaveBeenCalled();
  });

  it('reports source liveness: notebook wins over project, standalone has none', async () => {
    const rows: Row[] = [
      { id: 'live-notebook', sessionId: 's1', projectId: 'p-gone' },
      { id: 'gone-notebook', sessionId: 's2' },
      { id: 'live-project', projectId: 'p1' },
      { id: 'gone-project', projectId: 'p2' },
      { id: 'standalone' },
    ];
    const { adapters, findSessionNames, findProjectNames } = makeAdapters({
      rows,
      existingSessions: new Map([['s1', 'Launch notes']]),
      existingProjects: new Map([['p1', 'Roadmap']]),
    });

    const result = await list('user-1', params(), adapters);

    expect(findSessionNames).toHaveBeenCalledTimes(1);
    expect(findSessionNames).toHaveBeenCalledWith('user-1', ['s1', 's2']);
    // p-gone belongs to a row filed under a notebook, so it is never looked up.
    expect(findProjectNames).toHaveBeenCalledWith('user-1', ['p1', 'p2']);
    expect(Object.fromEntries(result.artifacts.map(row => [row.id, row.sourceExists]))).toEqual({
      'live-notebook': true,
      'gone-notebook': false,
      'live-project': true,
      'gone-project': false,
      standalone: null,
    });
    expect(Object.fromEntries(result.artifacts.map(row => [row.id, row.sourceName]))).toEqual({
      'live-notebook': 'Launch notes',
      'gone-notebook': null,
      'live-project': 'Roadmap',
      'gone-project': null,
      standalone: null,
    });
  });
  it('reports a source the caller cannot open as existing, without its name', async () => {
    const { adapters } = makeAdapters({
      rows: [{ id: 'other-project', projectId: 'p9' }],
      existingProjects: new Map([['p9', null]]),
    });

    const result = await list('user-1', params(), adapters);

    expect(result.artifacts[0]).toMatchObject({ sourceExists: true, sourceName: null });
  });
});

describe('artifactService - list with includePages', () => {
  type PageEntry = Extract<ArtifactLibraryEntry, { rowKind: 'page' }>;
  const basePage: PageEntry['page'] = {
    publicId: 'pub-reply',
    tier: 'user',
    scopeId: 'user-1',
    slug: 'a-reply',
    title: 'A reply',
    visibility: 'public',
    source: { kind: 'reply', sessionId: 's-reply' },
  };
  const pageRow = (over: Partial<PageEntry> = {}): ArtifactLibraryEntry => ({
    rowKind: 'page',
    id: 'pub-reply',
    type: 'reply',
    title: 'A reply',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    live: liveState({ publicId: 'pub-reply' }),
    page: basePage,
    orphanReason: null,
    ...over,
  });

  it('hands the library query the narrowing and leaves the old reads alone', async () => {
    const { adapters, listLibrary, find, count, listLivePublications, findLiveStates } = makeAdapters();

    await list(
      'user-1',
      params({
        includePages: true,
        search: 'chart',
        type: ['code', 'python'],
        access: 'public',
        liveStatus: 'live',
        facets: true,
        sortBy: 'title',
        sortOrder: 'asc',
        limit: 5,
        offset: 10,
      }),
      adapters
    );

    expect(listLibrary).toHaveBeenCalledWith({
      ownerId: 'user-1',
      artifactFilter: { userId: 'user-1', deletedAt: null, $text: { $search: 'chart' } },
      types: ['code', 'python'],
      search: 'chart',
      liveStatus: 'live',
      access: ['public'],
      includePageRows: true,
      sortBy: 'title',
      sortOrder: 'asc',
      limit: 5,
      offset: 10,
      facets: true,
    });
    expect(find).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(listLivePublications).not.toHaveBeenCalled();
    expect(findLiveStates).not.toHaveBeenCalled();
  });

  it.each([
    ['projectId', { projectId: 'p1' }],
    ['sessionId', { sessionId: 's1' }],
    ['tags', { tags: ['x'] }],
    ['status', { status: 'draft' }],
    ['visibility', { visibility: 'public' }],
    ['identifier', { identifier: 'todo' }],
    ['includeDeleted', { includeDeleted: true }],
  ])('leaves page rows out when the artifact-only filter %s is set', async (_name, filter) => {
    const { adapters, listLibrary } = makeAdapters();

    await list('user-1', params({ includePages: true, ...filter }), adapters);

    expect(listLibrary.mock.calls[0][0].includePageRows).toBe(false);
  });

  it('resolves artifact and reply-page sources in one notebook and one project lookup', async () => {
    const rows: ArtifactLibraryEntry[] = [
      { id: 'art', sessionId: 's-art', rowKind: 'artifact', live: null } as ArtifactLibraryEntry,
      { id: 'proj', projectId: 'p1', rowKind: 'artifact', live: null } as ArtifactLibraryEntry,
      pageRow(),
      pageRow({
        id: 'pub-gone',
        page: { ...basePage, source: { kind: 'reply', sessionId: 's-gone' } },
      }),
      pageRow({
        id: 'pub-file',
        type: 'file',
        page: { ...basePage, source: { kind: 'fabfile', fabFileId: 'f1' } },
      }),
    ];
    const { adapters, findSessionNames, findProjectNames } = makeAdapters({
      library: { rows, total: 5 },
      existingSessions: new Map<string, string | null>([
        ['s-art', 'Notes'],
        ['s-reply', 'Chat'],
      ]),
      existingProjects: new Map([['p1', 'Roadmap']]),
    });

    const result = await list('user-1', params({ includePages: true }), adapters);

    expect(findSessionNames).toHaveBeenCalledTimes(1);
    expect(findSessionNames).toHaveBeenCalledWith('user-1', ['s-art', 's-reply', 's-gone']);
    expect(findProjectNames).toHaveBeenCalledWith('user-1', ['p1']);
    expect(result.artifacts.map(row => [row.id, row.sourceExists, row.sourceName])).toEqual([
      ['art', true, 'Notes'],
      ['proj', true, 'Roadmap'],
      ['pub-reply', true, 'Chat'],
      ['pub-gone', false, null],
      ['pub-file', null, null],
    ]);
    expect(result.pagination).toEqual({ total: 5, limit: 20, offset: 0, hasMore: false });
  });

  it('returns the library facets only when asked', async () => {
    const facets = {
      all: 1,
      live: 1,
      notPublished: 0,
      byAccess: { public: 1, organization: 0, project: 0, private: 0, passphrase: 0, domain: 0 },
      byType: { reply: 1 },
    };
    const { adapters } = makeAdapters({ library: { rows: [], total: 0, facets } });

    expect(await list('user-1', params({ includePages: true }), adapters)).not.toHaveProperty('facets');
    expect((await list('user-1', params({ includePages: true, facets: true }), adapters)).facets).toEqual(facets);
  });
});

describe('artifactService - list row kind', () => {
  it('marks every row of the plain list as an artifact row', async () => {
    const { adapters } = makeAdapters({ rows: [{ id: 'a' }] });

    const result = await list('user-1', params(), adapters);

    expect(result.artifacts.map(row => row.rowKind)).toEqual(['artifact']);
  });
});
