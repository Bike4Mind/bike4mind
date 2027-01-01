import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { Session, User } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import defineAbilitiesFor from '../auth/ability';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';
import { attachSpaceReach } from '@bike4mind/common';
import { getSessionsByUser, getSharedSessionsByUser, getVisibleSessions } from './sessionCrud';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Session.collection.deleteMany({});
});

const COUNT = 7;
const PAGE = 3;

/** Every notebook shares one lastUpdated, so only the _id tiebreak orders them. */
const seed = async () => {
  const user = new User({ _id: new mongoose.Types.ObjectId(), username: 'paging-user', email: 'paging@example.com' });
  const lastUpdated = new Date(Date.UTC(2026, 0, 1));
  const docs = Array.from({ length: COUNT }, (_, i) => ({
    _id: new mongoose.Types.ObjectId(),
    name: `nb-${i}`,
    userId: user.id,
    lastUpdated,
    firstCreated: lastUpdated,
  }));
  await Session.collection.insertMany(docs);
  return { user, expected: docs.map(d => String(d._id)).sort((a, b) => b.localeCompare(a)) };
};

const walk = async (fetchPage: (page: number) => Promise<{ data: Array<{ id: string }>; hasMore: boolean }>) => {
  const ids: string[] = [];
  for (let page = 1; ; page++) {
    const result = await fetchPage(page);
    ids.push(...result.data.map(s => s.id));
    if (!result.hasMore) return ids;
  }
};

describe('sessionCrud offset pages over a shared lastUpdated', () => {
  it('getSessionsByUser returns each notebook exactly once, ordered by _id', async () => {
    const { user, expected } = await seed();
    const ids = await walk(page => getSessionsByUser(user, undefined, { pagination: { page, limit: PAGE } }));
    expect(ids).toEqual(expected);
  });

  it('getVisibleSessions returns each notebook exactly once, ordered by _id', async () => {
    const { user, expected } = await seed();
    const ability = defineAbilitiesFor(user);
    const ids = await walk(page => getVisibleSessions(ability, undefined, { pagination: { page, limit: PAGE } }));
    expect(ids).toEqual(expected);
  });
});

describe('getSharedSessionsByUser search term', () => {
  const seedShared = async (names: string[]) => {
    const user = new User({ _id: new mongoose.Types.ObjectId(), username: 'share-user', email: 'share@example.com' });
    const docs = names.map(name => ({
      _id: new mongoose.Types.ObjectId(),
      name,
      userId: 'someone-else',
      lastUpdated: new Date(),
      firstCreated: new Date(),
    }));
    await Session.collection.insertMany(docs);
    vi.spyOn(sessionRepository.shareable, 'findAllShared').mockResolvedValue(
      docs.map(d => ({ id: String(d._id) })) as Awaited<ReturnType<typeof sessionRepository.shareable.findAllShared>>
    );
    return user;
  };

  it('treats a whitespace-only term as no search', async () => {
    const user = await seedShared(['Chain rule', 'Two  spaces']);
    for (const search of [' ', '  ', '   ']) {
      const { data } = await getSharedSessionsByUser(user, search);
      expect(data.map(s => s.name).sort()).toEqual(['Chain rule', 'Two  spaces']);
    }
  });

  it("excludes the caller's own notebooks even when they match a Space share", async () => {
    const user = await seedShared(['Theirs']);
    const own = await Session.collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      name: 'Mine',
      userId: user.id,
      lastUpdated: new Date(),
      firstCreated: new Date(),
    });
    const shared = await sessionRepository.shareable.findAllShared(user);
    vi.spyOn(sessionRepository.shareable, 'findAllShared').mockResolvedValue([
      ...shared,
      { id: String(own.insertedId) },
    ] as typeof shared);

    const { data } = await getSharedSessionsByUser(user);
    expect(data.map(s => s.name)).toEqual(['Theirs']);
  });

  it('matches a padded term as if it were typed without the padding', async () => {
    const user = await seedShared(['Chain rule', 'Other']);
    const { data } = await getSharedSessionsByUser(user, '  Chain  ');
    expect(data.map(s => s.name)).toEqual(['Chain rule']);
  });
});

describe('getSharedSessionsByUser sharedViaSpace', () => {
  const SPACE = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const OTHER_SPACE = 'bbbbbbbbbbbbbbbbbbbbbbbb';

  const seedSpaceShared = async (
    extra: Record<string, unknown> = {},
    spaces = [{ spaceId: SPACE, permissions: ['read'] }]
  ) => {
    const user = new User({ _id: new mongoose.Types.ObjectId(), username: 'space-user', email: 'space@example.com' });
    attachSpaceReach(user, { spaceIds: [SPACE], organizationIds: [] });
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      name: 'Via space',
      userId: 'someone-else',
      lastUpdated: new Date(),
      firstCreated: new Date(),
      spaces,
      ...extra,
    };
    await Session.collection.insertOne(doc);
    vi.spyOn(sessionRepository.shareable, 'findAllShared').mockResolvedValue([{ id: String(doc._id) }] as Awaited<
      ReturnType<typeof sessionRepository.shareable.findAllShared>
    >);
    vi.spyOn(spaceRepository, 'listForUser').mockResolvedValue([{ id: SPACE, name: 'Research' }] as Awaited<
      ReturnType<typeof spaceRepository.listForUser>
    >);
    return user;
  };

  it('names the caller Space a notebook was reached through', async () => {
    const user = await seedSpaceShared();
    const { data } = await getSharedSessionsByUser(user);
    expect((data[0] as { sharedViaSpace?: unknown }).sharedViaSpace).toEqual({ id: SPACE, name: 'Research' });
  });

  it('omits it when the caller also holds a direct users[] grant', async () => {
    const user = await seedSpaceShared();
    await Session.collection.updateMany({}, { $set: { users: [{ userId: user.id, permissions: ['read'] }] } });
    const { data } = await getSharedSessionsByUser(user);
    expect((data[0] as { sharedViaSpace?: unknown }).sharedViaSpace).toBeUndefined();
  });

  it('never names a Space outside the caller reach', async () => {
    const user = await seedSpaceShared({}, [{ spaceId: OTHER_SPACE, permissions: ['read'] }]);
    const { data } = await getSharedSessionsByUser(user);
    expect((data[0] as { sharedViaSpace?: unknown }).sharedViaSpace).toBeUndefined();
  });
});
