import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
const browserSigner = vi.hoisted(() => vi.fn(async () => 'https://objects.example.invalid/file'));
import type { DataLakeConfig } from '@bike4mind/common';

/**
 * The multi-lake browse resolves its own scope from the lakes the caller can reach and hands it to
 * fabFilesService.search. Every value in that scope reaches an ownership arm, so it is passed in
 * the server-only argument rather than the zod-parsed params - and because both are plain objects,
 * dropping one in the move would silently change what the Explorer lists with nothing failing.
 * These pin the split: what goes where, and that the query string cannot contribute to either.
 */

const h = vi.hoisted(() => ({
  search: vi.fn(),
  isFallbackLake: vi.fn(),
  fabFileRepository: {
    findById: vi.fn(),
    update: vi.fn(),
    countDataLakeTagsByPrefix: vi.fn(),
    countDataLakeUniqueFilesByPrefix: vi.fn(),
  },
  dataLakeRepository: {
    findByDatalakeTags: vi.fn(),
  },
}));

vi.mock('@bike4mind/services/fabFileService/search', () => ({ search: h.search }));
vi.mock('@bike4mind/services/dataLakeService/listDataLakes', () => ({
  listDataLakes: vi.fn(),
  listAllDataLakes: vi.fn(),
}));
vi.mock('@bike4mind/services/dataLakeService/lakeMembershipScope', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  registryMembershipScope: (config: { datalakeTag: string; fileTagPrefix: string }) => ({
    kind: 'registry',
    datalakeTag: config.datalakeTag,
    fileTagPrefix: config.fileTagPrefix,
  }),
}));
vi.mock('@bike4mind/services/dataLakeService/getDynamicDataLakeTags', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  warnIfManyLakeMemberships: vi.fn(),
}));

// Spread the real module: the barrel re-exports mongoose and much else that the import chain
// pulls in, and a bare object mock only surfaces that as an unrelated "no export defined" error.
vi.mock('@bike4mind/database', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/database')>('@bike4mind/database');
  return {
    ...actual,
    fabFileRepository: h.fabFileRepository,
    dataLakeRepository: h.dataLakeRepository,
  };
});
// The lake helpers import the repositories from the model subpaths.
vi.mock('@bike4mind/database/models/content/FabFileModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  fabFileRepository: h.fabFileRepository,
}));
vi.mock('@bike4mind/database/models/ai/DataLakeModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  dataLakeRepository: h.dataLakeRepository,
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ getSignedUrl: browserSigner }),
}));

import { queryDataLakeArticles } from '@bike4mind/server-utils/dataLakes/index';
const findById = h.fabFileRepository.findById;
const findByDatalakeTags = h.dataLakeRepository.findByDatalakeTags;

// `STATIC_LAKE_IDS` decides which prefixes are the OPEN (ownership-bypassing) arm, so the fixture
// uses a lake id that is NOT in the static registry - its membership arm must be anchored to its
// creator, never left as a bare prefix.
const DYNAMIC_LAKE = {
  id: 'dyn-lake-1',
  datalakeTag: 'datalake:org1:handbook',
  fileTagPrefix: 'handbook:',
} as any;

const DYNAMIC_LAKE_DOC = {
  datalakeTag: 'datalake:org1:handbook',
  fileTagPrefix: 'handbook:',
  createdByUserId: 'creator-9',
};

const COLLIDING_LAKE = {
  id: 'dyn-lake-2',
  datalakeTag: 'datalake:org2:handbook',
  fileTagPrefix: 'handbook:',
} as DataLakeConfig;

// This is a real static-registry id (STATIC_LAKE_IDS), so its prefix is the OPEN arm - a bare,
// un-ANDed bypass, and its scope must never reach `lakeMemberships` in a multi-lake query.
const STATIC_LAKE = { id: 'opti-knowledge', datalakeTag: 'datalake:opti-knowledge', fileTagPrefix: 'opti:' } as any;

const req = { user: { id: 'viewer-9', groups: ['group-a'], tags: ['Opti'] } } as any;

const callArgs = () => {
  const [, params, , serverOptions] = h.search.mock.calls[0];
  return { params, serverOptions };
};

describe('queryDataLakeArticles scope plumbing', () => {
  it.each([undefined, '', '   ', 'https://objects.example.invalid'])(
    'uses request-local browser signing for collection responses',
    async endpoint => {
      vi.stubEnv('S3_PRESIGN_ENDPOINT', endpoint);
      await queryDataLakeArticles(req, [DYNAMIC_LAKE], {});
      const adapter = h.search.mock.calls[0][2] as {
        storage: {
          generateSignedUrl: (path: string, expiry: number) => Promise<string | null>;
        };
      };
      await adapter.storage.generateSignedUrl('owned/report.txt', 600);
      expect(browserSigner).toHaveBeenLastCalledWith('owned/report.txt', 'get', {
        expiresIn: 600,
        audience: 'browser',
      });
    }
  );

  beforeEach(() => {
    h.search.mockReset();
    h.search.mockResolvedValue({ data: [], total: 0, hasMore: false });
    findByDatalakeTags.mockReset();
    findByDatalakeTags.mockResolvedValue([DYNAMIC_LAKE_DOC]);
  });

  it('passes the whole access scope in the server-only argument, not the parsed params', async () => {
    await queryDataLakeArticles(req, [DYNAMIC_LAKE], {} as any);

    const { params, serverOptions } = callArgs();
    expect(serverOptions).toMatchObject({
      includeShared: true,
      userGroups: ['group-a'],
      dataLakeTags: ['datalake:org1:handbook'],
      lakeMemberships: [
        {
          kind: 'owned',
          datalakeTag: 'datalake:org1:handbook',
          fileTagPrefix: 'handbook:',
          creatorUserId: 'creator-9',
        },
      ],
    });
    // Nothing that widens access may sit in params - search() zod-parses those from request input.
    for (const key of [
      'includeShared',
      'userGroups',
      'dataLakeTags',
      'dataLakeTagPrefixes',
      'lakeMemberships',
      'restrictToDataLake',
    ]) {
      expect(params.options).not.toHaveProperty(key);
    }
  });

  it('keeps the presentation options in the parsed params', async () => {
    await queryDataLakeArticles(req, [DYNAMIC_LAKE], { search: 'handbook' } as any);

    expect(callArgs().params.options).toEqual({ textSearch: true, excludeContent: true });
  });

  // Express hands back string[] for a repeated ?search= - narrow to the first value rather than
  // let an array reach fabFilesService.search's `search` field, which expects a plain string.
  it('narrows a repeated ?search= (Express hands back an array) to its first value', async () => {
    await queryDataLakeArticles(req, [DYNAMIC_LAKE], { search: ['handbook', 'other'] } as any);

    const { params } = callArgs();
    expect(params.search).toBe('handbook');
    expect(params.options).toEqual({ textSearch: true, excludeContent: true });
  });

  // A dynamic lake's fileTagPrefix is user-chosen and can collide across tenants, so its arm must
  // be anchored to that lake's creator (never the open, un-ANDed bypass).
  it('routes a dynamic lake to a creator-anchored membership arm, leaving the open arm empty', async () => {
    await queryDataLakeArticles(req, [DYNAMIC_LAKE], {} as any);

    const { serverOptions } = callArgs();
    expect(serverOptions.lakeMemberships).toEqual([
      { kind: 'owned', datalakeTag: 'datalake:org1:handbook', fileTagPrefix: 'handbook:', creatorUserId: 'creator-9' },
    ]);
    expect(serverOptions.dataLakeTagPrefixes).toEqual([]);
  });

  it('restricts a selected tag to its lake even when another lake has the same full tag', async () => {
    findByDatalakeTags.mockResolvedValue([
      DYNAMIC_LAKE_DOC,
      { datalakeTag: COLLIDING_LAKE.datalakeTag, fileTagPrefix: 'handbook:', createdByUserId: 'creator-10' },
    ]);

    await queryDataLakeArticles(req, [DYNAMIC_LAKE, COLLIDING_LAKE], {
      lakeId: DYNAMIC_LAKE.id,
      tags: 'handbook:policy',
    });

    const { params, serverOptions } = callArgs();
    expect(params.filters.tags).toEqual(['handbook:policy']);
    expect(serverOptions).toMatchObject({
      dataLakeTags: [DYNAMIC_LAKE.datalakeTag],
      lakeMemberships: [expect.objectContaining({ creatorUserId: 'creator-9' })],
      restrictToDataLake: true,
    });
    expect(findByDatalakeTags).toHaveBeenCalledWith([DYNAMIC_LAKE.datalakeTag]);
  });

  it('returns no articles for an unknown or malformed selected lake id', async () => {
    expect(await queryDataLakeArticles(req, [DYNAMIC_LAKE], { lakeId: 'other-lake' })).toEqual({
      data: [],
      total: 0,
      hasMore: false,
    });
    expect(await queryDataLakeArticles(req, [DYNAMIC_LAKE], { lakeId: [''] })).toEqual({
      data: [],
      total: 0,
      hasMore: false,
    });
    expect(h.search).not.toHaveBeenCalled();
  });

  it('cannot have its scope influenced by the query string', async () => {
    await queryDataLakeArticles(req, [DYNAMIC_LAKE], {
      dataLakeTagPrefixes: ['datalake:'],
      lakeMemberships: [{ kind: 'owned', datalakeTag: 'acme:', creatorUserId: 'attacker' }],
      userGroups: ['a-group-the-caller-is-not-in'],
      includeShared: 'true',
    } as any);

    const { serverOptions } = callArgs();
    // The bare `datalake:` prefix would match every lake's meta-tag in the database; the only
    // legitimate datalake: string here is this caller's own resolved meta-tag.
    expect(serverOptions.dataLakeTagPrefixes).toEqual([]);
    expect(serverOptions.dataLakeTags).toEqual(['datalake:org1:handbook']);
    expect(serverOptions.lakeMemberships).toEqual([
      { kind: 'owned', datalakeTag: 'datalake:org1:handbook', fileTagPrefix: 'handbook:', creatorUserId: 'creator-9' },
    ]);
    expect(serverOptions.userGroups).toEqual(['group-a']);
    expect(JSON.stringify(callArgs())).not.toContain('a-group-the-caller-is-not-in');
    expect(JSON.stringify(callArgs())).not.toContain('attacker');
  });

  // A registry lake's scope has no ownership conjunct (`kind: 'registry'`), so it must never ride
  // in `lakeMemberships` alongside a dynamic lake in this multi-lake query - only its OPEN prefix
  // arm is safe here. `STATIC_LAKE` has no DB row, so it never appears in the batched read either.
  it('excludes a registry lake from lakeMemberships, routing it through the open prefix arm only', async () => {
    findByDatalakeTags.mockResolvedValue([DYNAMIC_LAKE_DOC]);

    await queryDataLakeArticles(req, [DYNAMIC_LAKE, STATIC_LAKE], {} as any);

    const { serverOptions } = callArgs();
    expect(serverOptions.lakeMemberships).toEqual([
      { kind: 'owned', datalakeTag: 'datalake:org1:handbook', fileTagPrefix: 'handbook:', creatorUserId: 'creator-9' },
    ]);
    expect(serverOptions.dataLakeTagPrefixes).toEqual(['opti:']);
  });

  it('returns an empty page without searching when no lake is accessible', async () => {
    const result = await queryDataLakeArticles(req, [], {} as any);

    expect(result).toEqual({ data: [], total: 0, hasMore: false });
    expect(h.search).not.toHaveBeenCalled();
  });
});

// grantingLakes case a caller with no recoverable meta-tag still resolves precisely, not via a
// full-scope fallback (STATIC_LAKE is declared above, shared with the scope-plumbing block).
describe('queryDataLakeArticles deep-link (?id=) branch', () => {
  beforeEach(() => {
    h.search.mockReset();
    findById.mockReset();
  });

  it('narrows a repeated ?id= to its first value instead of casting an array into findById (#2095)', async () => {
    // /api/data-lakes/articles has no `[id]` route segment, so `?id=a&id=b` reaches here as an
    // array. Passing that to findById produced a Mongoose CastError and a 500; `search` and `tags`
    // on the same query were already narrowed, `id` was not.
    findById.mockResolvedValue({ id: 'f1', tags: [{ name: 'datalake:opti-knowledge' }], moderationStatus: 'clean' });

    const result = await queryDataLakeArticles(req, [STATIC_LAKE], { id: ['f1', 'f2'] } as any);

    expect(findById).toHaveBeenCalledWith('f1');
    expect(result.total).toBe(1);
  });

  it('grants via meta-tag and surfaces the grantor id for the caller to reuse in its own attribution', async () => {
    findById.mockResolvedValue({ id: 'f1', tags: [{ name: 'datalake:opti-knowledge' }], moderationStatus: 'clean' });

    const result = await queryDataLakeArticles(req, [STATIC_LAKE], { id: 'f1' } as any);

    expect(result.total).toBe(1);
    expect(result.grantedLakeIds).toEqual(['opti-knowledge']);
  });

  it('grants via an open (static-registry) prefix with no recoverable meta-tag, naming the specific lake', async () => {
    // Prefix match only, no exact meta-tag.
    findById.mockResolvedValue({ id: 'f1', tags: [{ name: 'opti:policy' }], moderationStatus: 'clean' });

    const result = await queryDataLakeArticles(req, [STATIC_LAKE], { id: 'f1' } as any);

    expect(result.total).toBe(1);
    expect(result.grantedLakeIds).toEqual(['opti-knowledge']);
  });

  it('returns an empty page and no grant when the file carries neither a meta-tag nor an open prefix', async () => {
    findById.mockResolvedValue({ id: 'f1', tags: [{ name: 'personal:draft' }], moderationStatus: 'clean' });

    const result = await queryDataLakeArticles(req, [STATIC_LAKE], { id: 'f1' } as any);

    expect(result).toEqual({ data: [], total: 0, hasMore: false });
  });

  it('returns an empty page when the file does not exist', async () => {
    findById.mockResolvedValue(null);

    const result = await queryDataLakeArticles(req, [STATIC_LAKE], { id: 'f1' } as any);

    expect(result).toEqual({ data: [], total: 0, hasMore: false });
  });
});

it.each(['clean', 'pending'] as const)(
  'hands out the stable content URL for authorized deep links without writing the row: %s',
  async moderationStatus => {
    const original = {
      id: 'f1',
      tags: [{ name: 'datalake:opti-knowledge' }],
      moderationStatus,
      filePath: 'owned/report.txt',
      fileUrl: 'http://private.example.invalid/file',
      fileUrlExpireAt: new Date(Date.now() - 3600000),
      content: 'private-content',
      chunks: ['chunk'],
      vector: [1],
    };
    const before = { ...original };
    findById.mockResolvedValue(original);
    browserSigner.mockClear();
    const update = vi.mocked(h.fabFileRepository.update);
    update.mockClear();
    const result = await queryDataLakeArticles(req, [STATIC_LAKE], { id: 'f1' });
    const returned = result.data[0] as Record<string, unknown>;
    if (moderationStatus === 'clean') {
      expect(returned.fileUrl).toMatch(/\/api\/files\/f1\/content\?exp=\d+&sig=[A-Za-z0-9_-]{43}$/);
    } else {
      expect(returned.fileUrl).toBeUndefined();
    }
    expect(returned.content).toBeUndefined();
    expect(returned.chunks).toBeUndefined();
    expect(returned.vector).toBeUndefined();
    expect(result.grantedLakeIds).toEqual(['opti-knowledge']);
    expect(browserSigner).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(original).toEqual(before);
  }
);

afterEach(() => vi.unstubAllEnvs());
