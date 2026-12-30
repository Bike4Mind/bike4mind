import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSettingsByNames, invalidateSettingsCache } from '@bike4mind/utils';
import {
  DISCOVERY_ENV_KEYS,
  EXPIRED_KEY_SENTINEL,
  getDiscoveryCredentials,
  type DiscoveryCredentialAdapters,
} from './credentials';

type ResolvedKeys = Awaited<ReturnType<NonNullable<DiscoveryCredentialAdapters['resolveLLMKeys']>>>;

const keys = (overrides: Partial<ResolvedKeys> = {}): ResolvedKeys => ({
  openai: 'sk-openai',
  anthropic: 'sk-anthropic',
  gemini: 'sk-gemini',
  bfl: 'sk-bfl',
  xai: 'sk-xai',
  kimi: 'sk-kimi',
  deepseek: 'sk-deepseek',
  subq: 'sk-subq',
  voyageai: 'sk-voyage',
  ollama: null,
  imageGen: null,
  ...overrides,
});

const adapters = (
  resolved: ResolvedKeys,
  elevenLabsValue?: string
): DiscoveryCredentialAdapters & { resolveLLMKeys: ReturnType<typeof vi.fn> } => {
  const resolveLLMKeys = vi.fn(async () => resolved);
  return {
    resolveLLMKeys,
    db: {
      adminSettings: {
        findBySettingName: vi.fn(async () => (elevenLabsValue ? { settingValue: elevenLabsValue } : null)),
      },
    },
  } as unknown as DiscoveryCredentialAdapters & { resolveLLMKeys: ReturnType<typeof vi.fn> };
};

describe('getDiscoveryCredentials', () => {
  it('resolves through the null user path, never the string "system"', async () => {
    const deps = adapters(keys());

    await getDiscoveryCredentials(deps, {});

    expect(deps.resolveLLMKeys).toHaveBeenCalledTimes(1);
    expect(deps.resolveLLMKeys.mock.calls[0][0]).toBeNull();
  });

  it('treats the expired sentinel as unconfigured rather than as a key', async () => {
    const creds = await getDiscoveryCredentials(adapters(keys({ anthropic: EXPIRED_KEY_SENTINEL })), {});

    expect(creds.anthropic).toBeNull();
    expect(creds.openai).toBe('sk-openai');
  });

  it('treats the unset-secret placeholder as unconfigured on either tier', async () => {
    // The placeholder on the env tier must not beat the AdminSettings key, or
    // every call would go out as `Bearer not-configured`.
    const creds = await getDiscoveryCredentials(adapters(keys({ anthropic: 'not-configured' })), {
      B4M_SELF_HOST: 'true',
      OPENAI_API_KEY: 'not-configured',
    });

    expect(creds.openai).toBe('sk-openai');
    expect(creds.anthropic).toBeNull();
  });

  it('resolves ElevenLabs from its own admin setting, not from the LLM key table', async () => {
    const withKey = await getDiscoveryCredentials(adapters(keys(), 'eleven-key'), {});
    const withoutKey = await getDiscoveryCredentials(adapters(keys()), {});

    expect(withKey.elevenlabs).toBe('eleven-key');
    expect(withoutKey.elevenlabs).toBeNull();
  });

  it('reports Bedrock as credential-free when hosted and unconfigured under self-host', async () => {
    const hosted = await getDiscoveryCredentials(adapters(keys()), {});
    // AWS_* on self-host is the MinIO credential, so it must not count.
    const selfHost = await getDiscoveryCredentials(adapters(keys()), {
      B4M_SELF_HOST: 'true',
      AWS_ACCESS_KEY_ID: 'minioadmin',
      AWS_SECRET_ACCESS_KEY: 'minioadmin',
    });

    expect(hosted.bedrock).toBe(true);
    expect(hosted.awsIam).toBe(true);
    expect(hosted.isSelfHost).toBe(false);
    expect(selfHost.bedrock).toBe(false);
    expect(selfHost.awsIam).toBe(false);
    expect(selfHost.isSelfHost).toBe(true);
  });

  it('enables only Bedrock on self-host with the dedicated BEDROCK_AWS_* pair', async () => {
    const creds = await getDiscoveryCredentials(adapters(keys()), {
      B4M_SELF_HOST: 'true',
      BEDROCK_AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      BEDROCK_AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    });

    expect(creds.bedrock).toBe(true);
    // Transcribe stays hosted-only: it reads media from S3, which self-host keeps in MinIO.
    expect(creds.awsIam).toBe(false);
  });

  it('prefers the discovery-only env secrets over the demo-key tier', async () => {
    const creds = await getDiscoveryCredentials(adapters(keys({ gemini: 'demo-gemini', xai: 'demo-xai' })), {
      GEMINI_API_KEY: 'secret-gemini',
      XAI_API_KEY: '   ',
    });

    expect(creds.gemini).toBe('secret-gemini');
    // A blank secret is not a credential, so the demo tier still wins.
    expect(creds.xai).toBe('demo-xai');
  });

  it.each([
    ['openai', 'OPENAI_API_KEY'],
    ['anthropic', 'ANTHROPIC_API_KEY'],
  ] as const)('never uses the %s env value on hosted: the admin-setting key wins', async (provider, envVar) => {
    const creds = await getDiscoveryCredentials(adapters(keys({ [provider]: `admin-${provider}` })), {
      [envVar]: 'stage-secret-sentinel',
    });

    expect(creds[provider]).toBe(`admin-${provider}`);
  });

  it.each([
    ['openai', 'OPENAI_API_KEY'],
    ['anthropic', 'ANTHROPIC_API_KEY'],
  ] as const)('leaves %s unconfigured on hosted when only the env value is set', async (provider, envVar) => {
    const creds = await getDiscoveryCredentials(adapters(keys({ [provider]: null })), {
      [envVar]: 'stage-secret-sentinel',
    });

    expect(creds[provider]).toBeNull();
  });

  it.each([
    ['openai', 'OPENAI_API_KEY'],
    ['anthropic', 'ANTHROPIC_API_KEY'],
  ] as const)('still prefers the %s .env value on self-host', async (provider, envVar) => {
    const creds = await getDiscoveryCredentials(adapters(keys({ [provider]: `admin-${provider}` })), {
      B4M_SELF_HOST: 'true',
      [envVar]: 'selfhost-env',
    });

    expect(creds[provider]).toBe('selfhost-env');
  });

  it('forwards skipCache to the key resolver and asks for nothing without it', async () => {
    const cached = adapters(keys());
    const fresh = adapters(keys());

    await getDiscoveryCredentials(cached, {});
    await getDiscoveryCredentials(fresh, {}, { skipCache: true });

    expect(cached.resolveLLMKeys.mock.calls[0][2]).toEqual({ skipCache: undefined });
    expect(fresh.resolveLLMKeys.mock.calls[0][2]).toEqual({ skipCache: true });
  });

  it('pins each discovery provider to its env secret name', () => {
    // Literal names, so a renamed or typo'd secret fails here instead of silently
    // dropping that provider to the demo-key tier on hosted. Changing a name or
    // adding a provider means editing this list. BFL has a keyed source but no
    // hosted discovery env secret.
    expect(DISCOVERY_ENV_KEYS).toEqual({
      openai: 'OPENAI_API_KEY',
      anthropic: 'ANTHROPIC_API_KEY',
      gemini: 'GEMINI_API_KEY',
      xai: 'XAI_API_KEY',
      kimi: 'MOONSHOT_API_KEY',
      deepseek: 'DEEPSEEK_API_KEY',
      subq: 'SUBQ_API_KEY',
    });
  });

  it.each(Object.entries(DISCOVERY_ENV_KEYS))(
    'prefers %s from its env secret %s on self-host',
    async (provider, envVar) => {
      const creds = await getDiscoveryCredentials(adapters(keys({ [provider]: `demo-${provider}` })), {
        B4M_SELF_HOST: 'true',
        [envVar]: `secret-${provider}`,
      });

      expect(creds[provider as keyof typeof DISCOVERY_ENV_KEYS]).toBe(`secret-${provider}`);
    }
  );

  it.each([
    ['gemini', 'GEMINI_API_KEY'],
    ['xai', 'XAI_API_KEY'],
    ['kimi', 'MOONSHOT_API_KEY'],
    ['deepseek', 'DEEPSEEK_API_KEY'],
    ['subq', 'SUBQ_API_KEY'],
  ] as const)('still prefers the %s linked secret on hosted', async (provider, envVar) => {
    const creds = await getDiscoveryCredentials(adapters(keys({ [provider]: `demo-${provider}` })), {
      [envVar]: `secret-${provider}`,
    });

    expect(creds[provider]).toBe(`secret-${provider}`);
  });

  it('leaves every unset provider null instead of inventing a placeholder', async () => {
    const allUnset = Object.fromEntries(Object.keys(keys()).map(field => [field, null])) as Partial<ResolvedKeys>;
    const creds = await getDiscoveryCredentials(adapters(keys(allUnset)), {});

    // Every credential field, so a provider added to DiscoveryCredentials is
    // covered without editing this list. Boolean fields are flags, not credentials.
    for (const [field, value] of Object.entries(creds)) {
      if (typeof value === 'boolean') continue;
      expect(value, `${field} resolved a credential from nothing`).toBeNull();
    }
  });
});

/**
 * The cached read and the skipCache read take different repository paths: the
 * cache holds one whole-map entry filled by findAll, and only skipCache calls
 * findBySettingNames. These run the real getSettingsByNames over a fake repo so
 * the interaction under test is the shipped one, not a mock of it.
 */
describe('getDiscoveryCredentials over the real settings cache', () => {
  const DEEPSEEK_SETTING = 'deepseekApiKey';

  let rows: Array<{ settingName: string; settingValue: string }> = [];
  const repo = {
    findAll: vi.fn(async () => rows),
    findBySettingNames: vi.fn(async (names: string[]) => rows.filter(row => names.includes(row.settingName))),
    findBySettingName: vi.fn(async (name: string) => rows.find(row => row.settingName === name) ?? null),
  };
  const deps = {
    db: { adminSettings: repo, apiKeys: { find: vi.fn(async () => []) } },
    getSettingsByNames,
  } as unknown as DiscoveryCredentialAdapters;

  // The cache is a module-level singleton, so an entry left behind leaks into
  // later reads. Its TTL is env dependent: assert on call counts and explicit
  // invalidation rather than by waiting one out.
  beforeEach(() => {
    rows = [];
    vi.clearAllMocks();
    invalidateSettingsCache();
  });
  afterEach(() => invalidateSettingsCache());

  it('serves a scheduled run from the cached map and a manual run from the database', async () => {
    const primed = await getDiscoveryCredentials(deps, {});
    expect(primed.deepseek).toBeNull();

    rows = [{ settingName: DEEPSEEK_SETTING, settingValue: 'sk-deepseek' }];

    const scheduled = await getDiscoveryCredentials(deps, {});
    expect(scheduled.deepseek).toBeNull();
    expect(repo.findAll).toHaveBeenCalledTimes(1);
    expect(repo.findBySettingNames).not.toHaveBeenCalled();

    const manual = await getDiscoveryCredentials(deps, {}, { skipCache: true });
    expect(manual.deepseek).toBe('sk-deepseek');
    expect(repo.findBySettingNames).toHaveBeenCalledTimes(1);

    // Reading past the cache does not refill it, so the next scheduled run still
    // gets the stale map.
    const afterManual = await getDiscoveryCredentials(deps, {});
    expect(afterManual.deepseek).toBeNull();
    expect(repo.findAll).toHaveBeenCalledTimes(1);

    // ElevenLabs is read directly on each call, not through the flag.
    expect(repo.findBySettingName).toHaveBeenCalledTimes(4);
  });

  it('is already fresh in-process once a write invalidates the cache', async () => {
    // Why the product-level repro needs two processes: the settings write calls
    // invalidateSettingsCache, which clears only the writing process's cache.
    await getDiscoveryCredentials(deps, {});
    rows = [{ settingName: DEEPSEEK_SETTING, settingValue: 'sk-deepseek' }];

    invalidateSettingsCache();

    const scheduled = await getDiscoveryCredentials(deps, {});
    expect(scheduled.deepseek).toBe('sk-deepseek');
    expect(repo.findAll).toHaveBeenCalledTimes(2);
  });
});
