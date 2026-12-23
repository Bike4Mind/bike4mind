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
// See dataLakeBatchRetryGating.e2e.test.ts: a REAL replica set is required because
// fabFileVectorize's success path writes chunk vectors via withTransaction.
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
  dataLakeBatchRepository,
  dataLakeRepository,
} from '@bike4mind/database';

/**
 * The missing-vector repair end to end: real chunk and vectorize handlers and the real sweep over a
 * real Mongo. Consumes the built dist, so `pnpm turbo:core:build` must be current.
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
  // The embedding-space guard (#2791) runs on every vectorize message, so both its export and
  // the error it throws have to exist here even though this suite's chunks are never split.
  EmbeddingSpaceConflictError: class extends Error {
    constructor(attemptedModel: string, existingModels: readonly string[]) {
      super(`Refusing to embed with ${attemptedModel}: already holds ${existingModels.join(', ')}`);
      this.name = 'EmbeddingSpaceConflictError';
    }
  },
  isEmbeddingSpaceConflictError: (e: unknown) => e instanceof Error && e.name === 'EmbeddingSpaceConflictError',
  // See the sibling e2e: this suite's mock vectors are 3-wide, so Atlas dimension validation is
  // bypassed here and covered on its own elsewhere.
  getAtlasIndexForModel: vi.fn(() => null),
  // Imported by fabFileChunk; never reached here (every file under test is already chunked).
  effectiveChunkTokenLimit: vi.fn(() => 512),
  FabFileChunkSearchIndex: { deleteByFabFileId: vi.fn() },
}));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: vi.fn(async () => undefined) }));
vi.mock('@workers/queueHandlers/notifySlackIndexingComplete', () => ({
  notifySlackIndexingComplete: vi.fn(async () => undefined),
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: vi.fn(() => ({ getContentAsBuffer: vi.fn() })),
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  recordBatchCompletion: vi.fn(async () => undefined),
  recordTaxonomyDailyCapExceeded: vi.fn(async () => undefined),
}));
// Spend levers read as absent -> coded defaults -> the gate grants, keeping this suite about
// accounting rather than cost governance. BadRequestError is re-declared because fabFileChunk
// imports it from the same barrel.
vi.mock('@bike4mind/utils', () => ({
  getSettingsByNames: vi.fn(async () => ({})),
  BadRequestError: class BadRequestError extends Error {},
}));
vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => new Proxy({}, { get: () => 'mock' }) }) }));

import { dispatch as chunkDispatch } from './fabFileChunk';
import { dispatch as vectorizeDispatch } from './fabFileVectorize';
import { runVectorRepairSweep } from '../s3/vectorRepairSweep';
import { FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT } from '@bike4mind/server-utils/utils/sqsDelivery';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const EMBEDDING_MODEL = 'text-embedding-3-small';
const HOURS = 60 * 60_000;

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
  vi.clearAllMocks();
  await mongoose.connection.dropDatabase();
});

const mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn(), updateMetadata: vi.fn() } as never;

const makeEvent = (body: Record<string, unknown>, receiveCount = 1) =>
  ({
    Records: [{ body: JSON.stringify(body), attributes: { ApproximateReceiveCount: String(receiveCount) } }],
  }) as never;

const TEXTS = ['alpha', 'bravo', 'charlie'];

/** A lake file with three committed chunks and no vectors, as chunking leaves it. */
async function seed(fields: Record<string, unknown> = {}) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await AdminSettings.create({ settingName: 'defaultEmbeddingModel', settingValue: EMBEDDING_MODEL });
  const user = await User.create({ username: `u-repair-${stamp}`, name: 'Repair Tester' });
  const userId = user.id;
  const lake = await dataLakeRepository.create({
    name: 'repair-e2e',
    slug: `repair-e2e-${stamp}`,
    fileTagPrefix: `re2e-${stamp}:`,
    datalakeTag: `datalake:re2e-${stamp}`,
    createdByUserId: userId,
    status: 'active',
  } as never);
  const batch = await dataLakeBatchRepository.create({ dataLakeId: lake.id, userId, totalFiles: 1 } as never);
  const fabFile = await FabFile.create({
    userId,
    fileName: 'x.pdf',
    type: KnowledgeType.FILE,
    mimeType: 'application/pdf',
    filePath: 'x.pdf',
    fileSize: 100,
    status: 'complete',
    batchId: batch.id,
    chunked: true,
    chunkCount: TEXTS.length,
    embeddingModel: EMBEDDING_MODEL,
    vectorized: false,
    vectorizedChunkCount: 0,
    vectorsPendingSince: new Date(Date.now() - 24 * HOURS),
    ...fields,
  });
  const fabFileId = fabFile._id.toString();
  await dataLakeBatchRepository.appendFiles(batch.id, [{ fabFileId, fileName: 'x.pdf', status: 'chunking' }]);
  await dataLakeBatchRepository.incrementCounter(batch.id, 'chunkedFiles');
  const chunks = await fabFileChunkRepository.bulkInsert(
    TEXTS.map(text => ({ text, fabFileId, tokenCount: 5, createdAt: new Date(), updatedAt: new Date() }))
  );
  return { userId, fabFileId, batchId: batch.id as string, chunkIds: chunks.map(c => String(c.id)) };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

/** `getVector` receives the text last on both embed paths. */
const embeddedTexts = () => h.getVector.mock.calls.map(args => args.at(-1) as string);
const embedOk = () => h.getVector.mockImplementation(async () => [0.1, 0.2, 0.3]);
const embedFails = () => h.getVector.mockRejectedValue(new Error('provider down'));

const queued = () => (h.sendToQueue.mock.calls as unknown as [string, Record<string, unknown>][]).map(c => c[1]);

const vectorize = (file: Seeded, chunkIds: string[], receiveCount = 1) =>
  vectorizeDispatch(
    makeEvent(
      { fabFileId: file.fabFileId, userId: file.userId, embeddingModel: EMBEDDING_MODEL, chunkIds },
      receiveCount
    ),
    {} as never,
    mockLogger
  );

/** One sweep pass, then the chunk and vectorize messages it leads to. Returns the files it sent. */
async function repairPass(opts: { fails?: boolean } = {}) {
  h.sendToQueue.mockClear();
  const sent = await runVectorRepairSweep({ limit: 500, logger: mockLogger });
  const chunkMessages = queued();
  for (const message of chunkMessages) {
    h.sendToQueue.mockClear();
    await chunkDispatch(makeEvent(message), {} as never, mockLogger);
    for (const vectorizeMessage of queued()) {
      expect(vectorizeMessage.repair).toBe(true);
      const run = vectorizeDispatch(
        makeEvent(vectorizeMessage, FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT),
        {} as never,
        mockLogger
      );
      if (opts.fails) await expect(run).rejects.toThrow('provider down');
      else await run;
    }
  }
  return sent;
}

const readFile = async (file: Seeded) => (await FabFile.findById(file.fabFileId).lean())!;

/** Moves the last try into the past so the next pass is due again. */
const ageLastTry = (file: Seeded) =>
  FabFile.updateOne(
    { _id: file.fabFileId },
    { $set: { vectorizeRepairAttemptedAt: new Date(Date.now() - 24 * HOURS) } }
  );

describe('missing-vector repair', () => {
  it('embeds only the missing chunks of a file that failed for good, and clears the failure', async () => {
    const file = await seed();
    embedOk();
    await vectorize(file, [file.chunkIds[0]]);
    expect(await readFile(file)).toMatchObject({ vectorized: false, vectorizedChunkCount: 1 });

    embedFails();
    await expect(vectorize(file, file.chunkIds.slice(1), FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT)).rejects.toThrow();
    expect(await readFile(file)).toMatchObject({
      error: 'provider down',
      vectorized: false,
      vectorizeFailureCause: 'provider',
    });
    expect((await dataLakeBatchRepository.findById(file.batchId))!.failedFiles).toBe(1);

    h.getVector.mockClear();
    embedOk();
    expect(await repairPass()).toBe(1);

    expect(embeddedTexts()).toEqual(['bravo', 'charlie']);
    expect(await readFile(file)).toMatchObject({
      vectorized: true,
      vectorizedChunkCount: 3,
      error: null,
      vectorsPendingSince: null,
      vectorizeRepairAttempts: 0,
      vectorizeFailureCause: null,
    });
    const batch = (await dataLakeBatchRepository.findById(file.batchId))!;
    expect(batch).toMatchObject({ failedFiles: 0, vectorizedFiles: 1, status: 'completed' });
  });

  it('repairs a file with no recorded error, as a killed worker leaves it', async () => {
    const file = await seed();
    embedOk();
    expect(await repairPass()).toBe(1);
    expect(await readFile(file)).toMatchObject({ vectorized: true, vectorizedChunkCount: 3 });
  });

  it('repairs legacy files with committed chunks and no chunked flag', async () => {
    const file = await seed({ chunked: false });
    embedOk();

    expect(await repairPass()).toBe(1);
    expect(embeddedTexts()).toEqual(TEXTS);
    expect(await readFile(file)).toMatchObject({ vectorized: true, vectorizedChunkCount: 3 });
  });

  it('completes a fully embedded file whose rollup was never written', async () => {
    const file = await seed();
    await FabFileChunk.updateMany({ fabFileId: file.fabFileId }, { $set: { vector: [0.1, 0.2, 0.3] } });
    embedOk();
    await repairPass();
    expect(embeddedTexts()).toEqual([]);
    expect(await readFile(file)).toMatchObject({ vectorized: true, vectorizedChunkCount: 3 });
  });

  it('repairs batch completion on redelivery after the file stamp has already committed', async () => {
    const file = await seed();
    embedOk();
    const increment = vi.spyOn(dataLakeBatchRepository, 'incrementCounter').mockRejectedValueOnce(new Error('db down'));

    try {
      await expect(vectorize(file, file.chunkIds)).rejects.toThrow('db down');
      expect(await readFile(file)).toMatchObject({ vectorized: true, error: null });
      expect(await dataLakeBatchRepository.findById(file.batchId)).toMatchObject({
        vectorizedFiles: 0,
        files: [{ status: 'chunking' }],
      });

      await vectorize(file, file.chunkIds);
      await vectorize(file, file.chunkIds);
      expect(await dataLakeBatchRepository.findById(file.batchId)).toMatchObject({
        status: 'completed',
        vectorizedFiles: 1,
        failedFiles: 0,
        files: [{ status: 'complete' }],
      });
      expect(embeddedTexts()).toEqual(TEXTS);
    } finally {
      increment.mockRestore();
    }
  });

  it('does not embed the same chunk again when its ordinary delivery is replayed', async () => {
    const file = await seed();
    embedOk();
    await vectorize(file, [file.chunkIds[0]]);
    await vectorize(file, [file.chunkIds[0]]);

    expect(embeddedTexts()).toEqual(['alpha']);
    expect(await readFile(file)).toMatchObject({ vectorized: false, vectorizedChunkCount: 1 });
  });

  it('stops after 3 tries on a file that keeps failing', async () => {
    const file = await seed();
    embedFails();
    for (let i = 0; i < 3; i++) {
      expect(await repairPass({ fails: true })).toBe(1);
      await ageLastTry(file);
    }
    expect(await repairPass()).toBe(0);
    expect(await readFile(file)).toMatchObject({ vectorized: false, vectorizeRepairAttempts: 3 });
  });

  it('picks up a file whose chunking claim went stale', async () => {
    await seed({ isChunking: true, chunkClaimedAt: new Date(Date.now() - 24 * HOURS) });
    expect(await runVectorRepairSweep({ limit: 500, logger: mockLogger })).toBe(1);
  });

  it('claims each file only once when two repair sweeps overlap', async () => {
    const file = await seed();
    const sent = await Promise.all([
      runVectorRepairSweep({ limit: 500, logger: mockLogger }),
      runVectorRepairSweep({ limit: 500, logger: mockLogger }),
    ]);

    expect(sent.sort()).toEqual([0, 1]);
    expect(queued()).toHaveLength(1);
    expect(await readFile(file)).toMatchObject({ vectorizeRepairAttempts: 1 });
  });

  it('gives the try back when the send fails', async () => {
    const file = await seed();
    h.sendToQueue.mockRejectedValueOnce(new Error('throttled'));

    expect(await runVectorRepairSweep({ limit: 500, logger: mockLogger })).toBe(0);
    expect(await readFile(file)).toMatchObject({ vectorizeRepairAttempts: 0, vectorizeRepairAttemptedAt: null });
  });

  it('does not refund a failed send into a file that completed while the send was in flight', async () => {
    const file = await seed();
    embedOk();
    h.sendToQueue.mockImplementationOnce(async () => {
      await vectorize(file, file.chunkIds);
      throw new Error('throttled');
    });

    expect(await runVectorRepairSweep({ limit: 500, logger: mockLogger })).toBe(0);
    expect(await readFile(file)).toMatchObject({
      vectorized: true,
      vectorizeRepairAttempts: 0,
      vectorizeRepairAttemptedAt: null,
    });
  });

  it('keeps an automatic repair under the attempt cap if its second queue send fails', async () => {
    const file = await seed({ vectorizeRepairAttempts: 2 });
    await runVectorRepairSweep({ limit: 500, logger: mockLogger });
    const [message] = queued();
    h.sendToQueue.mockRejectedValueOnce(new Error('throttled'));

    await expect(chunkDispatch(makeEvent(message), {} as never, mockLogger)).rejects.toThrow('throttled');
    expect(await readFile(file)).toMatchObject({ vectorizeRepairAttempts: 3, vectorizeEnqueueFailedAt: null });
    await ageLastTry(file);
    expect(await runVectorRepairSweep({ limit: 500, logger: mockLogger })).toBe(0);
  });

  it('ignores an automatic repair queued for a previous chunk set', async () => {
    const file = await seed();
    await runVectorRepairSweep({ limit: 500, logger: mockLogger });
    const [message] = queued();
    await FabFile.updateOne(
      { _id: file.fabFileId },
      { $set: { vectorsPendingSince: new Date(), vectorizeRepairAttemptedAt: null } }
    );

    h.sendToQueue.mockClear();
    await chunkDispatch(makeEvent(message), {} as never, mockLogger);
    expect(queued()).toEqual([]);
  });

  it('drops the free flag when the file was re-chunked after a stranded rescue was queued', async () => {
    const file = await seed();
    const message = { fabFileId: file.fabFileId, userId: file.userId, repair: true };
    const sentAt = Date.now() - HOURS;
    await FabFile.updateOne({ _id: file.fabFileId }, { $set: { vectorsPendingSince: new Date() } });

    h.sendToQueue.mockClear();
    await chunkDispatch(
      {
        Records: [
          {
            body: JSON.stringify(message),
            attributes: { ApproximateReceiveCount: '1', SentTimestamp: String(sentAt) },
          },
        ],
      } as never,
      {} as never,
      mockLogger
    );

    expect(queued()).toHaveLength(1);
    expect(queued()[0].repair).toBeFalsy();
  });

  it('keeps an owner-only cause when a sibling message fails for another reason', async () => {
    const file = await seed();
    const pendingSince = (await readFile(file)).vectorsPendingSince ?? null;
    await expect(
      fabFileRepository.recordVectorizeFailure(file.fabFileId, 'credits', 'not enough credits', pendingSince)
    ).resolves.toBe(true);
    await expect(
      fabFileRepository.recordVectorizeFailure(file.fabFileId, 'provider', 'provider down', pendingSince)
    ).resolves.toBe(false);
    expect(await readFile(file)).toMatchObject({ vectorizeFailureCause: 'credits', error: 'not enough credits' });
  });

  it('does not stamp a rollup counted before the file was re-chunked', async () => {
    const file = await seed();
    const nextChunkSet = new Date();
    embedOk();
    const rollup = fabFileChunkRepository.computeChunkVectorRollup.bind(fabFileChunkRepository);
    const recount = vi
      .spyOn(fabFileChunkRepository, 'computeChunkVectorRollup')
      .mockImplementationOnce(async (...args) => {
        const counts = await rollup(...args);
        await FabFileChunk.updateMany({ fabFileId: file.fabFileId }, { $set: { vector: [] } });
        await FabFile.updateOne(
          { _id: file.fabFileId },
          { $set: { vectorsPendingSince: nextChunkSet, vectorized: false, vectorizedChunkCount: 0 } }
        );
        return counts;
      });

    try {
      await vectorize(file, file.chunkIds);
      expect(await readFile(file)).toMatchObject({
        vectorsPendingSince: nextChunkSet,
        vectorized: false,
        vectorizedChunkCount: 0,
      });
      expect(await dataLakeBatchRepository.findById(file.batchId)).toMatchObject({ vectorizedFiles: 0 });
    } finally {
      recount.mockRestore();
    }
  });

  it('does not write a late failure over a complete file', async () => {
    const file = await seed();
    const pendingSince = (await readFile(file)).vectorsPendingSince ?? null;
    embedOk();
    await vectorize(file, file.chunkIds);

    await expect(
      fabFileRepository.recordVectorizeFailure(file.fabFileId, 'provider', 'provider down', pendingSince)
    ).resolves.toBe(false);
    expect(await readFile(file)).toMatchObject({
      vectorized: true,
      error: null,
      vectorizeFailureCause: null,
      vectorsPendingSince: null,
    });
  });

  it('honors an owner-only refusal recorded after the repair message was queued', async () => {
    const file = await seed();
    embedOk();
    await runVectorRepairSweep({ limit: 500, logger: mockLogger });
    const [message] = queued();
    h.sendToQueue.mockClear();
    await chunkDispatch(makeEvent(message), {} as never, mockLogger);
    const [vectorizeMessage] = queued();
    const pendingSince = (await readFile(file)).vectorsPendingSince ?? null;
    await fabFileRepository.recordVectorizeFailure(file.fabFileId, 'access', 'indexing limit', pendingSince);
    await vectorizeDispatch(makeEvent(vectorizeMessage), {} as never, mockLogger);

    expect(embeddedTexts()).toEqual([]);
    expect(await readFile(file)).toMatchObject({ vectorized: false, vectorizeFailureCause: 'access' });
  });

  it.each([
    ['refused for lack of credits', { vectorizeFailureCause: 'credits' }],
    ['refused by an owner limit', { vectorizeFailureCause: 'access' }],
    ['paused by the kill switch', { chunkStallReason: 'vectorizePaused' }],
    ['deleted', { deletedAt: new Date() }],
    ['recently chunked', { vectorsPendingSince: new Date() }],
    ['owned by the stranded-enqueue sweep', { vectorizeEnqueueFailedAt: new Date() }],
    ['being chunked right now', { isChunking: true, chunkClaimedAt: new Date() }],
  ])('leaves a file %s alone', async (_label, fields) => {
    await seed(fields);
    expect(await repairPass()).toBe(0);
  });
});
