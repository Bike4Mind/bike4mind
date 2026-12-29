import type { Request } from 'express';
import type { IDataLakeDocument, ModelInfo } from '@bike4mind/common';
import * as apiKeyService from '@bike4mind/auth/apiKeyService';
import { apiKeyRepository } from '@bike4mind/database/models/auth/ApiKeyModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { buildApiKeyTable, getAvailableModels } from '@bike4mind/llm-adapters';
import { createModelAdmission } from '@bike4mind/server-utils/billing/modelAdmission';
import { resolveRequestBillingOrgId } from '@bike4mind/server-utils/billing/reserveRequestCredits';
import { dataLakeService } from '@bike4mind/services';
import { getSettingsByNames } from '@bike4mind/utils/settings';

/**
 * Applies the model rules for API key calls to the relevance judge a caller picks. Checked when a config is
 * written as well as when a run starts, because a scheduled run has no caller to check. No model means the
 * platform default, and a session picks from a list that is already filtered.
 * The plan checked is the caller's, not the lake owner's, although the owner pays for the run.
 */
export async function assertJudgeModelAllowed(
  req: Request,
  lake: IDataLakeDocument,
  model: string | null | undefined
): Promise<void> {
  if (!model || !req.apiKeyInfo) return;
  const admission = await createModelAdmission(req.user!, await loadJudgeCatalog(lake), false, {
    feature: 'chat',
    viaApiKey: Boolean(req.apiKeyInfo),
    organizationId: resolveRequestBillingOrgId(req),
  });
  await admission.assert(model);
}

/**
 * The models a run on this lake can pick from, by the same keys as runLakeResearch in apps/workers: the lake
 * owner's, or the platform's. Admission needs it to know a model is a text model, which the media-only
 * free-tier gate leaves open. A disabled model is not refused here: the run replaces it with the default.
 */
async function loadJudgeCatalog(lake: IDataLakeDocument): Promise<ModelInfo[]> {
  const keys = await apiKeyService.getEffectiveLLMApiKeys(
    dataLakeService.isPlatformLake(lake) ? null : lake.createdByUserId,
    { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames }
  );
  const models = await getAvailableModels(buildApiKeyTable(keys));
  return models.map(model => ({ ...model, disabled: false }));
}
