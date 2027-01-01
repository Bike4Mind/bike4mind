import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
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
import { GenerationJobModel as GenerationJob, generationJobRepository } from '../ai/GenerationJobModel';
import { createImageProviderRegistry } from '@bike4mind/utils/imageProviders';
import { GenerationJobEngine } from '../../../../../b4m-core/services/src/generationJobs/engine';
import { createImageJobs } from '../../../../../b4m-core/services/src/imageJobs/createImageJobs';
import { createImageJobHandler } from '../../../../../b4m-core/services/src/imageJobs/imageJobHandler';
import type { CreateImageJobsDeps } from '../../../../../b4m-core/services/src/imageJobs/types';
import { recordImageUsage, toJobUpdate } from '../../../../../packages/server-utils/src/generationJobs/wiring';
import { toStudioImageJob } from '../../../../../packages/server-utils/src/generationJobs/studioImageJobResponse';
import { ImageGenerationService } from '../../../../../b4m-core/services/src/llm/ImageGeneration';
import { OpenAIImageService } from '../../../../../b4m-core/utils/src/imageGeneration/OpenAIImageService';
import { OpenAIImageProvider } from '../../../../../b4m-core/utils/src/imageProviders/openai/OpenAIImageProvider';

// Before the scheduled image-model sunsets, so these cases hold whatever today is.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const sdk = vi.hoisted(() => ({ generate: vi.fn(), edit: vi.fn(), options: vi.fn(), enforceCredits: true }));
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
vi.mock('../../../../../b4m-core/services/src/llm/questHeartbeat', async original => ({
  ...(await original<typeof import('../../../../../b4m-core/services/src/llm/questHeartbeat')>()),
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
vi.mock('sst', () => ({ Resource: { websocket: { managementEndpoint: 'https://ws.example.test' } } }));
vi.mock('../../../../../packages/server-utils/src/analytics/featureUsed', () => ({ recordFeatureUsed: vi.fn() }));
vi.mock('../../../../../packages/server-utils/src/utils/storage/index', () => ({
  getFilesStorage: () => ({}),
  getGeneratedImageStorage: () => ({}),
}));
vi.mock('../../../../../packages/server-utils/src/utils/sqs', () => ({ sendToQueue: vi.fn() }));
vi.mock('../../../../../packages/server-utils/src/generationJobs/imageGroupPush', () => ({
  imageGroupPushSubscriber: vi.fn(() => ({ name: 'push', wants: () => false, deliver: async () => undefined })),
}));
vi.mock('../../../../../packages/server-utils/src/utils/pushNotifications', () => ({
  appPathDeepLink: (path: string) => path,
  appRootDeepLink: () => '/',
  publishPushNotification: vi.fn(),
}));
vi.mock('../../../../../b4m-core/services/src/creditService/creditHold', () => ({
  holdCredits: vi.fn(async (params: { userId: string; requiredCredits: number }) => ({
    ownerId: params.userId,
    ownerType: 'User',
    userId: params.userId,
    organizationId: null,
    reservedCredits: params.requiredCredits,
    balanceAfterHold: 1000,
  })),
  releaseCreditHold: vi.fn(async () => undefined),
  settleCreditHold: vi.fn(async (_hold: unknown, credits: number) => credits),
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
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  await UsageEvent.deleteMany({});
  await GenerationJob.deleteMany({});
  vi.clearAllMocks();
  sdk.enforceCredits = true;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const response =
        url === 'https://api.openai.com/v1/images/generations'
          ? await sdk.generate()
          : url === 'https://api.openai.com/v1/images/edits'
            ? await sdk.edit()
            : undefined;
      if (!response) throw new Error('External network disabled in image usage tests');
      return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
    })
  );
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
      keySpend: {
        userApiKeys: { findSpendState: async () => null, incrementSpend: async () => undefined },
        oauthGrants: {
          findSpendState: async () => null,
          findSpendStateById: async () => null,
          incrementMonthlySpend: async () => undefined,
          incrementMonthlySpendById: async () => undefined,
        },
      },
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
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('runs the real job consumer and usage writer through terminal strict Mongo persistence without DTO leakage', async () => {
    const provider = new OpenAIImageProvider();
    const deps: CreateImageJobsDeps = {
      assertModelAdmission: async () => undefined,
      repository: generationJobRepository,
      providers: createImageProviderRegistry([provider]),
      getSettings: async () => ({ enforceCredits: true }),
      resolveApiKey: async () => 'key',
      loadInputFile: async () => ({ bytes: Buffer.from('input'), mimeType: 'image/png' }),
      moderate: async () => ({ blocked: false }),
      checkStorageFor: async () => undefined,
      saveToFiles: async () => ({ saved: true, fileId: 'image-file', s3Key: 'files/image.png', fileName: 'image.png' }),
      saveToGeneratedBucket: async ({ key }) => ({ s3Key: key }),
      credits: {} as never,
      enqueue: async () => undefined,
      recordUsage: recordImageUsage,
      now: () => new Date(),
      logger,
      engine: { failBeforeStart: async () => undefined },
    };
    const engine = new GenerationJobEngine({
      repository: generationJobRepository,
      handlers: [createImageJobHandler(deps)],
      enqueue: deps.enqueue,
      notify: async () => undefined,
      now: deps.now,
      logger,
      leaseMs: 330_000,
    });
    const created = await createImageJobs(
      {
        user: { id: 'user-image', organizationId: null },
        request: { mode: 'generate', model: ImageModels.GPT_IMAGE_2, prompt: 'private prompt' },
        count: 1,
        source: 'studio',
      },
      deps
    );
    if (!created.ok) throw new Error(created.code);
    await engine.step(created.jobs[0].id);
    const job = await generationJobRepository.findById(created.jobs[0].id);
    if (!job || job.kind !== 'image') throw new Error('image job missing');
    expect(job.state).toBe('succeeded');
    expect(job.payload.imageProviderUsage).toMatchObject({
      api: 'images',
      input: { status: 'reported', value: 0 },
      output: { status: 'reported', value: 30 },
    });
    const stored = await UsageEvent.findOne().lean();
    expect(stored?.imageProviderUsage).toEqual(job.payload.imageProviderUsage);
    expect(stored).toMatchObject({ feature: 'image_generation', units: 1, inputTokens: 0, outputTokens: 0 });
    expect(JSON.stringify(toStudioImageJob(job))).not.toContain('imageProviderUsage');
    expect(JSON.stringify(toJobUpdate(job))).not.toContain('imageProviderUsage');
    expect(sdk.generate).toHaveBeenCalledTimes(1);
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
