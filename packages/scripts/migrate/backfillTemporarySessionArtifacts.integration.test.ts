import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Artifact, Session } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../database/src/__test__/createMongoServer';
import migration from './migrations/20261202104847_backfill-temporary-session-artifacts';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

describe('backfill-temporary-session-artifacts', () => {
  it('marks only artifacts of temporary sessions (soft-deleted too) and is idempotent', async () => {
    const temp = new mongoose.Types.ObjectId();
    const deletedTemp = new mongoose.Types.ObjectId();
    const normal = new mongoose.Types.ObjectId();
    await Session.collection.insertMany([
      { _id: temp, retentionMode: 'temporary' },
      { _id: deletedTemp, retentionMode: 'temporary', deletedAt: new Date() },
      { _id: normal },
    ]);
    await Artifact.collection.insertMany([
      { id: 'a-temp', sessionId: String(temp) },
      { id: 'a-deleted-temp', sessionId: String(deletedTemp) },
      { id: 'a-normal', sessionId: String(normal) },
      { id: 'a-loose' },
    ]);

    const modeOf = async (id: string) => (await Artifact.collection.findOne({ id }))?.retentionMode;
    for (let run = 0; run < 2; run++) {
      await migration.up();
      expect(await modeOf('a-temp')).toBe('temporary');
      expect(await modeOf('a-deleted-temp')).toBe('temporary');
      expect(await modeOf('a-normal')).toBeUndefined();
      expect(await modeOf('a-loose')).toBeUndefined();
    }
  });
});
