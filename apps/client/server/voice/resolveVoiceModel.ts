import type { ModelInfo } from '@bike4mind/common';
import { apiKeyRepository, adminSettingsRepository } from '@bike4mind/database';
import {
  buildApiKeyTable,
  directTwinId,
  getAvailableModels,
  getLlmByModel,
  resolveDeprecatedModelId,
} from '@bike4mind/llm-adapters';
import type { Logger } from '@bike4mind/observability';
import { apiKeyService } from '@bike4mind/services';
import { findFallbackForMissingModel, getSettingsByNames } from '@bike4mind/utils';

/**
 * The listed, runnable route of `modelId`: the id itself, else the same model served over another
 * backend (a stage with Claude only on Bedrock lists `global.anthropic.claude-haiku-5-5`, not
 * `claude-haiku-5-5`). Null when no route of that model can run.
 */
export function pickModelRoute(
  modelId: string,
  models: ModelInfo[],
  canRun: (model: ModelInfo) => boolean
): string | null {
  const exact = models.find(m => m.id === modelId);
  if (exact && !exact.disabled && canRun(exact)) return exact.id;
  const twin = models.find(m => !m.disabled && directTwinId(m) === modelId && canRun(m));
  return twin ? twin.id : null;
}

/**
 * The model a voice call will answer with, checked against what this user can run. A default or a
 * saved preference that is not reachable degrades to another model rather than failing every turn;
 * a model an API caller named explicitly only switches route, so it is never swapped behind their back.
 */
export async function resolveVoiceModel({
  requested,
  userId,
  allowSubstitute,
  logger,
}: {
  requested: string;
  userId: string;
  allowSubstitute: boolean;
  logger: Logger;
}): Promise<string> {
  const modelId = resolveDeprecatedModelId(requested, 'voice');
  try {
    return await pickRunnableVoiceModel(modelId, userId, allowSubstitute, logger);
  } catch (err) {
    // Best effort: a failed lookup keeps the requested model, and the turn reports it if it cannot run.
    logger.warn('[voice-model] could not check the voice model; keeping it', { modelId, err });
    return modelId;
  }
}

async function pickRunnableVoiceModel(
  modelId: string,
  userId: string,
  allowSubstitute: boolean,
  logger: Logger
): Promise<string> {
  const apiKeyTable = buildApiKeyTable(
    await apiKeyService.getEffectiveLLMApiKeys(userId, {
      db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
      getSettingsByNames,
    })
  );
  const models = await getAvailableModels(apiKeyTable);
  const canRun = (m: ModelInfo) => !!getLlmByModel(apiKeyTable, { modelInfo: m, logger, endUserId: userId });

  const route = pickModelRoute(modelId, models, canRun);
  if (route) {
    if (route !== modelId) logger.info('[voice-model] using another route of the voice model', { modelId, route });
    return route;
  }
  if (!allowSubstitute) return modelId;

  const fallback = findFallbackForMissingModel(modelId, models, apiKeyTable, logger, userId);
  if (!fallback) return modelId;
  logger.warn('[voice-model] voice model unavailable; answering with a fallback', {
    modelId,
    fallback: fallback.model.id,
  });
  return fallback.model.id;
}
