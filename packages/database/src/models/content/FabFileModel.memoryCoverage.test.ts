import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { KnowledgeType } from '@bike4mind/common';
import { createMongoReplSet, settleAutoIndexBuilds } from '../../__test__/createMongoServer';
import { FabFile, FabFileChunk, fabFileRepository, fabFileChunkRepository } from './FabFileModel';

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri());
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await FabFile.deleteMany({}, { hardDelete: true } as Record<string, unknown>);
  await FabFileChunk.deleteMany({});
});
const scope = { datalakeTag: 'lake:test', creatorUserId: 'owner' };
const create = (tags: { name: string }[] = []) =>
  FabFile.create({
    fileName: 'source',
    filePath: 'source',
    fileSize: 10,
    type: KnowledgeType.TEXT,
    mimeType: 'text/plain',
    userId: 'owner',
    tags,
    chunkCount: 1,
    chunked: true,
    isChunking: false,
  });

describe('full bounded source walk across late source visibility', () => {
  it('rediscovers a membership change committed after the timestamp cutoff', async () => {
    const source = await create();
    let staged!: () => void;
    let release!: () => void;
    const staging = new Promise<void>(resolve => {
      staged = resolve;
    });
    const barrier = new Promise<void>(resolve => {
      release = resolve;
    });
    let assigned = new Date();
    const pending = mongoose.connection.transaction(async () => {
      await fabFileRepository.pushTagsByFabFileId(String(source._id), ['lake:test'], 1);
      assigned = (await FabFile.findById(source._id).lean())!.updatedAt;
      staged();
      await barrier;
    });
    await staging;
    const cutoff = new Date(assigned.getTime() + 1);
    try {
      expect(await fabFileRepository.findLakeMemoryExtractionMembers(scope, { limit: 101 })).toEqual([]);
    } finally {
      release();
      await pending;
    }
    expect(await FabFile.find({ 'tags.name': 'lake:test', updatedAt: { $gte: cutoff } })).toHaveLength(0);
    const next = await fabFileRepository.findLakeMemoryExtractionMembers(scope, { limit: 101 });
    expect(next.map(row => row.fabFileId)).toEqual([String(source._id)]);
    expect(next[0].chunkCount).toBe(1);
    expect(next[0].isChunking).toBe(false);
  });
  it('reads late child text even when no parent timestamp changed', async () => {
    const source = await create([{ name: 'lake:test' }]);
    const before = source.updatedAt.getTime();
    expect(await fabFileChunkRepository.findTextsByFabFileId(String(source._id), { limit: 1000 })).toEqual([]);
    await fabFileChunkRepository.bulkInsert([
      { fabFileId: String(source._id), text: 'Late source text', tokenCount: 3 },
    ]);
    expect((await FabFile.findById(source._id).lean())!.updatedAt.getTime()).toBe(before);
    const next = await fabFileRepository.findLakeMemoryExtractionMembers(scope, { limit: 101 });
    expect(next).toHaveLength(1);
    expect(await fabFileChunkRepository.findTextsByFabFileId(next[0].fabFileId, { limit: 1000 })).toMatchObject([
      { text: 'Late source text' },
    ]);
  });
  it('retains database liveness, lightweight projection and keyset bounds', async () => {
    const first = await create([{ name: 'lake:test' }]);
    const second = await create([{ name: 'lake:test' }]);
    await FabFile.collection.updateOne({ _id: first._id }, { $set: { content: 'x'.repeat(10000), vector: [1, 2] } });
    const page = await fabFileRepository.findLakeMemoryExtractionMembers(scope, { limit: 1 });
    expect(page).toHaveLength(1);
    expect(page[0]).not.toHaveProperty('content');
    expect(page[0]).not.toHaveProperty('vector');
    expect(
      (await fabFileRepository.findLakeMemoryExtractionMembers(scope, { limit: 1, after: String(first._id) }))[0]
        .fabFileId
    ).toBe(String(second._id));
    await FabFile.updateOne({ _id: second._id }, { $set: { archivedAt: new Date() } });
    expect(
      await fabFileRepository.findLakeMemoryExtractionMembers(scope, { limit: 1, after: String(first._id) })
    ).toEqual([]);
  });
});
