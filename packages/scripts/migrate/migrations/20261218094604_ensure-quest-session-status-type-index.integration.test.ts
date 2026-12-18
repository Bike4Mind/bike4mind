import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Quest } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import migration from './20261218094604_ensure-quest-session-status-type-index';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await Quest.createCollection();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const KEY = JSON.stringify({ sessionId: 1, status: 1, type: 1 });

describe('quest session status type index migration', () => {
  it('builds the index, idempotently', async () => {
    await migration.up();
    await migration.up();

    const keys = (await Quest.collection.indexes()).map(index => JSON.stringify(index.key));
    expect(keys).toContain(KEY);
  });

  it('matches the index the Quest schema declares', () => {
    const declared = Quest.schema.indexes().map(([key]) => JSON.stringify(key));
    expect(declared).toContain(KEY);
  });

  it('answers the completed-answer query from the index', async () => {
    // Explain the same distinct userIdsWithCompletedAnswer runs (emailRecipients.ts): the index
    // must answer it alone, with no FETCH of quest documents.
    const plan = await Quest.db.db!.command({
      explain: {
        distinct: Quest.collection.collectionName,
        key: 'sessionId',
        query: { sessionId: { $in: ['a', 'b'] }, status: 'done', type: { $ne: 'error' } },
      },
      verbosity: 'queryPlanner',
    });
    const winningPlan = JSON.stringify(plan.queryPlanner.winningPlan);
    expect(winningPlan).toContain('sessionId_status_type');
    expect(winningPlan).not.toContain('FETCH');
  });
});
