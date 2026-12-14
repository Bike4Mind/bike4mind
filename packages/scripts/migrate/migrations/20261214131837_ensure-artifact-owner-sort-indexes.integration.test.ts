import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Artifact } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import migration from './20261214131837_ensure-artifact-owner-sort-indexes';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await Artifact.createCollection();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const keyOf = (index: { key: Record<string, unknown> }) => JSON.stringify(index.key);

describe('artifact owner sort index migration', () => {
  it('builds both owner sort indexes, idempotently', async () => {
    await migration.up();
    await migration.up();

    const keys = (await Artifact.collection.indexes()).map(keyOf);
    expect(keys).toContain(JSON.stringify({ userId: 1, deletedAt: 1, updatedAt: -1, _id: -1 }));
    expect(keys).toContain(JSON.stringify({ userId: 1, deletedAt: 1, createdAt: -1, _id: -1 }));
  });

  it('matches the indexes the Artifact schema declares', () => {
    const declared = Artifact.schema.indexes().map(([key]) => JSON.stringify(key));
    expect(declared).toContain(JSON.stringify({ userId: 1, deletedAt: 1, updatedAt: -1, _id: -1 }));
    expect(declared).toContain(JSON.stringify({ userId: 1, deletedAt: 1, createdAt: -1, _id: -1 }));
  });
});
