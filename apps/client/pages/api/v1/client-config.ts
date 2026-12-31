/**
 * GET /api/v1/client-config - everything an API client needs to configure itself, in one call.
 *
 * Auth mode and scopes come from `getClientConfigContract`. Every field is picked by name below;
 * nothing is copied wholesale from admin settings, so an internal setting can only reach the wire
 * if someone adds it to this file AND to ClientConfigResponseSchema. Settings are read through
 * getSettingsValue so stored overrides, defaults and the hosted `enforceCredits` lock apply exactly
 * as they do for the server-side gates.
 */

import {
  CLIENT_CONFIG_SERVER_STATUSES,
  getClientConfigContract,
  PENDING_FREE_CREDITS_TAG,
  readCheapLaneSettings,
  type ClientConfigFeatures,
  type ClientConfigResponse,
  type SettingKey,
} from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { persistedIsAdmin } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { resolvePayerWithoutSelection } from '@bike4mind/server-utils/billing/resolveRequestPayer';
import { resolveDefaultChatModel } from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import { getCallerModelList, resolveCallerDefaultModel } from '@server/utils/callerModelList';
import { CLIENT_CONFIG_FEATURE_SETTINGS, RETIRED_CLIENT_CONFIG_FEATURES } from '@server/utils/clientConfigFeatures';
import { callablePublicModels, toPublicModelWithReasoning } from '@server/utils/publicModels';
import { publicAppUrl } from '@bike4mind/server-utils/utils/validators';
import { configuredSupportEmail } from '@server/auth/blockedSignIn';
import { resolveRecommendedModelIds } from '@client/app/utils/recommendedModels';
import { Resource } from 'sst';
import { resolvePublicClientConfig } from '@server/utils/publicClientConfig';
import { toClientConfigPickerModel } from '@server/utils/clientConfigCatalog';

/**
 * A stored row that fails its schema (blank, off-list, malformed) already reads as the setting's
 * own default. Every key published here declares one, so `undefined` is a broken definition: fail
 * loudly rather than publish a hole the contract does not allow.
 */
const readSetting = <K extends SettingKey>(key: K, settings: Record<string, string>) => {
  const value = getSettingsValue(key, settings);
  if (value === undefined) throw new Error(`client-config: setting ${key} resolved to no value and has no default`);
  return value;
};

const resolveFeatures = (settings: Record<string, string>): ClientConfigFeatures => {
  const entries = Object.entries(CLIENT_CONFIG_FEATURE_SETTINGS).map(([flag, key]) => [
    flag,
    readSetting(key, settings) === true,
  ]);
  return { ...Object.fromEntries(entries), ...RETIRED_CLIENT_CONFIG_FEATURES } as ClientConfigFeatures;
};

const isServerStatus = (value: string): value is ClientConfigResponse['server']['status'] =>
  (CLIENT_CONFIG_SERVER_STATUSES as readonly string[]).includes(value);

const resolveServerStatus = (settings: Record<string, string>): ClientConfigResponse['server']['status'] => {
  const status = readSetting('serverStatus', settings);
  // getSettingsValue already reads an off-enum row as the default; this narrows the type and, should
  // the setting gain a value the wire enum lacks, reports it as not-live rather than failing the response.
  return isServerStatus(status) ? status : 'maintenance';
};

/** Mirrors when admitCheapLaneTurn (packages/server-utils/src/billing/cheapLane.ts) lets the platform pay. */
const resolveContinuesWithoutCredits = (settings: Record<string, string>): boolean => {
  const lane = readCheapLaneSettings(key => readSetting(key, settings));
  return lane.enabled && lane.outOfCreditsDailyBudgetUsd > 0 && lane.listedModels.length > 0;
};

const handler = nextRouteForContract(getClientConfigContract, {
  // Read once at client start-up; it should not spend the daily budget the real work needs.
  exemptReadsFromDailyRateLimit: true,
}).get(async (req, res) => {
  const requestedOrgId = req.validatedQuery.billing_scope === 'personal' ? null : undefined;
  const organizationId = await resolvePayerWithoutSelection(req, requestedOrgId);
  const callerOptions = { organizationId, viaApiKey: Boolean(req.apiKeyInfo) };
  const [settings, catalog, publicConfig] = await Promise.all([
    getSettingsMap({ adminSettings: adminSettingsRepository }, { logger: req.logger }),
    getCallerModelList(req.user, req.logger, callerOptions),
    resolvePublicClientConfig(req),
  ]);
  const { models } = catalog;

  const available = callablePublicModels(models)
    .map(toPublicModelWithReasoning)
    .sort((a, b) => a.id.localeCompare(b.id));
  const availableIds = new Set(available.map(model => model.id));
  const configuredDefault = readSetting('DefaultAPIModel', settings);
  // Clients need this response to start, so a failed read keeps the configured default.
  let defaultId = configuredDefault;
  try {
    const { model } = await resolveDefaultChatModel({
      configuredModel: configuredDefault,
      userId: req.user.id,
      logger: req.logger,
    });
    defaultId = await resolveCallerDefaultModel(model, req.user, req.logger, callerOptions);
  } catch (error) {
    req.logger.warn('client-config: could not resolve the default model for the caller', error);
  }

  const body: ClientConfigResponse = {
    server: {
      status: resolveServerStatus(settings),
      app_url: publicAppUrl(req),
      support_email: configuredSupportEmail() ?? null,
    },
    features: resolveFeatures(settings),
    limits: {
      max_upload_size_mb: readSetting('MaxFileSize', settings),
      credits_enforced: readSetting('enforceCredits', settings) === true,
      low_credits_threshold: readSetting('lowCreditsThreshold', settings),
      continues_without_credits:
        !persistedIsAdmin(req.user) &&
        !(req.user.tags ?? []).includes(PENDING_FREE_CREDITS_TAG) &&
        resolveContinuesWithoutCredits(settings),
    },
    models: {
      default_id: defaultId,
      recommended_ids: resolveRecommendedModelIds(readSetting('recommendedModelIds', settings), defaultId).filter(id =>
        availableIds.has(id)
      ),
      available,
    },
    public_config: publicConfig,
    transport: {
      websocket_url: Resource.websocket.url,
      sse_completions_url: process.env.CHAT_COMPLETION_PUBLIC_URL
        ? `${process.env.CHAT_COMPLETION_PUBLIC_URL.replace(/\/+$/, '')}/api/ai/v1/completions`
        : '',
    },
    catalog: {
      models: models.map(toClientConfigPickerModel),
      locked_models: catalog.lockedModels.map(toClientConfigPickerModel),
      superseded_models: catalog.supersededModels.map(model => ({
        id: model.id,
        name: model.name,
        replacement_id: model.replacementId,
        replacement_name: model.replacementName,
      })),
      model_list_revision: catalog.modelListRevision,
      catalog_unavailable: catalog.catalogUnavailable,
    },
  };

  // `available` is built from the caller's own provider keys - never cacheable by a shared cache.
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(body);
});

export default handler;

export const config = {
  api: {
    externalResolver: true,
  },
  bind: ['websocketApi'],
};
