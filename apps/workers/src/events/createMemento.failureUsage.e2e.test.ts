import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { AdminSettings, CreditTransaction, Organization, UsageEvent, User } from '@bike4mind/database';
import { CreditHolderType, type ModelInfo } from '@bike4mind/common';
import type { CompletionInfo } from '@bike4mind/llm-adapters';
import {
  MONGO_TEST_TIMEOUT_MS,
  createMongoReplSet,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';

const h = vi.hoisted(() => ({
  complete: vi.fn(),
  model: {} as Record<string, unknown>,
  keys: {} as Record<string, string>,
  warn: vi.fn(),
  metadata: vi.fn(),
}));
vi.mock('@bike4mind/database', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database')>()),
  connectDB: vi.fn(),
}));
vi.mock('@bike4mind/observability', async importOriginal => {
  const original = await importOriginal<typeof import('@bike4mind/observability')>();
  return {
    ...original,
    Logger: class extends original.Logger {
      debug = vi.fn();
      info = vi.fn();
      warn = h.warn;
      error = vi.fn();
      updateMetadata = h.metadata;
    },
  };
});
vi.mock('@bike4mind/server-utils/organizations/registerOrgAlertObserver', () => ({
  registerOrgAlertObserver: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://127.0.0.1/test', STAGE: 'test' },
}));
vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  LLMEvents: { CompletionCompleted: { schema: { parse: (value: unknown) => value } } },
}));
vi.mock('@bike4mind/services', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services')>()),
  apiKeyService: { getEffectiveLLMApiKeys: vi.fn(async () => h.keys) },
  mementoService: { findMostSimilarMemento: vi.fn() },
}));
vi.mock('@bike4mind/services/llm', async () => ({
  MementoEvaluationService: (await import('../../../../b4m-core/services/src/llm/MementoEvaluationService'))
    .MementoEvaluationService,
}));
vi.mock('@bike4mind/llm-adapters', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: vi.fn(async () => [h.model]),
  getLlmByModel: vi.fn(() => ({ complete: h.complete })),
}));
vi.mock('@workers/events/sessionOperationalCreditGate', () => ({
  payerCanFundSessionOperation: vi.fn(async () => true),
}));
vi.mock('@bike4mind/server-utils/memory/mementoLedgerMirror', () => ({
  isMementosV2Enabled: vi.fn(async () => false),
  writeFactToLedger: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/utils/mementoEmbedding', () => ({ generateMementoSummaryEmbedding: vi.fn() }));

import { handler } from './createMemento';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: MongoMemoryReplSet;
const failure = new Error('provider failed');
const nativeCollection = mongoose.mongo.Collection.prototype;
const model = {
  id: 'test-model',
  backend: 'openai',
  pricing: { 1_000_000: { input: 0.000003, output: 0.000015, cache_read: 0.000001, cache_write: 0.000004 } },
} as unknown as ModelInfo;
const usage = { inputTokens: 100, outputTokens: 3 } as CompletionInfo;
const context = (budget = 10_000) => ({ getRemainingTimeInMillis: vi.fn(() => budget) });
const invoke = (userId: string, ...invocationContexts: unknown[]) =>
  (handler as unknown as (event: unknown, context?: unknown) => Promise<void>)(
    {
      id: new mongoose.Types.ObjectId().toHexString(),
      'detail-type': 'completion',
      detail: {
        userId,
        prompt: 'private extraction input',
        model: model.id,
        sessionId: new mongoose.Types.ObjectId().toHexString(),
        enableMementos: true,
        enableMementosV2: false,
      },
    },
    invocationContexts.length ? invocationContexts[0] : context()
  );
function rejectWith(info: Partial<CompletionInfo> | undefined) {
  h.complete.mockImplementation(async (_model, _messages, _options, callback) => {
    if (info) await callback(['private partial output'], info);
    throw failure;
  });
}
async function seed(organization = false, balance = 0) {
  const orgId = new mongoose.Types.ObjectId();
  const id = new mongoose.Types.ObjectId();
  if (organization)
    await Organization.collection.insertOne({
      _id: orgId,
      name: 'Test organization',
      currentCredits: balance,
      userId: id.toHexString(),
    });
  await User.collection.insertOne({
    _id: id,
    username: `observer-${id}`,
    currentCredits: balance,
    ...(organization ? { organizationId: orgId.toHexString() } : {}),
  });
  return { id: id.toHexString(), orgId };
}
async function assertBalances(id: string, orgId: mongoose.Types.ObjectId, organization: boolean, balance = 0) {
  expect((await User.findById(id).lean())?.currentCredits).toBe(balance);
  if (organization) expect((await Organization.findById(orgId).lean())?.currentCredits).toBe(balance);
  expect(await CreditTransaction.countDocuments()).toBe(0);
}
beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(async () => {
  vi.clearAllMocks();
  h.model = structuredClone(model) as unknown as Record<string, unknown>;
  h.keys = {};
  rejectWith(usage);
  await Promise.all([
    User.deleteMany({}),
    Organization.deleteMany({}),
    UsageEvent.deleteMany({}),
    CreditTransaction.deleteMany({}),
    AdminSettings.deleteMany({}),
  ]);
});
afterEach(() => vi.restoreAllMocks());

describe('memento provider failure through the invocation and native recorder', () => {
  it.each(
    [false, true].flatMap(organization =>
      [false, true].flatMap(enforceCredits =>
        [false, true].flatMap(billOperationalUsage =>
          ['paid', 'free', 'byok'].map(funding => ({ organization, enforceCredits, billOperationalUsage, funding }))
        )
      )
    )
  )(
    'records zero-charge receipts for an admitted attempt: %j',
    async ({ organization, enforceCredits, billOperationalUsage, funding }) => {
      await AdminSettings.collection.insertMany([
        { settingName: 'enforceCredits', settingValue: enforceCredits },
        { settingName: 'billOperationalUsage', settingValue: billOperationalUsage },
      ]);
      if (funding === 'free') h.model.freeToRun = true;
      if (funding === 'byok') h.keys = { openai: 'test-key' };
      const { id, orgId } = await seed(organization);
      const invocationContext = context();
      await expect(invoke(id, invocationContext)).resolves.toBeUndefined();
      expect(h.complete).toHaveBeenCalledTimes(1);
      expect(invocationContext.getRemainingTimeInMillis).toHaveBeenCalled();
      const event = await UsageEvent.findOne({ userId: id }).lean();
      expect(event).toMatchObject({
        ownerId: organization ? orgId.toHexString() : id,
        ownerType: organization ? CreditHolderType.Organization : CreditHolderType.User,
        status: 'error',
        creditsCharged: 0,
        providerInputTokens: 100,
        providerOutputTokens: 3,
        costUsd: expect.closeTo(0.000345, 12),
        requestMeta: { operation: 'memento' },
      });
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(JSON.stringify(event)).not.toMatch(/private extraction|private partial|test-key|provider failed/);
      expect(event).not.toHaveProperty('sessionId');
      expect(h.warn).toHaveBeenCalledWith('Failed to evaluate memento:', failure);
      await assertBalances(id, orgId, organization);
    }
  );

  it.each([undefined, 0, 1499, Number.NaN])('skips unknown or low invocation budgets: %s', async budget => {
    const { id, orgId } = await seed();
    const writes = vi.spyOn(nativeCollection, 'findOneAndUpdate');
    await invoke(id, budget === undefined ? undefined : context(budget));
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(writes).not.toHaveBeenCalled();
    expect(await UsageEvent.countDocuments()).toBe(0);
    await assertBalances(id, orgId, false);
  });

  it('binds the budget reader to its own invocation and never reuses it', async () => {
    const first = await seed();
    const second = await seed();
    const high = {
      budget: 10_000,
      getRemainingTimeInMillis() {
        return this.budget;
      },
    };
    const low = {
      budget: 1,
      getRemainingTimeInMillis() {
        return this.budget;
      },
    };
    await Promise.all([invoke(first.id, high), invoke(second.id, low)]);
    expect(await UsageEvent.find({}).distinct('userId')).toEqual([first.id]);
    await invoke(second.id, undefined);
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(h.complete).toHaveBeenCalledTimes(3);
  });

  it('keeps the provider failure when native persistence fails without another inference', async () => {
    const { id, orgId } = await seed();
    const original = nativeCollection.insertOne;
    vi.spyOn(nativeCollection, 'insertOne').mockImplementation(async function (...args) {
      if (this.collectionName === UsageEvent.collection.name) throw new Error('receipt write failed');
      return original.apply(this, args);
    });
    await expect(invoke(id)).resolves.toBeUndefined();
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.warn).toHaveBeenCalledWith('Failed to evaluate memento:', failure);
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect((await User.findById(id).lean())?.__v).toBeUndefined();
    await assertBalances(id, orgId, false);
  });

  it('does not create usage from a provider error without reported receipt facts', async () => {
    const { id } = await seed();
    rejectWith(undefined);
    await invoke(id);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(await UsageEvent.countDocuments()).toBe(0);
  });
  it.each([
    { inputTokens: 100 },
    { inputTokens: 0, cacheReadInputTokens: 100 },
    { inputTokens: 0, cacheCreationInputTokens: 100, cacheWrite1hInputTokens: 10 },
  ])('retains sparse known receipt facts without inventing output: %j', async receipt => {
    const { id } = await seed();
    rejectWith(receipt);
    await invoke(id);
    const event = await UsageEvent.findOne({ userId: id }).lean();
    expect(event).toMatchObject({ providerInputTokens: receipt.inputTokens, creditsCharged: 0 });
    expect(event).not.toHaveProperty('providerOutputTokens');
    expect(event?.inputTokens).toBe(0);
    expect(event?.outputTokens).toBe(0);
    expect(event?.costUsd).toBeGreaterThan(0);
  });

  it('retains provider-native per-request cache receipts and their applied rates', async () => {
    const { id } = await seed();
    const turns = [
      {
        inputTokens: 50,
        outputTokens: 1,
        cacheReadInputTokens: 8,
        cacheCreationInputTokens: 4,
        cacheWrite1hInputTokens: 2,
      },
      {
        inputTokens: 50,
        outputTokens: 2,
        cacheReadInputTokens: 2,
        cacheCreationInputTokens: 6,
        cacheWrite1hInputTokens: 1,
      },
    ];
    rejectWith({
      inputTokens: 100,
      outputTokens: 3,
      cacheReadInputTokens: 10,
      cacheCreationInputTokens: 10,
      cacheWrite1hInputTokens: 3,
      turnUsage: turns,
    });
    await invoke(id);
    const event = await UsageEvent.findOne({ userId: id }).lean();
    expect(event).toMatchObject({
      providerInputTokens: 100,
      cachedInputTokens: 10,
      cacheWriteTokens: 10,
      cacheWrite1hTokens: 3,
      turnUsage: [
        { inputTokens: 50, outputTokens: 1, cacheReadTokens: 8, cacheWriteTokens: 4 },
        { inputTokens: 50, outputTokens: 2, cacheReadTokens: 2, cacheWriteTokens: 6 },
      ],
    });
    expect(event?.rates).toMatchObject({ input: 0.000003, output: 0.000015 });
  });

  it.each(['not JSON', '{"isPersonal":false}'])(
    'keeps successful provider usage on its existing billing path: %s',
    async response => {
      const { id } = await seed(false, 100);
      await AdminSettings.collection.insertMany([
        { settingName: 'enforceCredits', settingValue: true },
        { settingName: 'billOperationalUsage', settingValue: true },
      ]);
      h.model.pricing = { 1_000_000: { input: 0.000005, output: 0 } };
      h.complete.mockImplementation(async (_model, _messages, _options, callback) => {
        await callback([response], usage);
      });
      await invoke(id);
      const event = await UsageEvent.findOne({ userId: id }).lean();
      expect(event).toMatchObject({
        inputTokens: 100,
        outputTokens: 3,
        settledBasis: 'local',
        costUsd: expect.closeTo(0.0005, 12),
        creditsCharged: 1,
      });
      expect(event).not.toHaveProperty('providerInputTokens');
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(await CreditTransaction.countDocuments()).toBe(1);
      expect((await User.findById(id).lean())?.currentCredits).toBe(99);
      expect(h.complete).toHaveBeenCalledTimes(1);
    }
  );
  it('does not route successful provider recorder failures into failure receipts', async () => {
    const { id } = await seed(false, 100);
    await AdminSettings.collection.insertMany([
      { settingName: 'enforceCredits', settingValue: true },
      { settingName: 'billOperationalUsage', settingValue: true },
    ]);
    h.model.pricing = { 1_000_000: { input: 0.000005, output: 0 } };
    h.complete.mockImplementation(async (_model, _messages, _options, callback) => {
      await callback(['{"isPersonal":false}'], usage);
    });
    const original = nativeCollection.insertOne;
    vi.spyOn(nativeCollection, 'insertOne').mockImplementation(async function (...args) {
      if (this.collectionName === UsageEvent.collection.name) throw new Error('success receipt unavailable');
      return original.apply(this, args);
    });
    const budget = context();
    await expect(invoke(id, budget)).resolves.toBeUndefined();
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(budget.getRemainingTimeInMillis).not.toHaveBeenCalled();
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect(await CreditTransaction.countDocuments()).toBe(1);
    expect((await User.findById(id).lean())?.currentCredits).toBe(99);
  });
});
