import mongoose from 'mongoose';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { KnowledgeType } from '@bike4mind/common';
import { FabFile, FabFileChunk } from '@bike4mind/database';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../database/src/__test__/createMongoServer';
import migration from './20261223011407_backfill-vectors-pending-since';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongo: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function seed(vectors: number[][], fields: Record<string, unknown> = {}) {
  const file = await FabFile.create({
    userId: 'u1',
    fileName: 'x.pdf',
    type: KnowledgeType.FILE,
    mimeType: 'application/pdf',
    chunked: true,
    chunkCount: vectors.length,
    vectorized: true,
    vectorizedChunkCount: 0,
    ...fields,
  });
  await FabFileChunk.insertMany(vectors.map(vector => ({ fabFileId: file.id, text: 't', tokenCount: 1, vector })));
  return file.id as string;
}

const read = (id: string) => FabFile.findById(id).lean();

it('marks short files for repair, recounts complete ones, and can rerun', async () => {
  const short = await seed([[1], []]);
  const staleCount = await seed([[1], [1]]);
  const refused = await seed([[]], { error: 'You do not have enough credits for file indexing.' });
  const memberCap = await seed([[]], {
    error: 'Your organization member credit limit has been reached for file indexing.',
  });
  const paused = await seed([[]], {
    error: 'File indexing was not run: indexing files outside a data lake is paused by an administrator.',
  });
  const dailyCap = await seed([[]], { error: 'Daily free-tier credit limit reached. Try again tomorrow.' });
  const frozen = await seed([[]], { error: 'Spending is paused for this account. Contact support.' });
  const missingRows = await seed([[1]], { chunkCount: 3 });

  await migration.up();
  const firstPendingSince = (await read(short))!.vectorsPendingSince;
  await migration.up();

  expect(await read(short)).toMatchObject({ vectorized: false, vectorsPendingSince: firstPendingSince });
  expect(firstPendingSince).toBeInstanceOf(Date);
  expect(await read(staleCount)).toMatchObject({ vectorized: true, vectorizedChunkCount: 2 });
  expect((await read(staleCount))!.vectorsPendingSince).toBeNull();
  expect(await read(refused)).toMatchObject({ vectorized: false, vectorizeFailureCause: 'credits' });
  expect(await read(memberCap)).toMatchObject({ vectorizeFailureCause: 'credits' });
  expect(await read(missingRows)).toMatchObject({ vectorized: false });
  expect(await read(paused)).toMatchObject({ vectorizeFailureCause: 'access' });
  expect(await read(dailyCap)).toMatchObject({ vectorizeFailureCause: 'access' });
  expect(await read(frozen)).toMatchObject({ vectorizeFailureCause: 'access' });
});

it('leaves a file that finishes indexing between the count and the write', async () => {
  const error = 'File indexing was not run: indexing files outside a data lake is paused by an administrator.';
  const id = await seed([[1], []], { vectorizedChunkCount: 1, error });
  const aggregate = FabFileChunk.aggregate.bind(FabFileChunk);
  const spy = vi.spyOn(FabFileChunk, 'aggregate').mockImplementationOnce((async (pipeline: never) => {
    const rows = await aggregate(pipeline);
    await FabFile.updateOne({ _id: id }, { $set: { vectorized: true, vectorizedChunkCount: 2, error: null } });
    return rows;
  }) as never);

  const result = await migration.up();
  spy.mockRestore();

  expect(result).toMatchObject({ incomplete: true });
  expect(await read(id)).toMatchObject({ vectorized: true, vectorizedChunkCount: 2 });
  expect((await read(id))!.vectorsPendingSince).toBeNull();
  expect((await read(id))!.vectorizeFailureCause).toBeNull();
  await expect(migration.up()).resolves.toBeUndefined();
});

it('leaves a file deleted between the chunk count and the write', async () => {
  const id = await seed([[1], []]);
  const aggregate = FabFileChunk.aggregate.bind(FabFileChunk);
  const spy = vi.spyOn(FabFileChunk, 'aggregate').mockImplementationOnce((async (pipeline: never) => {
    const rows = await aggregate(pipeline);
    await FabFile.updateOne({ _id: id }, { $set: { deletedAt: new Date() } });
    return rows;
  }) as never);

  try {
    await expect(migration.up()).resolves.toMatchObject({ incomplete: true });
    const stored = await FabFile.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
    expect(stored).toMatchObject({ vectorsPendingSince: null, vectorizeFailureCause: null });
  } finally {
    spy.mockRestore();
  }
});
