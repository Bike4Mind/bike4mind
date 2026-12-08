import { timingSafeEqual } from 'node:crypto';
import { ChatModels, ModelBackend, type ModelInfo } from '@bike4mind/common';
import { buildApiKeyTable, getAvailableModels } from '@bike4mind/llm-adapters';
import { PlatformCompletionAccountingError } from '@bike4mind/services';
import * as apiKeyService from '@bike4mind/auth/apiKeyService';
import { apiKeyRepository, adminSettingsRepository } from '@bike4mind/database';
import { getSettingsByNames } from '@bike4mind/utils/settings';
import { getEffectiveApiKeyByBackend } from './operationsModelService';

export async function resolveManualActivityInsightsModel(
  suppliedKey?: string
): Promise<{ model: ModelInfo; apiKey: string }> {
  const apiKey = await getEffectiveApiKeyByBackend('system', ModelBackend.OpenAI);
  if (!apiKey) throw new PlatformCompletionAccountingError('missing_platform_key');
  if (suppliedKey !== undefined) {
    const supplied = Buffer.from(suppliedKey);
    const configured = Buffer.from(apiKey);
    if (supplied.length !== configured.length || !timingSafeEqual(supplied, configured))
      throw new PlatformCompletionAccountingError('unverified_platform_key');
  }
  const keys = await apiKeyService.getEffectiveLLMApiKeys('system', {
    db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
    getSettingsByNames,
  });
  const models = await getAvailableModels(buildApiKeyTable(keys));
  const model = models.find(
    item => item.id === ChatModels.GPT6_LUNA && item.backend === ModelBackend.OpenAI && item.type === 'text'
  );
  if (!model) throw new PlatformCompletionAccountingError('unavailable_insights_model');
  return { model, apiKey };
}
