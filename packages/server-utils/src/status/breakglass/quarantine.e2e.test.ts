import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { StatusBreakGlassQuarantine } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../database/src/__test__/createMongoServer';
import { quarantineEntry } from './quarantine';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let database: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  database = await createMongoServer();
  await mongoose.connect(database.getUri(), { autoIndex: false });
});
afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});
beforeEach(() => StatusBreakGlassQuarantine.deleteMany({}));

const refused = {
  reason: 'hash_mismatch' as const,
  entryHash: 'a'.repeat(64),
  writtenSeq: 3,
  journalKey: 'breakglass/journal/alice/20260310T115500Z-nonce.json',
  actorId: 'operator-alice',
  entry: { id: 'bgincide01' },
};

describe('quarantineEntry', () => {
  it('writes one row per entry hash and seq however often a tick re-runs it', async () => {
    await quarantineEntry(refused);
    await quarantineEntry(refused);
    await quarantineEntry({ ...refused, writtenSeq: 4 });
    const rows = await StatusBreakGlassQuarantine.find({}, { _id: 0, __v: 0 }).sort({ writtenSeq: 1 }).lean();
    expect(rows).toEqual([refused, { ...refused, writtenSeq: 4 }]);
  });

  it('keeps an admin resolution and the first reason on a later re-run', async () => {
    await quarantineEntry(refused);
    await StatusBreakGlassQuarantine.updateOne({}, { $set: { resolvedBy: 'admin-1', resolution: 'dismissed' } });
    await quarantineEntry({ ...refused, reason: 'schema' });
    expect(await StatusBreakGlassQuarantine.findOne().lean()).toMatchObject({
      reason: 'hash_mismatch',
      resolvedBy: 'admin-1',
      resolution: 'dismissed',
    });
  });

  it('leaves out the journal key and actor when the entry had none', async () => {
    await quarantineEntry({ reason: 'no_journal', entryHash: 'b'.repeat(64), writtenSeq: 1, entry: {} });
    const row = await StatusBreakGlassQuarantine.findOne().lean();
    expect(row).not.toHaveProperty('journalKey');
    expect(row).not.toHaveProperty('actorId');
  });
});
