import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { withTransaction } from '@bike4mind/db-core';
import { KnowledgeType } from '@bike4mind/common';
import { createMongoReplSet, settleAutoIndexBuilds, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { FabFile, fabFileRepository } from './FabFileModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: Awaited<ReturnType<typeof createMongoReplSet>>;

beforeAll(async () => {
  mongoose.set('transactionAsyncLocalStorage', true);
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await FabFile.createCollection();
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});

const makeFile = () =>
  FabFile.create({
    userId: 'u1',
    fileName: 'a.md',
    mimeType: 'text/markdown',
    type: KnowledgeType.FILE,
    filePath: 'a.md',
    fileSize: 100,
    chunked: true,
    chunkCount: 2,
    vectorized: true,
  });
const state = async (id: string) => {
  const row = await FabFile.findById(id).lean();
  return { size: row?.fileSize, chunked: row?.chunked, pending: !!row?.chunkRebuildRequestedAt };
};

// Pins the contract of apps/client/server/files/rebuildPassagesAfterRewrite.ts: a rewrite must never
// be saved without its stale mark, or chat keeps answering from the old passages.
describe('content rewrite and passage reset in one transaction', () => {
  const rewrite = (id: string, fail = false) =>
    withTransaction(async () => {
      await fabFileRepository.commitContentRewrite(id, { fileSize: 250 });
      const reset = await fabFileRepository.resetChunkStateByIds([id], { supersedeRunning: true });
      if (fail) throw new Error('crash before commit');
      return reset;
    });

  it('saves both together', async () => {
    const { id } = await makeFile();

    expect(await rewrite(id)).toEqual([id]);
    expect(await state(id)).toEqual({ size: 250, chunked: false, pending: true });
  });

  it('saves neither when the transaction fails', async () => {
    const { id } = await makeFile();

    await expect(rewrite(id, true)).rejects.toThrow('crash before commit');
    expect(await state(id)).toEqual({ size: 100, chunked: true, pending: false });
  });
});
