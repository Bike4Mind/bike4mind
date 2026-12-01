import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { DataLakeModel, LakeAccessEventModel, LakeFollow, lakeAccessEventRepository } from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../database/src/__test__/createMongoServer';
import migration from './20261201002559_follow-existing-public-lake-readers';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: Awaited<ReturnType<typeof createMongoReplSet>>;

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(async () => {
  await Promise.all([DataLakeModel.deleteMany({}), LakeAccessEventModel.deleteMany({}), LakeFollow.deleteMany({})]);
});

const lake = (over: Record<string, unknown>) =>
  DataLakeModel.collection.insertOne({
    name: 'l',
    status: 'active',
    isPublic: true,
    createdByUserId: 'owner',
    ...over,
  } as never);

const read = (principalId: string, lakeId: string, surface: string, extra: Record<string, unknown> = {}) =>
  LakeAccessEventModel.collection.insertOne({
    principalKind: 'user',
    principalId,
    resolvedLakeIds: [lakeId],
    returnedChunkCount: 1,
    returnedFileCount: 1,
    surface,
    ...extra,
  } as never);

it('seeds one follow per distinct reader, ignoring browse, empty, non-user and private-lake rows, and owners', async () => {
  const pub = String((await lake({})).insertedId);
  const priv = String((await lake({ isPublic: false })).insertedId);
  await read('alice', pub, 'chat-kb-search');
  await read('alice', pub, 'forced-retrieval');
  await read('bob', pub, 'data-lake-public-browse');
  await read('carol', pub, 'chat-kb-search', { servedNothing: true });
  await read('owner', pub, 'chat-kb-search');
  await read('dave', priv, 'chat-kb-search');
  await read('erin', pub, 'chat-kb-search', { principalKind: 'agent' });
  // A row written by record() itself, which omits servedNothing when it is false.
  await lakeAccessEventRepository.record({
    principalKind: 'user',
    principalId: 'frank',
    resolvedLakeIds: [pub],
    returnedChunkIds: ['c1'],
    returnedFileIds: ['f1'],
    surface: 'chat-kb-search',
  } as never);

  await migration.up();
  const rows = await LakeFollow.find({}).lean();
  expect(rows.map(r => r.userId).sort()).toEqual(['alice', 'frank']);
  expect(rows.every(r => r.dataLakeId === pub && r.source === 'migration')).toBe(true);

  await migration.up();
  expect(await LakeFollow.countDocuments()).toBe(2);
});

it('leaves an existing user follow untouched', async () => {
  const pub = String((await lake({})).insertedId);
  await LakeFollow.create({ userId: 'alice', dataLakeId: pub, source: 'user' });
  await read('alice', pub, 'chat-kb-search');
  await migration.up();
  expect((await LakeFollow.findOne({ userId: 'alice' }).lean())?.source).toBe('user');
});
