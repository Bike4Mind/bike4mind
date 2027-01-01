import {
  buildApiKeyTable,
  getAvailableModels,
  getSupersededModels,
  resolveSuccessorChain,
} from '@bike4mind/llm-adapters';
import * as apiKeyService from '@bike4mind/auth/apiKeyService';
import {
  createModelAdmission,
  type FreeTierAllowedModels,
  isFreeTierExempt,
  isFreeTierListedModel,
  isFreeTierModelForCall,
  isUnpricedTextModel,
  loadFreeTierAllowedModels,
  loadModelConfigurations,
} from '@bike4mind/services/llm/modelAdmission';
import { apiKeyRepository } from '@bike4mind/database/models/auth/ApiKeyModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { getSettingsByNames, getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import {
  getImageModelCapabilities,
  isImageModel,
  isModelAllowedByOrgPolicy,
  isModelDeprecated,
  MODEL_LIST_REVISION_CACHE_KEY,
  modelListRevisionOf,
  PAID_PLAN_ENTITLEMENT_KEY,
  readOrgModelPolicy,
  resolveFreeTierModels,
  type FreeTierCall,
  type ReadOrgModelPolicy,
  type IUserDocument,
  type ModelAccessLock,
  type ModelInfo,
  type SupersededModelInfo,
} from '@bike4mind/common';
import { getUserEntitlements, toEntitlementUser } from '@bike4mind/server-utils/entitlements/index';
import { Logger } from '@bike4mind/observability';
import { CacheKeys } from '@server/utils/cacheKeys';
import { modelCatalogListingOptions } from '@server/utils/modelCatalogOptions';

/**
 * The models one caller can use, shared by `GET /api/models` (internal shape, SPA + CLI) and
 * `GET /api/v1/models` (public projection) so the two can never disagree on which models exist.
 */
type CatalogModelList = {
  models: ModelInfo[];
  supersededModels: SupersededModelInfo[];
  /**
   * The model-list revision the list was built under (modelListRevision.ts in server-utils), null before
   * the first bump or when catalogUnavailable. A tab compares it with the revision its adminsettings
   * subscription pushes.
   */
  modelListRevision: string | null;
  /** The catalog or price overlay could not be read: an adapter-table fallback the client refetches soon. */
  catalogUnavailable: boolean;
};

/**
 * `lockedModels`: models the caller sees but cannot select (see ModelInfo.access): paid-only ones on a free
 * account, and ones the organization's model policy does not allow.
 */
export type CallerModelList = CatalogModelList & { lockedModels: ModelInfo[] };

const PAID_PLAN_LOCK: ModelAccessLock = { locked: true, reason: 'requires_paid_plan' };
const ORG_POLICY_LOCK: ModelAccessLock = { locked: true, reason: 'org_policy' };

export type CallerModelListOptions = {
  /** The org whose model policy applies; validated by the caller (membership or org-billed key). */
  organizationId?: string | null;
  /** Whether the request authenticated with an API key, which a feature's free-tier rule may refuse. */
  viaApiKey?: boolean;
  /** Whether the caller's client chats through the completions endpoint (the device-flow clients). */
  directApi?: boolean;
};

// Short floor for cross-tab / fresh page loads. The dominant repeat-open case is
// already absorbed by useModelInfo's 1h client staleTime; this just bounds how
// often the multi-backend fan-out runs server-side.
const MODELS_CACHE_TTL_MS = 60_000;

// Cache identity for a caller with no session. Distinct from any real user id and
// from the ids system callers use, so an anonymous page load can never be served
// a list assembled from someone else's keys.
const ANONYMOUS_CACHE_ID = 'anonymous';

// Self-hosted `local-image/*` checkpoints are discovered at runtime and carry no known rules.
function withImageCapabilities(model: ModelInfo): ModelInfo {
  if (!isImageModel(model.id)) return model;
  return { ...model, image: getImageModelCapabilities(model.id) };
}

async function buildCallerModelList(
  userId: string | null,
  enforceCredits: boolean,
  modelListRevision: string | null
): Promise<CatalogModelList> {
  const dbAdapters = { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames };
  const coreKeys = await apiKeyService.getEffectiveLLMApiKeys(userId, dbAdapters);

  // Keyed by ModelBackend, which is what the shared listing gate reads. Built by
  // the shared helper rather than a literal here: this list is the picker, so a
  // provider missing from the table is a provider no user can select.
  const apiKeys = buildApiKeyTable(coreKeys);

  let catalogUnavailable = false;
  const listedModels = await getAvailableModels(apiKeys, {
    ...modelCatalogListingOptions(),
    ...(modelListRevision ? { catalogRevision: modelListRevision } : {}),
    onCatalogUnavailable: () => {
      catalogUnavailable = true;
    },
  });
  // Same rule createModelAdmission refuses at call time (llm/modelAdmission.ts): with credits on,
  // an unpriced text model settles at $0, so the picker must not offer it either.
  const offered = enforceCredits ? listedModels.filter(model => !isUnpricedTextModel(model)) : listedModels;
  const models = offered.map(withImageCapabilities);

  // Superseded pins the client can offer to upgrade, resolved by llm-adapters
  // through the same catalog-overlay-then-static-map chain a pinned request takes.
  // Reads the fan-out getAvailableModels just did, so it costs no extra work.
  return {
    models,
    supersededModels: getSupersededModels(offered),
    // A fallback may lack the very model the revision announced, so it must not pass for that revision.
    modelListRevision: catalogUnavailable ? null : modelListRevision,
    catalogUnavailable,
  };
}

// Fails closed to "free" for the listing: a failed subscription read must not 500 the picker.
async function holdsPaidPlan(user: IUserDocument): Promise<boolean> {
  try {
    return (await getUserEntitlements(toEntitlementUser(user))).includes(PAID_PLAN_ENTITLEMENT_KEY);
  } catch (error) {
    Logger.globalInstance.warn('callerModelList: entitlement read failed; listing free-tier models only', { error });
    return false;
  }
}

/**
 * Same free-tier rule createModelAdmission refuses at call time (llm/modelAdmission.ts), for the feature each
 * model's type is called for, applied after the cache so a plan change or a gate toggle shows on the next load.
 * Paid-only models move from `models` to `lockedModels`; disabled and retired ones are dropped, since no upgrade
 * unlocks them. An anonymous caller is left unfiltered: it cannot call a model, so this list is not a gate for it.
 * A failed allowlist read also lists unfiltered: the picker is not the gate, call-time admission still enforces.
 */
async function withoutPaidOnlyModels(
  list: CatalogModelList,
  user: IUserDocument | null,
  call: Pick<CallerModelListOptions, 'viaApiKey' | 'directApi'>
): Promise<CallerModelList> {
  const unfiltered = { ...list, lockedModels: [] };
  if (!user || isFreeTierExempt(user)) return unfiltered;
  let allowedModels: FreeTierAllowedModels | undefined;
  try {
    allowedModels = await loadFreeTierAllowedModels(adminSettingsRepository);
  } catch (error) {
    Logger.globalInstance.warn('callerModelList: free-tier allowlist read failed; listing unfiltered', { error });
    return unfiltered;
  }
  if (!allowedModels) return unfiltered;
  if (await holdsPaidPlan(user)) return unfiltered;
  const models: ModelInfo[] = [];
  const lockedModels: ModelInfo[] = [];
  for (const model of list.models) {
    if (isFreeTierListedModel(model, allowedModels, call)) {
      models.push(model);
      continue;
    }
    if (model.disabled || isModelDeprecated(model)) continue;
    const freeInWebChat = isFreeTierListedModel(model, allowedModels, {});
    lockedModels.push({ ...model, access: freeInWebChat ? { ...PAID_PLAN_LOCK, freeInWebChat } : PAID_PLAN_LOCK });
  }
  const offeredIds = new Set<string>(models.map(model => model.id));
  // An upgrade offer pointing at a paid-only model would only lead to a refusal.
  return {
    ...list,
    models,
    supersededModels: list.supersededModels.filter(entry => offeredIds.has(entry.replacementId)),
    lockedModels,
  };
}

/**
 * The model for a request that names none. Under an org model policy, a default the org does not allow gives
 * way to the first allowed text model the caller can use. A free account whose default is paid-only (not listed, and
 * not a text model while text models are open) or blocked for API key calls starts on the first allowlisted text
 * model, in admin order, that admission accepts. Read failures propagate, as they do at call time.
 */
export async function resolveCallerDefaultModel(
  defaultModel: string,
  user: IUserDocument,
  logger: { log: (message: string) => void },
  opts: CallerModelListOptions = {}
): Promise<string> {
  const context = createDefaultResolutionContext(user, logger, opts.viaApiKey);
  const freeTierDefault = await resolveFreeTierDefaultModel(defaultModel, user, context);
  const policy = await loadOrgModelPolicy(opts.organizationId);
  if (policy === null) return freeTierDefault;
  const {
    list: { models },
  } = await context.catalog();
  const admission = await context.admission(policy);
  if (models.some(model => model.id === freeTierDefault) && (await admission.admits(freeTierDefault))) {
    return freeTierDefault;
  }
  for (const model of models) {
    if (model.type === 'text' && (await admission.admits(model.id))) return model.id;
  }
  // Preserve the original refusal path when no candidate passes all execution gates.
  return freeTierDefault;
}

function createDefaultResolutionContext(
  user: IUserDocument,
  logger: { log: (message: string) => void },
  viaApiKey?: boolean
) {
  const call: FreeTierCall = { feature: 'chat', viaApiKey };
  let catalogPromise: Promise<{ list: CatalogModelList; enforceCredits: boolean }> | undefined;
  let freeTierPromise: ReturnType<typeof loadFreeTierAllowedModels> | undefined;
  let entitlementsPromise: Promise<string[]> | undefined;
  let configurationsPromise: ReturnType<typeof loadModelConfigurations> | undefined;
  const catalog = () =>
    (catalogPromise ??= (async () => {
      const enforceCredits = await readEnforceCredits();
      return { list: await getCachedCallerModelList(user.id, logger, enforceCredits), enforceCredits };
    })());
  const freeTier = () =>
    (freeTierPromise ??= isFreeTierExempt(user)
      ? Promise.resolve(undefined)
      : loadFreeTierAllowedModels(adminSettingsRepository));
  const entitlements = () => (entitlementsPromise ??= getUserEntitlements(toEntitlementUser(user)));
  const admission = async (policy: ReadOrgModelPolicy) => {
    const [{ list, enforceCredits }, allowedModels, configurations] = await Promise.all([
      catalog(),
      freeTier(),
      (configurationsPromise ??= loadModelConfigurations(adminSettingsRepository)),
    ]);
    return createModelAdmission({
      user,
      configs: configurations,
      models: list.models,
      enforceCredits,
      freeTierAllowedModels: allowedModels,
      call: { feature: 'chat', viaApiKey },
      getEntitlements: entitlements,
      orgModelPolicy: policy,
    });
  };
  return { call, catalog, freeTier, entitlements, admission };
}

async function resolveFreeTierDefaultModel(
  defaultModel: string,
  user: IUserDocument,
  context: ReturnType<typeof createDefaultResolutionContext>
): Promise<string> {
  if (isFreeTierExempt(user)) return defaultModel;
  const { call } = context;
  const allowedModels = await context.freeTier();
  if (!allowedModels || isFreeTierModelForCall(defaultModel, allowedModels, call)) return defaultModel;
  const entitlements = await context.entitlements();
  if (entitlements.includes(PAID_PLAN_ENTITLEMENT_KEY)) return defaultModel;
  const {
    list: { models },
  } = await context.catalog();
  const defaultModelInfo = models.find(model => model.id === defaultModel);
  if (isFreeTierModelForCall(defaultModel, allowedModels, call, defaultModelInfo)) return defaultModel;
  const admission = await context.admission(null);
  for (const id of resolveFreeTierModels(allowedModels, allowedModels.featureRules, call)) {
    if (models.some(model => model.id === id && model.type === 'text') && (await admission.admits(id))) return id;
  }
  // Every listed model can be blocked for API calls while text models are open, so an unlisted one may still pass.
  if (allowedModels.textModelsOpen) {
    for (const model of models) {
      if (model.type === 'text' && (await admission.admits(model.id))) return model.id;
    }
  }
  return defaultModel;
}

async function loadOrgModelPolicy(organizationId: string | null | undefined): Promise<ReadOrgModelPolicy> {
  if (!organizationId) return null;
  const org = await organizationRepository.findById(organizationId);
  return readOrgModelPolicy(org?.modelPolicy);
}

/**
 * Same org rule createModelAdmission refuses at call time, applied after the cache (which stays per user,
 * org-agnostic). A disallowed model moves to `lockedModels` as org_policy, overriding a paid-plan lock,
 * since an upgrade would not unlock it.
 */
function withOrgPolicy(list: CallerModelList, policy: ReadOrgModelPolicy): CallerModelList {
  if (policy === null) return list;
  const models: ModelInfo[] = [];
  const orgLocked: ModelInfo[] = [];
  for (const model of list.models) {
    if (isModelAllowedByOrgPolicy(policy, model, resolveSuccessorChain)) models.push(model);
    else if (!model.disabled && !isModelDeprecated(model)) orgLocked.push({ ...model, access: ORG_POLICY_LOCK });
  }
  const lockedModels = list.lockedModels.map(model =>
    isModelAllowedByOrgPolicy(policy, model, resolveSuccessorChain) ? model : { ...model, access: ORG_POLICY_LOCK }
  );
  const offeredIds = new Set<string>(models.map(model => model.id));
  return {
    ...list,
    models,
    supersededModels: list.supersededModels.filter(entry => offeredIds.has(entry.replacementId)),
    lockedModels: [...lockedModels, ...orgLocked],
  };
}

export async function getCallerModelList(
  user: IUserDocument | null,
  logger: { log: (message: string) => void },
  opts: CallerModelListOptions = {}
): Promise<CallerModelList> {
  const [cached, policy] = await Promise.all([
    getCachedCallerModelList(user?.id ?? null, logger),
    loadOrgModelPolicy(opts.organizationId),
  ]);
  return withOrgPolicy(await withoutPaidOnlyModels(cached, user, opts), policy);
}

async function getCachedCallerModelList(
  userId: string | null,
  logger: { log: (message: string) => void },
  preloadedEnforceCredits?: boolean
): Promise<CatalogModelList> {
  const enforceCredits = preloadedEnforceCredits === undefined ? await readEnforceCredits() : preloadedEnforceCredits;
  // The flag is in the key so toggling enforceCredits takes effect immediately, not after the TTL.
  const cacheKey = `${CacheKeys.modelList(userId ?? ANONYMOUS_CACHE_ID)}:credits-${enforceCredits ? 'on' : 'off'}`;

  // The entry and the revision it must match come back from one query, so checking it adds no round trip.
  const docs = await cacheRepository.find({ key: { $in: [cacheKey, MODEL_LIST_REVISION_CACHE_KEY] } });
  const modelListRevision = modelListRevisionOf(docs.find(doc => doc.key === MODEL_LIST_REVISION_CACHE_KEY));
  const cached = docs.find(doc => doc.key === cacheKey)?.result as Partial<CatalogModelList> | undefined;
  // An entry written before revisions existed carries none, which matches only while none has been bumped.
  if (cached?.models && (cached.modelListRevision ?? null) === modelListRevision) {
    logger.log(`Cache hit for key: ${cacheKey}`);
    return {
      models: cached.models,
      supersededModels: cached.supersededModels ?? [],
      modelListRevision,
      catalogUnavailable: false,
    };
  }

  logger.log(`Cache ${cached ? 'stale (model list revision moved)' : 'miss'} for key: ${cacheKey}`);
  const payload = await buildCallerModelList(userId, enforceCredits, modelListRevision);

  // Don't cache an empty result. If every backend timed out (network blip, all
  // providers slow at once), caching `{ models: [] }` for 60s would hide healthy
  // backends from the next request until expiry. An adapter-table fallback is
  // skipped for the same reason.
  //
  // INVARIANT: this function is the only writer of `model-list:*`. The entries
  // are per-caller views built from that caller's keys, so background jobs (model
  // discovery included) must never populate them; they invalidate every entry at
  // once through bumpModelListRevision.
  if (payload.models.length > 0 && !payload.catalogUnavailable) {
    await cacheRepository.createOrUpdate({
      key: cacheKey,
      result: payload,
      expiresAt: new Date(Date.now() + MODELS_CACHE_TTL_MS),
    });
  }

  return payload;
}

async function readEnforceCredits(): Promise<boolean> {
  const settings = await getSettingsMap({ adminSettings: adminSettingsRepository }, { names: ['enforceCredits'] });
  return Boolean(getSettingsValue('enforceCredits', settings));
}
