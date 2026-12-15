import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { Artifact, artifactRepository, Project, PublishedArtifact, Session } from '@bike4mind/database';
import { artifactService } from '@bike4mind/services';

vi.mock('../publish/thumbnailUrl', () => ({
  signOwnerThumbnailUrl: vi.fn(async (publicId: string) => `https://thumbs.test/${publicId}`),
}));

import { artifactLiveStateReader, artifactSourceReader } from './artifactListReaders';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

/**
 * GET /api/artifacts's list against a real database: sort, skip and limit run in the query, the
 * live filters and facets agree with the published pages, and each row's live state and source
 * liveness come from batched lookups. Consumes the built dist, so `pnpm turbo:core:build` must be
 * current.
 */

const OWNER = 'owner-1';
const OTHER = 'someone-else';

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
  await Artifact.createIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

afterEach(async () => {
  await Promise.all([
    Artifact.deleteMany({}),
    PublishedArtifact.deleteMany({}),
    Session.collection.deleteMany({}),
    Project.collection.deleteMany({}),
  ]);
});

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

const seedArtifact = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  userId: OWNER,
  type: 'html',
  title: id,
  description: '',
  createdAt: day(1),
  updatedAt: day(1),
  tags: [],
  ...over,
});

const seedArtifacts = (rows: Array<Record<string, unknown>>) =>
  Artifact.collection.insertMany(rows.map(row => ({ _id: new mongoose.Types.ObjectId(), ...row })));

let seq = 0;
const publish = (artifactId: string, over: Record<string, unknown> = {}) => {
  seq += 1;
  return PublishedArtifact.create({
    publicId: `pub-${seq}`,
    tier: 'user',
    scopeId: OWNER,
    slug: `page-${seq}`,
    title: artifactId,
    ownerId: OWNER,
    visibility: 'public',
    source: { kind: 'bundle', artifactId },
    publishedAt: day(seq),
    ...over,
  });
};

const list = (params: Record<string, unknown> = {}, userId = OWNER) =>
  artifactService.list(
    userId,
    { limit: 20, offset: 0, sortBy: 'updatedAt', sortOrder: 'desc', ...params },
    {
      db: { artifacts: artifactRepository as unknown as Parameters<typeof artifactService.list>[2]['db']['artifacts'] },
      liveState: artifactLiveStateReader,
      sources: artifactSourceReader,
    }
  );

const ids = (result: Awaited<ReturnType<typeof list>>) => result.artifacts.map(row => row.id);

describe('artifact list - database sort and paging', () => {
  it('pages in the database without repeating or skipping rows that share a sort value', async () => {
    // Five rows share one updatedAt, so only the _id tiebreak orders them.
    await seedArtifacts(
      Array.from({ length: 7 }, (_, i) => seedArtifact(`a${i}`, { updatedAt: i < 5 ? day(5) : day(i) }))
    );

    const pages = [];
    for (let offset = 0; offset < 7; offset += 3) pages.push(await list({ limit: 3, offset }));

    expect(pages.map(page => page.artifacts.length)).toEqual([3, 3, 1]);
    expect(pages.map(page => page.pagination.hasMore)).toEqual([true, true, false]);
    expect(pages.every(page => page.pagination.total === 7)).toBe(true);
    const seen = pages.flatMap(ids);
    expect(new Set(seen).size).toBe(7);
    expect(seen.slice(0, 2)).toEqual(['a6', 'a5']);
  });

  it.each([
    ['updatedAt', 'desc', ['b', 'c', 'a']],
    ['updatedAt', 'asc', ['a', 'c', 'b']],
    ['createdAt', 'desc', ['a', 'c', 'b']],
    ['title', 'asc', ['a', 'b', 'c']],
    ['title', 'desc', ['c', 'b', 'a']],
  ])('sorts by %s %s', async (sortBy, sortOrder, expected) => {
    await seedArtifacts([
      seedArtifact('a', { title: 'Alpha', createdAt: day(9), updatedAt: day(1) }),
      seedArtifact('b', { title: 'Bravo', createdAt: day(1), updatedAt: day(9) }),
      seedArtifact('c', { title: 'Charlie', createdAt: day(5), updatedAt: day(5) }),
    ]);

    expect(ids(await list({ sortBy, sortOrder }))).toEqual(expected);
  });

  it('returns an empty page past the end', async () => {
    await seedArtifacts([seedArtifact('a'), seedArtifact('b')]);

    const result = await list({ offset: 2, limit: 2 });

    expect(result.artifacts).toEqual([]);
    expect(result.pagination).toEqual({ total: 2, limit: 2, offset: 2, hasMore: false });
  });

  it("never returns another user's or a deleted artifact", async () => {
    await seedArtifacts([
      seedArtifact('mine'),
      seedArtifact('theirs', { userId: OTHER }),
      seedArtifact('deleted', { deletedAt: day(2) }),
    ]);

    expect(ids(await list())).toEqual(['mine']);
  });

  it('combines a text search with type, sort and paging', async () => {
    await seedArtifacts([
      seedArtifact('chart-1', { title: 'Sales chart', updatedAt: day(2) }),
      seedArtifact('chart-2', { title: 'Weather chart', updatedAt: day(3) }),
      seedArtifact('chart-3', { title: 'Chart in react', type: 'react', updatedAt: day(4) }),
      seedArtifact('notes', { title: 'Meeting notes' }),
    ]);

    const result = await list({ search: 'chart', type: 'html', limit: 1 });

    expect(ids(result)).toEqual(['chart-2']);
    expect(result.pagination.total).toBe(2);
  });
});

describe('artifact list - live state', () => {
  it('attaches the newest live page to published rows and null to the rest', async () => {
    await seedArtifacts([seedArtifact('published'), seedArtifact('draft')]);
    await publish('published', { slug: 'older', viewCount: 4 });
    await publish('published', {
      slug: 'newer',
      viewCount: 9,
      accessGate: { kind: 'passphrase', passphraseHash: 'secret-hash' },
      thumbnail: { key: 'thumbs/key', versionId: 'v1', renderedAt: day(3) },
    });

    const result = await list();
    const byId = Object.fromEntries(result.artifacts.map(row => [row.id, row]));

    expect(byId.draft.live).toBeNull();
    expect(byId.published.live).toMatchObject({
      url: `/p/u/${OWNER}/newer`,
      visibility: 'public',
      gateKind: 'passphrase',
      access: 'passphrase',
      viewCount: 9,
      thumbnailUrl: expect.stringMatching(/^https:\/\/thumbs\.test\//),
      liveCount: 2,
    });
    expect(JSON.stringify(result)).not.toContain('secret-hash');
    expect(JSON.stringify(result)).not.toContain('passphraseHash');
  });

  it('does not treat a deleted page, a page another user owns, or a page in an org the owner left as live', async () => {
    await seedArtifacts([seedArtifact('a')]);
    await publish('a', { deletedAt: day(3) });
    await publish('a', { ownerId: OTHER, scopeId: OTHER });
    await publish('a', { tier: 'organization', scopeId: new mongoose.Types.ObjectId().toString() });

    const result = await list({ facets: true });

    expect(result.artifacts[0].live).toBeNull();
    expect(result.facets).toMatchObject({ all: 1, live: 0, notPublished: 1 });
  });

  it('ignores the artifact status, visibility and publishedAt fields', async () => {
    await seedArtifacts([seedArtifact('stale', { status: 'published', visibility: 'public', publishedAt: day(2) })]);

    const result = await list({ liveStatus: 'live' });

    expect(result.artifacts).toEqual([]);
  });

  it('reads the live state for a page with one published-page query', async () => {
    await seedArtifacts(Array.from({ length: 10 }, (_, i) => seedArtifact(`a${i}`)));
    for (let i = 0; i < 10; i += 1) await publish(`a${i}`);
    const findSpy = vi.spyOn(PublishedArtifact, 'find');

    await list();
    expect(findSpy).toHaveBeenCalledTimes(1);

    // A live filter plus facets adds exactly one library-wide read of the live pages.
    findSpy.mockClear();
    await list({ liveStatus: 'live', facets: true });
    expect(findSpy).toHaveBeenCalledTimes(2);
    findSpy.mockRestore();
  });
});

describe('artifact list - live and access filters with facets', () => {
  beforeEach(async () => {
    await seedArtifacts([
      seedArtifact('public', { updatedAt: day(5) }),
      seedArtifact('gated', { updatedAt: day(4) }),
      seedArtifact('both', { updatedAt: day(3) }),
      seedArtifact('draft-1', { updatedAt: day(2) }),
      seedArtifact('draft-2', { type: 'react', updatedAt: day(1) }),
    ]);
    await publish('public');
    await publish('gated', { accessGate: { kind: 'domain', allowedDomains: ['example.com'] } });
    await publish('both', { visibility: 'private' });
    await publish('both', { accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
  });

  it.each([
    [{ liveStatus: 'live' }, ['public', 'gated', 'both']],
    [{ liveStatus: 'notPublished' }, ['draft-1', 'draft-2']],
    [{ access: 'passphrase' }, ['both']],
    [{ access: 'private' }, ['both']],
    [{ liveStatus: 'live', access: 'domain' }, ['gated']],
    [{ liveStatus: 'notPublished', access: 'public' }, []],
    [{ liveStatus: 'notPublished', type: 'react' }, ['draft-2']],
    [{ liveStatus: 'live', sortBy: 'title', sortOrder: 'asc' }, ['both', 'gated', 'public']],
  ])('filters %j', async (filters, expected) => {
    const result = await list(filters);

    expect(ids(result)).toEqual(expected);
    expect(result.pagination.total).toBe(expected.length);
  });

  it('pages a filtered list', async () => {
    const first = await list({ liveStatus: 'live', limit: 2 });
    const second = await list({ liveStatus: 'live', limit: 2, offset: 2 });

    expect(ids(first)).toEqual(['public', 'gated']);
    expect(first.pagination).toMatchObject({ total: 3, hasMore: true });
    expect(ids(second)).toEqual(['both']);
    expect(second.pagination.hasMore).toBe(false);
  });

  it('counts facets over the other filters, not the live or access filter', async () => {
    const result = await list({ facets: true, liveStatus: 'notPublished' });

    expect(result.facets).toEqual({
      all: 5,
      live: 3,
      notPublished: 2,
      byAccess: { public: 1, organization: 0, project: 0, private: 1, passphrase: 1, domain: 1 },
    });
  });

  it('narrows facets with the type filter', async () => {
    const result = await list({ facets: true, type: 'react' });

    expect(result.facets).toMatchObject({ all: 1, live: 0, notPublished: 1 });
  });
});

describe('artifact list - source liveness', () => {
  it('reports whether the notebook or project an artifact came from still exists', async () => {
    const liveSession = new mongoose.Types.ObjectId();
    const deletedSession = new mongoose.Types.ObjectId();
    const liveProject = new mongoose.Types.ObjectId();
    await Session.collection.insertMany([
      { _id: liveSession, userId: OWNER, name: 'n', deletedAt: null },
      { _id: deletedSession, userId: OWNER, name: 'n', deletedAt: day(2) },
    ]);
    await Project.collection.insertOne({ _id: liveProject, userId: OWNER, name: 'p', deletedAt: null });
    await seedArtifacts([
      seedArtifact('in-notebook', { sessionId: String(liveSession) }),
      seedArtifact('in-deleted-notebook', { sessionId: String(deletedSession) }),
      seedArtifact('in-project', { projectId: String(liveProject) }),
      seedArtifact('in-missing-project', { projectId: String(new mongoose.Types.ObjectId()) }),
      seedArtifact('legacy-id', { sessionId: 'not-an-object-id' }),
      seedArtifact('standalone'),
    ]);

    const result = await list();

    expect(Object.fromEntries(result.artifacts.map(row => [row.id, row.sourceExists]))).toEqual({
      'in-notebook': true,
      'in-deleted-notebook': false,
      'in-project': true,
      'in-missing-project': false,
      'legacy-id': false,
      standalone: null,
    });
    expect(Object.fromEntries(result.artifacts.map(row => [row.id, row.sourceName]))).toEqual({
      'in-notebook': 'n',
      'in-deleted-notebook': null,
      'in-project': 'p',
      'in-missing-project': null,
      'legacy-id': null,
      standalone: null,
    });
  });
  it("names only the sources the caller can open: another user's project or notebook stays unnamed", async () => {
    const othersSession = new mongoose.Types.ObjectId();
    const othersProject = new mongoose.Types.ObjectId();
    const sharedProject = new mongoose.Types.ObjectId();
    const sharedSession = new mongoose.Types.ObjectId();
    await Session.collection.insertMany([
      { _id: othersSession, userId: OTHER, name: 'their notes', deletedAt: null },
      {
        _id: sharedSession,
        userId: OTHER,
        name: 'shared notes',
        users: [{ userId: OWNER, permissions: ['read'] }],
        deletedAt: null,
      },
    ]);
    await Project.collection.insertMany([
      { _id: othersProject, userId: OTHER, name: 'their project', deletedAt: null },
      { _id: sharedProject, userId: OTHER, name: 'shared', users: [{ userId: OWNER }], deletedAt: null },
    ]);
    await seedArtifacts([
      seedArtifact('their-notebook', { sessionId: String(othersSession) }),
      seedArtifact('their-project', { projectId: String(othersProject) }),
      seedArtifact('member-project', { projectId: String(sharedProject) }),
      seedArtifact('shared-notebook', { sessionId: String(sharedSession) }),
    ]);

    const result = await list();

    expect(Object.fromEntries(result.artifacts.map(row => [row.id, [row.sourceExists, row.sourceName]]))).toEqual({
      'their-notebook': [true, null],
      'their-project': [true, null],
      'member-project': [true, 'shared'],
      'shared-notebook': [true, 'shared notes'],
    });
  });
});
