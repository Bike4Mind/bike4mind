import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * Contract tests for GET /api/publish/artifacts. The `?sourceArtifactId` lookup the
 * publish dialog depends on has non-trivial precedence (overrides `?mine=true`, forces
 * owner-scoping, bypasses the visibility filter) plus a NoSQL-injection guard on the query
 * param. These assert the Mongo `$match` filter and the `$project` shape the aggregation
 * emits - no real database, so we mock the DB layer and inspect the pipeline handed to it.
 */

const {
  aggregate,
  buildListVisibilityFilter,
  buildListQuery,
  excludeNonLiveOwners,
  projectFind,
  orgFind,
  signOwnerThumbnailUrl,
} = vi.hoisted(() => ({
  aggregate: vi.fn(),
  // Which owners are live is unit-tested in loadLiveOwner.test.ts; here it is a seam.
  excludeNonLiveOwners: vi.fn(),
  signOwnerThumbnailUrl: vi.fn(
    async (publicId: string, key: string): Promise<string | undefined> =>
      `https://signed.example.test/${key}?for=${publicId}`
  ),
  buildListVisibilityFilter: vi.fn(),
  // Narrowing/sort is unit-tested in buildListQuery.test.ts; here it is a seam so these tests
  // can assert WHERE its output lands in the pipeline without restating its logic.
  buildListQuery: vi.fn(() => ({ match: {}, sort: { publishedAt: -1, publicId: 1 } })),
  projectFind: vi.fn(() => ({ select: () => ({ lean: () => Promise.resolve([]) }) })),
  orgFind: vi.fn(() => ({ select: () => ({ lean: () => Promise.resolve([{ _id: 'org-1' }]) }) })),
}));

// baseApi mock: callable chain routed by req.method; last fn per verb is the handler.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain: Record<string, unknown> & ((req: { method?: string }, res: unknown) => unknown) = Object.assign(
      (req: { method?: string }, res: unknown) => h[req.method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.GET = fns[fns.length - 1]), chain),
        delete: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.DELETE = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));

vi.mock('@bike4mind/database/models/content/PublishedArtifactModel', () => ({
  PublishedArtifact: { aggregate: (...a: unknown[]) => aggregate(...a) },
}));
// Project.find(...).select(...).lean() -> caller's accessible project ids (empty here).
// Only the default visibility branch needs them; the owner-scoped branches must skip it.
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({
  Project: { find: (...a: unknown[]) => projectFind(...a) },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  Organization: { find: (...a: unknown[]) => orgFind(...a) },
  organizationRepository: { findMembershipOrgIds: async () => ['org-1'] },
}));

vi.mock('@server/services/publish', () => ({
  buildListVisibilityFilter: (...a: unknown[]) => buildListVisibilityFilter(...a),
  buildListQuery: (...a: unknown[]) => buildListQuery(...a),
  excludeNonLiveOwners: (...a: unknown[]) => excludeNonLiveOwners(...a),
}));

// listPublishedPages imports these per file rather than through the barrel above.
vi.mock('@server/services/publish/buildListFilter', () => ({
  buildListVisibilityFilter: (...a: unknown[]) => buildListVisibilityFilter(...a),
}));
vi.mock('@server/services/publish/buildListQuery', () => ({
  buildListQuery: (...a: unknown[]) => buildListQuery(...a),
}));
vi.mock('@server/services/publish/loadLiveOwner', () => ({
  excludeNonLiveOwners: (...a: unknown[]) => excludeNonLiveOwners(...a),
}));
vi.mock('@server/services/publish/thumbnailUrl', () => ({
  signOwnerThumbnailUrl: (publicId: string, key: string) => signOwnerThumbnailUrl(publicId, key),
}));

const findOfficialPost = vi.hoisted(() => vi.fn());
vi.mock('@server/services/publish/findOfficialPost', () => ({ findOfficialPost }));

import handler from '../index';

const USER = 'user-1';
// ?mine keeps org-tier pages only for orgs the caller is still in (the orgFind mock returns org-1).
const MINE_SCOPE = {
  deletedAt: null,
  ownerId: USER,
  $or: [
    { tier: { $ne: 'organization' } },
    { scopeId: { $in: ['org-1'] }, publishedAs: { $ne: 'organization' } },
    { scopeId: { $in: [] }, publishedAs: 'organization' },
  ],
};
type TestUser = { id: string; isAdmin?: boolean; organizationId?: string } | null;

/** A sentinel the visibility mock returns so we can assert it lands in `$and`. */
const VIS = { __visibility: true } as const;

async function run(query: Record<string, unknown> = {}, user: TestUser = { id: USER }) {
  const { req, res } = createMocks({ method: 'GET' });
  (req as unknown as { query: unknown }).query = query;
  (req as unknown as { user?: unknown }).user = user;
  (req as unknown as { logger: unknown }).logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
}

/**
 * The leading `$match` of the rows+total aggregation. It now carries BOTH the authorization scope
 * and the caller's narrowing, merged - see `mergedFilter` below for the two-clause form.
 */
function matchStage(): Record<string, unknown> {
  const pipeline = aggregate.mock.calls[0][0] as Array<Record<string, unknown>>;
  return (pipeline.find(s => '$match' in s) as { $match: Record<string, unknown> }).$match;
}

/** The `[scope, narrowing]` pair from the leading `$match`, for the merged case. */
function mergedFilter(): Array<Record<string, unknown>> {
  return matchStage().$and as Array<Record<string, unknown>>;
}

/** The $facet branches of the SECOND aggregate() call - the facet-counts pipeline. */
function facetPipeline(): Record<string, Array<Record<string, unknown>>> {
  const pipeline = aggregate.mock.calls[1][0] as Array<Record<string, unknown>>;
  return (pipeline.find(s => '$facet' in s) as { $facet: Record<string, Array<Record<string, unknown>>> }).$facet;
}

/** The `rows` branch of the $facet stage - where sort/skip/limit/project now live. */
function rowsBranch(): Array<Record<string, unknown>> {
  const pipeline = aggregate.mock.calls[0][0] as Array<Record<string, unknown>>;
  const facet = pipeline.find(s => '$facet' in s) as { $facet: Record<string, Array<Record<string, unknown>>> };
  return facet.$facet.rows;
}

/** The `$project` stage, now nested inside the $facet rows branch. */
function projectStage(): Record<string, unknown> {
  return (rowsBranch().find(s => '$project' in s) as { $project: Record<string, unknown> }).$project;
}

/** A named stage from the rows branch, e.g. '$skip' or '$limit'. */
function rowsStage(name: string): unknown {
  const stage = rowsBranch().find(s => name in s) as Record<string, unknown> | undefined;
  return stage?.[name];
}

beforeEach(() => {
  vi.clearAllMocks();
  aggregate.mockResolvedValue([
    {
      rows: [{ publicId: 'p1', versionsCount: 3 }],
      total: [{ n: 41 }],
      byKind: [
        { _id: 'bundle', n: 40 },
        { _id: 'reply', n: 1 },
      ],
      byVisibility: [{ _id: 'public', n: 38 }],
      byGate: [
        { _id: 'none', n: 39 },
        { _id: 'passphrase', n: 2 },
      ],
      withComments: [{ n: 1 }],
      byTag: [
        { _id: 'northwind', n: 6 },
        { _id: 'security', n: 3 },
      ],
    },
  ]);
  buildListVisibilityFilter.mockReturnValue(VIS);
  excludeNonLiveOwners.mockResolvedValue(null);
  buildListQuery.mockReturnValue({ match: {}, sort: { publishedAt: -1, publicId: 1 } });
});

describe('GET /api/publish/artifacts — auth', () => {
  it('401s without a user and never queries', async () => {
    const res = await run({}, null);
    expect(res._getStatusCode()).toBe(401);
    expect(aggregate).not.toHaveBeenCalled();
  });
});

describe('GET /api/publish/artifacts — ?sourceArtifactId gating', () => {
  it('includes converted posts only when asked to', async () => {
    await run({ sourceArtifactId: 'artifact_x' });
    expect(JSON.stringify(matchStage())).not.toContain('previousAddresses');
    aggregate.mockClear();
    await run({ sourceArtifactId: 'artifact_x', includeConverted: 'true' });
    expect(JSON.stringify(matchStage())).toContain('previousAddresses.0');
  });

  it('forces owner-scoping + source match and bypasses the visibility filter', async () => {
    await run({ sourceArtifactId: 'artifact_x' });
    const match = matchStage();
    expect(match).toMatchObject({
      deletedAt: null,
      ownerId: USER,
      'source.artifactId': 'artifact_x',
    });
    expect(match.$and).toBeUndefined();
    // Owner-scoped lookup must not pay for project-visibility resolution.
    expect(projectFind).not.toHaveBeenCalled();
    expect(buildListVisibilityFilter).not.toHaveBeenCalled();
  });

  it('?sourceMessageId is owner-scoped to the caller reply publication only', async () => {
    await run({ sourceMessageId: 'msg_x' });
    const match = matchStage();
    expect(match).toMatchObject({
      deletedAt: null,
      ownerId: USER,
      'source.kind': 'reply',
      'source.messageId': 'msg_x',
    });
    expect(match.$and).toBeUndefined();
    expect(buildListVisibilityFilter).not.toHaveBeenCalled();
  });

  it.each([
    ['?sourceArtifactId', { sourceArtifactId: 'artifact_x' }],
    ['?sourceMessageId', { sourceMessageId: 'msg_x' }],
  ])('%s keeps org-tier pages only for orgs the caller is still in', async (_label, query) => {
    await run(query);
    expect(orgFind).toHaveBeenCalledWith({ $or: [{ userId: USER }, { 'users.userId': USER }] });
    expect(matchStage().$or).toEqual(MINE_SCOPE.$or);
  });

  it.each([
    ['?sourceArtifactId', { sourceArtifactId: 'artifact_x' }],
    ['?sourceMessageId', { sourceMessageId: 'msg_x' }],
  ])('%s drops every org-tier page for a member who left the org', async (_label, query) => {
    orgFind.mockReturnValueOnce({ select: () => ({ lean: () => Promise.resolve([]) }) });
    await run(query);
    expect(matchStage().$or).toEqual([
      { tier: { $ne: 'organization' } },
      { scopeId: { $in: [] }, publishedAs: { $ne: 'organization' } },
      { scopeId: { $in: [] }, publishedAs: 'organization' },
    ]);
  });

  it('ignores a non-string sourceMessageId (NoSQL-injection guard)', async () => {
    await run({ sourceMessageId: { $ne: null } });
    expect(matchStage()['source.messageId']).toBeUndefined();
  });

  it('takes precedence over ?mine=true', async () => {
    await run({ sourceArtifactId: 'artifact_x', mine: 'true' });
    const match = matchStage();
    expect(match.ownerId).toBe(USER);
    expect(match['source.artifactId']).toBe('artifact_x');
    expect(match.$and).toBeUndefined();
  });

  it('ignores a non-string sourceArtifactId (NoSQL-injection guard) and falls back to visibility', async () => {
    // An array/object query param must not become a Mongo query fragment.
    await run({ sourceArtifactId: ['artifact_x', 'artifact_y'] });
    const match = matchStage();
    expect(match['source.artifactId']).toBeUndefined();
    expect(match.ownerId).toBeUndefined();
    expect(match.$and).toEqual([VIS]);
  });
});

describe('GET /api/publish/artifacts — ?mine and default visibility', () => {
  it('owner-scopes on ?mine=true without a visibility filter', async () => {
    await run({ mine: 'true' });
    const match = matchStage();
    expect(match.ownerId).toBe(USER);
    expect(match['source.artifactId']).toBeUndefined();
    expect(match.$and).toBeUndefined();
    // Owner-scoped listing also skips project-visibility resolution.
    expect(projectFind).not.toHaveBeenCalled();
    expect(buildListVisibilityFilter).not.toHaveBeenCalled();
  });

  it('applies the visibility filter by default (no scoping params)', async () => {
    await run({});
    const match = matchStage();
    expect(match.ownerId).toBeUndefined();
    expect(match.$and).toEqual([VIS]);
    // The default branch is the ONLY one that resolves accessible projects.
    expect(projectFind).toHaveBeenCalledTimes(1);
    expect(buildListVisibilityFilter).toHaveBeenCalledTimes(1);
  });

  it('resolves accessible projects via the stored users.userId path, never users.id (#610)', async () => {
    await run({});
    const [query] = projectFind.mock.calls[0] as [{ $or: Array<Record<string, unknown>> }];
    expect(query.$or).toEqual(expect.arrayContaining([{ userId: USER }, { 'users.userId': USER }]));
    expect(query.$or.flatMap(clause => Object.keys(clause))).not.toContain('users.id');
  });
});

describe('GET /api/publish/artifacts — projection', () => {
  it('computes versionsCount and never ships the versions[] array', async () => {
    await run({ mine: 'true' });
    // $addFields now sits inside the rows branch (after $limit) unless a sort needs it earlier;
    // $project just passes the computed field through, and versions[] never leaves the server.
    const added = (rowsBranch().find(st => '$addFields' in st) as { $addFields: Record<string, unknown> }).$addFields;
    expect(added.versionsCount).toEqual({ $size: { $ifNull: ['$versions', []] } });
    expect(projectStage().versionsCount).toBe(1);
    expect(projectStage().versions).toBeUndefined();
  });

  it('returns the page under { artifacts } alongside total, paging and facet counts', async () => {
    const res = await run({ mine: 'true', facets: 'true' });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      artifacts: [{ publicId: 'p1', versionsCount: 3 }],
      total: 41,
      limit: 200,
      skip: 0,
      facets: {
        kind: { bundle: 40, reply: 1 },
        visibility: { public: 38 },
        gate: { none: 39, passphrase: 2 },
        comments: 1,
        tag: { northwind: 6, security: 3 },
      },
    });
  });

  it('projects the gate KIND but never the passphrase hash', async () => {
    // select:false does not protect an aggregation, so the projection is the only guard.
    await run({ mine: 'true' });
    const project = projectStage();
    expect(project.gateKind).toBe('$accessGate.kind');
    expect(JSON.stringify(project)).not.toContain('passphraseHash');
  });

  it('derives versionsCount and titleSort BEFORE $facet when a sort orders by them', async () => {
    // $project runs after $sort, so a sort key naming a projected-only field orders by nothing.
    buildListQuery.mockReturnValue({ match: {}, sort: { versionsCount: -1, publicId: 1 } });
    await run({ mine: 'true', sort: 'versions' });
    const pipeline = aggregate.mock.calls[0][0] as Array<Record<string, unknown>>;
    const addIdx = pipeline.findIndex(st => '$addFields' in st);
    const facetIdx = pipeline.findIndex(st => '$facet' in st);
    expect(addIdx).toBeGreaterThanOrEqual(0);
    expect(addIdx).toBeLessThan(facetIdx);
    const added = (pipeline[addIdx] as { $addFields: Record<string, unknown> }).$addFields;
    expect(Object.keys(added).sort()).toEqual(['titleSort', 'versionsCount']);
  });
});

describe('GET /api/publish/artifacts - paging', () => {
  it('defaults to the pre-paging cap so callers written before paging are unaffected', async () => {
    await run({ mine: 'true' });
    expect(rowsStage('$limit')).toBe(200);
    expect(rowsStage('$skip')).toBe(0);
  });

  it('honours limit and skip', async () => {
    const res = await run({ mine: 'true', limit: '25', skip: '50' });
    expect(rowsStage('$limit')).toBe(25);
    expect(rowsStage('$skip')).toBe(50);
    // Echoed back so a client can tell what page size it actually got after clamping.
    expect(res._getJSONData().limit).toBe(25);
    expect(res._getJSONData().skip).toBe(50);
  });

  it('clamps a limit above the maximum and rejects nonsense rather than unbounding the query', async () => {
    await run({ mine: 'true', limit: '99999' });
    expect(rowsStage('$limit')).toBe(200);

    aggregate.mockClear();
    await run({ mine: 'true', limit: 'all' });
    expect(rowsStage('$limit')).toBe(200);

    aggregate.mockClear();
    await run({ mine: 'true', limit: '0' });
    expect(rowsStage('$limit')).toBe(1); // floor of 1; never an unlimited page
  });

  it('floors a negative skip at zero', async () => {
    await run({ mine: 'true', skip: '-10' });
    expect(rowsStage('$skip')).toBe(0);
  });

  it('counts the total behind the SAME narrowing as the page, not the whole scope', async () => {
    // A total computed over the unfiltered scope would tell the owner there are 41 results
    // while showing them 3, and the pager would offer pages that render empty. Both branches now
    // inherit the narrowing from the leading $match, so neither carries one of its own.
    buildListQuery.mockReturnValue({ match: { visibility: 'private' }, sort: { publishedAt: -1 } });
    await run({ mine: 'true', visibility: 'private' });

    expect(mergedFilter()[1]).toEqual({ visibility: 'private' });
    const pipeline = aggregate.mock.calls[0][0] as Array<Record<string, unknown>>;
    const facet = (pipeline.find(st => '$facet' in st) as { $facet: Record<string, Array<Record<string, unknown>>> })
      .$facet;
    expect(facet.total).toEqual([{ $count: 'n' }]);
    expect(facet.rows.some(st => '$match' in st)).toBe(false);
  });

  it('carries the narrowing in the LEADING $match, where an index can serve it', async () => {
    // Mongo does not use indexes inside a $facet sub-pipeline, so the tag filter running in there
    // could never touch the { ownerId, tags, deletedAt } index it was added for. $and rather than a
    // spread, so a narrowing key can never clobber - and thereby widen - the authorization scope.
    buildListQuery.mockReturnValue({ match: { tags: 'northwind' }, sort: { publishedAt: -1 } });
    await run({ mine: 'true', tag: 'northwind' });

    expect(mergedFilter()).toEqual([MINE_SCOPE, { tags: 'northwind' }]);
  });

  it('passes the scope through unwrapped when the caller is not narrowing', async () => {
    // No empty `$and: [scope, {}]` for the common case.
    await run({ mine: 'true' });
    expect(matchStage()).toEqual(MINE_SCOPE);
  });

  it('computes facet counts WITHOUT the caller selection, so a chip keeps its count once clicked', async () => {
    buildListQuery.mockReturnValue({ match: { 'source.kind': 'reply' }, sort: { publishedAt: -1 } });
    await run({ mine: 'true', kind: 'reply', facets: 'true' });

    // A SECOND aggregation, over the scope alone - the property is now literal rather than a side
    // effect of $facet isolating its branches from the pipeline ahead of them.
    const scopeMatch = (aggregate.mock.calls[1][0] as Array<Record<string, unknown>>)[0];
    expect(scopeMatch).toEqual({ $match: MINE_SCOPE });
    expect(facetPipeline().byKind).toEqual([{ $group: { _id: '$source.kind', n: { $sum: 1 } } }]);
  });
});

describe('GET /api/publish/artifacts - cost', () => {
  it('skips the facet group-bys unless the caller asks for them', async () => {
    // They are group-bys over the caller's WHOLE scope. The profile screen's existence check
    // (limit=1) has no use for them and should not pay for five of them - and now they are their
    // own aggregation, so not asking means not issuing it at all.
    await run({ mine: 'true' });

    expect(aggregate).toHaveBeenCalledTimes(1);
    const pipeline = aggregate.mock.calls[0][0] as Array<Record<string, unknown>>;
    const facet = (pipeline.find(st => '$facet' in st) as { $facet: Record<string, unknown> }).$facet;
    expect(Object.keys(facet).sort()).toEqual(['rows', 'total']);
  });

  it('skips them for a listing that is not owner-scoped, whatever the caller asked for', async () => {
    // Without a `mine` gate an admin gets five group-bys with no allowDiskUse over the entire
    // collection, and the $unwind over tags[] on top. The only caller that wants them sends `mine`.
    await run({ facets: 'true' });
    expect(aggregate).toHaveBeenCalledTimes(1);

    aggregate.mockClear();
    await run({ mine: 'true', facets: 'true' });
    expect(aggregate).toHaveBeenCalledTimes(2);
  });

  it('derives the $size over versions[] AFTER $limit when no sort needs it', async () => {
    // Placed before $facet it runs over every document in scope; after $limit it runs over one page.
    await run({ mine: 'true' });

    const pipeline = aggregate.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(pipeline.some(st => '$addFields' in st)).toBe(false);
    const rows = rowsBranch();
    const addIdx = rows.findIndex(st => '$addFields' in st);
    const limitIdx = rows.findIndex(st => '$limit' in st);
    expect(addIdx).toBeGreaterThan(limitIdx);
  });
});

describe('GET /api/publish/artifacts - non-owner row trimming', () => {
  const OWN = {
    publicId: 'mine',
    ownerId: USER,
    scopeId: 'org-1',
    previousVersionMeta: { by: 'x' },
    gateKind: 'none',
    source: { kind: 'reply', sessionId: 'session-1', messageId: 'message-1' },
  };
  const THEIRS = {
    _id: 'id-2',
    publicId: 'theirs',
    tier: 'bundle',
    slug: 'their-artifact',
    description: 'Their description',
    tags: ['a'],
    visibility: 'public',
    commentPolicy: 'open',
    size: 123,
    publishedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    viewCount: 7,
    ownerId: 'user-2',
    scopeId: 'org-9',
    previousVersionMeta: { by: 'y' },
    gateKind: 'none',
    source: { kind: 'bundle', artifactId: 'artifact_other_1_0' },
    title: 'Their artifact',
    versionsCount: 4,
    discoverable: true,
  };

  const withRows = (rows: unknown[]) =>
    aggregate.mockResolvedValue([{ rows, total: [{ n: rows.length }], byKind: [], byVisibility: [], byGate: [] }]);

  const artifacts = (res: { _getJSONData: () => { artifacts: Array<Record<string, unknown>> } }) =>
    res._getJSONData().artifacts;

  it('strips the owner, scope, version-provenance and source identifiers from another user row', async () => {
    withRows([THEIRS]);
    const [row] = artifacts(await run({}));
    for (const field of ['ownerId', 'scopeId', 'previousVersionMeta', 'gateKind', 'source']) {
      expect(field in row).toBe(false);
    }
    expect(row.title).toBe('Their artifact');
  });

  it('returns exactly the display allowlist for another user row', async () => {
    withRows([THEIRS]);
    const [row] = artifacts(await run({}));
    expect(Object.keys(row).sort()).toEqual(
      [
        '_id',
        'publicId',
        'tier',
        'slug',
        'title',
        'description',
        'tags',
        'visibility',
        'commentPolicy',
        'discoverable',
        'size',
        'publishedAt',
        'updatedAt',
        'viewCount',
        'versionsCount',
      ].sort()
    );
  });

  it('drops any field not on the display allowlist from another user row', async () => {
    withRows([{ ...THEIRS, someFutureField: 'x' }]);
    const [row] = artifacts(await run({}));
    expect('someFutureField' in row).toBe(false);
  });

  it('keeps source on the caller own row for the owner-scoped lookups', async () => {
    for (const query of [{ mine: 'true' }, { sourceArtifactId: 'artifact_x' }, { sourceMessageId: 'message-1' }]) {
      withRows([OWN]);
      const [row] = artifacts(await run(query));
      expect(row.source).toEqual(OWN.source);
    }
  });

  it('keeps versionsCount and discoverable, which the owner management tab reads', async () => {
    withRows([THEIRS]);
    const [row] = artifacts(await run({}));
    expect(row.versionsCount).toBe(4);
    expect(row.discoverable).toBe(true);
  });

  it('leaves the caller own row whole', async () => {
    withRows([OWN]);
    const [row] = artifacts(await run({}));
    expect(row).toEqual(OWN);
  });

  it('trims per row, so a mixed page keeps the caller own fields only', async () => {
    withRows([OWN, THEIRS]);
    const [mine, theirs] = artifacts(await run({}));
    expect(mine.ownerId).toBe(USER);
    expect('ownerId' in theirs).toBe(false);
    expect(mine.source).toEqual(OWN.source);
    expect('source' in theirs).toBe(false);
  });

  it('gives the owner their top searched places and keeps event counts off another user row', async () => {
    const terms = Array.from({ length: 7 }, (_, i) => ({ term: `t${i}`, count: i }));
    withRows([
      { ...OWN, saveImageCount: 2, searchCount: 21, searchTerms: terms },
      { ...THEIRS, saveImageCount: 3, searchCount: 4, searchTerms: terms },
    ]);
    const [mine, theirs] = artifacts(await run({ mine: 'true' }));
    expect(mine.searchTerms).toBeUndefined();
    expect(mine.topSearchTerms).toEqual([
      { term: 't6', count: 6 },
      { term: 't5', count: 5 },
      { term: 't4', count: 4 },
      { term: 't3', count: 3 },
      { term: 't2', count: 2 },
    ]);
    expect(mine.saveImageCount).toBe(2);
    for (const field of ['saveImageCount', 'searchCount', 'searchTerms', 'topSearchTerms']) {
      expect(field in theirs).toBe(false);
    }
  });

  it('reads search terms only for owner-scoped listings and admins', async () => {
    withRows([]);
    await run({});
    expect('searchTerms' in projectStage()).toBe(false);
    aggregate.mockClear();
    await run({ mine: 'true' });
    expect(projectStage().searchTerms).toBe(1);
    aggregate.mockClear();
    await run({}, { id: USER, isAdmin: true });
    expect(projectStage().searchTerms).toBe(1);
    // One artifact's live pages are owner-scoped too: Page settings shows their top places.
    aggregate.mockClear();
    await run({ sourceArtifactId: 'artifact-1' });
    expect(projectStage().searchTerms).toBe(1);
  });

  it('does not trim for an admin, whose surface is the reason the projection is wide', async () => {
    withRows([THEIRS]);
    const [row] = artifacts(await run({}, { id: USER, isAdmin: true }));
    expect(row).toEqual(THEIRS);
  });
});

describe('GET /api/publish/artifacts - reply titles', () => {
  const withRows = (rows: unknown[]) =>
    aggregate.mockResolvedValue([{ rows, total: [{ n: rows.length }], byKind: [], byVisibility: [], byGate: [] }]);

  const artifacts = (res: { _getJSONData: () => { artifacts: Array<Record<string, unknown>> } }) =>
    res._getJSONData().artifacts;

  it('ships the reply body only for reply rows whose title holds a markdown marker', async () => {
    await run({ mine: 'true' });
    expect(projectStage().replyTitleBody).toEqual({
      $cond: [
        {
          $and: [
            { $eq: ['$source.kind', 'reply'] },
            { $regexMatch: { input: { $ifNull: ['$title', ''] }, regex: '[*_~`|\\[]' } },
          ],
        },
        '$renderedBody',
        '$$REMOVE',
      ],
    });
  });

  it('shows a reply title stored before markers were stripped the way the share page does', async () => {
    withRows([
      {
        publicId: 'r1',
        ownerId: USER,
        title: 'Session 1 Recap: *Tides of the Drowned Crown*',
        replyTitleBody: '## Session 1 Recap: *Tides of the Drowned Crown*\n\nThe party set sail.',
      },
    ]);
    const [row] = artifacts(await run({ mine: 'true' }));
    expect(row.title).toBe('Session 1 Recap: Tides of the Drowned Crown');
  });

  it('keeps an explicit reply title verbatim, matching the share page', async () => {
    withRows([{ publicId: 'r2', ownerId: USER, title: '*Draft* v2', replyTitleBody: 'Some reply body' }]);
    const [row] = artifacts(await run({ mine: 'true' }));
    expect(row.title).toBe('*Draft* v2');
  });

  it('keeps the stored title when stripping would leave it empty', async () => {
    // A whitespace-only code span strips to ''; the serve route falls back too (SHARED_FALLBACK_TITLE).
    withRows([{ publicId: 'r4', ownerId: USER, title: '` `', replyTitleBody: '` `\n\nbody' }]);
    const [row] = artifacts(await run({ mine: 'true' }));
    expect(row.title).toBe('` `');
  });

  it('never sends the reply body to the caller', async () => {
    withRows([{ publicId: 'r3', ownerId: USER, title: 'Recap: *Tides*', replyTitleBody: '# Recap: *Tides*' }]);
    const [row] = artifacts(await run({ mine: 'true' }));
    expect('replyTitleBody' in row).toBe(false);
    expect(row.title).toBe('Recap: Tides');
  });
});

describe('GET /api/publish/artifacts - owner-only thumbnails', () => {
  const KEY = `publish-thumbnails/own1/${'a'.repeat(64)}.webp`;
  const withRows = (rows: unknown[]) =>
    aggregate.mockResolvedValue([{ rows, total: [{ n: rows.length }], byKind: [], byVisibility: [], byGate: [] }]);
  const artifacts = (res: { _getJSONData: () => { artifacts: Array<Record<string, unknown>> } }) =>
    res._getJSONData().artifacts;

  it('projects only the thumbnail key, never the stored subdocument', async () => {
    await run({ mine: 'true' });
    expect(projectStage().thumbnailKey).toBe('$thumbnail.key');
    expect(projectStage().thumbnail).toBeUndefined();
  });

  it('signs a short-lived URL for the caller own rows on ?mine and never ships the raw key', async () => {
    withRows([{ publicId: 'own1', ownerId: USER, thumbnailKey: KEY }]);
    const [row] = artifacts(await run({ mine: 'true' }));
    expect(signOwnerThumbnailUrl).toHaveBeenCalledWith('own1', KEY);
    expect(row.thumbnailUrl).toBe(`https://signed.example.test/${KEY}?for=own1`);
    expect('thumbnailKey' in row).toBe(false);
  });

  it('omits thumbnailUrl for a row that has not rendered yet', async () => {
    withRows([{ publicId: 'own2', ownerId: USER }]);
    const [row] = artifacts(await run({ mine: 'true' }));
    expect(signOwnerThumbnailUrl).not.toHaveBeenCalled();
    expect('thumbnailUrl' in row).toBe(false);
  });

  it('omits thumbnailUrl when signing declines the key', async () => {
    signOwnerThumbnailUrl.mockResolvedValueOnce(undefined);
    withRows([{ publicId: 'own1', ownerId: USER, thumbnailKey: KEY }]);
    const [row] = artifacts(await run({ mine: 'true' }));
    expect('thumbnailUrl' in row).toBe(false);
  });

  it('never signs on a browse listing, even for the caller own row', async () => {
    withRows([{ publicId: 'own1', ownerId: USER, thumbnailKey: KEY }]);
    const [row] = artifacts(await run({}));
    expect(signOwnerThumbnailUrl).not.toHaveBeenCalled();
    expect('thumbnailUrl' in row).toBe(false);
    expect('thumbnailKey' in row).toBe(false);
  });

  it('never signs another user row, admins included', async () => {
    withRows([{ publicId: 'theirs', ownerId: 'user-2', thumbnailKey: KEY }]);
    for (const query of [{}, { mine: 'true' }]) {
      const [row] = artifacts(await run(query, { id: USER, isAdmin: true }));
      expect('thumbnailUrl' in row).toBe(false);
      expect('thumbnailKey' in row).toBe(false);
    }
    expect(signOwnerThumbnailUrl).not.toHaveBeenCalled();
  });

  it('signs per row on a mixed page', async () => {
    withRows([
      { publicId: 'own1', ownerId: USER, thumbnailKey: KEY },
      { publicId: 'theirs', ownerId: 'user-2', thumbnailKey: KEY },
    ]);
    const [own, theirs] = artifacts(await run({ mine: 'true' }));
    expect(own.thumbnailUrl).toBeDefined();
    expect('thumbnailUrl' in theirs).toBe(false);
    expect(signOwnerThumbnailUrl).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/publish/artifacts - owner state on the browse listing', () => {
  const GATE = { ownerId: { $nin: ['suspended-owner'] } };

  it('lists every row unchanged when all other owners are live', async () => {
    await run({});
    expect(excludeNonLiveOwners).toHaveBeenCalledWith({ deletedAt: null, $and: [VIS] }, USER);
    expect(matchStage()).toEqual({ deletedAt: null, $and: [VIS] });
  });

  it('drops a non-live owner in the leading $match, so total and paging count the same rows', async () => {
    excludeNonLiveOwners.mockResolvedValue(GATE);
    await run({ limit: '10', skip: '20' });

    expect(matchStage()).toEqual({ $and: [{ deletedAt: null, $and: [VIS] }, GATE] });
    const pipeline = aggregate.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(pipeline.findIndex(stage => '$match' in stage)).toBe(0);
    expect(rowsStage('$skip')).toBe(20);
    expect(rowsStage('$limit')).toBe(10);
  });

  it('checks owners within the caller narrowing', async () => {
    buildListQuery.mockReturnValue({ match: { tags: 'northwind' }, sort: { publishedAt: -1, publicId: 1 } });
    excludeNonLiveOwners.mockResolvedValue(GATE);
    await run({ tag: 'northwind' });

    const narrowed = { $and: [{ deletedAt: null, $and: [VIS] }, { tags: 'northwind' }] };
    expect(excludeNonLiveOwners).toHaveBeenCalledWith(narrowed, USER);
    expect(matchStage()).toEqual({ $and: [narrowed, GATE] });
  });

  it.each([
    ['an admin browse listing', {}, { id: USER, isAdmin: true }],
    ['?mine', { mine: 'true' }, { id: USER }],
    ['?sourceArtifactId', { sourceArtifactId: 'artifact_x' }, { id: USER }],
    ['?sourceMessageId', { sourceMessageId: 'msg_x' }, { id: USER }],
  ])('leaves %s unchanged', async (_label, query, user) => {
    await run(query, user);
    expect(excludeNonLiveOwners).not.toHaveBeenCalled();
  });

  it('fails the request when the owner lookup fails', async () => {
    excludeNonLiveOwners.mockRejectedValue(new Error('db down'));
    await expect(run({})).rejects.toThrow('db down');
    expect(aggregate).not.toHaveBeenCalled();
  });
});

describe('GET /api/publish/artifacts?officialOrgId', () => {
  beforeEach(() => {
    aggregate.mockClear();
    findOfficialPost.mockReset().mockResolvedValue(null);
  });

  it('answers with the official post alone, looked up as the caller', async () => {
    const post = { publicId: 'p1', commentPolicy: 'restricted', discoverable: false };
    findOfficialPost.mockResolvedValue(post);
    const res = await run({ officialOrgId: 'org-1', slug: 'hello', sourceArtifactId: 'a1' });
    expect(res._getJSONData()).toEqual({ artifacts: [post] });
    expect(findOfficialPost).toHaveBeenCalledWith({
      organizationId: 'org-1',
      userId: USER,
      source: { slug: 'hello', artifactId: 'a1' },
    });
    expect(aggregate).not.toHaveBeenCalled();
  });

  it('looks a reply up by its message, and needs one of the two', async () => {
    expect((await run({ officialOrgId: 'org-1', sourceMessageId: 'm1' }))._getJSONData()).toEqual({ artifacts: [] });
    expect(findOfficialPost).toHaveBeenCalledWith(expect.objectContaining({ source: { messageId: 'm1' } }));
    expect((await run({ officialOrgId: 'org-1' }))._getStatusCode()).toBe(400);
    expect((await run({ officialOrgId: 'org-1', slug: { $ne: null } }))._getStatusCode()).toBe(400);
  });
});
