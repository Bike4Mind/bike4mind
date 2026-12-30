import {
  ApiKeyType,
  IAdminSettings,
  IAdminSettingsRepository,
  IApiKeyDocument,
  isPlaceholderApiKey,
  type UsageKeySource,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import {
  getApiKey,
  GetApiKeyAdapters,
  GetApiKeyParamters,
  getMultipleApiKeys,
  GetMultipleApiKeysAdapters,
} from './get';

// Map providers to their admin-configured fallback key setting names
const DEMO_KEY_MAP: Partial<Record<ApiKeyType, IAdminSettings['settingName']>> = {
  [ApiKeyType.openai]: 'openaiDemoKey',
  [ApiKeyType.anthropic]: 'anthropicDemoKey',
  [ApiKeyType.gemini]: 'geminiDemoKey',
  [ApiKeyType.xai]: 'xaiApiKey',
  [ApiKeyType.kimi]: 'moonshotApiKey',
  [ApiKeyType.deepseek]: 'deepseekApiKey',
  [ApiKeyType.bfl]: 'bflApiKey',
  [ApiKeyType.voyageai]: 'voyageApiKey',
  [ApiKeyType.typesafe]: 'typesafeApiKey',
  [ApiKeyType.subq]: 'subqApiKey',
  // Admin-provisioned ElevenLabs key powers TTS for all users (same key the
  // Voice v2 sessions use), so no per-user key is required - matching how every
  // other provider falls back to its admin key.
  [ApiKeyType.elevenlabs]: 'elevenLabsServerApiKey',
};

/**
 * Self-host .env fallback per provider, mirroring the one getEffectiveLLMApiKeys applies
 * below. MUST STAY IN SYNC with it: the two resolvers answer for the same provider on
 * different paths - listing and the image queue handler read getEffectiveLLMApiKeys, the
 * chat image_generation tool reads getEffectiveApiKey - so a provider only one of them
 * resolves shows its models in the picker and then refuses to run them.
 */
const ENV_KEY_MAP: Partial<Record<ApiKeyType, string>> = {
  [ApiKeyType.openai]: 'OPENAI_API_KEY',
  [ApiKeyType.anthropic]: 'ANTHROPIC_API_KEY',
  [ApiKeyType.gemini]: 'GEMINI_API_KEY',
  [ApiKeyType.bfl]: 'BFL_API_KEY',
  [ApiKeyType.xai]: 'XAI_API_KEY',
  [ApiKeyType.kimi]: 'MOONSHOT_API_KEY',
  [ApiKeyType.deepseek]: 'DEEPSEEK_API_KEY',
  [ApiKeyType.typesafe]: 'TYPESAFE_API_KEY',
  [ApiKeyType.subq]: 'SUBQ_API_KEY',
};

// Base type - used by getEffectiveApiKey (~15 callers, unchanged contract)
export type GetEffectiveApiKeyAdapters = GetApiKeyAdapters &
  GetMultipleApiKeysAdapters & {
    db: {
      adminSettings: IAdminSettingsRepository;
    };
  };

// Extended type - used ONLY by getEffectiveLLMApiKeys (~40 callers)
export type GetEffectiveLLMApiKeysAdapters = GetEffectiveApiKeyAdapters & {
  getSettingsByNames: (
    names: Parameters<IAdminSettingsRepository['findBySettingNames']>[0],
    db: { adminSettings: Pick<IAdminSettingsRepository, 'findBySettingNames' | 'findAll'> },
    options?: { logger?: Logger; skipCache?: boolean }
  ) => Promise<Record<string, string | null>>;
};

// Self-host: fall back to a provider value from the environment (.env.selfhost)
// when no admin setting is stored. Trimmed so a whitespace-only value stays
// "unset" instead of enabling the feature. Only returns a value when
// B4M_SELF_HOST=true. Shared by getEffectiveLLMApiKeys and the search/scrape
// config getters below so the self-host fallback rule stays in one place.
export const envKey = (name: string): string | null =>
  (process.env.B4M_SELF_HOST === 'true' && process.env[name]?.trim()) || null;

/** What getEffectiveLLMApiKeys returns in place of a user's own key once it has expired. */
export const EXPIRED_API_KEY = 'expired';

/**
 * The trimmed key when `value` is a usable credential, else null: absent, blank, the expired marker
 * and any recognized placeholder are not credentials. The one predicate for "can this go upstream".
 */
export const usableApiKey = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === EXPIRED_API_KEY || isPlaceholderApiKey(trimmed)) return null;
  return trimmed;
};

export const getSerperKey = async (adapters: GetEffectiveApiKeyAdapters) => {
  const { db } = adapters;
  const settings = await db.adminSettings.findBySettingName('SerperKey');
  return settings?.settingValue;
};

// Base URL of an admin- or env-configured SearXNG instance for local web search,
// or null when unconfigured. Consumed by resolveWebSearchProvider (services).
//
// SEARXNG_BASE_URL skips envKey's B4M_SELF_HOST gate because SearXNG is the first sidecar also
// deployed into hosted infra (infra/searxng.ts), which never sets B4M_SELF_HOST.
export const getSearxngUrl = async (adapters: GetEffectiveApiKeyAdapters): Promise<string | null> => {
  const { db } = adapters;
  const settings = await db.adminSettings.findBySettingName('SearxngUrl');
  return settings?.settingValue?.trim() || process.env.SEARXNG_BASE_URL?.trim() || null;
};

// Admin's chosen web-search provider ('auto' | 'serpapi' | 'searxng'), or null
// when unset (the resolver treats null as 'auto').
export const getWebSearchProviderSetting = async (adapters: GetEffectiveApiKeyAdapters): Promise<string | null> => {
  const { db } = adapters;
  const settings = await db.adminSettings.findBySettingName('WebSearchProvider');
  return settings?.settingValue?.trim() || null;
};

export interface FirecrawlConfig {
  apiKey?: string;
  apiUrl?: string;
}

// Resolve Firecrawl config: admin settings first, then the self-host env fallback. A custom apiUrl
// (self-hosted Firecrawl) is enough on its own - firecrawl-js runs keyless against a non-cloud URL.
export const getFirecrawlConfig = async (adapters: GetEffectiveApiKeyAdapters): Promise<FirecrawlConfig> => {
  const { db } = adapters;
  const [keySetting, urlSetting] = await Promise.all([
    db.adminSettings.findBySettingName('FirecrawlApiKey'),
    db.adminSettings.findBySettingName('FirecrawlApiUrl'),
  ]);
  return {
    apiKey: keySetting?.settingValue?.trim() || envKey('FIRECRAWL_API_KEY') || undefined,
    apiUrl: urlSetting?.settingValue?.trim() || envKey('FIRECRAWL_API_URL') || undefined,
  };
};

export const getOpenWeatherKey = async (adapters: GetEffectiveApiKeyAdapters) => {
  const { db } = adapters;
  const settings = await db.adminSettings.findBySettingName('OpenWeatherKey');
  return settings?.settingValue;
};

export const getWolframAlphaKey = async (adapters: GetEffectiveApiKeyAdapters) => {
  const { db } = adapters;
  const settings = await db.adminSettings.findBySettingName('WolframAlphaKey');
  return settings?.settingValue;
};

export const getFmpApiKey = async (adapters: GetEffectiveApiKeyAdapters) => {
  const { db } = adapters;
  const settings = await db.adminSettings.findBySettingName('FmpApiKey');
  return settings?.settingValue;
};

/** A resolved provider key and whose it is: the caller's own stored key, or the platform's (admin setting or self-host env). */
export type EffectiveApiKey = { key: string; source: UsageKeySource };

/**
 * getEffectiveApiKey, also reporting whether the key is the user's own or the platform's, so a
 * usage record can tell platform-quota consumption apart from calls billed to a user's own account.
 */
export const getEffectiveApiKeyWithSource = async (
  userId: string,
  params: GetApiKeyParamters,
  adapters: GetEffectiveApiKeyAdapters
): Promise<EffectiveApiKey | undefined> => {
  const { db } = adapters;
  const userKey = (await getApiKey(userId, params, adapters))?.apiKey;
  if (userKey) return { key: userKey, source: 'user' };

  const demoKeyName = params.demoKeyName || DEMO_KEY_MAP[params.type as keyof typeof DEMO_KEY_MAP];
  if (demoKeyName) {
    const settings = await db.adminSettings.findBySettingName(demoKeyName as IAdminSettings['settingName']);
    if (settings?.settingValue) return { key: settings.settingValue, source: 'platform' };
  }

  // envKey only answers under B4M_SELF_HOST, so hosted resolution is unchanged.
  const envName = ENV_KEY_MAP[params.type as keyof typeof ENV_KEY_MAP];
  const selfHostKey = envName ? envKey(envName) : null;
  return selfHostKey ? { key: selfHostKey, source: 'platform' } : undefined;
};

export const getEffectiveApiKey = async (
  userId: string,
  params: GetApiKeyParamters,
  adapters: GetEffectiveApiKeyAdapters
): Promise<string | undefined> => (await getEffectiveApiKeyWithSource(userId, params, adapters))?.key;

export interface SharedAdminKeyProviders {
  openai: boolean;
  anthropic: boolean;
}

// Side channel so the returned key object stays exactly as before for every caller.
const sharedAdminKeySources = new WeakMap<object, SharedAdminKeyProviders>();

/**
 * For a result of getEffectiveLLMApiKeys: which providers resolved to the shared admin-setting
 * key (not a user's own key, not 'expired', not a self-host env key). Undefined for any other object.
 */
export const sharedAdminKeyProviders = (keys: object): SharedAdminKeyProviders | undefined =>
  sharedAdminKeySources.get(keys);

/** Providers getEffectiveLLMApiKeys can resolve from a user's own saved key. */
export type UserKeyProvider =
  'openai' | 'anthropic' | 'gemini' | 'bfl' | 'xai' | 'kimi' | 'deepseek' | 'voyageai' | 'typesafe' | 'subq';

// Side channel like sharedAdminKeySources, so the returned key object keeps its shape.
const userKeySources = new WeakMap<object, ReadonlySet<UserKeyProvider>>();

/**
 * For a result of getEffectiveLLMApiKeys: which providers resolved to the user's own saved key
 * (including an expired one), as opposed to a platform admin-setting or self-host env key. Lets a
 * caller tell a provider rejecting the user's key (user-side) from one rejecting ours (outage).
 * Empty for any other object.
 */
export const userKeyProviders = (keys: object): ReadonlySet<UserKeyProvider> => userKeySources.get(keys) ?? new Set();

export const getEffectiveLLMApiKeys = async (
  userId: string | null,
  adapters: GetEffectiveLLMApiKeysAdapters,
  options?: {
    logger?: Logger;
    /** Read admin settings past the process-wide settings cache (see getSettingsByNames). */
    skipCache?: boolean;
  }
) => {
  const { db } = adapters;
  const logger = options?.logger;

  const apiKeyFetchStartTime = Date.now();

  // Fetch all admin settings names (needed for both paths)
  const adminSettingNames: IAdminSettings['settingName'][] = [
    'openaiDemoKey',
    'anthropicDemoKey',
    'geminiDemoKey',
    'bflApiKey',
    'xaiApiKey',
    'moonshotApiKey',
    'deepseekApiKey',
    'voyageApiKey',
    'typesafeApiKey',
    'subqApiKey',
    'ollamaBackend',
    'EnableOllama',
  ];

  // When userId is null, skip the user-level key lookup entirely and resolve
  // keys from admin settings only. Used by callers that don't have a per-user
  // context (e.g., the Voice v2 LLM proxy serving ElevenLabs preview tests).
  const [userApiKeys, adminSettings] = await Promise.all([
    userId
      ? getMultipleApiKeys(
          userId,
          [
            ApiKeyType.openai,
            ApiKeyType.anthropic,
            ApiKeyType.gemini,
            ApiKeyType.bfl,
            ApiKeyType.xai,
            ApiKeyType.kimi,
            ApiKeyType.deepseek,
            ApiKeyType.voyageai,
            ApiKeyType.typesafe,
            ApiKeyType.subq,
          ],
          adapters
        )
      : Promise.resolve<IApiKeyDocument[]>([]),
    adapters.getSettingsByNames(
      adminSettingNames,
      { adminSettings: db.adminSettings },
      { logger, skipCache: options?.skipCache }
    ),
  ]);

  const userKeyMap = new Map<ApiKeyType, IApiKeyDocument>();
  userApiKeys.forEach(key => userKeyMap.set(key.type, key));

  // Extract individual keys for backward compatibility
  const openaiUserKey = userKeyMap.get(ApiKeyType.openai) || null;
  const anthropicUserKey = userKeyMap.get(ApiKeyType.anthropic) || null;
  const geminiUserKey = userKeyMap.get(ApiKeyType.gemini) || null;
  const bflUserKey = userKeyMap.get(ApiKeyType.bfl) || null;
  const xaiUserKey = userKeyMap.get(ApiKeyType.xai) || null;
  const kimiUserKey = userKeyMap.get(ApiKeyType.kimi) || null;
  const deepseekUserKey = userKeyMap.get(ApiKeyType.deepseek) || null;
  const voyageaiUserKey = userKeyMap.get(ApiKeyType.voyageai) || null;
  const typesafeUserKey = userKeyMap.get(ApiKeyType.typesafe) || null;
  const subqUserKey = userKeyMap.get(ApiKeyType.subq) || null;

  // Extract individual settings for backward compatibility
  const openaiDemoKey = adminSettings['openaiDemoKey'];
  const anthropicDemoKey = adminSettings['anthropicDemoKey'];
  const geminiDemoKey = adminSettings['geminiDemoKey'];
  const bflDemoKey = adminSettings['bflApiKey'];
  const xaiDemoKey = adminSettings['xaiApiKey'];
  const kimiDemoKey = adminSettings['moonshotApiKey'];
  const deepseekDemoKey = adminSettings['deepseekApiKey'];
  const voyageaiDemoKey = adminSettings['voyageApiKey'];
  const typesafeDemoKey = adminSettings['typesafeApiKey'];
  const subqDemoKey = adminSettings['subqApiKey'];
  const ollamaBackend = adminSettings['ollamaBackend'];
  const enableOllama = adminSettings['EnableOllama'];

  const totalTime = Date.now() - apiKeyFetchStartTime;

  if (logger) {
    logger.info(`📦 API key + admin settings parallel fetch completed in ${totalTime}ms`);
  }

  // Handle both string 'true' and boolean true (database can store either)
  const ollamaEnabled = enableOllama === 'true' || (enableOllama as unknown) === true;
  const keyOrExpired = (apiKey: IApiKeyDocument | null) => {
    if (!apiKey) return null;
    if (apiKey.expiresAt && apiKey.expiresAt < new Date()) return EXPIRED_API_KEY;
    return apiKey.apiKey;
  };

  // Self-host provider-key fallback uses the shared module-scope envKey (above).
  const keys = {
    openai: keyOrExpired(openaiUserKey) || openaiDemoKey || envKey('OPENAI_API_KEY'),
    anthropic: keyOrExpired(anthropicUserKey) || anthropicDemoKey || envKey('ANTHROPIC_API_KEY'),
    gemini: keyOrExpired(geminiUserKey) || geminiDemoKey || envKey('GEMINI_API_KEY'),
    bfl: keyOrExpired(bflUserKey) || bflDemoKey || envKey('BFL_API_KEY'),
    xai: keyOrExpired(xaiUserKey) || xaiDemoKey || envKey('XAI_API_KEY'),
    // MOONSHOT_API_KEY is the name Moonshot's own docs and SDK examples use, so a
    // self-hoster who followed their quickstart already has it exported.
    kimi: keyOrExpired(kimiUserKey) || kimiDemoKey || envKey('MOONSHOT_API_KEY'),
    deepseek: keyOrExpired(deepseekUserKey) || deepseekDemoKey || envKey('DEEPSEEK_API_KEY'),
    voyageai: keyOrExpired(voyageaiUserKey) || voyageaiDemoKey || null,
    typesafe: keyOrExpired(typesafeUserKey) || typesafeDemoKey || envKey('TYPESAFE_API_KEY'),
    // SUBQ_API_KEY is the name SubQ's own docs use. One key serves Snap (decisions) and Savant (chat).
    subq: keyOrExpired(subqUserKey) || subqDemoKey || envKey('SUBQ_API_KEY'),
    // Self-host: when OLLAMA_BASE_URL is set in the environment, enable Ollama
    // pointed at that endpoint without requiring the DB admin settings
    // (EnableOllama / ollamaBackend). This is what makes local models work
    // out of the box with no provider keys. An explicit admin config still
    // takes precedence. envKey() only returns a value when B4M_SELF_HOST=true.
    ollama: (ollamaEnabled ? ollamaBackend || null : null) || envKey('OLLAMA_BASE_URL'),
    // Self-host: base URL of a local Stable-Diffusion server (A1111-compatible
    // REST API). Gated on B4M_SELF_HOST like the other env fallbacks; mirrors
    // OLLAMA_BASE_URL for local image generation with no provider keys.
    imageGen: envKey('IMAGE_GEN_BASE_URL'),
  };
  sharedAdminKeySources.set(keys, {
    openai: !openaiUserKey && !!openaiDemoKey,
    anthropic: !anthropicUserKey && !!anthropicDemoKey,
  });
  const userKeyByProvider: Record<UserKeyProvider, IApiKeyDocument | null> = {
    openai: openaiUserKey,
    anthropic: anthropicUserKey,
    gemini: geminiUserKey,
    bfl: bflUserKey,
    xai: xaiUserKey,
    kimi: kimiUserKey,
    deepseek: deepseekUserKey,
    voyageai: voyageaiUserKey,
    typesafe: typesafeUserKey,
    subq: subqUserKey,
  };
  userKeySources.set(
    keys,
    new Set(
      (Object.keys(userKeyByProvider) as UserKeyProvider[]).filter(provider => userKeyByProvider[provider] !== null)
    )
  );
  return keys;
};
