import { bedrockClientCredentials, type IAdminSettings } from '@bike4mind/common';
import {
  EXPIRED_API_KEY,
  getEffectiveLLMApiKeys,
  usableApiKey,
  type GetEffectiveLLMApiKeysAdapters,
} from '@bike4mind/auth/apiKeyService';
import type { DiscoveryCredentials, DiscoveryEnv } from './types';

/**
 * What `keyOrExpired` returns for a key past its expiry. It is not a credential:
 * a source that fetches with the literal string earns a 401 and raises a false
 * source-failure alarm, so it is normalized to "unconfigured" here (sec 5.7).
 */
export const EXPIRED_KEY_SENTINEL = EXPIRED_API_KEY;

/** ElevenLabs is absent from getEffectiveLLMApiKeys and has its own admin setting. */
const ELEVENLABS_SETTING: IAdminSettings['settingName'] = 'elevenLabsServerApiKey';

/**
 * Discovery-only env keys, preferred over the demo-key tier (sec 5.7). Unlike
 * `envKey`, the gemini, xai, kimi, deepseek and subq entries are NOT gated on
 * B4M_SELF_HOST - hosted reads those linked secrets directly. The openai and
 * anthropic entries are the exception (see PLATFORM_KEY_PROVIDERS): hosted
 * resolves those from the admin-setting platform key, like platform completions.
 */
export const DISCOVERY_ENV_KEYS = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  xai: 'XAI_API_KEY',
  kimi: 'MOONSHOT_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  subq: 'SUBQ_API_KEY',
} as const;

/**
 * Providers whose hosted key is the admin-setting platform key, never the stage
 * secret. Their env value counts on self-host only (.env.selfhost).
 */
export const PLATFORM_KEY_PROVIDERS = ['openai', 'anthropic'] as const;

export type LLMKeyResolver = typeof getEffectiveLLMApiKeys;

export interface DiscoveryCredentialAdapters extends GetEffectiveLLMApiKeysAdapters {
  /**
   * Seam for the sentinel and env-preference tests. The `null` user path cannot
   * itself produce `'expired'` (it never reads a per-user row), so the rule is
   * only exercisable by substituting the resolver.
   */
  resolveLLMKeys?: LLMKeyResolver;
}

/**
 * Placeholders matter most on the env tier: the hosted env keys (gemini, xai, kimi, deepseek) are
 * live, so on a stage where `sst secret set` never ran the placeholder would beat the AdminSettings
 * key and every request would go out as `Bearer not-configured`. See usableApiKey for what counts.
 */
const usable = usableApiKey;

/**
 * Resolve the credentials a discovery run fetches with. No code path here passes
 * the string `'system'` as a userId: that is not a sentinel, it produces a literal
 * `find({ userId: 'system' })` that returns nothing and then falls through to the
 * demo-key tier by accident. `null` is the documented no-user path.
 *
 * `skipCache` applies to the admin-settings read behind the resolved keys (demo
 * keys plus the Ollama backend); the ElevenLabs read below is a direct
 * repository call and does not go through that cache.
 */
export async function getDiscoveryCredentials(
  adapters: DiscoveryCredentialAdapters,
  env: DiscoveryEnv = process.env,
  options?: { skipCache?: boolean }
): Promise<DiscoveryCredentials> {
  const resolve = adapters.resolveLLMKeys ?? getEffectiveLLMApiKeys;
  const [keys, elevenLabsSetting] = await Promise.all([
    resolve(null, adapters, { skipCache: options?.skipCache }),
    adapters.db.adminSettings.findBySettingName(ELEVENLABS_SETTING),
  ]);

  const isSelfHost = env.B4M_SELF_HOST === 'true';
  const envValue = (provider: keyof typeof DISCOVERY_ENV_KEYS) =>
    !isSelfHost && (PLATFORM_KEY_PROVIDERS as readonly string[]).includes(provider)
      ? null
      : usable(env[DISCOVERY_ENV_KEYS[provider]]);

  return {
    openai: envValue('openai') ?? usable(keys.openai),
    anthropic: envValue('anthropic') ?? usable(keys.anthropic),
    gemini: envValue('gemini') ?? usable(keys.gemini),
    xai: envValue('xai') ?? usable(keys.xai),
    kimi: envValue('kimi') ?? usable(keys.kimi),
    deepseek: envValue('deepseek') ?? usable(keys.deepseek),
    subq: envValue('subq') ?? usable(keys.subq),
    bfl: usable(keys.bfl),
    voyageai: usable(keys.voyageai),
    ollama: usable(keys.ollama),
    imageGen: usable(keys.imageGen),
    elevenlabs: usable(elevenLabsSetting?.settingValue),
    bedrock: bedrockClientCredentials(env) !== null,
    awsIam: !isSelfHost,
    isSelfHost,
  };
}
