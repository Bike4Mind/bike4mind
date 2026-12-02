import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import migration from './20261202033359_merge-duplicate-tags';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;

const tags = () => mongoose.connection.collection('tags');
const tasks = () => mongoose.connection.collection('researchtasks');
const users = () => mongoose.connection.collection('users');

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri('merge-duplicate-tags'), { autoIndex: false, autoCreate: false });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  await tags().deleteMany({});
  await tasks().deleteMany({});
  await users().deleteMany({});
  await tags()
    .dropIndexes()
    .catch(() => undefined);
});

const tag = (userId: string, name: string, createdAt: Date, extra: Record<string, unknown> = {}) =>
  tags().insertOne({ userId, name, type: 'file', createdAt, updatedAt: createdAt, ...extra } as never);

it('merges each duplicate group into its oldest tag, re-points references and lets the unique index build', async () => {
  const old = new Date('2025-08-01T00:00:00Z');
  const newer = new Date('2025-08-02T00:00:00Z');
  const keeper = (await tag('u1', 'dup', old)).insertedId;
  const extra1 = (await tag('u1', 'dup', newer)).insertedId;
  const extra2 = (await tag('u1', 'dup', newer)).insertedId;
  const otherUser = (await tag('u2', 'dup', newer)).insertedId;
  const other = (await tag('u1', 'solo', newer)).insertedId;

  await tasks().insertMany([
    { name: 't-extra1', fileTagId: String(extra1) },
    { name: 't-extra2', fileTagId: String(extra2) },
    { name: 't-keeper', fileTagId: String(keeper) },
    { name: 't-other-user', fileTagId: String(otherUser) },
    { name: 't-none' },
  ] as never);

  await migration.up({ startedAt: new Date() });

  const remaining = (await tags().find({}).toArray()).map(t => String(t._id)).sort();
  expect(remaining).toEqual([keeper, otherUser, other].map(String).sort());
  const refs = Object.fromEntries((await tasks().find({}).toArray()).map(t => [t.name, t.fileTagId]));
  expect(refs).toEqual({
    't-extra1': String(keeper),
    't-extra2': String(keeper),
    't-keeper': String(keeper),
    't-other-user': String(otherUser),
    't-none': undefined,
  });

  const before = JSON.stringify([
    await tags().find({}).sort({ _id: 1 }).toArray(),
    await tasks().find({}).sort({ _id: 1 }).toArray(),
  ]);
  await migration.up({ startedAt: new Date() });
  const after = JSON.stringify([
    await tags().find({}).sort({ _id: 1 }).toArray(),
    await tasks().find({}).sort({ _id: 1 }).toArray(),
  ]);
  expect(after).toBe(before);

  await expect(tags().createIndex({ userId: 1, name: 1 }, { unique: true })).resolves.toBe('userId_1_name_1');
});

it('moves favorites on a deleted duplicate to the surviving tag exactly once', async () => {
  const keeper = (await tag('u1', 'dup', new Date('2025-08-01T00:00:00Z'))).insertedId;
  const extra = (await tag('u1', 'dup', new Date('2025-08-02T00:00:00Z'))).insertedId;
  const solo = (await tag('u1', 'solo', new Date('2025-08-02T00:00:00Z'))).insertedId;
  await users().insertMany([
    { username: 'on-extra', preferences: { favoriteTags: [String(extra), String(solo)] } },
    { username: 'on-both', preferences: { favoriteTags: [String(keeper), String(extra)] } },
    { username: 'on-keeper', preferences: { favoriteTags: [String(keeper)] } },
    { username: 'none' },
  ] as never);

  await migration.up({ startedAt: new Date() });

  const favs = Object.fromEntries(
    (await users().find({}).toArray()).map(u => [u.username, u.preferences?.favoriteTags?.map(String).sort()])
  );
  expect(favs).toEqual({
    'on-extra': [String(solo), String(keeper)].sort(),
    'on-both': [String(keeper)],
    'on-keeper': [String(keeper)],
    none: undefined,
  });
});

it('is a no-op on an empty database', async () => {
  await expect(migration.up({ startedAt: new Date() })).resolves.toBeUndefined();
});
