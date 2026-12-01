import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Schema } from 'mongoose';
import { createMongoServer } from '../__test__/createMongoServer';
import { createModelCollections, createModelIndexes } from '../modelStorageSync';
import { LakeConnectorClaim, lakeConnectorClaimRepository } from '../models/infra/integrations/LakeConnectorClaimModel';
import { ArenaVote, arenaVoteRepository } from '../models/social/ArenaVoteModel';
import {
  OrgAdminNotificationPrefModel,
  orgAdminNotificationPrefRepository,
} from '../models/infra/admin/OrgAdminNotificationPrefModel';
import { AdminSettings, adminSettingsRepository } from '../models/infra/ops/AdminSettingsModel';
import { assertUniqueIndexes, UniqueIndexMissingError } from './uniqueIndexes';

let server: Awaited<ReturnType<typeof createMongoServer>>;
// Connected the way a Lambda connects where the DatabaseMigrator builds indexes.
const odm = new mongoose.Mongoose();
const logger = { info: vi.fn(), warn: vi.fn() };

const GuardSchema = new Schema({ email: String, handle: String, status: String, expiresAt: Date });
GuardSchema.index({ email: 1 }, { unique: true });
GuardSchema.index({ handle: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
GuardSchema.index({ status: 1 });

let modelCount = 0;
// A passing check is cached per collection object, so each test registers its own model.
const freshModel = () => odm.model(`Guard${++modelCount}`, GuardSchema);

beforeAll(async () => {
  server = await createMongoServer();
  await odm.connect(server.getUri('unique-guard'), { autoIndex: false, autoCreate: false });
  await mongoose.connect(server.getUri('unique-guard-claims'), { autoIndex: false, autoCreate: false });
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await odm.disconnect();
  await mongoose.disconnect();
  await server?.stop();
});

describe('assertUniqueIndexes', () => {
  it('reports a missing collection as a missing index without creating it', async () => {
    const Guard = freshModel();
    await expect(assertUniqueIndexes(Guard, [{ email: 1 }])).rejects.toThrow(UniqueIndexMissingError);
    const collections = await odm.connection.db!.listCollections({ name: Guard.collection.collectionName }).toArray();
    expect(collections).toHaveLength(0);
  });

  it('passes once the declared unique indexes exist and caches the pass for the process', async () => {
    const Guard = freshModel();
    await Guard.createIndexes();
    const listIndexes = vi.spyOn(Guard.collection, 'listIndexes');

    await Promise.all([
      assertUniqueIndexes(Guard, [{ email: 1 }, { handle: 1 }]),
      assertUniqueIndexes(Guard, [{ email: 1 }, { handle: 1 }]),
    ]);
    await Guard.collection.dropIndex('email_1');
    await assertUniqueIndexes(Guard, [{ email: 1 }, { handle: 1 }]);

    expect(listIndexes).toHaveBeenCalledTimes(1);
  });

  it('checks again after a failure, so a later build is picked up', async () => {
    const Guard = freshModel();
    await expect(assertUniqueIndexes(Guard, [{ email: 1 }])).rejects.toThrow(
      'the unique index on {"email":1} is not built yet'
    );
    await Guard.createIndexes();
    await expect(assertUniqueIndexes(Guard, [{ email: 1 }])).resolves.toBeUndefined();
  });

  it.each([
    ['non-unique', { email: 1 }, {}],
    ['sparse', { email: 1 }, { unique: true, sparse: true }],
    ['partial', { email: 1 }, { unique: true, partialFilterExpression: { status: 'active' } }],
    ['expiring', { email: 1 }, { unique: true, expireAfterSeconds: 60 }],
    ['compound', { email: 1, status: 1 }, { unique: true }],
  ])('rejects a %s index in place of the declared one', async (_kind, keys, options) => {
    const Guard = freshModel();
    await Guard.collection.createIndex(keys, options);
    await expect(assertUniqueIndexes(Guard, [{ email: 1 }])).rejects.toThrow(UniqueIndexMissingError);
  });

  it('requires a partial unique index to carry the declared filter', async () => {
    const Guard = freshModel();
    await Guard.collection.createIndex({ handle: 1 }, { unique: true, partialFilterExpression: { status: 'open' } });
    await expect(assertUniqueIndexes(Guard, [{ handle: 1 }])).rejects.toThrow(UniqueIndexMissingError);
    await Guard.collection.dropIndex('handle_1');
    await Guard.collection.createIndex({ handle: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
    await expect(assertUniqueIndexes(Guard, [{ handle: 1 }])).resolves.toBeUndefined();
  });

  it('refuses any expiring index when asked to', async () => {
    const Guard = freshModel();
    await Guard.createIndexes();
    await Guard.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await expect(assertUniqueIndexes(Guard, [{ email: 1 }], { forbidTtl: true })).rejects.toThrow('must not expire');
    await expect(assertUniqueIndexes(Guard, [{ email: 1 }])).resolves.toBeUndefined();
  });

  it('throws when the schema declares no such unique index', async () => {
    const Guard = freshModel();
    await Guard.createIndexes();
    await expect(assertUniqueIndexes(Guard, [{ status: 1 }])).rejects.toThrow('declares no unique index');
  });
});

// Runs before the tryAcquire test below, whose migrator sync builds these models' indexes too.
describe('claim paths with autoIndex off and no unique index built', () => {
  const organizationId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();

  it('arenaVoteRepository.serve writes nothing', async () => {
    await expect(
      arenaVoteRepository.serve({ userId, pairId: 'pair-1', swapped: false, isGold: false })
    ).rejects.toThrow(UniqueIndexMissingError);
    expect(await ArenaVote.countDocuments()).toBe(0);
  });

  it('orgAdminNotificationPrefRepository.upsertForUser writes nothing', async () => {
    await expect(
      orgAdminNotificationPrefRepository.upsertForUser(organizationId, userId, { budget_threshold: true })
    ).rejects.toThrow(UniqueIndexMissingError);
    expect(await OrgAdminNotificationPrefModel.countDocuments()).toBe(0);
  });

  it('adminSettingsRepository.claimOnce writes nothing', async () => {
    await expect(adminSettingsRepository.claimOnce('guard-test-claim', 'claim-1')).rejects.toThrow(
      UniqueIndexMissingError
    );
    expect(await AdminSettings.countDocuments()).toBe(0);
  });
});

describe('lakeConnectorClaimRepository.tryAcquire with autoIndex off', () => {
  const claimFor = (lakeId: string) => ({
    lakeId,
    kind: 'github' as const,
    connectionId: new mongoose.Types.ObjectId().toString(),
  });

  it('writes nothing until the migrator has built the unique indexes, then admits one of many racing claims', async () => {
    const lakeId = new mongoose.Types.ObjectId().toString();
    await expect(lakeConnectorClaimRepository.tryAcquire(claimFor(lakeId))).rejects.toThrow(UniqueIndexMissingError);
    expect(await LakeConnectorClaim.countDocuments()).toBe(0);

    await createModelCollections(mongoose, logger);
    await createModelIndexes(mongoose, logger);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => lakeConnectorClaimRepository.tryAcquire(claimFor(lakeId)))
    );
    expect(results.filter(result => result.acquired)).toHaveLength(1);
    expect(await LakeConnectorClaim.countDocuments({ lakeId })).toBe(1);
  });
});
