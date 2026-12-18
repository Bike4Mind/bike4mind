import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoReplSet, settleAutoIndexBuilds, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { Session } from '../auth/SessionModel';
import { Artifact } from './ArtifactModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: Awaited<ReturnType<typeof createMongoReplSet>>;

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await Session.createCollection();
  await Artifact.createCollection();
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});

describe('Artifact save hook inside a transaction', () => {
  it('stamps an artifact whose temporary session is written in the same transaction', async () => {
    const sessionId = new mongoose.Types.ObjectId();
    const txn = await mongoose.startSession();
    try {
      await txn.withTransaction(async () => {
        // Raw insert: only the retention mode matters here, not a valid notebook.
        await Session.collection.insertOne(
          { _id: sessionId, userId: 'u1', name: 'temp', retentionMode: 'temporary' },
          { session: txn }
        );
        await Artifact.create(
          [
            {
              id: 'artifact-txn',
              type: 'mermaid',
              title: 'in txn',
              userId: 'u1',
              sessionId: String(sessionId),
              permissions: { canRead: [], canWrite: [], canDelete: [] },
              contentId: new mongoose.Types.ObjectId(),
              contentHash: 'h',
              contentSize: 1,
            },
          ],
          { session: txn }
        );
      });
    } finally {
      await txn.endSession();
    }
    expect((await Artifact.collection.findOne({ id: 'artifact-txn' }))?.retentionMode).toBe('temporary');
  });
});
