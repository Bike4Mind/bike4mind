import { describe, it, expect, vi } from 'vitest';

const getDynamicDataLakeAccessMock = vi.fn();
vi.mock('../../../dataLakeService/getDynamicDataLakeTags', () => ({
  getDynamicDataLakeAccess: (...args: unknown[]) => getDynamicDataLakeAccessMock(...args),
}));

import { resolveSessionLakeAccess, sessionExcludesLibrary } from './resolveSessionLakeAccess';
import type { ToolContext } from './types';
import type { ResolvedLakeAccessSet } from '../../../dataLakeService/narrowLakeAccessToSession';

const RESOLVED: ResolvedLakeAccessSet = {
  dataLakeTags: ['datalake:alpha'],
  dataLakeTagPrefixes: [],
  scopedTagPrefixes: ['alpha:'],
  lakes: [
    {
      id: 'alpha',
      name: 'alpha',
      slug: 'alpha',
      datalakeTag: 'datalake:alpha',
      fileTagPrefix: 'alpha:',
      membership: { kind: 'owned', datalakeTag: 'datalake:alpha', fileTagPrefix: 'alpha:', creatorUserId: 'owner-1' },
      source: 'dynamic',
    },
  ] as ResolvedLakeAccessSet['lakes'],
};

const MANAGED_LAKE = {
  id: 'managed',
  name: 'Managed Lake',
  slug: 'managed-lake',
  datalakeTag: 'datalake:managed',
  fileTagPrefix: 'managed:',
  status: 'active',
  createdByUserId: 'other-user',
};

/**
 * A db that resolves the managed lake and holds a curator grant for `grantee`. Defaults to the
 * context's own `userId`, so a test that wants the admission gets it and a test that wants it
 * revoked names someone else - which is also what pins that this function passes `context.userId`
 * as the re-check actor rather than some other id.
 */
const preauthDb = (grantee: string = 'u1') =>
  ({
    dataLakes: { findById: vi.fn().mockResolvedValue(MANAGED_LAKE) },
    dataLakeAccessGrants: {
      listActiveByLakes: vi
        .fn()
        .mockResolvedValue([{ dataLakeId: 'managed', principalType: 'user', principalId: grantee, role: 'curator' }]),
    },
    organizations: { findIdsWithAdminRights: vi.fn().mockResolvedValue([]) },
  }) as never;

const makeContext = (overrides: Partial<ToolContext> = {}): ToolContext =>
  ({
    userId: 'u1',
    user: { id: 'u1' } as never,
    db: {} as never,
    ...overrides,
  }) as ToolContext;

describe('resolveSessionLakeAccess', () => {
  it('short-circuits to no lakes when the context suppresses lake arms, without calling the resolver', async () => {
    getDynamicDataLakeAccessMock.mockResolvedValue(RESOLVED);
    const out = await resolveSessionLakeAccess(makeContext({ suppressLakeArms: true }));

    expect(out.lakes).toEqual([]);
    expect(getDynamicDataLakeAccessMock).not.toHaveBeenCalled();
  });

  it('unions a pre-authorized lake in before narrowing to the session tags', async () => {
    getDynamicDataLakeAccessMock.mockResolvedValue(RESOLVED);

    const out = await resolveSessionLakeAccess(
      makeContext({
        sessionPreauthorizedLakeIds: ['managed'],
        sessionRetrievalTags: ['datalake:managed'],
        db: preauthDb(),
      })
    );

    // Pins that the union ran AT ALL: without it the narrow to ['datalake:managed'] would drop
    // 'alpha' and return []. It does NOT pin the ordering - both orders yield ['managed'] here
    // (narrow-first gives [], then the union adds 'managed'). The next test covers the ordering.
    expect(out.lakes.map(l => l.id)).toEqual(['managed']);
  });

  // The discriminating fixture for composition ORDER, and the reason it has to be separate from the
  // case above: scoping the session to a lake the grant does NOT name is the only shape where the two
  // orders disagree. Union-then-narrow (shipped) lets the narrow drop the pre-authorized lake the
  // session was never scoped to -> ['alpha']. Narrow-then-union would re-add it after the narrow had
  // already run -> ['alpha', 'managed'], putting 'datalake:managed' into the tag set the search query
  // is built from, so the grant would escape the session's own scoping.
  it('narrows a pre-authorized lake back out when the session is scoped to a different lake', async () => {
    getDynamicDataLakeAccessMock.mockResolvedValue(RESOLVED);

    // The grant is held ON PURPOSE: with the admission revoked this would return ['alpha'] too,
    // and the test would pass without ever exercising the narrow it exists to pin.
    const out = await resolveSessionLakeAccess(
      makeContext({
        sessionPreauthorizedLakeIds: ['managed'],
        sessionRetrievalTags: ['datalake:alpha'],
        db: preauthDb(),
      })
    );

    expect(out.lakes.map(l => l.id)).toEqual(['alpha']);
    expect(out.dataLakeTags).not.toContain('datalake:managed');
  });

  // Pins the actor the manage re-check runs as. The session document is identical to the admitting
  // case above - only the grant's principal differs - so a re-check wired to the wrong id (or to
  // no id) would admit here and hand a revoked maintainer the lake's files for the whole session.
  it('drops a pre-authorized lake whose manage grant names a different principal', async () => {
    getDynamicDataLakeAccessMock.mockResolvedValue(RESOLVED);

    const out = await resolveSessionLakeAccess(
      makeContext({
        sessionPreauthorizedLakeIds: ['managed'],
        sessionRetrievalTags: ['datalake:managed'],
        db: preauthDb('someone-else'),
      })
    );

    expect(out.lakes).toEqual([]);
  });

  // The two empty scopes, adjacent on purpose: they carry the identical `sessionRetrievalTags`
  // and differ only by the sidecar, which is the whole reason the sidecar is threaded here. Before
  // it was, both took the branch below and a chat deliberately scoped to no lake searched them all.
  it('returns no lakes when the session deliberately grounds on none', async () => {
    getDynamicDataLakeAccessMock.mockResolvedValue(RESOLVED);
    const out = await resolveSessionLakeAccess(
      makeContext({ sessionRetrievalTags: [], sessionLakeScopeExplicit: true })
    );

    expect(out.lakes).toEqual([]);
    expect(out.dataLakeTags).toEqual([]);
    expect(out.dataLakeTagPrefixes).toEqual([]);
    expect(out.scopedTagPrefixes).toEqual([]);
  });

  it('leaves the resolved access unchanged when the session names no lake opinion', async () => {
    getDynamicDataLakeAccessMock.mockResolvedValue(RESOLVED);
    const out = await resolveSessionLakeAccess(makeContext({ sessionRetrievalTags: undefined }));

    expect(out.lakes.map(l => l.id)).toEqual(['alpha']);
  });
});

describe('sessionExcludesLibrary', () => {
  const ctx = (o: Partial<ToolContext>) => o as ToolContext;
  const owner = () => Promise.resolve(RESOLVED);

  it.each([
    ['plain chat', {}, false],
    ['legacy lake chat (named lake, no sidecar)', { sessionRetrievalTags: ['datalake:alpha'] }, true],
    ['lake named by its file-tag prefix', { sessionRetrievalTags: ['alpha:'] }, true],
    ['explicit named lake, unset', { sessionRetrievalTags: ['datalake:a'], sessionLakeScopeExplicit: true }, true],
    ['content tag naming no lake, unset', { sessionRetrievalTags: ['legal:x'], sessionLakeScopeExplicit: true }, false],
    [
      'explicit named lake, on',
      { sessionRetrievalTags: ['datalake:a'], sessionLakeScopeExplicit: true, sessionIncludeLibraryFiles: true },
      false,
    ],
    ['all lakes, off', { sessionRetrievalTags: [], sessionIncludeLibraryFiles: false }, true],
    ['agent kbScope, off', { kbScope: { fileIds: ['f'] }, sessionIncludeLibraryFiles: false }, false],
  ])('%s -> %s', async (_, overrides, expected) => {
    expect(await sessionExcludesLibrary(ctx(overrides as Partial<ToolContext>), owner)).toBe(expected);
  });

  describe('follow filter', () => {
    const WITH_PUBLIC: ResolvedLakeAccessSet = {
      ...RESOLVED,
      dataLakeTags: [...RESOLVED.dataLakeTags, 'datalake:pub'],
      scopedTagPrefixes: [...RESOLVED.scopedTagPrefixes, 'pub:'],
      lakes: [
        ...RESOLVED.lakes,
        { ...RESOLVED.lakes[0], id: 'pub', datalakeTag: 'datalake:pub', fileTagPrefix: 'pub:', publicOnlyReach: true },
      ] as ResolvedLakeAccessSet['lakes'],
    };

    it('drops an unfollowed public lake when the session names no lake', async () => {
      getDynamicDataLakeAccessMock.mockResolvedValue(WITH_PUBLIC);
      const out = await resolveSessionLakeAccess(makeContext({ followedLakeIds: [] }));
      expect(out.dataLakeTags).toEqual(['datalake:alpha']);
      expect(out.scopedTagPrefixes).toEqual(['alpha:']);
    });

    it('keeps a followed public lake, and every lake when the context carries no follow set', async () => {
      getDynamicDataLakeAccessMock.mockResolvedValue(WITH_PUBLIC);
      const followed = await resolveSessionLakeAccess(makeContext({ followedLakeIds: ['pub'] }));
      expect(followed.dataLakeTags).toEqual(['datalake:alpha', 'datalake:pub']);
      const gateOff = await resolveSessionLakeAccess(makeContext());
      expect(gateOff.lakes).toEqual(WITH_PUBLIC.lakes);
    });

    it('keeps an unfollowed public lake the session names', async () => {
      getDynamicDataLakeAccessMock.mockResolvedValue(WITH_PUBLIC);
      const out = await resolveSessionLakeAccess(
        makeContext({ followedLakeIds: [], sessionRetrievalTags: ['datalake:pub'] })
      );
      expect(out.dataLakeTags).toEqual(['datalake:pub']);
    });
  });

  it('does not resolve lake access when the answer cannot depend on it', async () => {
    const loader = vi.fn(owner);
    await sessionExcludesLibrary(
      ctx({ sessionRetrievalTags: ['datalake:a'], sessionIncludeLibraryFiles: false }),
      loader
    );
    await sessionExcludesLibrary(ctx({}), loader);
    expect(loader).not.toHaveBeenCalled();
  });
});
