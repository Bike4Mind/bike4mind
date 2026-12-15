import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import { DataLakeAccessGrantModel, DataLakeModel, FabFile, mongoose } from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { DELETED_USER_ID } from './placeholder';
import { DATA_HOLDER_REGISTRY } from './registry/index';
import { SubjectErasureExecutor } from './subjectErasureExecutor';
import type { DataHolderRegistry } from './types';

vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const registry: DataHolderRegistry = {
  DataLake: DATA_HOLDER_REGISTRY.DataLake,
  DataLakeAccessGrant: DATA_HOLDER_REGISTRY.DataLakeAccessGrant,
  FabFile: DATA_HOLDER_REGISTRY.FabFile,
  FabFileChunk: DATA_HOLDER_REGISTRY.FabFileChunk,
  MemoryLedgerEvent: DATA_HOLDER_REGISTRY.MemoryLedgerEvent,
  Tag: DATA_HOLDER_REGISTRY.Tag,
};

const noLease = async () => {};
const id = () => new mongoose.Types.ObjectId().toString();
const TAG = 'datalake:platform-kb';
const PREFIX = 'platkb:';

let server: MongoMemoryReplSet | undefined;

beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri());
  await settleAutoIndexBuilds(mongoose);
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const insert = (model: { collection: mongoose.Collection }, doc: Record<string, unknown>) =>
  model.collection.insertOne({ createdAt: new Date(), updatedAt: new Date(), ...doc });

async function seed() {
  const creator = id();
  const curator = id();
  const uploader = id();
  const lakeId = id();
  await insert(DataLakeModel, {
    _id: new mongoose.Types.ObjectId(lakeId),
    name: 'Platform KB',
    datalakeTag: TAG,
    fileTagPrefix: PREFIX,
    createdByUserId: creator,
    ownerKind: 'platform',
  });
  for (const [principalId, role] of [
    [PLATFORM_LAKES_SYSTEM_USER_ID, 'owner'],
    [curator, 'curator'],
  ] as const) {
    await insert(DataLakeAccessGrantModel, { dataLakeId: lakeId, principalType: 'user', principalId, role });
  }
  const memory = await insert(mongoose.model('MemoryLedgerEvent'), {
    principalKind: 'lake',
    principalId: TAG,
    ownerUserId: PLATFORM_LAKES_SYSTEM_USER_ID,
  });
  const tagged = await insert(FabFile, { userId: uploader, fileName: 'tagged', tags: [{ name: TAG }] });
  const prefixed = await insert(FabFile, { userId: creator, fileName: 'prefixed', tags: [{ name: `${PREFIX}topic` }] });
  const unrelated = await insert(FabFile, { userId: uploader, fileName: 'notes', tags: [{ name: 'notes' }] });
  const creatorOwn = await insert(FabFile, { userId: creator, fileName: 'mine', tags: [{ name: 'notes' }] });
  const Tag = mongoose.model('Tag');
  for (const userId of [uploader, creator]) await insert(Tag, { userId, name: TAG, type: 'file' });
  return {
    creator,
    curator,
    uploader,
    lakeId,
    memoryId: memory.insertedId,
    tagged: tagged.insertedId,
    prefixed: prefixed.insertedId,
    unrelated: unrelated.insertedId,
    creatorOwn: creatorOwn.insertedId,
  };
}

const erase = (userId: string) => new SubjectErasureExecutor({ userId, emails: [] }, noLease, registry).run();
const exists = (model: { collection: mongoose.Collection }, _id: mongoose.Types.ObjectId) =>
  model.collection.countDocuments({ _id });

describe('erasing a person leaves a platform lake and what belongs to it', () => {
  it.each(['creator', 'curator'] as const)(
    'keeps the lake, its files and its memory when its %s is erased',
    async role => {
      const s = await seed();
      await erase(s[role]);

      expect(await exists(DataLakeModel, new mongoose.Types.ObjectId(s.lakeId))).toBe(1);
      expect(await exists(mongoose.model('MemoryLedgerEvent'), s.memoryId)).toBe(1);
      expect(
        await DataLakeAccessGrantModel.collection.countDocuments({
          dataLakeId: s.lakeId,
          principalId: PLATFORM_LAKES_SYSTEM_USER_ID,
          role: 'owner',
        })
      ).toBe(1);
      expect(await exists(FabFile, s.tagged)).toBe(1);
    }
  );

  it('keeps a lake whose admin creator is erased, with the creator cleared', async () => {
    const s = await seed();
    await erase(s.creator);

    const lake = await DataLakeModel.collection.findOne({ _id: new mongoose.Types.ObjectId(s.lakeId) });
    expect(lake).toMatchObject({ ownerKind: 'platform' });
    expect(lake?.createdByUserId).not.toBe(s.creator);
  });

  it("keeps an uploader's platform-lake files anonymized and deletes their other files and tags", async () => {
    const s = await seed();
    await erase(s.uploader);

    expect(await FabFile.collection.findOne({ _id: s.tagged })).toMatchObject({ userId: DELETED_USER_ID });
    expect(await exists(FabFile, s.unrelated)).toBe(0);
    expect(await exists(FabFile, s.creatorOwn)).toBe(1);
    expect(await mongoose.model('Tag').collection.countDocuments({ userId: s.uploader })).toBe(0);
    expect(await exists(DataLakeModel, new mongoose.Types.ObjectId(s.lakeId))).toBe(1);
  });

  it("keeps a creator's prefix-member file anonymized and deletes their other files", async () => {
    const s = await seed();
    await erase(s.creator);

    expect(await FabFile.collection.findOne({ _id: s.prefixed })).toMatchObject({ userId: DELETED_USER_ID });
    expect(await exists(FabFile, s.creatorOwn)).toBe(0);
    expect(await exists(FabFile, s.unrelated)).toBe(1);
    expect(await mongoose.model('Tag').collection.countDocuments({ userId: s.creator })).toBe(0);
  });

  it('leaves a file retagged into a platform lake between the read and the write', async () => {
    const s = await seed();
    const collections = (await import('./subjectErasurePlan')).SubjectErasurePlan.prototype.collections;
    const { SubjectErasurePlan } = await import('./subjectErasurePlan');
    const spy = vi.spyOn(SubjectErasurePlan.prototype, 'collections').mockImplementation(function (
      this: InstanceType<typeof SubjectErasurePlan>,
      checkpoint,
      sink
    ) {
      return collections.call(this, checkpoint, async (model, entries) => {
        if (model === 'FabFile') {
          await FabFile.collection.updateOne({ _id: s.unrelated }, { $push: { tags: { name: TAG } } } as never);
        }
        await sink?.(model, entries);
      });
    });
    try {
      await erase(s.uploader);
    } finally {
      spy.mockRestore();
    }

    expect(await exists(FabFile, s.unrelated)).toBe(1);
  });

  it("keeps a creator's prefix file the plan listed for deletion, by the executor's own snapshot of the lake", async () => {
    const s = await seed();
    const { SubjectErasurePlan } = await import('./subjectErasurePlan');
    const collections = SubjectErasurePlan.prototype.collections;
    // The executor snapshots the lake before the plan runs, so moving its creator now blinds only the plan.
    const spy = vi.spyOn(SubjectErasurePlan.prototype, 'collections').mockImplementation(function (
      this: InstanceType<typeof SubjectErasurePlan>,
      checkpoint,
      sink
    ) {
      return DataLakeModel.collection
        .updateOne({ _id: new mongoose.Types.ObjectId(s.lakeId) }, { $set: { createdByUserId: id() } })
        .then(() => collections.call(this, checkpoint, sink));
    });
    try {
      await erase(s.creator);
    } finally {
      spy.mockRestore();
    }

    expect(await FabFile.collection.findOne({ _id: s.prefixed })).toMatchObject({ userId: DELETED_USER_ID });
  });
});
