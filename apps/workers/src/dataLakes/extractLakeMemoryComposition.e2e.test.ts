import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeType } from '@bike4mind/common';
import {
  mongoose,
  User,
  AdminSettings,
  UsageEvent,
  CreditTransaction,
  PendingCreditHoldModel,
  FabFile,
  FabFileChunk,
  dataLakeRepository,
  LakeMemorySourceCoverage,
} from '@bike4mind/database';
import { configureSecretsAtRest } from '@bike4mind/utils/security';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';

const h = vi.hoisted(() => ({
  factories: 0,
  reserves: 0,
  provider: vi.fn(),
  embed: vi.fn(),
  failName: '',
}));
vi.mock('@bike4mind/llm-adapters', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: async () => [
    { id: 'gpt-4.1-mini-2025-04-14', backend: 'openai', pricing: { 200000: { input: 0.000001, output: 0.000002 } } },
  ],
  getLlmByModel: () => ({ complete: (...args: unknown[]) => h.provider(...args) }),
}));
vi.mock('@bike4mind/services/llm', () => import('../../../../b4m-core/services/src/llm/LakeMemoryExtractionService'));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/billing/meterPlatformCompletion')>();
  return {
    ...actual,
    createCompletionMeter: (...args: Parameters<typeof actual.createCompletionMeter>) => {
      h.factories++;
      const meter = actual.createCompletionMeter(...args);
      return (...parameters: Parameters<typeof meter>) => {
        h.reserves++;
        return meter(...parameters);
      };
    },
  };
});
vi.mock('@bike4mind/server-utils/memory/mementoEmbedder', () => ({ createMementoEmbedder: () => h.embed }));

import { extractLakeMemoryForBatch } from './extractLakeMemory';
const logger = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), updateMetadata: vi.fn() };
let server: Awaited<ReturnType<typeof createMongoReplSet>>;
let ownerId: string;
let lakeId: string;
configureSecretsAtRest(undefined);
process.env.MEMORY_KEY_SECRET = 'fixture-memory-secret';
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri());
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  delete process.env.MEMORY_KEY_SECRET;
});
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.models).map(model => model.collection.deleteMany({})));
  ownerId = String(
    (
      await User.create({
        name: 'Fixture owner',
        username: 'fixture-owner',
        email: 'owner@example.test',
        currentCredits: 1000000,
        isAdmin: true,
        createdAt: new Date('2020-01-01'),
      })
    )._id
  );
  const lake = await dataLakeRepository.create({
    name: 'Fixture',
    slug: 'fixture',
    fileTagPrefix: 'fixture:',
    datalakeTag: 'lake:fixture',
    createdByUserId: ownerId,
    status: 'active',
    lakeMemoryEnabled: true,
  });
  lakeId = lake.id;
  await AdminSettings.create({ settingName: 'enforceCredits', settingValue: true });
  h.factories = 0;
  h.reserves = 0;
  h.failName = '';
  vi.clearAllMocks();
  h.embed.mockResolvedValue(undefined);
  h.provider.mockImplementation(
    async (
      _model: unknown,
      messages: { content: string }[],
      _options: unknown,
      callback: (texts: string[], info: { inputTokens: number; outputTokens: number }) => Promise<void>
    ) => {
      if (h.failName && messages[0].content.includes(h.failName)) throw new Error('Fixture provider failure');
      await callback(
        [JSON.stringify({ facts: [{ fact: `Source digest ${messages[0].content.slice(-10)}`, importance: 5 }] })],
        { inputTokens: 1000, outputTokens: 100 }
      );
    }
  );
});
const add = async (name: string, text: string) => {
  const file = await FabFile.create({
    userId: ownerId,
    fileName: name,
    filePath: name,
    fileSize: text.length,
    type: KnowledgeType.TEXT,
    mimeType: 'text/plain',
    tags: [{ name: 'lake:fixture' }],
    chunked: true,
    chunkCount: 1,
    status: 'complete',
    isChunking: false,
  });
  await FabFileChunk.create({ fabFileId: String(file._id), text, tokenCount: 10 });
  return file;
};
const run = () => extractLakeMemoryForBatch({ dataLakeId: lakeId }, logger);

describe('native lake source extraction and billing composition', () => {
  it('processes a ready source whose membership transaction commits after an earlier empty pass', async () => {
    const file = await add('late-member', 'Ready text before membership commit');
    await FabFile.updateOne({ _id: file._id }, { $set: { tags: [] } });
    let staged!: () => void;
    let release!: () => void;
    const staging = new Promise<void>(resolve => {
      staged = resolve;
    });
    const barrier = new Promise<void>(resolve => {
      release = resolve;
    });
    const transaction = mongoose.connection.transaction(async () => {
      await FabFile.updateOne({ _id: file._id }, { $push: { tags: { name: 'lake:fixture' } } });
      staged();
      await barrier;
    });
    await staging;
    try {
      await run();
      expect(h.reserves).toBe(0);
    } finally {
      release();
      await transaction;
    }
    await run();
    expect(h.reserves).toBe(1);
    expect(h.provider).toHaveBeenCalledTimes(1);
    expect(await LakeMemorySourceCoverage.countDocuments({ status: 'covered' })).toBe(1);
  });
  it('retains a not-ready source and bills once when late chunks arrive without changing the parent timestamp', async () => {
    const file = await add('late-chunks', 'Future chunk text');
    await FabFileChunk.deleteMany({ fabFileId: String(file._id) });
    const timestamp = (await FabFile.findById(file._id).lean())!.updatedAt;
    await run();
    expect(h.reserves).toBe(0);
    expect(await LakeMemorySourceCoverage.countDocuments({})).toBe(0);
    await FabFileChunk.create({ fabFileId: String(file._id), text: 'Future chunk text', tokenCount: 10 });
    expect((await FabFile.findById(file._id).lean())!.updatedAt).toEqual(timestamp);
    await run();
    expect(h.reserves).toBe(1);
    expect(await LakeMemorySourceCoverage.countDocuments({ status: 'covered' })).toBe(1);
  });

  it.each(['partial', 'chunking'] as const)('does not admit %s source materialization', async state => {
    const file = await add(`materializing-${state}`, 'First source segment');
    if (state === 'partial') await FabFile.updateOne({ _id: file._id }, { $set: { chunkCount: 2 } });
    if (state === 'chunking') await FabFile.updateOne({ _id: file._id }, { $set: { isChunking: true } });
    await run();
    expect(h.factories).toBe(0);
    expect(h.reserves).toBe(0);
    expect(h.provider).not.toHaveBeenCalled();
    expect(await LakeMemorySourceCoverage.countDocuments({})).toBe(0);
    if (state === 'partial')
      await FabFileChunk.create({ fabFileId: String(file._id), text: 'Second source segment', tokenCount: 10 });
    await FabFile.updateOne(
      { _id: file._id },
      { $set: { isChunking: false, chunkCount: state === 'partial' ? 2 : 1 } }
    );
    await run();
    expect(h.reserves).toBe(1);
    expect(h.provider).toHaveBeenCalledTimes(1);
  });

  it('retains legacy observed-prefix semantics when chunk count is unknown', async () => {
    const file = await add('legacy-prefix', 'First source segment');
    await FabFile.updateOne({ _id: file._id }, { $unset: { chunkCount: 1 } });
    await run();
    expect(h.reserves).toBe(1);
    await run();
    expect(h.reserves).toBe(1);
    await FabFileChunk.create({ fabFileId: String(file._id), text: 'Second source segment', tokenCount: 10 });
    await run();
    expect(h.reserves).toBe(2);
    expect(h.provider).toHaveBeenCalledTimes(2);
  });

  it('reserves and settles once initially, zero on a no-op finalize, and once for one actual changed source', async () => {
    const file = await add('first-source', 'Initial durable text');
    await run();
    expect(await LakeMemorySourceCoverage.countDocuments({ status: 'covered' })).toBe(1);
    expect(h.factories).toBe(1);
    expect(h.reserves).toBe(1);
    expect(h.provider).toHaveBeenCalledTimes(1);
    expect(await UsageEvent.countDocuments({ userId: ownerId })).toBe(1);
    expect(await PendingCreditHoldModel.countDocuments({ settledAt: { $exists: true } })).toBe(1);
    const spent = (await User.findById(ownerId).lean())!.currentCredits;
    expect(spent).toBeLessThan(1000000);
    h.factories = 0;
    h.reserves = 0;
    vi.clearAllMocks();
    await run();
    expect(h.factories).toBe(0);
    expect(h.reserves).toBe(0);
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.embed).not.toHaveBeenCalled();
    expect((await User.findById(ownerId).lean())!.currentCredits).toBe(spent);
    expect(await UsageEvent.countDocuments({ userId: ownerId })).toBe(1);
    expect(await mongoose.models.MemoryLedgerEvent.countDocuments({ ownerUserId: ownerId, kind: 'affirm' })).toBe(1);
    await FabFileChunk.updateOne({ fabFileId: String(file._id) }, { $set: { text: 'Changed durable source text' } });
    await run();
    expect(h.reserves).toBe(1);
    expect(h.provider).toHaveBeenCalledTimes(1);
    expect(await UsageEvent.countDocuments({ userId: ownerId })).toBe(2);
  });
  it('retries failed A without re-billing covered B on the next full walk', async () => {
    await add('source-A', 'Durable first document');
    await add('source-B', 'Durable second document');
    h.failName = 'source-A';
    await run();
    expect(await LakeMemorySourceCoverage.countDocuments({ status: 'covered' })).toBe(1);
    expect(await LakeMemorySourceCoverage.countDocuments({ status: 'failed' })).toBe(1);
    h.failName = '';
    h.factories = 0;
    h.reserves = 0;
    vi.clearAllMocks();
    await run();
    expect(h.reserves).toBe(1);
    expect(h.provider).toHaveBeenCalledTimes(1);
    expect(await LakeMemorySourceCoverage.countDocuments({ status: 'covered' })).toBe(2);
    expect(await CreditTransaction.countDocuments({ ownerId })).toBeGreaterThan(0);
  });
});
