// @vitest-environment node
/**
 * generateAgentAvatar bills its text-prompt completion through the meter its route hands it: the meter
 * runs with the operations model before the provider is called, and a refusal stops the call. The image
 * reservation is separate and is not touched before the prompt is generated.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreditHolderType,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  TooManyRequestsError,
  insufficientCreditsError,
} from '@bike4mind/common';

const m = vi.hoisted(() => ({
  checkFeatureLimit: vi.fn(),
  complete: vi.fn(),
  download: vi.fn(),
  generate: vi.fn(),
  recordUsage: vi.fn(),
  settle: vi.fn(),
  meter: vi.fn(),
  reserveRequestCredits: vi.fn(),
}));

vi.mock('axios', () => ({ default: { get: m.download } }));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  aiImageService: () => ({ generate: m.generate }),
  getSettingsMap: async () => ({ enforceCredits: 'true' }),
}));

const TEXT_MODEL = { id: 'text-model', backend: 'anthropic', pricing: {} };

vi.mock('@bike4mind/server-utils/billing/reserveRequestCredits', () => ({
  reserveRequestCredits: m.reserveRequestCredits,
}));
vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', () => ({
  checkFreeTierDailySpendCap: async () => undefined,
}));
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', () => ({
  checkFreeTierFeatureDailyLimit: m.checkFeatureLimit,
}));
vi.mock('@bike4mind/server-utils/billing/assertMediaModelAdmission', () => ({
  assertMediaModelAdmission: async () => undefined,
}));
vi.mock('@bike4mind/services/imageCost', () => ({
  estimateImageCredits: () => ({ requiredCredits: 10, usdCost: 0.01 }),
}));
vi.mock('@bike4mind/database', () => ({
  agentRepository: {},
  apiKeyRepository: {},
  adminSettingsRepository: {},
  fabFileRepository: {},
  usageEventRepository: { record: m.recordUsage },
}));
vi.mock('@bike4mind/llm-adapters', () => ({ getAvailableModels: async () => [] }));
vi.mock('@bike4mind/services/llm/imageModerationGate', () => ({ moderateImageOrThrow: vi.fn() }));
vi.mock('@bike4mind/server-utils/moderation/imageModerationIncidents', () => ({ imageModerationIncidents: {} }));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: {
    getOperationsModel: async () => ({
      modelId: TEXT_MODEL.id,
      modelInfo: TEXT_MODEL,
      llm: { complete: m.complete },
      imageModelId: 'image-model',
      imageModelInfo: { backend: 'openai' },
    }),
  },
}));
// Same contract as the real wrapper: reserve through the meter, then run the provider.
vi.mock('@bike4mind/services', () => ({
  apiKeyService: { getEffectiveLLMApiKeys: async () => ({ openai: 'test-key' }) },
  fabFilesService: {},
  meterCompletionBackend: (
    llm: { complete: (...args: unknown[]) => unknown },
    meter: (info: unknown) => Promise<unknown>,
    info: unknown
  ) => ({
    complete: async (...args: unknown[]) => {
      await meter(info);
      return llm.complete(...args);
    },
  }),
}));

const { generateAgentAvatar } = await import('./generateAgentAvatar');

const agent = { id: 'a1', name: 'Ada' } as never;
const user = { id: 'u1', isAdmin: false } as never;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() } as never;
const run = () => generateAgentAvatar(agent, user, undefined, logger, undefined, m.meter);

beforeEach(() => {
  vi.clearAllMocks();
  m.checkFeatureLimit.mockResolvedValue(undefined);
  m.meter.mockResolvedValue({});
  // An empty prompt ends the run right after the completion, before any image work.
  m.complete.mockImplementation(async (_model, _messages, _opts, cb) => {
    await cb([null]);
  });
});

describe('generateAgentAvatar prompt metering', () => {
  it('runs the meter with the operations model before the provider call', async () => {
    await expect(run()).rejects.toThrow('Failed to generate visual prompt');

    expect(m.meter).toHaveBeenCalledWith(TEXT_MODEL);
    expect(m.meter).toHaveBeenCalledBefore(m.complete);
    expect(m.reserveRequestCredits).not.toHaveBeenCalled();
  });

  it('refuses the image limit before paying for the text prompt', async () => {
    m.checkFeatureLimit.mockRejectedValue(
      new TooManyRequestsError('Daily free-tier image limit reached.', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
        retryAfter: 60,
      })
    );

    await expect(run()).rejects.toMatchObject({ statusCode: 429 });
    expect(m.checkFeatureLimit).toHaveBeenCalledWith(expect.objectContaining({ feature: 'image' }));
    expect(m.meter).not.toHaveBeenCalled();
    expect(m.reserveRequestCredits).not.toHaveBeenCalled();
  });

  it('records the charged image credits against the payer even when delivery fails', async () => {
    m.complete.mockImplementationOnce(async (_model, _messages, _opts, callback) => {
      await callback(['A portrait']);
    });
    m.generate.mockResolvedValueOnce(['https://example.test/avatar.png']);
    m.download.mockRejectedValueOnce(new Error('synthetic download failure'));
    m.settle.mockResolvedValueOnce(7);
    m.recordUsage.mockResolvedValueOnce(undefined);
    m.reserveRequestCredits.mockResolvedValueOnce({
      ownerId: 'u1',
      ownerType: CreditHolderType.User,
      settle: m.settle,
    });

    await expect(run()).rejects.toThrow('synthetic download failure');

    expect(m.reserveRequestCredits).toHaveBeenCalledWith(expect.objectContaining({ freeTierFeature: 'image' }));
    expect(m.settle).toHaveBeenCalledBefore(m.recordUsage);
    expect(m.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        ownerId: 'u1',
        ownerType: CreditHolderType.User,
        feature: 'image_generation',
        creditsCharged: 7,
      })
    );
  });

  it('never calls the provider when the meter refuses', async () => {
    m.meter.mockRejectedValue(insufficientCreditsError('You do not have enough credits.'));

    await expect(run()).rejects.toMatchObject({ statusCode: 422 });
    expect(m.complete).not.toHaveBeenCalled();
  });
});
