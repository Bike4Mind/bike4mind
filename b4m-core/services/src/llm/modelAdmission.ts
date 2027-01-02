import {
  getTextModelCreditsPer1M,
  isFreeTierApiBlockedModel,
  isFreeTierExempt,
  isModelAllowedByOrgPolicy,
  MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
  ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
  type FreeTierCall,
  type FreeTierFeature,
  type FreeTierFeatureAccess,
  type FreeTierModelSet,
  type ReadOrgModelPolicy,
  resolveFreeTierModels,
  ServiceUnavailableError,
  type IAdminSettingsRepository,
  type LLMModelConfig,
  type ModelInfo,
  type ModelBackend,
  BadRequestError,
  ForbiddenError,
  isModelAccessible,
} from '@bike4mind/common';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { resolveSuccessorChain } from '@bike4mind/llm-adapters/resolveDeprecatedModel';
import { Logger } from '@bike4mind/observability';
import { aiAccessDeniedMessage, type AiAccessStateFields } from '../userService/accountState';
import { holdsPaidPlan } from './paidFeatureAdmission';

/**
 * The free-tier allowlist. `textModelsOpen` (freeTierModelGateScope "media") also admits any model the catalog
 * reports as text; only loadFreeTierAllowedModels sets it, so a plain Set keeps the all-modality gate.
 * `featureRules` holds the per-feature exceptions; read them through resolveFreeTierModels.
 * `apiBlockedModels` (freeTierApiBlockedModels) refuses API calls (isBlockedForCall) and wins over everything that
 * opens a model; resolveFreeTierModels does not carry it, so decide one call with isFreeTierModelForCall.
 */
export type FreeTierAllowedModels = FreeTierModelSet & {
  readonly featureRules?: FreeTierFeatureAccess;
  readonly apiBlockedModels?: readonly string[];
};

export type ModelAdmissionInput = {
  user: AiAccessStateFields & { isAdmin?: boolean | null; tags?: string[] | null };
  /** The llmModelConfigurations admin setting. */
  configs: LLMModelConfig[];
  getEntitlements?: () => Promise<string[]>;
  /** The resolved catalog; when given, a disabled or (credits on) unpriced text model is refused. */
  models?: ModelInfo[];
  /**
   * A model the host granted for this one turn although the plan does not include it (a free try,
   * packages/server-utils/src/billing/modelTrial.ts). Lifts only the paid-plan refusal, for exactly this id in web
   * chat; every other rule still applies. Server-set, never from a request.
   */
  grantedModelId?: string;
  /** The enforceCredits admin setting. */
  enforceCredits?: boolean;
  /**
   * The free-tier allowlist from loadFreeTierAllowedModels; undefined when the gate is off. While set,
   * a model outside it needs the PAID_PLAN_ENTITLEMENT_KEY entitlement (admins and developers exempt).
   */
  freeTierAllowedModels?: FreeTierAllowedModels;
  /** What this admission is for, so the feature's free-tier rule applies; absent uses the allowlist as is. */
  call?: FreeTierCall;
  /** Use the key's admin scope for feature rules when queued work runs under the billing owner's identity. */
  featureAdminRoleWithheld?: boolean;
  /**
   * The caller's organization policy (readOrgModelPolicy of IOrganization.modelPolicy); undefined or null is
   * unrestricted. Admins are held to it too: it is the org's compliance choice, not a platform gate.
   */
  orgModelPolicy?: ReadOrgModelPolicy;
  /** Provider evidence only: does not change catalog pricing, disabled or free-tier classification. */
  getOrgModelBackend?: (modelId: string) => ModelBackend | null | undefined;
};

/** `feature`, `viaApiKey` and `directApi` override the admission's own `call` for one check. */
export type ModelAdmissionCallOptions = FreeTierCall & {
  /** Actual provider for this call; null explicitly denotes an unrepresentable provider. */
  orgModelBackend?: ModelBackend | null;
};

export type ModelAdmission = {
  /** Throws ForbiddenError when the user's AI access is revoked, so fallback selection surfaces the real reason. */
  admits(modelId: string, options?: ModelAdmissionCallOptions): Promise<boolean>;
  /** Throws BadRequestError (disabled) or ForbiddenError (AI access revoked / not accessible / paid-only / unpriced). */
  assert(modelId: string, options?: ModelAdmissionCallOptions): Promise<void>;
};

/** The llmModelConfigurations admin setting; an unreadable or missing setting reads as no configs. */
export async function loadModelConfigurations(
  adminSettings: Pick<IAdminSettingsRepository, 'findOne'>
): Promise<LLMModelConfig[]> {
  try {
    const setting = await adminSettings.findOne({ settingName: 'llmModelConfigurations' });
    return Array.isArray(setting?.settingValue) ? (setting.settingValue as LLMModelConfig[]) : [];
  } catch (error) {
    // Fails open by product decision; the warning separates "no gates configured" from "config read failed".
    Logger.warn(
      'modelAdmission: llmModelConfigurations read failed; admitting models as if no gates are configured',
      error
    );
    return [];
  }
}

/**
 * The models a free account may call, across all modalities and in admin order, or undefined when the gate is off.
 * A read failure propagates: this gate fails closed. The Default API Model is not added (see
 * resolveCallerDefaultModel in apps/client/server/utils/callerModelList.ts).
 */
export async function loadFreeTierAllowedModels(
  adminSettings: Pick<IAdminSettingsRepository, 'findAll' | 'findBySettingNames'>
): Promise<FreeTierAllowedModels | undefined> {
  const settings = await getSettingsMap(
    { adminSettings },
    {
      names: [
        'freeTierModelGateEnabled',
        'freeTierModelGateScope',
        'freeTierAllowedModels',
        'freeTierFeatureAccess',
        'freeTierApiBlockedModels',
      ],
    }
  );
  if (getSettingsValue('freeTierModelGateEnabled', settings) !== true) return undefined;
  const allowed = new Set(getSettingsValue('freeTierAllowedModels', settings) ?? []);
  const featureRules = getSettingsValue('freeTierFeatureAccess', settings) ?? {};
  // An unreadable stored list comes back as the default one, never as an empty list.
  const apiBlockedModels = getSettingsValue('freeTierApiBlockedModels', settings) ?? [];
  return Object.assign(allowed, {
    ...(getSettingsValue('freeTierModelGateScope', settings) === 'media' && { textModelsOpen: true }),
    ...(Object.keys(featureRules).length > 0 && { featureRules }),
    ...(apiBlockedModels.length > 0 && { apiBlockedModels }),
  });
}

/** Whether an admission error is the free-tier refusal, as opposed to any other reason a model is refused. */
export function isModelRequiresSubscriptionError(error: unknown): error is ForbiddenError {
  if (!(error instanceof ForbiddenError)) return false;
  return error.additionalInfo?.errorCode === MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE;
}

/** Marks the refusal of every API key call to a feature, whatever the model, in ForbiddenError.additionalInfo.reason. */
const API_KEY_REQUIRES_SUBSCRIPTION_REASON = 'api_key_requires_subscription';

/** Whether an admission error refuses the use of an API key, so no other model would be admitted either. */
export function isApiKeyRequiresSubscriptionError(error: unknown): error is ForbiddenError {
  return (
    isModelRequiresSubscriptionError(error) && error.additionalInfo?.reason === API_KEY_REQUIRES_SUBSCRIPTION_REASON
  );
}

/**
 * Marks the refusal of one model to API calls (freeTierApiBlockedModels); another model may be admitted. Also sent
 * when no key was used: clients already branch on this value.
 */
const API_KEY_MODEL_REQUIRES_SUBSCRIPTION_REASON = 'api_key_model_requires_subscription';

/** Whether an admission error refuses this model to a free account's API calls. */
export function isApiKeyModelRequiresSubscriptionError(error: unknown): error is ForbiddenError {
  return (
    isModelRequiresSubscriptionError(error) &&
    error.additionalInfo?.reason === API_KEY_MODEL_REQUIRES_SUBSCRIPTION_REASON
  );
}

/** Marks the config-gate refusal (tags, entitlements) in ForbiddenError.additionalInfo.reason; not a wire error code. */
const MODEL_NOT_ACCESSIBLE_REASON = 'model_not_accessible';

/** Whether an admission error is the model-configuration refusal (the model is not open to this caller). */
export function isModelNotAccessibleError(error: unknown): error is ForbiddenError {
  if (!(error instanceof ForbiddenError)) return false;
  return error.additionalInfo?.reason === MODEL_NOT_ACCESSIBLE_REASON;
}

/** Whether an admission error is the organization model-policy refusal. */
export function isOrgModelNotAllowedError(error: unknown): error is ForbiddenError {
  if (!(error instanceof ForbiddenError)) return false;
  return error.additionalInfo?.errorCode === ORG_MODEL_NOT_ALLOWED_ERROR_CODE;
}

/** Moved to common so the browser can apply the same exemption; kept here for existing importers. */
export { isFreeTierExempt };

/**
 * Whether a free account may call the model: listed, or a text model while text models are open. Pass the
 * catalog entry when there is one; without it only the list counts, so an unknown model stays gated.
 */
export function isFreeTierModel(
  modelId: string,
  allowedModels: FreeTierAllowedModels,
  model?: { type: string }
): boolean {
  return allowedModels.has(modelId) || (Boolean(allowedModels.textModelsOpen) && model?.type === 'text');
}

const isBlockedForCall = (modelId: string, allowedModels: FreeTierAllowedModels, call: FreeTierCall) =>
  (call.viaApiKey === true || call.directApi === true) &&
  isFreeTierApiBlockedModel(modelId, allowedModels.apiBlockedModels ?? []);

/** isFreeTierModel under the rule for what the call is for, and the block list for an API call. */
export function isFreeTierModelForCall(
  modelId: string,
  allowedModels: FreeTierAllowedModels,
  call: FreeTierCall,
  model?: { type: string }
): boolean {
  if (isBlockedForCall(modelId, allowedModels, call)) return false;
  return isFreeTierModel(modelId, resolveFreeTierModels(allowedModels, allowedModels.featureRules, call), model);
}

/** The feature a model is called for, by catalog type; a type without one keeps the platform allowlist. */
const FEATURE_OF_MODEL_TYPE: ReadonlyMap<string, FreeTierFeature> = new Map([
  ['text', 'chat'],
  ['image', 'image'],
  ['video', 'video'],
  ['tts', 'tts'],
  ['realtime-voice', 'voiceConversation'],
]);

/** The admission's free-tier rule for a model list, where each model's type names the feature. */
export function isFreeTierListedModel(
  model: { id: string; type: string },
  allowedModels: FreeTierAllowedModels,
  { viaApiKey, directApi }: Pick<FreeTierCall, 'viaApiKey' | 'directApi'> = {}
): boolean {
  const feature = FEATURE_OF_MODEL_TYPE.get(model.type);
  // The completions endpoint serves text only; a session reaches the other model types through their own routes.
  const call = { feature, viaApiKey, directApi: directApi && feature === 'chat' };
  return isFreeTierModelForCall(model.id, allowedModels, call, model);
}

/** A text model with no usable per-token price settles at $0, so it cannot run while credits are enforced. */
export function isUnpricedTextModel(model: ModelInfo): boolean {
  return model.type === 'text' && !model.freeToRun && getTextModelCreditsPer1M(model) === null;
}

const PAID_PLAN_REFUSALS: Record<
  'model' | 'modelViaApiKey' | 'modelViaSession' | 'apiKey',
  { message: (modelId: string) => string; reason?: string }
> = {
  model: {
    message: id =>
      `Model "${id}" requires a paid plan. Upgrade your plan to use it, or choose one of the free-tier models.`,
  },
  modelViaApiKey: {
    message: id =>
      `Model "${id}" is not available to free accounts through the API. Buy any credits or upgrade your plan to use it, or choose another model.`,
    reason: API_KEY_MODEL_REQUIRES_SUBSCRIPTION_REASON,
  },
  modelViaSession: {
    message: id =>
      `Model "${id}" is not available to free accounts through the completions API, which the CLI and the Desktop app use. You can still use it in web chat. Buy any credits or upgrade your plan to use it here, or choose another model.`,
    reason: API_KEY_MODEL_REQUIRES_SUBSCRIPTION_REASON,
  },
  apiKey: {
    message: id => `Calling model "${id}" with an API key requires a paid plan. Upgrade your plan to use it.`,
    reason: API_KEY_REQUIRES_SUBSCRIPTION_REASON,
  },
};

/**
 * The single model-admission rule for every model-selection path: chat primary (ChatCompletionInvoke),
 * client and automatic fallbacks, the deprecated-id remap (ChatCompletionProcess), executeCompletion
 * (cliCompletions), the agent executor, and the routes metered by
 * packages/server-utils/src/billing/meterPlatformCompletion.ts. A model with no config entry is admitted;
 * entitlements are resolved lazily, only when they can change the outcome. A failed read yields [] for the
 * config gate; the free-tier gate answers it with a retryable ServiceUnavailableError, not an upgrade prompt.
 */
export function createModelAdmission({
  user,
  configs,
  getEntitlements,
  models,
  enforceCredits,
  freeTierAllowedModels,
  grantedModelId,
  call,
  featureAdminRoleWithheld,
  orgModelPolicy,
  getOrgModelBackend,
}: ModelAdmissionInput): ModelAdmission {
  const isAdmin = user.isAdmin || false;
  let entitlementKeys: Promise<string[]> | undefined;
  let entitlementReadFailed = false;
  const resolveEntitlements = (): Promise<string[]> =>
    (entitlementKeys ??= (getEntitlements?.() ?? Promise.resolve([])).catch(error => {
      entitlementReadFailed = true;
      Logger.warn('modelAdmission: entitlement read failed; cannot verify the plan for the free-tier gate', error);
      return [];
    }));

  /** What needs the paid plan: the model, this model through the API, or any API key call to the feature. */
  const paidPlanReason = async (
    modelId: string,
    model: ModelInfo | undefined,
    options: ModelAdmissionCallOptions | undefined
  ): Promise<keyof typeof PAID_PLAN_REFUSALS | null> => {
    if (!freeTierAllowedModels) return null;
    const feature = options?.feature ?? call?.feature;
    const viaApiKey = options?.viaApiKey ?? call?.viaApiKey;
    const directApi = options?.directApi ?? call?.directApi;
    if (grantedModelId === modelId && feature === 'chat' && viaApiKey !== true) return null;
    const { featureRules } = freeTierAllowedModels;
    const rule = feature ? featureRules?.[feature] : undefined;
    const keysRefused = viaApiKey === true && rule?.allowApiKey === false;
    const modelBlocked = isBlockedForCall(modelId, freeTierAllowedModels, { viaApiKey, directApi });
    const useKeyRole =
      featureAdminRoleWithheld && viaApiKey && (keysRefused || modelBlocked || Array.isArray(rule?.models));
    if (isFreeTierExempt(useKeyRole ? { tags: user.tags } : user)) return null;

    if (isFreeTierModelForCall(modelId, freeTierAllowedModels, { feature, viaApiKey, directApi }, model)) return null;
    if (holdsPaidPlan(await resolveEntitlements())) return null;
    if (keysRefused) return 'apiKey';
    if (!modelBlocked) return 'model';
    if (viaApiKey) return 'modelViaApiKey';
    // The session message points at web chat, so it is only for a model that is open there.
    return isFreeTierModelForCall(modelId, freeTierAllowedModels, { feature }, model) ? 'modelViaSession' : 'model';
  };

  const assertAiAccess = (): void => {
    const message = aiAccessDeniedMessage(user);
    if (message) throw new ForbiddenError(message);
  };

  const refusal = async (modelId: string, options?: ModelAdmissionCallOptions): Promise<Error | null> => {
    const model = models?.find(m => m.id === modelId);
    if (model?.disabled) {
      return new BadRequestError(
        `Model "${model.id}" is currently unavailable${model.disabledReason ? `: ${model.disabledReason}` : ''}`
      );
    }
    const trustedBackend =
      options?.orgModelBackend === undefined ? getOrgModelBackend?.(modelId) : options.orgModelBackend;
    const backend = trustedBackend === undefined ? model?.backend : trustedBackend;
    if (orgModelPolicy && !isModelAllowedByOrgPolicy(orgModelPolicy, { id: modelId, backend }, resolveSuccessorChain)) {
      return new ForbiddenError(`Model "${modelId}" is not allowed by your organization`, {
        errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
      });
    }
    const config = configs.find(c => c.id === modelId);
    if (config) {
      const needsEntitlements = !isAdmin && (config.allowedEntitlements?.length ?? 0) > 0;
      const keys = needsEntitlements ? await resolveEntitlements() : [];
      if (!isModelAccessible(config, user.tags || [], isAdmin, keys)) {
        return new ForbiddenError(`Model "${modelId}" is not accessible and no fallback available`, {
          reason: MODEL_NOT_ACCESSIBLE_REASON,
        });
      }
    }
    const paidFor = await paidPlanReason(modelId, model, options);
    if (paidFor) {
      if (entitlementReadFailed) {
        return new ServiceUnavailableError(`Could not verify your plan for model "${modelId}". Please try again.`);
      }
      const { message, reason } = PAID_PLAN_REFUSALS[paidFor];
      return new ForbiddenError(message(modelId), {
        errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
        ...(reason && { reason }),
      });
    }
    if (enforceCredits && model && isUnpricedTextModel(model)) {
      return new ForbiddenError(`Model "${modelId}" has no price configured and cannot be used`);
    }
    return null;
  };

  return {
    async admits(modelId, options) {
      assertAiAccess();
      return (await refusal(modelId, options)) === null;
    },
    async assert(modelId, options) {
      assertAiAccess();
      const error = await refusal(modelId, options);
      if (error) throw error;
    },
  };
}
