vi.mock('@bike4mind/utils/embeddingProviders', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/embeddingProviders')>()),
  buildEmbeddingRegistry: vi.fn(() => ({})),
  embeddingBackendForModel: vi.fn(() => 'openai'),
  resolveEmbeddingCredentials: vi.fn(() => ({ config: {}, missing: null })),
  resolveEmbeddingWithKeylessFallback: vi.fn((model: string) => ({ config: {}, missing: null, model })),

  bindEmbeddingModel: (_registry: unknown, model: string) => ({
    model,
    maxInputTokens: 1000,
    embed: async (inputs: readonly string[]) => ({ vectors: await Promise.all(inputs.map(text => h.getVector(text))) }),
  }),
}));
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { z } from 'zod';
import { KnowledgeType } from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import {
  User,
  FabFile,
  FabFileChunk,
  AdminSettings,
  fabFileRepository,
  fabFileChunkRepository,
} from '@bike4mind/database';

/**
 * Drives the real handler over a real replica set with MORE THAN ONE chunk per message: MongoDB
 * rejects parallel operations in one transaction, which neither a mocked repository nor a
 * single-chunk message can show.
 * Consumes the built dist, so `pnpm turbo:core:build` must be current.
 */

vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...args: unknown[]) => unknown) => fn,
  MARK_PAUSED_MAX_ATTEMPTS: 3,
  MARK_PAUSED_RETRY_DELAY_MS: 0,
}));

const h = vi.hoisted(() => ({
  sendToQueue: vi.fn(async () => undefined),
  getVector: vi.fn(),
  getEmbedding: vi.fn(),
  selfHostOpenSearchEnabled: vi.fn(() => false),
  indexChunks: vi.fn(async (chunks: { id: string }[]) => chunks.map(chunk => chunk.id)),
}));

vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  selfHostOpenSearchEnabled: h.selfHostOpenSearchEnabled,
}));

vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: (...a: unknown[]) => h.sendToQueue(...(a as [])) }));
vi.mock('@bike4mind/server-utils/managers/fabFileManager', () => ({ getVector: h.getVector }));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    apiKeyService: { getEffectiveLLMApiKeys: vi.fn(async () => ({})) },
    embeddingCacheService: { getEmbedding: h.getEmbedding, setEmbedding: vi.fn(async () => undefined) },
  };
});
vi.mock('@bike4mind/fab-pipeline', () => ({
  ChunkSchema: z.object({}).passthrough(),
  isEmbeddingAuthError: (e: unknown) => e instanceof Error && e.name === 'EmbeddingAuthError',
  EmbeddingSpaceConflictError: class extends Error {
    constructor(attemptedModel: string, existingModels: readonly string[]) {
      super(`Refusing to embed with ${attemptedModel}: already holds ${existingModels.join(', ')}`);
      this.name = 'EmbeddingSpaceConflictError';
    }
  },
  isEmbeddingSpaceConflictError: (e: unknown) => e instanceof Error && e.name === 'EmbeddingSpaceConflictError',
  // Mock vectors are 2-wide, so dimension validation is bypassed here.
  getAtlasIndexForModel: vi.fn(() => null),
  FabFileChunkSearchIndex: { deleteByFabFileId: vi.fn(), indexChunks: h.indexChunks },
}));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: vi.fn(async () => undefined) }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: vi.fn(() => ({ getContentAsBuffer: vi.fn() })),
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  recordBatchCompletion: vi.fn(async () => undefined),
  recordTaxonomyDailyCapExceeded: vi.fn(async () => undefined),
}));
// Spend levers read as absent -> coded defaults -> the gate grants.
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsByNames: vi.fn(async () => ({})),
}));
vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => new Proxy({}, { get: () => 'mock' }) }) }));

import { dispatch as vectorizeDispatch } from './fabFileVectorize';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const EMBEDDING_MODEL = 'text-embedding-3-small';
const CHUNK_COUNT = 13;

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await mongoose.connection.dropDatabase();
});

const mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn(), updateMetadata: vi.fn() } as never;

const vectorForText = (text: string) => [Number(text.split('-')[1]), 0.5];

async function seedChunkedFile() {
  await AdminSettings.create({ settingName: 'defaultEmbeddingModel', settingValue: EMBEDDING_MODEL });
  const user = await User.create({ username: 'multi-chunk', name: 'Multi Chunk', currentCredits: 1_000_000 });
  const fabFile = await FabFile.create({
    userId: user.id,
    fileName: 'x.txt',
    type: KnowledgeType.FILE,
    mimeType: 'text/plain',
    filePath: 'x.txt',
    fileSize: 100,
    status: 'complete',
    chunked: true,
    chunkCount: CHUNK_COUNT,
    embeddingModel: EMBEDDING_MODEL,
    vectorized: false,
    vectorizedChunkCount: 0,
  });
  const chunks = await fabFileChunkRepository.bulkInsert(
    Array.from({ length: CHUNK_COUNT }, (_, index) => ({
      text: `chunk-${index}`,
      fabFileId: fabFile.id,
      tokenCount: 5,
      createdAt: new Date(),
      updatedAt: new Date(),
    }))
  );
  return { userId: user.id as string, fabFileId: fabFile.id as string, chunkIds: chunks.map(chunk => chunk.id) };
}

const vectorize = (seeded: Awaited<ReturnType<typeof seedChunkedFile>>, { openSearch = false } = {}) => {
  h.selfHostOpenSearchEnabled.mockReturnValue(openSearch);
  h.indexChunks.mockClear();
  h.getEmbedding.mockResolvedValue(null);
  h.getVector.mockImplementation(async (text: string) => vectorForText(text));
  const event = {
    Records: [
      {
        body: JSON.stringify({ ...seeded, embeddingModel: EMBEDDING_MODEL }),
        attributes: { ApproximateReceiveCount: '1' },
      },
    ],
  } as never;
  return vectorizeDispatch(event, {} as never, mockLogger);
};

describe('fabFileVectorize with several chunks in one message', () => {
  it('saves every chunk vector and its model label', async () => {
    const seeded = await seedChunkedFile();

    await vectorize(seeded);

    const stored = await FabFileChunk.find({ fabFileId: seeded.fabFileId });
    expect(stored).toHaveLength(CHUNK_COUNT);
    for (const chunk of stored) {
      expect([...(chunk.vector ?? [])]).toEqual(vectorForText(chunk.text));
      expect(chunk.embeddingModel).toBe(EMBEDDING_MODEL);
    }
    const file = await fabFileRepository.findById(seeded.fabFileId);
    expect(file?.vectorized).toBe(true);
    expect(file?.vectorizedChunkCount).toBe(CHUNK_COUNT);
  });

  it('saves no vector when one chunk write fails', async () => {
    const seeded = await seedChunkedFile();
    const realUpdate = fabFileChunkRepository.update.bind(fabFileChunkRepository);
    const lastChunkId = seeded.chunkIds.at(-1);
    let writesBeforeFailure = 0;
    vi.spyOn(fabFileChunkRepository, 'update').mockImplementation(async data => {
      if (data.id === lastChunkId) throw new Error('chunk write failed');
      const updated = await realUpdate(data);
      writesBeforeFailure++;
      return updated;
    });

    await expect(vectorize(seeded)).rejects.toThrow('chunk write failed');

    expect(writesBeforeFailure).toBe(CHUNK_COUNT - 1);
    expect(await FabFileChunk.countDocuments({ fabFileId: seeded.fabFileId, 'vector.0': { $exists: true } })).toBe(0);
    expect(await FabFileChunk.countDocuments({ fabFileId: seeded.fabFileId, embeddingModel: EMBEDDING_MODEL })).toBe(0);
  });

  it('saves every chunk index label when OpenSearch is on', async () => {
    const seeded = await seedChunkedFile();

    await vectorize(seeded, { openSearch: true });

    const stored = await FabFileChunk.find({ fabFileId: seeded.fabFileId });
    expect(stored).toHaveLength(CHUNK_COUNT);
    for (const chunk of stored) {
      expect([...(chunk.vector ?? [])]).toEqual(vectorForText(chunk.text));
      expect(chunk.retrievalIndexModel).toBe(EMBEDDING_MODEL);
    }
  });

  it('saves no index label when one chunk write fails with OpenSearch on', async () => {
    const seeded = await seedChunkedFile();
    const realUpdate = fabFileChunkRepository.update.bind(fabFileChunkRepository);
    const lastChunkId = seeded.chunkIds.at(-1);
    vi.spyOn(fabFileChunkRepository, 'update').mockImplementation(async data => {
      if (data.id === lastChunkId) throw new Error('chunk write failed');
      return realUpdate(data);
    });

    await expect(vectorize(seeded, { openSearch: true })).rejects.toThrow('chunk write failed');

    expect(
      await FabFileChunk.countDocuments({ fabFileId: seeded.fabFileId, retrievalIndexModel: EMBEDDING_MODEL })
    ).toBe(0);
    expect(h.indexChunks).not.toHaveBeenCalled();
  });
});
