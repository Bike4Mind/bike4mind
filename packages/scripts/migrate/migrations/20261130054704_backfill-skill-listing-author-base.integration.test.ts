import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { SkillListing } from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../database/src/__test__/createMongoServer';
import migration from './20261130054704_backfill-skill-listing-author-base';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: Awaited<ReturnType<typeof createMongoReplSet>>;

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(async () => {
  await SkillListing.collection.deleteMany({});
});

it('sets the base to the live version where it is missing, leaves other listings alone, and reruns cleanly', async () => {
  const { insertedIds } = await SkillListing.collection.insertMany([
    { name: 'missing', currentApprovedVersionId: 'v1' },
    { name: 'null-base', currentApprovedVersionId: 'v2', authorBaseVersionId: null },
    { name: 'has-base', currentApprovedVersionId: 'v4', authorBaseVersionId: 'v3' },
    { name: 'never-live', currentApprovedVersionId: null },
  ] as never[]);
  const baseOf = async (i: number) =>
    (await SkillListing.collection.findOne({ _id: insertedIds[i] }))?.authorBaseVersionId;

  await migration.up();
  expect([await baseOf(0), await baseOf(1), await baseOf(2), await baseOf(3)]).toEqual(['v1', 'v2', 'v3', undefined]);

  await migration.up();
  expect([await baseOf(0), await baseOf(1), await baseOf(2)]).toEqual(['v1', 'v2', 'v3']);
});
