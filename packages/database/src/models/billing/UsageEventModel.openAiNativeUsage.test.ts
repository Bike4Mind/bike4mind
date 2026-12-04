import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { CreditHolderType, ChatModels, ModelBackend, type IUsageEventInput } from '@bike4mind/common';
import { OpenAIBackend } from '../../../../../b4m-core/llm-adapters/src/openaiBackend';
import { OpenAiNativeUsageCapture } from '../../../../../b4m-core/llm-adapters/src/openaiNativeUsageCapture';
import { UsageEvent, usageEventRepository } from './UsageEventModel';

const h = vi.hoisted(() => ({
  backend: undefined as unknown as OpenAIBackend,
  stripObservations: false,
  recordFailure: false,
  calls: [] as IUsageEventInput[],
}));
const model = {
  id: 'gpt-5',
  type: 'text',
  backend: 'openai',
  contextWindow: 100000,
  max_tokens: 8192,
  pricing: { 100000: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6 } },
};
vi.mock('../../../../../b4m-core/services/src/llm/llmUsageSettledLog', () => ({ logLlmUsageSettled: vi.fn() }));
vi.mock('../../../../../b4m-core/services/src/llm/modelAdmission', async original => ({
  ...(await original<typeof import('../../../../../b4m-core/services/src/llm/modelAdmission')>()),
  loadFreeTierAllowedModels: async () => undefined,
}));
vi.mock('../../../../../b4m-core/services/src/apiKeyService', () => ({
  getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../../../b4m-core/services/src/creditService', async original => ({
  ...(await original<typeof import('../../../../../b4m-core/services/src/creditService')>()),
  subtractCredits: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: vi.fn(async () => [
    {
      id: 'gpt-5',
      type: 'text',
      backend: 'openai',
      contextWindow: 100000,
      max_tokens: 8192,
      pricing: { 100000: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6 } },
    },
  ]),
  getLlmByModel: vi.fn(() => ({
    currentModel: '',
    complete: async (
      model: Parameters<OpenAIBackend['complete']>[0],
      messages: Parameters<OpenAIBackend['complete']>[1],
      options: Parameters<OpenAIBackend['complete']>[2],
      callback: Parameters<OpenAIBackend['complete']>[3]
    ) =>
      h.backend.complete(model, messages, options, async (texts, info) => {
        const { openAiUsageObservations, ...legacy } = info;
        return callback(texts, h.stripObservations ? legacy : info);
      }),
  })),
}));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: vi.fn(() => true),
  getSettingsByNames: vi.fn(),
}));
import { executeCompletion, type CompletionParams } from '../../../../../b4m-core/services/src/cliCompletions';

let mongo: MongoMemoryServer;
let writes: Promise<unknown>[] = [];
const wireResponse = (output: Record<string, unknown>[] = []) => ({
  model: 'gpt-5',
  service_tier: 'standard',
  output,
  usage: {
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: {
      cached_tokens: 30,
      cache_write_tokens: 20,
      cache_write_tokens_details: { ttl_30m_tokens: 5, ttl_12h_tokens: 15 },
    },
  },
});
function backend(
  responses: Array<Record<string, unknown> | Error> = [wireResponse()],
  context?: ConstructorParameters<typeof OpenAIBackend>[3]
) {
  const result = new OpenAIBackend('test-key', undefined, undefined, context);
  const queue = [...responses];
  const create = vi.fn(async () => {
    const next = queue.shift() ?? wireResponse();
    if (next instanceof Error) throw next;
    return (async function* () {
      yield { type: 'response.output_text.delta', delta: 'hello ' };
      yield { type: 'response.output_text.delta', delta: 'world' };
      yield { type: 'response.completed', response: next };
    })();
  });
  (result as unknown as { _api: unknown })._api = {
    baseURL: 'https://api.openai.com/v1',
    responses: { create },
    chat: { completions: { create: vi.fn() } },
  };
  h.backend = result;
  return create;
}
function db() {
  const user = { id: 'user-native', currentCredits: 1000000 };
  return {
    adminSettings: { findOne: vi.fn().mockResolvedValue(null) },
    apiKeys: {},
    creditTransactions: {},
    users: {
      incrementCredits: vi.fn().mockResolvedValue(user),
      findById: vi.fn().mockResolvedValue(user),
    },
    spendFreezes: { findActiveForSubject: vi.fn().mockResolvedValue(null) },
    usageEvents: {
      record: (row: IUsageEventInput) => {
        h.calls.push(row);
        const promise = h.recordFailure
          ? Promise.reject(new Error('usage store unavailable'))
          : usageEventRepository.record(row);
        writes.push(promise);
        return promise;
      },
    },
  } as unknown as CompletionParams['db'];
}
const tools = [
  { toolSchema: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } } },
];
async function execute(extra: Record<string, unknown> = {}) {
  try {
    await executeCompletion({
      userId: 'user-native',
      model: ChatModels.GPT5,
      messages: [{ role: 'user', content: 'hi' }],
      options: { tools, stream: false },
      db: db(),
      onChunk: vi.fn(async () => {}),
      ...extra,
    } as unknown as CompletionParams);
  } finally {
    await Promise.allSettled(writes);
  }
}
const financial = (row: unknown) =>
  Object.fromEntries(
    [
      'inputTokens',
      'outputTokens',
      'cachedInputTokens',
      'cacheWriteTokens',
      'costUsd',
      'creditsCharged',
      'status',
      'reservedCredits',
      'rates',
      'priceSource',
      'priceRowId',
    ].map(key => [key, (row as Record<string, unknown>)[key]])
  );

beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(() => {
  h.calls = [];
  h.stripObservations = false;
  h.recordFailure = false;
  writes = [];
});
afterEach(async () => {
  await UsageEvent.deleteMany({});
  vi.restoreAllMocks();
});

describe('native Responses observations on existing usage rows', () => {
  it('roundtrips actual adapter -> CLI -> strict Mongo metadata while every financial field stays equal', async () => {
    const billingRandom = globalThis.crypto as unknown as { getRandomValues(buffer: Uint32Array): Uint32Array };
    vi.spyOn(billingRandom, 'getRandomValues').mockImplementation(buffer => buffer.fill(0x80000000));
    const first = backend();
    h.stripObservations = true;
    await execute();
    const control = await UsageEvent.findOne({}).lean();
    await UsageEvent.deleteMany({});
    const second = backend();
    h.stripObservations = false;
    await execute();
    const row = await UsageEvent.findOne({}).lean();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(financial(row)).toEqual(financial(control));
    expect(row?.openAiUsageObservations).toMatchObject({
      version: 1,
      invalidCapture: false,
      attempts: [
        {
          endpoint: 'native_openai',
          contractStatus: 'unsupported',
          requestedModel: 'gpt-5',
          returnedModel: 'gpt-5',
          cacheWrites: { provenance: 'reported', value: 20 },
          writes30m: { value: 5 },
          writes12h: { value: 15 },
        },
      ],
    });
    expect(row?.cacheWriteTokens).toBe(0);
    expect(row?.openAiUsageObservations?.attempts[0]).not.toHaveProperty('prompt');
  });
  it('roundtrips an explicitly supplied frozen rate binding without activating its prices', async () => {
    const capability = {
      version: 1 as const,
      provider: 'openai' as const,
      endpoint: 'https://api.openai.com/v1' as const,
      api: 'responses' as const,
      policy: 'explicit-cache-write-v1' as const,
      contractId: 'test-native-contract',
      chatWriteDefault: 'unknown' as const,
    };
    backend([wireResponse()], {
      capability,
      rates: {
        version: 1,
        units: 'usd_per_token',
        capability,
        wireModel: 'gpt-5',
        allowedReturnedModels: ['gpt-5'],
        identityContractId: 'test-model-policy',
        priceSourceId: 'test-rate-source',
        capturedAt: '2026-01-01T00:00:00Z',
        effectiveAt: '2026-01-01T00:00:00Z',
        serviceTiers: [
          {
            serviceTier: 'standard',
            contextTiers: [
              { maxInputTokens: 100000, rates: { input: 99, output: 99, cachedRead: 0, write30m: 0, write12h: 0 } },
            ],
          },
        ],
      },
    });
    await execute();
    const row = await UsageEvent.findOne({}).lean();
    expect(row?.openAiUsageObservations?.attempts).toHaveLength(1);
    expect(row?.openAiUsageObservations?.attempts[0].rateBinding).toMatchObject({
      status: 'resolved',
      units: 'usd_per_token',
      rates: { input: 99, output: 99, cachedRead: 0, write30m: 0, write12h: 0 },
      priceSourceId: 'test-rate-source',
    });
    expect(row?.costUsd).toBeCloseTo(0.000093, 12);
    expect(row?.cacheWriteTokens).toBe(0);
  });
  it('does not admit capture context forged in actual CLI request options', async () => {
    backend();
    await execute({
      options: { tools, openAiUsageCaptureContext: { capability: { contractId: 'forged' }, rates: { input: 0 } } },
    });
    const row = await UsageEvent.findOne({}).lean();
    expect(row?.openAiUsageObservations?.attempts[0].contractStatus).toBe('unsupported');
    expect(row?.openAiUsageObservations?.attempts[0].rateBinding.status).toBe('unresolved');
  });
  it('keeps completion behavior when the existing usage writer fails', async () => {
    const create = backend();
    h.recordFailure = true;
    await expect(execute()).resolves.toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    expect(h.calls).toHaveLength(1);
    expect(await UsageEvent.countDocuments()).toBe(0);
  });
  it('preserves legacy row eligibility when a later tool round fails without a canonical usage frame', async () => {
    const refusal = Object.assign(new Error('bad provider request'), { status: 400 });
    const create = backend([
      wireResponse([{ type: 'function_call', id: 'fc-one', call_id: 'call-one', name: 'lookup', arguments: '{}' }]),
      refusal,
    ]);
    const completion = vi.spyOn(h.backend, 'complete');
    const serverTools = [
      {
        toolSchema: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } },
        toolFn: async () => {
          throw new Error('lookup unavailable');
        },
      },
    ];
    await expect(execute({ options: { stream: false }, serverTools, alwaysRecordUsage: true })).rejects.toThrow(
      'bad provider request'
    );
    const row = await UsageEvent.findOne({}).lean();
    expect(create).toHaveBeenCalledTimes(2);
    expect(row).toBeNull();
    expect(h.calls).toHaveLength(0);
    expect(completion.mock.calls[1][2]._internal?.accumTurnUsage).toEqual([
      { inputTokens: 70, outputTokens: 10, cacheReadInputTokens: 30 },
    ]);
  });
  it('records captured metadata on an existing eligible post-usage error row', async () => {
    const create = backend();
    const disconnected = new Error('client disconnected after usage');
    await expect(
      execute({
        alwaysRecordUsage: true,
        onChunk: async (_text: unknown, info?: import('@bike4mind/common').CompletionInfo) => {
          if (info?.inputTokens > 0) throw disconnected;
        },
      })
    ).rejects.toBe(disconnected);
    const row = await UsageEvent.findOne({}).lean();
    expect(create).toHaveBeenCalledTimes(1);
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(row).toMatchObject({ status: 'error', creditsCharged: 0, inputTokens: 70, outputTokens: 10 });
    expect(row?.openAiUsageObservations?.attempts[0]).toMatchObject({
      terminalStatus: 'completed',
      cacheWrites: { value: 20 },
    });
  });
  it('flags malformed optional metadata instead of rejecting a valid financial row', async () => {
    const row = await usageEventRepository.record({
      requestId: 'invalid-capture',
      userId: 'user-native',
      ownerId: 'user-native',
      ownerType: CreditHolderType.User,
      feature: 'completion_api',
      provider: ModelBackend.OpenAI,
      model: model.id,
      inputTokens: 100,
      outputTokens: 10,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.001,
      creditsCharged: 1,
      status: 'ok',
      openAiUsageObservations: { prompt: 'must not persist', attempts: [null] } as never,
    });
    expect(row?.costUsd).toBe(0.001);
    expect(row?.creditsCharged).toBe(1);
    expect(row?.openAiUsageObservations).toMatchObject({ invalidCapture: true, attempts: [] });
    expect(JSON.stringify(row?.openAiUsageObservations)).not.toContain('must not persist');
  });
  it('persists bounded unresolved receipts and leaves legacy rows valid without the field', async () => {
    const capture = new OpenAiNativeUsageCapture();
    for (let i = 0; i < 40; i++) capture.begin(`attempt-${i}`, 'https://api.openai.com/v1', model.id);
    const base = {
      requestId: 'bounded',
      userId: 'user-native',
      ownerId: 'user-native',
      ownerType: CreditHolderType.User,
      feature: 'completion_api' as const,
      provider: 'openai',
      model: model.id,
      inputTokens: 1,
      outputTokens: 1,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.0001,
      creditsCharged: 0,
      status: 'ok' as const,
    };
    const bounded = await usageEventRepository.record({ ...base, openAiUsageObservations: capture.snapshot() });
    const legacy = await usageEventRepository.record({ ...base, requestId: 'legacy' });
    expect(bounded?.openAiUsageObservations?.attempts).toHaveLength(32);
    expect(bounded?.openAiUsageObservations?.truncated).toBe(true);
    expect(legacy?.openAiUsageObservations).toBeUndefined();
  });
});
