import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import mongoose from 'mongoose';
import { DataLakeAccessGrantModel, DataLakeModel, FabFile, LakeFollow, User } from '@bike4mind/database';
import { GITHUB_LAKE_PLACEHOLDER_NAME } from '@bike4mind/common';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import { collectLakeCleanupReport, formatLakeCleanupReport } from './lakeCleanupReportData';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;
const NOW = new Date('2026-12-06T12:00:00Z');
const OLD = new Date('2026-11-26T12:00:00Z');

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
});

async function insertUser(fields: Record<string, unknown>) {
  const _id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id, ...fields });
  return String(_id);
}
async function insertLake(slug: string, fields: Record<string, unknown>) {
  const _id = new mongoose.Types.ObjectId();
  await DataLakeModel.collection.insertOne({
    _id,
    name: slug,
    slug,
    datalakeTag: `datalake:${slug}`,
    fileTagPrefix: `${slug}:`,
    createdByUserId: 'someone',
    status: 'active',
    createdAt: OLD,
    updatedAt: OLD,
    ...fields,
  });
  return String(_id);
}

describe('collectLakeCleanupReport', () => {
  it('lists placeholder and test-account lakes with their counts, and skips everything else', async () => {
    const e2eOwner = await insertUser({ email: 'qa-e2e@test.com', username: 'qa' });
    const realOwner = await insertUser({ email: 'person@example.com', username: 'person' });
    const placeholder = await insertLake('ph', {
      name: GITHUB_LAKE_PLACEHOLDER_NAME,
      status: 'draft',
      pendingConnector: 'github',
      createdByUserId: realOwner,
    });
    const testLake = await insertLake('test-lake', { createdByUserId: e2eOwner });
    await insertLake('real', { createdByUserId: realOwner });
    await insertLake('renamed-draft', { status: 'draft', pendingConnector: 'github', createdByUserId: realOwner });

    await FabFile.collection.insertMany([
      { userId: e2eOwner, fileName: 'a', tags: [{ name: 'datalake:test-lake' }, { name: 'datalake:real' }] },
      { userId: e2eOwner, fileName: 'b', tags: [{ name: 'datalake:test-lake' }] },
    ]);
    await LakeFollow.collection.insertOne({ userId: 'u1', dataLakeId: testLake, source: 'manual' });
    await DataLakeAccessGrantModel.collection.insertOne({
      dataLakeId: testLake,
      principalType: 'user',
      principalId: e2eOwner,
      role: 'owner',
    });

    const rows = await collectLakeCleanupReport(NOW);

    expect(rows.map(r => r.id).sort()).toEqual([placeholder, testLake].sort());
    expect(rows.find(r => r.id === placeholder)).toMatchObject({
      reasons: ['placeholder'],
      ownerTag: 'other',
      fileCount: 0,
      ageDays: 10,
      followerCount: 0,
      grantCount: 0,
      coTaggedFileCount: 0,
    });
    expect(rows.find(r => r.id === testLake)).toMatchObject({
      reasons: ['test-account'],
      ownerTag: 'e2e-email',
      fileCount: 2,
      followerCount: 1,
      grantCount: 1,
      coTaggedFileCount: 1,
    });
    expect(formatLakeCleanupReport(rows)).not.toContain('qa-e2e@test.com');
  });

  it('writes nothing', async () => {
    const owner = await insertUser({ email: 'x-e2e@test.com' });
    await insertLake('t', { createdByUserId: owner });
    const snapshot = async () =>
      JSON.stringify(
        await Promise.all(
          ['datalakes', 'users', 'fabfiles', 'lakefollows', 'datalakeaccessgrants'].map(name =>
            mongoose.connection.collection(name).find({}).toArray()
          )
        )
      );
    const writes = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'bulkWrite'].map(
      method => vi.spyOn(mongoose.mongo.Collection.prototype, method as 'insertOne')
    );
    const before = await snapshot();

    await collectLakeCleanupReport(NOW);

    expect(writes.flatMap(spy => spy.mock.calls)).toEqual([]);
    expect(await snapshot()).toBe(before);
    vi.restoreAllMocks();
  });
});

describe('the cleanup report stays read-only', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const sources = ['lakeCleanupReport.ts', 'lakeCleanupReportData.ts'].map(f =>
    readFileSync(path.join(dir, f), 'utf8')
  );
  it('calls no write, DDL or write-stage aggregation method', () => {
    const write =
      /\.(updateOne|updateMany|deleteOne|deleteMany|findOneAndUpdate|findOneAndDelete|findByIdAndUpdate|insertOne|insertMany|bulkWrite|replaceOne|remove|save|create|drop|createIndexes?|syncIndexes)\s*\(|\$out\b|\$merge\b/;
    for (const source of sources) expect(source).not.toMatch(write);
  });
  it('reads from a secondary when one is available', () => {
    expect(sources[0]).toMatch(/readPreference:\s*'secondaryPreferred'/);
  });
});
