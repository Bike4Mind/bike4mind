import mongoose from 'mongoose';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  EmailAnalysisAttempt,
  EmailAnalysisResult,
  EmailAnalysisSubjectFence,
} from '@bike4mind/database/models/infra/email/EmailAnalysisAttemptModel';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../database/src/__test__/createMongoServer';
import migration from './20261221154907_ensure-email-analysis-recovery-indexes';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongo: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  await settleAutoIndexBuilds(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('creates the erasure and TTL indexes with autoIndex off and can rerun', async () => {
  await migration.up();
  await migration.up();

  expect(await EmailAnalysisAttempt.collection.indexes()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: { userId: 1 } }),
      expect.objectContaining({ key: { emailId: 1 } }),
    ])
  );
  expect(await EmailAnalysisResult.collection.indexes()).toContainEqual(
    expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 })
  );
  expect(await EmailAnalysisSubjectFence.collection.indexes()).toContainEqual(
    expect.objectContaining({ key: { _id: 1 } })
  );
});
