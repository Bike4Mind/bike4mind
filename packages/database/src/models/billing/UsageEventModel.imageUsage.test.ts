import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  CreditHolderType,
  ImageModels,
  observeImageProviderUsage,
  mergeOpenAiNativeUsageObservations,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { createMongoServer } from '../../__test__/createMongoServer';
import { UsageEvent, usageEventRepository } from './UsageEventModel';
import { ImageGenerationService } from '../../../../../b4m-core/services/src/llm/ImageGeneration';
import { OpenAIImageService } from '../../../../../b4m-core/utils/src/imageGeneration/OpenAIImageService';
import { OpenAIImageProvider } from '../../../../../b4m-core/utils/src/imageProviders/openai/OpenAIImageProvider';

const sdk = vi.hoisted(() => ({ generate: vi.fn(), edit: vi.fn(), options: vi.fn(), enforceCredits: true }));
vi.mock('openai', () => {
  class APIError extends Error {}
  return {
    default: class {
      static APIError = APIError;
      constructor(options: unknown) {
        sdk.options(options);
      }
      images = { generate: sdk.generate, edit: sdk.edit };
    },
  };
});
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: vi.fn(async () => [
    {
      id: 'gpt-image-2',
      type: 'image',
      name: 'image',
      backend: 'openai',
      contextWindow: 10000,
      max_tokens: 10000,
      pricing: { 1: { input: 0, output: 0 } },
    },
  ]),
}));
vi.mock('../../../../../b4m-core/services/src/apiKeyService', () => ({
  getEffectiveLLMApiKeys: vi.fn(async () => ({ openai: 'test-key' })),
}));
vi.mock('../../../../../b4m-core/services/src/llm/imageModerationGate', () => ({
  moderateImageOrThrow: vi.fn(async () => undefined),
}));
vi.mock('../../../../../b4m-core/services/src/llm/questHeartbeat', () => ({
  startQuestHeartbeat: vi.fn(async () => () => undefined),
}));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsMap: vi.fn(async () => ({})),
  getSettingsValue: vi.fn((name: string) => (name === 'enforceCredits' ? sdk.enforceCredits : undefined)),
  ClientMessageSender: class {
    sendToClient = vi.fn(async () => undefined);
  },
}));
const logger = new Logger({ metadata: { test: 'image-observations' } });
let mongo: MongoMemoryServer;
const row = {
  requestId: 'image-attempt',
  userId: 'user-image',
  ownerId: 'user-image',
  ownerType: CreditHolderType.User,
  feature: 'image_generation' as const,
  provider: 'openai',
  model: ImageModels.GPT_IMAGE_2,
  inputTokens: 3,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  units: 2,
  costUsd: 0.02,
  creditsCharged: 40,
  status: 'ok' as const,
};
const usage = {
  input_tokens: 0,
  output_tokens: 30,
  total_tokens: 30,
  input_tokens_details: { text_tokens: 0, image_tokens: 0 },
};
beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await UsageEvent.deleteMany({});
  vi.clearAllMocks();
  sdk.enforceCredits = true;
  sdk.generate.mockResolvedValue({ data: [{ b64_json: 'AAAA' }, { b64_json: 'BBBB' }], usage, secret: 'private' });
});
async function legacyGeneration(options: { failStorage?: boolean } = {}) {
  const quest = { id: 'quest-image', sessionId: 'session-image' };
  const creditHolds = {
    hold: vi.fn(async () => ({
      ownerId: 'user-image',
      ownerType: CreditHolderType.User,
      userId: 'user-image',
      reservedCredits: 40,
      balanceAfterHold: 1000,
    })),
    settle: vi.fn(async () => 40),
    release: vi.fn(async () => undefined),
  };
  const service = new ImageGenerationService({
    assertModelAdmission: async () => undefined,
    creditHolds,
    db: {
      spendFreezes: { findActiveForSubject: async () => null },
      quests: {
        findById: async () => quest,
        update: vi.fn(),
        updateMany: vi.fn(),
        getMostRecentChatHistory: async () => [],
      },
      users: { findById: async () => ({ id: 'user-image', currentCredits: 1000000 }) },
      organizations: { findById: async () => null },
      fabFiles: { findAccessibleInIds: async () => [] },
      creditTransactions: { create: vi.fn() },
      usageEvents: usageEventRepository,
    },
    logEvent: vi.fn(async () => undefined),
    abilityGetter: vi.fn(() => ({})),
    storage: {
      upload: async () => {
        if (options.failStorage) throw new Error('storage unavailable');
        return 'generated/image.png';
      },
      getSignedUrl: async () => 'data:image/png;base64,AAAA',
    },
    fabFileStorage: { getSignedUrl: async () => 'data:image/png;base64,AAAA' },
    wsHttpsUrl: 'https://ws.example.test',
  } as never);
  Object.assign(service, { estimateCredits: () => ({ requiredCredits: 40, usdCost: 0.02 }) });
  await service.process({
    body: {
      sessionId: 'session-image',
      questId: quest.id,
      userId: 'user-image',
      prompt: 'a bicycle',
      model: ImageModels.GPT_IMAGE_2,
      n: 2,
      fabFileIds: [],
    } as never,
    logger,
  });
  return creditHolds;
}
describe('native Images usage strict persistence', () => {
  it('runs the actual legacy business consumer through native Images and strict Mongo', async () => {
    const holds = await legacyGeneration();
    const rows = await UsageEvent.find().lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      feature: 'image_generation',
      units: 2,
      outputTokens: 0,
      costUsd: 0.02,
      creditsCharged: 40,
      imageProviderUsage: {
        api: 'images',
        input: { status: 'reported', value: 0 },
        output: { status: 'reported', value: 30 },
      },
    });
    expect(holds.settle).toHaveBeenCalledTimes(1);
    expect(sdk.generate).toHaveBeenCalledTimes(1);
  });
  it('retains the existing missing-row boundary for no-hold success and post-provider storage failure', async () => {
    sdk.enforceCredits = false;
    await legacyGeneration();
    expect(sdk.generate).toHaveBeenCalledTimes(1);
    expect(await UsageEvent.countDocuments()).toBe(0);
    sdk.enforceCredits = true;
    await legacyGeneration({ failStorage: true });
    expect(sdk.generate).toHaveBeenCalledTimes(2);
    expect(await UsageEvent.countDocuments()).toBe(0);
  });
  it('round-trips aggregate usage from the real legacy adapter without changing its financial row', async () => {
    let imageProviderUsage;
    const images = await new OpenAIImageService('secret-key', logger, undefined, observation => {
      imageProviderUsage = observation;
    }).generate('private prompt', { model: ImageModels.GPT_IMAGE_2, n: 2 });
    expect(images).toEqual(['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB']);
    await usageEventRepository.record({ ...row, imageProviderUsage });
    const stored = await UsageEvent.findOne({ requestId: row.requestId }).lean();
    expect(stored).toMatchObject({
      ...row,
      imageProviderUsage: {
        api: 'images',
        modelSource: 'request',
        requestedModel: ImageModels.GPT_IMAGE_2,
        input: { status: 'reported', value: 0 },
        outputImage: { status: 'not_reported' },
      },
    });
    expect(JSON.stringify(stored?.imageProviderUsage)).not.toMatch(/AAAA|BBBB|private|secret/);
    expect(sdk.generate).toHaveBeenCalledTimes(1);
    expect(sdk.options).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }));
  });
  it('carries the same native observation through the real new-job provider adapter', async () => {
    const result = await new OpenAIImageProvider().generate(
      { model: ImageModels.GPT_IMAGE_2, mode: 'generate', prompt: 'private prompt' },
      {},
      { apiKey: 'secret-key', logger, now: () => new Date(), signal: new AbortController().signal }
    );
    expect(result.status).toBe('succeeded');
    if (result.status !== 'succeeded') throw new Error('expected image');
    await usageEventRepository.record({ ...row, units: 1, imageProviderUsage: result.imageProviderUsage });
    const stored = await UsageEvent.findOne().lean();
    expect(stored?.imageProviderUsage).toEqual(result.imageProviderUsage);
    expect(stored).toMatchObject({ inputTokens: 3, outputTokens: 0, costUsd: 0.02, creditsCharged: 40, units: 1 });
    expect(sdk.generate).toHaveBeenCalledTimes(1);
  });
  it('sanitizes invalid optional metadata while preserving a valid receipt and legacy rows', async () => {
    const invalid = { ...observeImageProviderUsage({ usage }, 'generate', 'attempt-1'), secret: 'private' };
    const openAiUsageObservations = mergeOpenAiNativeUsageObservations(undefined, { bad: 'untrusted' });
    await usageEventRepository.record({ ...row, imageProviderUsage: invalid, openAiUsageObservations } as never);
    const stored = await UsageEvent.findOne().lean();
    expect(stored?.imageProviderUsage).toMatchObject({ method: 'unknown', issues: ['capture_invalid'] });
    expect(stored?.openAiUsageObservations).toEqual(openAiUsageObservations);
    expect(JSON.stringify(stored)).not.toContain('private');
    await usageEventRepository.record({ ...row, requestId: 'legacy' });
    expect((await UsageEvent.findOne({ requestId: 'legacy' }).lean())?.imageProviderUsage).toBeUndefined();
  });
});
