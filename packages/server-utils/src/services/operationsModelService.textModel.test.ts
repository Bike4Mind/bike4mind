import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelBackend, type ModelInfo } from '@bike4mind/common';

const {
  mockAdminSettings,
  mockLogger,
  mockGetAvailableModels,
  mockGetLlmByModel,
  mockGetEffectiveLLMApiKeys,
  mockGetDefaultImageModel,
} = vi.hoisted(() => ({
  mockAdminSettings: { findOne: vi.fn(), findOneAndUpdate: vi.fn() },
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  mockGetAvailableModels: vi.fn(),
  mockGetLlmByModel: vi.fn(),
  mockGetEffectiveLLMApiKeys: vi.fn(),
  mockGetDefaultImageModel: vi.fn(),
}));

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  AdminSettings: mockAdminSettings,
  adminSettingsRepository: {},
}));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({ apiKeyRepository: {} }));
vi.mock('@bike4mind/auth/apiKeyService', () => ({
  getEffectiveLLMApiKeys: mockGetEffectiveLLMApiKeys,
  getEffectiveApiKey: vi.fn(),
}));
// See the note in operationsModelService.selfhost.test.ts: buildApiKeyTable is
// the real one on purpose.
vi.mock('@bike4mind/llm-adapters', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: mockGetAvailableModels,
  getLlmByModel: mockGetLlmByModel,
}));
vi.mock('@bike4mind/observability', () => ({
  Logger: vi.fn(function () {
    return mockLogger;
  }),
}));
vi.mock('@bike4mind/utils/settings', () => ({ getSettingsByNames: vi.fn() }));
vi.mock('../utils/modelResolvers', () => ({
  DEFAULT_OPERATIONS_IMAGE_MODEL: 'flux-3-image-klein',
  getDefaultImageModel: mockGetDefaultImageModel,
  getApiKeyTypeFromBackend: vi.fn(),
}));

const { OperationsModelService, OperationsModelUnavailableError } = await import('./operationsModelService');

const model = (id: string, type: string, backend: ModelBackend): ModelInfo => ({ id, type, backend }) as ModelInfo;

const GPT_MINI = model('gpt-4o-mini', 'text', ModelBackend.OpenAI);
const GPT_LUNA = model('gpt-5.6-luna', 'text', ModelBackend.OpenAI);
const GPT_5_4_MINI = model('gpt-5.4-mini', 'text', ModelBackend.OpenAI);
const OLLAMA_CHAT = model('qwen2.5-coder:7b', 'text', ModelBackend.Ollama);
const noCloudKeys = {
  openai: null,
  anthropic: null,
  gemini: null,
  bfl: null,
  ollama: 'http://localhost:11434',
  xai: null,
};

describe('OperationsModelService.getOperationsTextModel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.B4M_SELF_HOST;
    delete process.env.OLLAMA_PULL_MODELS;
    mockGetLlmByModel.mockReturnValue({ complete: vi.fn() });
  });
  afterEach(() => {
    delete process.env.B4M_SELF_HOST;
    delete process.env.OLLAMA_PULL_MODELS;
  });

  it('resolves a text model with no image or speech, and does not touch getDefaultImageModel', async () => {
    process.env.B4M_SELF_HOST = 'true';
    process.env.OLLAMA_PULL_MODELS = 'qwen2.5-coder:7b';
    mockAdminSettings.findOne.mockResolvedValue(null); // no configured operations model
    mockGetEffectiveLLMApiKeys.mockResolvedValue(noCloudKeys);
    // Only a text model is available - no image model at all.
    mockGetAvailableModels.mockResolvedValue([OLLAMA_CHAT]);

    const result = await OperationsModelService.getOperationsTextModel();

    expect(result.modelId).toBe('qwen2.5-coder:7b');
    expect(result.modelInfo.backend).toBe(ModelBackend.Ollama);
    expect(result.llm).toBeDefined();
    expect('imageLlm' in result).toBe(false);
    expect(mockGetDefaultImageModel).not.toHaveBeenCalled();
  });

  it('honors the admin-configured operations model id', async () => {
    mockAdminSettings.findOne.mockResolvedValue({
      settingValue: { modelId: 'qwen2.5-coder:7b', imageModelId: 'x', speechModelId: 'y' },
    });
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noCloudKeys, openai: 'sk-test' });
    mockGetAvailableModels.mockResolvedValue([GPT_MINI, OLLAMA_CHAT]);

    const result = await OperationsModelService.getOperationsTextModel();

    expect(result.modelId).toBe('qwen2.5-coder:7b');
  });

  it('defaults to GPT-5.6 Luna when no config and a cloud key is present', async () => {
    mockAdminSettings.findOne.mockResolvedValue(null);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noCloudKeys, openai: 'sk-test' });
    mockGetAvailableModels.mockResolvedValue([GPT_MINI, GPT_5_4_MINI, GPT_LUNA, OLLAMA_CHAT]);

    const result = await OperationsModelService.getOperationsTextModel();

    expect(result.modelId).toBe('gpt-5.6-luna');
  });

  it.each([
    ['gpt-5.4-mini', [GPT_MINI, GPT_5_4_MINI, OLLAMA_CHAT]],
    ['gpt-4o-mini', [OLLAMA_CHAT, GPT_MINI]],
  ])('walks the fallback list to %s when the default is not available', async (expected, available) => {
    mockAdminSettings.findOne.mockResolvedValue(null);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noCloudKeys, openai: 'sk-test' });
    mockGetAvailableModels.mockResolvedValue(available);

    const result = await OperationsModelService.getOperationsTextModel();

    expect(result.modelId).toBe(expected);
  });

  it('fails with a named error when no text model is available', async () => {
    mockAdminSettings.findOne.mockResolvedValue(null);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noCloudKeys, ollama: null });
    mockGetAvailableModels.mockResolvedValue([]);

    const pending = OperationsModelService.getOperationsTextModel();

    await expect(pending).rejects.toThrow('No text models available for operations');
    // Callers map this class to provider_not_configured, so the type is part of the contract.
    await expect(pending).rejects.toBeInstanceOf(OperationsModelUnavailableError);
  });

  it('fails with a named error when the picked model has no usable backend', async () => {
    mockAdminSettings.findOne.mockResolvedValue(null);
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noCloudKeys, openai: 'sk-test' });
    mockGetAvailableModels.mockResolvedValue([GPT_MINI]);
    mockGetLlmByModel.mockReturnValue(null);

    const pending = OperationsModelService.getOperationsTextModel();

    await expect(pending).rejects.toThrow('Failed to initialize operations text model gpt-4o-mini');
    await expect(pending).rejects.toBeInstanceOf(OperationsModelUnavailableError);
  });
});

// A deployment with no OpenAI key (e.g. a PR preview) cannot run the configured
// gpt-* operations model, so selection falls through to "any text model" - and
// Bedrock enumerates its legacy ids first. AWS denies a Legacy model outright to
// an account that has not invoked it in 30 days, which failed every summarize,
// auto-name and tag event on such a deployment.
describe('OperationsModelService.getOperationsModel without the configured backend', () => {
  const LEGACY_HAIKU = model('anthropic.claude-3-haiku-20240307-v1:0', 'text', ModelBackend.Bedrock);
  const HAIKU_5_5 = model('global.anthropic.claude-haiku-5-5', 'text', ModelBackend.Bedrock);
  const configured = { settingValue: { modelId: 'gpt-4.1-mini-2025-04-14', imageModelId: 'x', speechModelId: 'y' } };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.B4M_SELF_HOST;
    mockGetLlmByModel.mockReturnValue({ complete: vi.fn() });
    mockGetDefaultImageModel.mockReturnValue(undefined);
    mockAdminSettings.findOne.mockReturnValue({ lean: () => ({ exec: async () => configured }) });
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noCloudKeys, ollama: null });
  });

  it('redirects a superseded fallback pick to its available successor', async () => {
    mockGetAvailableModels.mockResolvedValue([LEGACY_HAIKU, HAIKU_5_5]);

    const result = await OperationsModelService.getOperationsModel();

    expect(result.modelId).toBe(HAIKU_5_5.id);
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining(`using its successor ${HAIKU_5_5.id}`));
  });

  it('keeps the superseded pick when its successor is not available', async () => {
    mockGetAvailableModels.mockResolvedValue([LEGACY_HAIKU]);

    const result = await OperationsModelService.getOperationsModel();

    expect(result.modelId).toBe(LEGACY_HAIKU.id);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining(`${LEGACY_HAIKU.id} is superseded`));
  });

  it('does not overwrite the admin-configured operations model when falling back', async () => {
    mockGetAvailableModels.mockResolvedValue([LEGACY_HAIKU, HAIKU_5_5]);

    await OperationsModelService.getOperationsModel();

    const [filter, update, options] = mockAdminSettings.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ settingName: 'operationsModel' });
    expect(update).not.toHaveProperty('settingValue');
    expect(update).toEqual({
      $setOnInsert: {
        settingName: 'operationsModel',
        settingValue: {
          modelId: 'gpt-5.6-luna',
          imageModelId: 'flux-3-image-klein',
          speechModelId: 'whisper-1',
        },
      },
    });
    expect(options).toEqual({ upsert: true });
  });

  // The outer catch swallows the first two typed throws and retries the hardcoded
  // default; this is the throw that reaches the caller, so it must stay typed too.
  it('surfaces a typed error when even the hardcoded fallback has no usable backend', async () => {
    mockGetAvailableModels.mockResolvedValue([LEGACY_HAIKU]);
    mockGetLlmByModel.mockReturnValue(null);

    const pending = OperationsModelService.getOperationsModel();

    await expect(pending).rejects.toThrow('Failed to initialize hardcoded default operations model');
    await expect(pending).rejects.toBeInstanceOf(OperationsModelUnavailableError);
  });

  // Only the no-model states are typed. A DB/network failure is not "unconfigured", and the
  // route maps the type to provider_not_configured - so it must stay the original error.
  it('rethrows a dependency failure as itself, not as the typed unavailable error', async () => {
    const dbDown = new Error('MongoNetworkError');
    mockGetEffectiveLLMApiKeys.mockRejectedValue(dbDown);
    mockGetAvailableModels.mockResolvedValue([LEGACY_HAIKU]);

    const pending = OperationsModelService.getOperationsModel();

    await expect(pending).rejects.toBe(dbDown);
    await expect(pending).rejects.not.toBeInstanceOf(OperationsModelUnavailableError);
  });
});
