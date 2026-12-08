import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatModels, ModelBackend } from '@bike4mind/common';
const h = vi.hoisted(() => ({ key: vi.fn(), keys: vi.fn(), models: vi.fn(), build: vi.fn() }));
vi.mock('@bike4mind/services', async () => import('../../../../b4m-core/services/src/billing/platformCompletionMeter'));
vi.mock('./operationsModelService', () => ({ getEffectiveApiKeyByBackend: h.key }));
vi.mock('@bike4mind/auth/apiKeyService', () => ({ getEffectiveLLMApiKeys: h.keys }));
vi.mock('@bike4mind/llm-adapters', () => ({ getAvailableModels: h.models, buildApiKeyTable: h.build }));
vi.mock('@bike4mind/database', () => ({ apiKeyRepository: {}, adminSettingsRepository: {} }));
import { resolveManualActivityInsightsModel } from './activityInsightsManual';
const model = { id: ChatModels.GPT6_LUNA, backend: ModelBackend.OpenAI, type: 'text' };
beforeEach(() => {
  vi.clearAllMocks();
  h.key.mockResolvedValue('configured-system-key');
  h.keys.mockResolvedValue({ openai: 'configured-system-key' });
  h.build.mockImplementation(keys => keys);
  h.models.mockResolvedValue([model]);
});
describe('manual activity credential provenance', () => {
  it.each([undefined, 'configured-system-key'])('uses only a resolved system OpenAI key (%s)', async supplied => {
    expect(await resolveManualActivityInsightsModel(supplied)).toEqual({ model, apiKey: 'configured-system-key' });
    expect(h.key).toHaveBeenCalledWith('system', ModelBackend.OpenAI);
    expect(h.keys.mock.calls[0][0]).toBe('system');
  });
  it.each(['unknown-key', '', 'configured-system-keX'])(
    'rejects an unknown supplied key before model/provider dispatch (%s)',
    async supplied => {
      await expect(resolveManualActivityInsightsModel(supplied)).rejects.toMatchObject({
        reason: 'unverified_platform_key',
      });
      expect(h.models).not.toHaveBeenCalled();
      expect(h.keys).not.toHaveBeenCalled();
    }
  );
  it('rejects missing configured keys instead of treating a supplied key as platform-owned', async () => {
    h.key.mockResolvedValue(null);
    await expect(resolveManualActivityInsightsModel('unknown')).rejects.toMatchObject({
      reason: 'missing_platform_key',
    });
    expect(h.models).not.toHaveBeenCalled();
  });
  it('does not substitute a different provider or model for the legacy OpenAI caller', async () => {
    h.models.mockResolvedValue([
      { ...model, backend: ModelBackend.Gemini },
      { ...model, id: ChatModels.GPT4o_MINI },
    ]);
    await expect(resolveManualActivityInsightsModel()).rejects.toMatchObject({ reason: 'unavailable_insights_model' });
  });
});
