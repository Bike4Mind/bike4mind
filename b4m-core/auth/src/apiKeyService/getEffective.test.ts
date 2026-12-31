import { vi, describe, it, expect } from 'vitest';
import {
  getEffectiveApiKey,
  getEffectiveApiKeyWithSource,
  getEffectiveLLMApiKeys,
  getSearxngUrl,
  getWebSearchProviderSetting,
  sharedAdminKeyProviders,
  userKeyProviders,
} from './getEffective';
import type { IAdminSettingsRepository, IApiKeyRepository, IApiKeyDocument } from '@bike4mind/common';
import { ApiKeyType } from '@bike4mind/common';

const makeAdminSettingsRepo = (settings: Record<string, string | null> = {}): IAdminSettingsRepository =>
  ({
    findBySettingName: vi.fn(),
    findBySettingNames: vi.fn(async (names: string[]) =>
      names.filter(n => n in settings && settings[n] !== null).map(n => ({ settingName: n, settingValue: settings[n] }))
    ),
    findAll: vi.fn(async () => []),
  }) as unknown as IAdminSettingsRepository;

const makeAdminSettingsRepoByName = (settings: Record<string, string | null> = {}): IAdminSettingsRepository =>
  ({
    findBySettingName: vi.fn(async (name: string) =>
      settings[name] == null ? null : { settingName: name, settingValue: settings[name] }
    ),
    findBySettingNames: vi.fn(async () => []),
    findAll: vi.fn(async () => []),
  }) as unknown as IAdminSettingsRepository;

const makeApiKeyRepo = (
  keys: Partial<IApiKeyDocument>[] = []
): Pick<IApiKeyRepository, 'findByUserIdAndType' | 'findByUserIdAndTypes'> => ({
  findByUserIdAndType: vi.fn(async () => null),
  findByUserIdAndTypes: vi.fn(async () => keys as IApiKeyDocument[]),
});

const makeGetSettingsByNames = (overrides: Record<string, string | null> = {}) =>
  vi.fn(async () => ({
    openaiDemoKey: null,
    anthropicDemoKey: null,
    geminiDemoKey: null,
    bflApiKey: null,
    xaiApiKey: null,
    voyageApiKey: null,
    ollamaBackend: null,
    EnableOllama: null,
    ...overrides,
  }));

describe('getEffectiveLLMApiKeys', () => {
  it('calls injected getSettingsByNames with all required admin setting names', async () => {
    const getSettingsByNames = makeGetSettingsByNames();
    await getEffectiveLLMApiKeys('user-123', {
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames,
    });

    expect(getSettingsByNames).toHaveBeenCalledOnce();
    const [names] = getSettingsByNames.mock.calls[0];
    expect(names).toContain('openaiDemoKey');
    expect(names).toContain('anthropicDemoKey');
    expect(names).toContain('geminiDemoKey');
    expect(names).toContain('EnableOllama');
    expect(names).toContain('ollamaBackend');
    expect(names).toContain('typesafeApiKey');
    expect(names).toContain('subqApiKey');
  });

  it('resolves the SubQ key from the user key, then the admin setting', async () => {
    const userKey = { type: ApiKeyType.subq, apiKey: 'subq-user' } as IApiKeyDocument;
    const withUserKey = await getEffectiveLLMApiKeys('user-123', {
      db: { apiKeys: makeApiKeyRepo([userKey]), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames: makeGetSettingsByNames({ subqApiKey: 'subq-admin' }),
    });
    expect(withUserKey.subq).toBe('subq-user');
    expect(userKeyProviders(withUserKey).has('subq')).toBe(true);

    const adminOnly = await getEffectiveLLMApiKeys('user-123', {
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames: makeGetSettingsByNames({ subqApiKey: 'subq-admin' }),
    });
    expect(adminOnly.subq).toBe('subq-admin');
    expect(userKeyProviders(adminOnly).has('subq')).toBe(false);
  });

  it('resolves the TypeSafe key from the user key, then the admin setting', async () => {
    const userKey = { type: ApiKeyType.typesafe, apiKey: 'ts-user' } as IApiKeyDocument;
    const withUserKey = await getEffectiveLLMApiKeys('user-123', {
      db: { apiKeys: makeApiKeyRepo([userKey]), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames: makeGetSettingsByNames({ typesafeApiKey: 'ts-admin' }),
    });
    expect(withUserKey.typesafe).toBe('ts-user');

    const adminOnly = await getEffectiveLLMApiKeys('user-123', {
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames: makeGetSettingsByNames({ typesafeApiKey: 'ts-admin' }),
    });
    expect(adminOnly.typesafe).toBe('ts-admin');
  });

  it('returns null keys when userId is null and no admin demo keys are set', async () => {
    const result = await getEffectiveLLMApiKeys(null, {
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames: makeGetSettingsByNames(),
    });

    expect(result.openai).toBeNull();
    expect(result.anthropic).toBeNull();
    expect(result.ollama).toBeNull();
  });

  it('skips user key lookup when userId is null', async () => {
    const apiKeyRepo = makeApiKeyRepo();
    await getEffectiveLLMApiKeys(null, {
      db: { apiKeys: apiKeyRepo, adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames: makeGetSettingsByNames(),
    });

    expect(apiKeyRepo.findByUserIdAndTypes).not.toHaveBeenCalled();
  });

  it('returns user key when user has a valid openai key', async () => {
    const userKey: Partial<IApiKeyDocument> = {
      type: ApiKeyType.openai,
      apiKey: 'sk-user-key',
      expiresAt: undefined,
    };
    const result = await getEffectiveLLMApiKeys('user-123', {
      db: {
        apiKeys: makeApiKeyRepo([userKey]),
        adminSettings: makeAdminSettingsRepo(),
      },
      getSettingsByNames: makeGetSettingsByNames({ openaiDemoKey: 'sk-demo-key' }),
    });

    // User key takes priority over demo key
    expect(result.openai).toBe('sk-user-key');
  });

  it('falls back to admin demo key when user has no key', async () => {
    const result = await getEffectiveLLMApiKeys('user-123', {
      db: {
        apiKeys: makeApiKeyRepo([]), // no user keys
        adminSettings: makeAdminSettingsRepo(),
      },
      getSettingsByNames: makeGetSettingsByNames({ openaiDemoKey: 'sk-demo-key' }),
    });

    expect(result.openai).toBe('sk-demo-key');
  });

  it('returns the "expired" sentinel when user key is expired (caller is responsible for handling it)', async () => {
    const expiredKey: Partial<IApiKeyDocument> = {
      type: ApiKeyType.openai,
      apiKey: 'sk-expired-key',
      expiresAt: new Date('2000-01-01'), // well in the past
    };
    const result = await getEffectiveLLMApiKeys('user-123', {
      db: {
        apiKeys: makeApiKeyRepo([expiredKey]),
        adminSettings: makeAdminSettingsRepo(),
      },
      getSettingsByNames: makeGetSettingsByNames({ openaiDemoKey: 'sk-demo-key' }),
    });

    // 'expired' is a truthy string so it short-circuits the || demo-key fallback.
    // The sentinel is intentionally surfaced to the caller (e.g. to show an "expired key"
    // warning in the UI) rather than silently swapping in the demo key.
    expect(result.openai).toBe('expired');
  });

  describe('userKeyProviders', () => {
    const resolve = (userKeys: Partial<IApiKeyDocument>[], settings: Record<string, string | null>) =>
      getEffectiveLLMApiKeys('user-123', {
        db: { apiKeys: makeApiKeyRepo(userKeys), adminSettings: makeAdminSettingsRepo() },
        getSettingsByNames: makeGetSettingsByNames(settings),
      });

    it('names only the providers resolved from the user own saved key, expired included', async () => {
      const result = await resolve(
        [
          { type: ApiKeyType.anthropic, apiKey: 'sk-ant-user' },
          { type: ApiKeyType.gemini, apiKey: 'g-old', expiresAt: new Date('2000-01-01') },
        ],
        { openaiDemoKey: 'sk-demo', anthropicDemoKey: 'sk-ant-demo' }
      );
      expect([...userKeyProviders(result)].sort()).toEqual(['anthropic', 'gemini']);
    });

    it('is empty for a table resolved from platform keys only', async () => {
      const result = await resolve([], { anthropicDemoKey: 'sk-ant-demo' });
      expect(userKeyProviders(result).size).toBe(0);
    });

    it('is empty for an object getEffectiveLLMApiKeys did not return', () => {
      expect(userKeyProviders({ anthropic: 'sk-ant-user' }).size).toBe(0);
    });
  });

  describe('sharedAdminKeyProviders', () => {
    const resolve = (userKeys: Partial<IApiKeyDocument>[], settings: Record<string, string | null>) =>
      getEffectiveLLMApiKeys('user-123', {
        db: { apiKeys: makeApiKeyRepo(userKeys), adminSettings: makeAdminSettingsRepo() },
        getSettingsByNames: makeGetSettingsByNames(settings),
      });

    it('marks a provider shared only when its key is the admin setting', async () => {
      const result = await resolve([{ type: ApiKeyType.openai, apiKey: 'sk-user' }], {
        openaiDemoKey: 'sk-demo',
        anthropicDemoKey: 'sk-ant-demo',
      });
      expect(sharedAdminKeyProviders(result)).toEqual({ openai: false, anthropic: true });
    });

    it('does not mark an expired user key as shared', async () => {
      const result = await resolve(
        [{ type: ApiKeyType.anthropic, apiKey: 'sk-ant-old', expiresAt: new Date('2000-01-01') }],
        { anthropicDemoKey: 'sk-ant-demo' }
      );
      expect(result.anthropic).toBe('expired');
      expect(sharedAdminKeyProviders(result)).toEqual({ openai: false, anthropic: false });
    });

    it('does not mark a self-host env key as shared', async () => {
      const saved = { self: process.env.B4M_SELF_HOST, key: process.env.ANTHROPIC_API_KEY };
      process.env.B4M_SELF_HOST = 'true';
      process.env.ANTHROPIC_API_KEY = 'sk-ant-env';
      try {
        const result = await resolve([], {});
        expect(result.anthropic).toBe('sk-ant-env');
        expect(sharedAdminKeyProviders(result)).toEqual({ openai: false, anthropic: false });
      } finally {
        if (saved.self === undefined) delete process.env.B4M_SELF_HOST;
        else process.env.B4M_SELF_HOST = saved.self;
        if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = saved.key;
      }
    });

    it('leaves the returned key object free of extra fields', async () => {
      const result = await resolve([], { openaiDemoKey: 'sk-demo' });
      expect(Object.keys(result).sort()).toEqual([
        'anthropic',
        'bfl',
        'deepseek',
        'gemini',
        'imageGen',
        'kimi',
        'ollama',
        'openai',
        'subq',
        'typesafe',
        'voyageai',
        'xai',
      ]);
      expect(sharedAdminKeyProviders({ ...result })).toBeUndefined();
    });
  });

  it('enables ollama when EnableOllama is the string "true"', async () => {
    const result = await getEffectiveLLMApiKeys(null, {
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames: makeGetSettingsByNames({
        EnableOllama: 'true',
        ollamaBackend: 'http://localhost:11434',
      }),
    });

    expect(result.ollama).toBe('http://localhost:11434');
  });

  it('enables ollama when EnableOllama is the boolean true (stored via legacy path)', async () => {
    const getSettingsByNames = vi.fn(async () => ({
      openaiDemoKey: null,
      anthropicDemoKey: null,
      geminiDemoKey: null,
      bflApiKey: null,
      xaiApiKey: null,
      voyageApiKey: null,
      ollamaBackend: 'http://localhost:11434',
      // Return actual boolean true to simulate legacy DB value
      EnableOllama: true as unknown as string,
    }));

    const result = await getEffectiveLLMApiKeys(null, {
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames,
    });

    expect(result.ollama).toBe('http://localhost:11434');
  });

  it('disables ollama when EnableOllama is not set', async () => {
    const result = await getEffectiveLLMApiKeys(null, {
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames: makeGetSettingsByNames({
        EnableOllama: null,
        ollamaBackend: 'http://localhost:11434',
      }),
    });

    expect(result.ollama).toBeNull();
  });

  it('propagates the logger option to getSettingsByNames', async () => {
    const getSettingsByNames = makeGetSettingsByNames();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await getEffectiveLLMApiKeys(
      null,
      {
        db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
        getSettingsByNames,
      },
      { logger }
    );

    const [, , options] = getSettingsByNames.mock.calls[0];
    expect(options?.logger).toBe(logger);
  });

  it('propagates the skipCache option to getSettingsByNames', async () => {
    const getSettingsByNames = makeGetSettingsByNames();
    const deps = {
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
      getSettingsByNames,
    };

    await getEffectiveLLMApiKeys(null, deps, { skipCache: true });
    await getEffectiveLLMApiKeys(null, deps);

    const [, , withFlag] = getSettingsByNames.mock.calls[0];
    const [, , withoutFlag] = getSettingsByNames.mock.calls[1];
    expect(withFlag?.skipCache).toBe(true);
    expect(withoutFlag?.skipCache).toBeUndefined();
  });

  describe('self-host env-key fallback', () => {
    const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
      const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
      Object.entries(env).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
      try {
        await fn();
      } finally {
        Object.entries(saved).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
      }
    };

    it('falls back to .env provider keys under B4M_SELF_HOST when user and demo keys are absent', async () => {
      await withEnv(
        {
          B4M_SELF_HOST: 'true',
          ANTHROPIC_API_KEY: 'sk-ant-env',
          GEMINI_API_KEY: 'gm-env',
          OPENAI_API_KEY: 'sk-oai-env',
          XAI_API_KEY: 'xai-env',
          BFL_API_KEY: 'bfl-env',
          TYPESAFE_API_KEY: 'ts-env',
          SUBQ_API_KEY: 'subq-env',
        },
        async () => {
          const result = await getEffectiveLLMApiKeys(null, {
            db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
            getSettingsByNames: makeGetSettingsByNames(),
          });

          expect(result.anthropic).toBe('sk-ant-env');
          expect(result.gemini).toBe('gm-env');
          expect(result.openai).toBe('sk-oai-env');
          expect(result.xai).toBe('xai-env');
          expect(result.bfl).toBe('bfl-env');
          expect(result.typesafe).toBe('ts-env');
          expect(result.subq).toBe('subq-env');
          // Only the documented .env.selfhost provider keys get the fallback.
          expect(result.voyageai).toBeNull();
        }
      );
    });

    it('ignores the env keys outside self-host (hosted resolution is unchanged)', async () => {
      await withEnv(
        {
          B4M_SELF_HOST: undefined,
          ANTHROPIC_API_KEY: 'sk-ant-env',
          GEMINI_API_KEY: 'gm-env',
          SUBQ_API_KEY: 'subq-env',
        },
        async () => {
          const result = await getEffectiveLLMApiKeys(null, {
            db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
            getSettingsByNames: makeGetSettingsByNames(),
          });

          expect(result.anthropic).toBeNull();
          expect(result.gemini).toBeNull();
          expect(result.subq).toBeNull();
        }
      );
    });

    it('keeps demo-key precedence over the env fallback in self-host', async () => {
      await withEnv({ B4M_SELF_HOST: 'true', ANTHROPIC_API_KEY: 'sk-ant-env', SUBQ_API_KEY: 'subq-env' }, async () => {
        const result = await getEffectiveLLMApiKeys(null, {
          db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
          getSettingsByNames: makeGetSettingsByNames({ anthropicDemoKey: 'sk-ant-demo', subqApiKey: 'subq-admin' }),
        });

        expect(result.anthropic).toBe('sk-ant-demo');
        expect(result.subq).toBe('subq-admin');
      });
    });

    it('treats a blank env key as disabled (whitespace does not enable a provider)', async () => {
      await withEnv({ B4M_SELF_HOST: 'true', ANTHROPIC_API_KEY: '   ' }, async () => {
        const result = await getEffectiveLLMApiKeys(null, {
          db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
          getSettingsByNames: makeGetSettingsByNames(),
        });

        expect(result.anthropic).toBeNull();
      });
    });

    it('enables ollama from OLLAMA_BASE_URL under self-host without the DB admin settings', async () => {
      await withEnv({ B4M_SELF_HOST: 'true', OLLAMA_BASE_URL: 'http://ollama:11434' }, async () => {
        const result = await getEffectiveLLMApiKeys(null, {
          db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
          // EnableOllama / ollamaBackend intentionally unset (fresh install).
          getSettingsByNames: makeGetSettingsByNames(),
        });

        expect(result.ollama).toBe('http://ollama:11434');
      });
    });

    it('ignores OLLAMA_BASE_URL outside self-host', async () => {
      await withEnv({ B4M_SELF_HOST: undefined, OLLAMA_BASE_URL: 'http://ollama:11434' }, async () => {
        const result = await getEffectiveLLMApiKeys(null, {
          db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
          getSettingsByNames: makeGetSettingsByNames(),
        });

        expect(result.ollama).toBeNull();
      });
    });

    it('lets an explicit admin ollamaBackend take precedence over OLLAMA_BASE_URL', async () => {
      await withEnv({ B4M_SELF_HOST: 'true', OLLAMA_BASE_URL: 'http://ollama:11434' }, async () => {
        const result = await getEffectiveLLMApiKeys(null, {
          db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
          getSettingsByNames: makeGetSettingsByNames({
            EnableOllama: 'true',
            ollamaBackend: 'http://admin-configured:11434',
          }),
        });

        expect(result.ollama).toBe('http://admin-configured:11434');
      });
    });

    it('enables local image generation from IMAGE_GEN_BASE_URL under self-host', async () => {
      await withEnv({ B4M_SELF_HOST: 'true', IMAGE_GEN_BASE_URL: 'http://imagegen:7860' }, async () => {
        const result = await getEffectiveLLMApiKeys(null, {
          db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
          getSettingsByNames: makeGetSettingsByNames(),
        });

        expect(result.imageGen).toBe('http://imagegen:7860');
      });
    });

    it('ignores IMAGE_GEN_BASE_URL outside self-host', async () => {
      await withEnv({ B4M_SELF_HOST: undefined, IMAGE_GEN_BASE_URL: 'http://imagegen:7860' }, async () => {
        const result = await getEffectiveLLMApiKeys(null, {
          db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepo() },
          getSettingsByNames: makeGetSettingsByNames(),
        });

        expect(result.imageGen).toBeNull();
      });
    });
  });
});

describe('getSearxngUrl / getWebSearchProviderSetting', () => {
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.entries(env).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
    try {
      await fn();
    } finally {
      Object.entries(saved).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
    }
  };

  const adaptersFor = (settings: Record<string, string | null>) => ({
    db: {
      adminSettings: {
        findBySettingName: vi.fn(async (name: string) =>
          name in settings && settings[name] !== null ? { settingName: name, settingValue: settings[name] } : null
        ),
      },
    },
  });
  // Only db.adminSettings.findBySettingName is exercised by these getters.
  const adapters = (settings: Record<string, string | null>) =>
    adaptersFor(settings) as unknown as Parameters<typeof getSearxngUrl>[0];

  it('returns the admin SearxngUrl when set', async () => {
    expect(await getSearxngUrl(adapters({ SearxngUrl: 'http://admin:8080' }))).toBe('http://admin:8080');
  });

  it('falls back to SEARXNG_BASE_URL under B4M_SELF_HOST when no admin URL is set', async () => {
    await withEnv({ B4M_SELF_HOST: 'true', SEARXNG_BASE_URL: 'http://searxng:8080' }, async () => {
      expect(await getSearxngUrl(adapters({}))).toBe('http://searxng:8080');
    });
  });

  it('falls back to SEARXNG_BASE_URL even outside self-host (not a secret, unlike envKey())', async () => {
    await withEnv({ B4M_SELF_HOST: undefined, SEARXNG_BASE_URL: 'http://searxng:8080' }, async () => {
      expect(await getSearxngUrl(adapters({}))).toBe('http://searxng:8080');
    });
  });

  it('prefers the admin SearxngUrl over the env fallback', async () => {
    await withEnv({ B4M_SELF_HOST: 'true', SEARXNG_BASE_URL: 'http://searxng:8080' }, async () => {
      expect(await getSearxngUrl(adapters({ SearxngUrl: 'http://admin:8080' }))).toBe('http://admin:8080');
    });
  });

  it('treats a blank SEARXNG_BASE_URL as unset (whitespace does not enable the provider)', async () => {
    await withEnv({ B4M_SELF_HOST: undefined, SEARXNG_BASE_URL: '   ' }, async () => {
      expect(await getSearxngUrl(adapters({}))).toBeNull();
    });
  });

  it('returns the provider setting when set, else null', async () => {
    expect(await getWebSearchProviderSetting(adapters({ WebSearchProvider: 'searxng' }))).toBe('searxng');
    expect(await getWebSearchProviderSetting(adapters({}))).toBeNull();
  });
});

describe('getEffectiveApiKey self-host env fallback', () => {
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.entries(env).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
    try {
      await fn();
    } finally {
      Object.entries(saved).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
    }
  };

  const adapters = (settings: Record<string, string | null> = {}) =>
    ({
      db: { apiKeys: makeApiKeyRepo(), adminSettings: makeAdminSettingsRepoByName(settings) },
    }) as unknown as Parameters<typeof getEffectiveApiKey>[2];

  it('resolves a provider key from .env under self-host, matching getEffectiveLLMApiKeys', async () => {
    // Both resolvers answer for BFL on different paths (listing vs the chat image tool);
    // if only one honors the env key, the picker offers a model the tool then refuses.
    await withEnv({ B4M_SELF_HOST: 'true', BFL_API_KEY: 'bfl-env' }, async () => {
      expect(await getEffectiveApiKey('user-1', { type: ApiKeyType.bfl }, adapters())).toBe('bfl-env');
    });
  });

  it('prefers the admin demo key over the env fallback', async () => {
    await withEnv({ B4M_SELF_HOST: 'true', BFL_API_KEY: 'bfl-env' }, async () => {
      expect(await getEffectiveApiKey('user-1', { type: ApiKeyType.bfl }, adapters({ bflApiKey: 'bfl-admin' }))).toBe(
        'bfl-admin'
      );
    });
  });

  it('ignores the env key outside self-host', async () => {
    await withEnv({ B4M_SELF_HOST: undefined, BFL_API_KEY: 'bfl-env' }, async () => {
      expect(await getEffectiveApiKey('user-1', { type: ApiKeyType.bfl }, adapters())).toBeUndefined();
    });
  });

  it('leaves a non-LLM key type with no env fallback', async () => {
    await withEnv({ B4M_SELF_HOST: 'true' }, async () => {
      expect(await getEffectiveApiKey('user-1', { type: ApiKeyType.elevenlabs }, adapters())).toBeUndefined();
    });
  });
});

describe('getEffectiveApiKeyWithSource', () => {
  const adapters = (userKey: string | null, settings: Record<string, string | null> = {}) =>
    ({
      db: {
        apiKeys: {
          ...makeApiKeyRepo(),
          findByUserIdAndType: vi.fn(async () => (userKey ? { type: ApiKeyType.elevenlabs, apiKey: userKey } : null)),
        },
        adminSettings: makeAdminSettingsRepoByName(settings),
      },
    }) as unknown as Parameters<typeof getEffectiveApiKeyWithSource>[2];

  it("reports the user's own key as 'user', ahead of the platform key", async () => {
    expect(
      await getEffectiveApiKeyWithSource(
        'user-1',
        { type: ApiKeyType.elevenlabs },
        adapters('el-user', { elevenLabsServerApiKey: 'el-platform' })
      )
    ).toEqual({ key: 'el-user', source: 'user' });
  });

  it("reports the admin setting key as 'platform'", async () => {
    expect(
      await getEffectiveApiKeyWithSource(
        'user-1',
        { type: ApiKeyType.elevenlabs },
        adapters(null, { elevenLabsServerApiKey: 'el-platform' })
      )
    ).toEqual({ key: 'el-platform', source: 'platform' });
  });

  it('returns undefined when no key resolves', async () => {
    expect(
      await getEffectiveApiKeyWithSource('user-1', { type: ApiKeyType.elevenlabs }, adapters(null))
    ).toBeUndefined();
  });
});
