import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getEffectiveLLMApiKeys: vi.fn(),
  getAvailableModels: vi.fn(),
  resolveToolAvailability: vi.fn(),
  personalSpendSince: vi.fn(),
  countTokens: vi.fn(),
  whenCatalogSeeded: vi.fn(),
  adminSettingsRepository: {},
  apiKeyRepository: {},
}));

vi.mock('@bike4mind/auth/apiKeyService', () => ({ getEffectiveLLMApiKeys: mocks.getEffectiveLLMApiKeys }));
vi.mock('@bike4mind/llm-adapters', () => ({ getAvailableModels: mocks.getAvailableModels }));
vi.mock('@bike4mind/services/llm', () => ({ resolveToolAvailability: mocks.resolveToolAvailability }));
vi.mock('@bike4mind/utils/settings', () => ({ getSettingsByNames: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  getSharedTokenizer: () => ({ countTokens: mocks.countTokens }),
}));
vi.mock('@bike4mind/database/models/billing/newAccountSpendCapAdapters', () => ({
  newAccountSpendCapAdapters: { personalSpendSince: mocks.personalSpendSince },
}));
vi.mock('@bike4mind/database', async () => {
  const { default: mongoose } = await import('mongoose');
  return {
    mongoose,
    whenCatalogSeeded: mocks.whenCatalogSeeded,
    adminSettingsRepository: mocks.adminSettingsRepository,
    apiKeyRepository: mocks.apiKeyRepository,
  };
});

import { chatCompletionWarmupSteps } from './bootWarmupSteps';

const runStep = (name: string) => {
  const step = chatCompletionWarmupSteps().find(s => s.name === name);
  if (!step) throw new Error(`no warm-up step named ${name}`);
  return step.run();
};

describe('chatCompletionWarmupSteps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getEffectiveLLMApiKeys.mockResolvedValue({ anthropic: 'admin-key' });
    mocks.getAvailableModels.mockResolvedValue([]);
    mocks.resolveToolAvailability.mockResolvedValue({});
    mocks.personalSpendSince.mockResolvedValue([]);
    mocks.countTokens.mockResolvedValue(2);
    mocks.whenCatalogSeeded.mockResolvedValue(true);
  });

  it('builds the model list from the admin key table, naming no user', async () => {
    await runStep('settings-and-models');

    expect(mocks.getEffectiveLLMApiKeys).toHaveBeenCalledWith(
      null,
      expect.objectContaining({
        db: { apiKeys: mocks.apiKeyRepository, adminSettings: mocks.adminSettingsRepository },
      })
    );
    expect(mocks.getAvailableModels).toHaveBeenCalledWith({ anthropic: 'admin-key' });
  });

  it('waits for the catalog seed before building the model list', async () => {
    let seedSettled!: (seeded: boolean) => void;
    mocks.whenCatalogSeeded.mockReturnValue(new Promise<boolean>(resolve => (seedSettled = resolve)));

    const step = runStep('settings-and-models');
    await new Promise(resolve => setImmediate(resolve));
    expect(mocks.getAvailableModels).not.toHaveBeenCalled();

    seedSettled(true);
    await step;
    expect(mocks.getAvailableModels).toHaveBeenCalledTimes(1);
  });

  it('resolves tool availability without a user', async () => {
    await runStep('tool-availability');

    expect(mocks.resolveToolAvailability).toHaveBeenCalledWith(
      undefined,
      { db: { apiKeys: mocks.apiKeyRepository, adminSettings: mocks.adminSettingsRepository } },
      { onLookupError: 'unavailable' }
    );
  });

  it('reads the last day of spend for a freshly minted id, never the same one twice', async () => {
    const before = Date.now();
    await runStep('spend-reads');
    await runStep('spend-reads');

    const [[firstId, since], [secondId]] = mocks.personalSpendSince.mock.calls;
    expect(firstId).toMatch(/^[0-9a-f]{24}$/);
    expect(secondId).not.toBe(firstId);
    expect(before - since.getTime()).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 1_000);
  });

  it('loads the shared token encoder', async () => {
    await runStep('token-encoder');

    expect(mocks.countTokens).toHaveBeenCalledTimes(1);
  });
});
