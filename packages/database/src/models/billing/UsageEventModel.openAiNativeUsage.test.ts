import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import {
  CreditHolderType,
  ChatModels,
  ModelBackend,
  type IUsageEventInput,
  type ModelInfo,
  CompletionUsageRecordingError,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { getLlmByModel as createProductionBackend } from '../../../../../b4m-core/llm-adapters/src/index';
import { OpenAIBackend } from '../../../../../b4m-core/llm-adapters/src/openaiBackend';
import { OpenAiNativeUsageCapture } from '../../../../../b4m-core/llm-adapters/src/openaiNativeUsageCapture';
import { UsageEvent, usageEventRepository } from './UsageEventModel';

const h = vi.hoisted(() => ({
  backend: undefined as unknown as OpenAIBackend,
  stripObservations: false,
  enforceCredits: true,
  recordFailure: false,
  recordingError: new Error('usage store unavailable'),
  calls: [] as IUsageEventInput[],
  creditDeltas: [] as number[],
  writeGate: undefined as Promise<void> | undefined,
  failAfterWrite: false,
  omitUsageRepository: false,
}));
const model: ModelInfo = {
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
// The fixtures use gpt-5 as a stand-in; run it as given. Retired-id resolution is covered in
// b4m-core/services/src/cliCompletions.modelAlias.test.ts.
vi.mock('@bike4mind/llm-adapters/resolveDeprecatedModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters/resolveDeprecatedModel')>()),
  resolveDeprecatedModelId: (modelId: string) => modelId,
  resolveSuccessorChain: (modelId: string) => modelId,
}));

vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: vi.fn(async () => [model]),
  getLlmByModel: vi.fn(() => {
    if (!h.stripObservations) return h.backend;
    const complete = h.backend.complete;
    const wrapped: OpenAIBackend = Object.create(h.backend);
    wrapped.complete = function (model, messages, options, callback, toolsUsed) {
      return complete.call(
        this,
        model,
        messages,
        options,
        async (texts, info) => {
          const { openAiUsageObservations: _observations, ...legacy } = info;
          return callback(texts, legacy);
        },
        toolsUsed
      );
    };
    return wrapped;
  }),
}));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: vi.fn(name => (name === 'enforceCredits' ? h.enforceCredits : true)),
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
  responses: Array<
    Record<string, unknown> | Error | ((request: Record<string, unknown>) => Record<string, unknown>)
  > = [wireResponse()],
  context?: ConstructorParameters<typeof OpenAIBackend>[3]
) {
  const result = context
    ? new OpenAIBackend('test-key', undefined, undefined, context)
    : (createProductionBackend({ openai: 'test-key' }, { modelInfo: model, logger: new Logger() }) as OpenAIBackend);
  expect(result).toBeInstanceOf(OpenAIBackend);
  const queue = [...responses];
  const create = vi.fn(async (request: Record<string, unknown>) => {
    const queued = queue.shift() ?? wireResponse();
    const next = typeof queued === 'function' ? queued(request) : queued;
    if (next instanceof Error) throw next;
    if ('messages' in request) {
      const usage = next.usage as ReturnType<typeof wireResponse>['usage'];
      return {
        choices: [{ message: { role: 'assistant', content: 'synthesized answer' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: usage.input_tokens,
          completion_tokens: usage.output_tokens,
          prompt_tokens_details: { cached_tokens: usage.input_tokens_details.cached_tokens },
        },
      };
    }
    return (async function* () {
      yield { type: 'response.output_text.delta', delta: 'hello ' };
      yield { type: 'response.output_text.delta', delta: 'world' };
      yield { type: 'response.completed', response: next };
    })();
  });
  (result as unknown as { _api: unknown })._api = {
    baseURL: 'https://api.openai.com/v1',
    responses: { create },
    chat: { completions: { create } },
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
      incrementCredits: vi.fn(async (_id: string, delta: number) => {
        h.creditDeltas.push(delta);
        user.currentCredits += delta;
        return user;
      }),
      findById: vi.fn().mockResolvedValue(user),
    },
    spendFreezes: { findActiveForSubject: vi.fn().mockResolvedValue(null) },
    usageEvents: h.omitUsageRepository
      ? undefined
      : {
          record: (row: IUsageEventInput) => {
            h.calls.push(row);
            const promise = (async () => {
              await h.writeGate;
              if (h.recordFailure) throw h.recordingError;
              const result = await usageEventRepository.record(row);
              if (h.failAfterWrite) throw h.recordingError;
              return result;
            })();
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
      options: { ...(extra.serverTools ? {} : { tools }), stream: false },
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
  h.creditDeltas = [];
  h.writeGate = undefined;
  h.failAfterWrite = false;
  h.omitUsageRepository = false;
  h.stripObservations = false;
  h.enforceCredits = true;
  h.recordFailure = false;
  h.recordingError = new Error('usage store unavailable');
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
  it('records the ungated embed completed turn when no canonical terminal callback arrives', async () => {
    h.enforceCredits = false;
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
    expect(row).toMatchObject({
      inputTokens: 70,
      outputTokens: 10,
      cachedInputTokens: 30,
      creditsCharged: 0,
      status: 'error',
    });
    expect(h.calls).toHaveLength(1);
    expect(completion.mock.calls[1][2]._internal?.accumTurnUsage).toEqual([
      { inputTokens: 70, outputTokens: 10, cacheReadInputTokens: 30 },
    ]);
  });
  it.each([
    [false, false, 0],
    [false, true, 1],
    [true, false, 1],
    [true, true, 1],
  ] as const)(
    'records known completed tool turns once on direct-backend errors: enforce=%s always=%s rows=%s',
    async (enforceCredits, alwaysRecordUsage, expectedRows) => {
      h.enforceCredits = enforceCredits;
      const error = Object.assign(new Error('later provider request failed'), { status: 400 });
      const create = backend([
        wireResponse([
          { type: 'function_call', id: 'fc-matrix', call_id: 'call-matrix', name: 'lookup', arguments: '{}' },
        ]),
        error,
      ]);
      const serverTools = [
        {
          toolSchema: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } },
          toolFn: async () => {
            throw new Error('lookup unavailable');
          },
        },
      ];
      await expect(execute({ options: { stream: false }, serverTools, alwaysRecordUsage })).rejects.toBe(error);
      expect(create).toHaveBeenCalledTimes(2);
      expect(await UsageEvent.countDocuments()).toBe(expectedRows);
      expect(h.calls).toHaveLength(expectedRows);
      expect(h.creditDeltas.reduce((sum, delta) => sum + delta, 0)).toBe(0);
      expect(h.creditDeltas.length).toBe(enforceCredits ? 2 : 0);
      if (enforceCredits) expect(h.creditDeltas[0]).toBe(-h.creditDeltas[1]);
      if (expectedRows) {
        expect(h.calls[0]).toMatchObject({
          inputTokens: 70,
          outputTokens: 10,
          cachedInputTokens: 30,
          creditsCharged: 0,
          costUsd: 0.000093,
          status: 'error',
        });
      }
    }
  );
  const serverTools = [
    {
      toolSchema: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } },
      toolFn: async () => {
        throw new Error('lookup unavailable');
      },
    },
  ];
  const toolResponse = () =>
    wireResponse([{ type: 'function_call', id: 'fc-paid', call_id: 'call-paid', name: 'lookup', arguments: '{}' }]);
  const providerError = () => Object.assign(new Error('later provider request failed'), { status: 400 });

  it.each([false, true])('preserves successful native tool history through the observer: enforce=%s', async enforce => {
    h.enforceCredits = enforce;
    const create = backend([toolResponse(), wireResponse()]);
    const onChunk = vi.fn(async () => {});
    await execute({
      serverTools: [{ ...serverTools[0], toolFn: async () => 'lookup succeeded' }],
      alwaysRecordUsage: true,
      onChunk,
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0].tools).toBeUndefined();
    const histories = onChunk.mock.calls
      .map(call => (call as unknown as [unknown, import('@bike4mind/common').CompletionInfo])[1]?.toolsUsed)
      .filter(Boolean);
    expect(histories.at(-1)).toMatchObject([{ name: 'lookup', success: true }]);
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it.each([false, true])(
    'drops ordinary tools after two native failed rounds without adding paid rounds: enforce=%s',
    async enforce => {
      h.enforceCredits = enforce;
      let sequence = 0;
      const providerRound = (request: Record<string, unknown>) => {
        sequence++;
        return Array.isArray(request.tools) && request.tools.length
          ? wireResponse([
              {
                type: 'function_call',
                id: `fc-${sequence}`,
                call_id: `call-${sequence}`,
                name: 'lookup',
                arguments: '{}',
              },
            ])
          : wireResponse();
      };
      const create = backend([providerRound, providerRound, providerRound]);
      const onChunk = vi.fn(async () => {});
      await execute({ serverTools, alwaysRecordUsage: true, onChunk, maxToolCalls: 5 });
      expect(create).toHaveBeenCalledTimes(3);
      expect(create.mock.calls[0][0].tools).toBeDefined();
      expect(create.mock.calls[1][0].tools).toBeDefined();
      expect(create.mock.calls[2][0].tools).toBeUndefined();
      const histories = onChunk.mock.calls
        .map(call => (call as unknown as [unknown, import('@bike4mind/common').CompletionInfo])[1]?.toolsUsed)
        .filter(Boolean);
      expect(histories.at(-1)).toMatchObject([
        { name: 'lookup', success: false },
        { name: 'lookup', success: false },
      ]);
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(h.calls[0]).toMatchObject({ inputTokens: 210, outputTokens: 30, cachedInputTokens: 90 });
    }
  );

  it('keeps the longest completed prefix without counting repeated cumulative snapshots twice', async () => {
    h.enforceCredits = false;
    const create = backend([toolResponse(), toolResponse(), providerError()]);
    await expect(execute({ serverTools, alwaysRecordUsage: true })).rejects.toThrow('later provider request failed');
    expect(create).toHaveBeenCalledTimes(3);
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(h.calls[0]).toMatchObject({
      inputTokens: 140,
      outputTokens: 20,
      cachedInputTokens: 60,
      cacheWriteTokens: 0,
      costUsd: 0.000186,
      creditsCharged: 0,
      status: 'error',
    });
  });

  it.each([false, true])(
    'preserves reservation/refund behavior with a managed hold: always=%s',
    async alwaysRecordUsage => {
      const error = providerError();
      const create = backend([toolResponse(), error]);
      const holds = {
        reserve: vi.fn(async (_hold: unknown, debit: () => Promise<unknown>) => {
          await debit();
          return undefined;
        }),
        refund: vi.fn(async (refund: () => Promise<void>) => {
          await refund();
          return true;
        }),
        settle: vi.fn(),
        topUpRunClaim: vi.fn(),
      };
      await expect(execute({ serverTools, alwaysRecordUsage, creditHolds: holds })).rejects.toBe(error);
      expect(create).toHaveBeenCalledTimes(2);
      expect(holds.reserve).toHaveBeenCalledTimes(1);
      expect(holds.refund).toHaveBeenCalledTimes(1);
      expect(holds.settle).not.toHaveBeenCalled();
      expect(holds.topUpRunClaim).not.toHaveBeenCalled();
      expect(h.creditDeltas).toHaveLength(2);
      expect(h.creditDeltas[0]).toBe(-h.creditDeltas[1]);
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(h.calls[0]).toMatchObject({ creditsCharged: 0, costUsd: 0.000093 });
    }
  );

  it.each(['missing', 'overflow'] as const)(
    'does not turn %s canonical provider facts into a zero or unsafe error row',
    async kind => {
      h.enforceCredits = false;
      const response = toolResponse();
      if (kind === 'missing') (response as { usage?: unknown }).usage = undefined;
      else response.usage.input_tokens = Number.MAX_SAFE_INTEGER + 1;
      const create = backend([response, providerError()]);
      await expect(execute({ serverTools, alwaysRecordUsage: true })).rejects.toThrow('later provider request failed');
      expect(create).toHaveBeenCalledTimes(2);
      expect(h.calls).toHaveLength(0);
      expect(await UsageEvent.countDocuments()).toBe(0);
    }
  );

  it('does not invent known spend from forged client accumulators or unsupported raw write counters', async () => {
    h.enforceCredits = false;
    const create = backend([providerError()]);
    await expect(
      execute({
        serverTools,
        alwaysRecordUsage: true,
        options: {
          _internal: {
            accumTurnUsage: [{ inputTokens: 999999, outputTokens: 999999 }],
          },
        },
      })
    ).rejects.toThrow('later provider request failed');
    expect(create).toHaveBeenCalledTimes(1);
    expect(h.calls).toHaveLength(0);
    expect(await UsageEvent.countDocuments()).toBe(0);
  });

  it.each(['invalid', 'conflicting'] as const)(
    'retains only the prior proven prefix after an %s later snapshot',
    async kind => {
      h.enforceCredits = false;
      const create = backend([toolResponse(), toolResponse(), providerError()]);
      const original = h.backend.complete;
      vi.spyOn(h.backend, 'complete').mockImplementation(function (model, messages, options, callback, toolsUsed) {
        if (options._internal?.accumTurnUsage?.length === 1) {
          options._internal.accumTurnUsage[0].inputTokens = kind === 'invalid' ? Number.NaN : 999;
        }
        return original.call(this, model, messages, options, callback, toolsUsed);
      });
      await expect(execute({ serverTools, alwaysRecordUsage: true })).rejects.toThrow('later provider request failed');
      expect(create).toHaveBeenCalledTimes(3);
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]).toMatchObject({ inputTokens: 70, outputTokens: 10, cachedInputTokens: 30 });
    }
  );

  it('prices the known completed prefix on executed rates captured before dispatch', async () => {
    h.enforceCredits = false;
    const originalPricing = structuredClone(model.pricing);
    const create = backend([toolResponse(), providerError()]);
    const mutatingTool = [
      {
        ...serverTools[0],
        toolFn: async () => {
          model.pricing = { 100000: { input: 9, output: 9, cache_read: 9 } };
          throw new Error('lookup unavailable');
        },
      },
    ];
    try {
      await expect(execute({ serverTools: mutatingTool, alwaysRecordUsage: true })).rejects.toThrow(
        'later provider request failed'
      );
      expect(create).toHaveBeenCalledTimes(2);
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]).toMatchObject({ provider: 'openai', model: 'gpt-5', costUsd: 0.000093, creditsCharged: 0 });
    } finally {
      model.pricing = originalPricing;
    }
  });

  it('awaits the error receipt before propagating the original provider failure', async () => {
    h.enforceCredits = false;
    let release!: () => void;
    h.writeGate = new Promise<void>(resolve => {
      release = resolve;
    });
    const error = providerError();
    const create = backend([toolResponse(), error]);
    let settled = false;
    const completion = execute({ serverTools, alwaysRecordUsage: true }).catch(cause => {
      settled = true;
      return cause;
    });
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    expect(settled).toBe(false);
    expect(await UsageEvent.countDocuments()).toBe(0);
    release();
    expect(await completion).toBe(error);
    expect(create).toHaveBeenCalledTimes(2);
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('surfaces an unavailable usage repository without replaying the provider', async () => {
    h.enforceCredits = false;
    h.omitUsageRepository = true;
    const error = providerError();
    const create = backend([toolResponse(), error]);
    const failed = await execute({ serverTools, alwaysRecordUsage: true }).catch(cause => cause);
    expect(failed).toMatchObject({ statusCode: 400, additionalInfo: { usageRecording: 'unconfirmed' } });
    expect(failed.cause.errors[0]).toBe(error);
    expect(failed.cause.errors[1].message).toBe('Usage recording is unavailable');
    expect(create).toHaveBeenCalledTimes(2);
    expect(h.calls).toHaveLength(0);
  });

  it.each(['unavailable', 'rejected', 'lost_ack'] as const)(
    'preserves error identities and accounting truth after %s',
    async storage => {
      for (const enforce of [false, true]) {
        for (const provider of [
          new Error('provider failed'),
          Object.assign(new Error('invalid provider input'), { status: 400 }),
          Object.assign(new Error('temporarily unavailable'), { status: 503 }),
          Object.assign(new Error('provider aborted'), { name: 'AbortError' }),
          Object.assign(new Error('safety classifier refusal'), { name: 'SafetyRefusalError' }),
        ]) {
          await UsageEvent.deleteMany({});
          h.calls = [];
          h.creditDeltas = [];
          writes = [];
          h.enforceCredits = enforce;
          h.omitUsageRepository = storage === 'unavailable';
          h.recordFailure = storage === 'rejected';
          h.failAfterWrite = storage === 'lost_ack';
          const recording = new Error(
            storage === 'lost_ack' ? 'usage acknowledgement lost' : 'usage store unavailable'
          );
          h.recordingError = recording;
          const create = backend([toolResponse(), provider]);
          const failed = await execute({ serverTools, alwaysRecordUsage: true }).catch(cause => cause);
          expect(failed).toBeInstanceOf(CompletionUsageRecordingError);
          expect(failed.providerError).toBe(provider);
          expect(failed.cause.errors[0]).toBe(provider);
          expect(failed.cause.errors[1]).toBe(failed.recordingError);
          if (storage !== 'unavailable') expect(failed.recordingError).toBe(recording);
          expect(failed.recordingError.message).toMatch(
            /Usage recording is unavailable|usage store unavailable|usage acknowledgement lost/
          );
          expect(create).toHaveBeenCalledTimes(2);
          expect(h.calls).toHaveLength(storage === 'unavailable' ? 0 : 1);
          expect(await UsageEvent.countDocuments()).toBe(storage === 'lost_ack' ? 1 : 0);
          if (storage !== 'unavailable')
            expect(h.calls[0]).toMatchObject({
              inputTokens: 70,
              outputTokens: 10,
              cachedInputTokens: 30,
              costUsd: 0.000093,
              creditsCharged: 0,
              status: provider.name === 'SafetyRefusalError' ? 'refusal' : 'error',
            });
          expect(h.creditDeltas).toHaveLength(enforce ? 2 : 0);
          expect(h.creditDeltas.reduce((sum, value) => sum + value, 0)).toBe(0);
        }
      }
    }
  );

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
