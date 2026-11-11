// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Real SST throws in the Resource property getter itself when a resource
// isn't linked/provisioned on the current stage - simulate that here instead
// of the plain-object mock in vitest.setup.ts, which never throws.
//
// Covers every field config.ts reads outside the premium-overlay block (those
// are out of scope for this hardening - see config.ts) with a dummy value, so
// a test can vary/omit only the premium fields under test.
const NON_PREMIUM_BASE = {
  MONGODB_URI: { value: 'mongodb://localhost/test' },
  SESSION_SECRET: { value: 'session' },
  JWT_SECRET: { value: 'jwt' },
  App: { stage: 'test' },
  SLACK_WEBHOOK_URL: { value: 'https://hooks.slack.com/test' },
  SLACK_ERROR_REPORTING_WEBHOOK_URL: { value: 'https://hooks.slack.com/test-error' },
  GOOGLE_CLIENT_ID: { value: 'google-id' },
  GOOGLE_CLIENT_SECRET: { value: 'google-secret' },
  GITHUB_CLIENT_ID: { value: 'github-id' },
  GITHUB_CLIENT_SECRET: { value: 'github-secret' },
  STRIPE_WEBHOOK_SECRET: { value: 'stripe-webhook' },
  STRIPE_SECRET_KEY: { value: 'stripe-secret' },
  STRIPE_PUBLISHABLE_KEY: { value: 'stripe-publishable' },
  SUPPORT_EMAIL: { value: 'test@example.com' },
  MAIL_FROM: { value: 'noreply@example.com' },
  MAIL_HOST: { value: 'smtp.example.com' },
  MAIL_PORT: { value: '587' },
  MAIL_USERNAME: { value: 'mail-user' },
  MAIL_PASSWORD: { value: 'mail-pass' },
  ANTHROPIC_API_KEY: { value: 'anthropic-key' },
  GEMINI_API_KEY: { value: 'gemini-key' },
  OKTA_AUDIENCE: { value: 'okta-audience' },
  OKTA_CLIENT_ID: { value: 'okta-id' },
  OKTA_CLIENT_SECRET: { value: 'okta-secret' },
  OKTA_USE_ORG_AUTH_SERVER: { value: 'false' },
  // Left unwrapped in config.ts (manifest.ts marks it hard-required) - see the
  // NOTE comment there. Included here so unrelated tests don't trip on it.
  SECRET_ENCRYPTION_KEY: { value: 'a'.repeat(64) },
};

// config.ts is re-imported after resetModules and gets its own observability
// module, so the warn mock must be registered before the dynamic import.
function mockWarn() {
  const warn = vi.fn();
  vi.doMock('@bike4mind/observability', () => ({ Logger: { warn } }));
  return warn;
}

function mockResourceWithUnlinked(premiumOverrides: Record<string, { value: string } | { stage: string }> = {}) {
  const linked = { ...NON_PREMIUM_BASE, ...premiumOverrides };
  vi.doMock('sst', () => ({
    Resource: new Proxy(linked, {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop];
        throw new Error(`${prop} is not linked`);
      },
    }),
  }));
}

describe('Config eager-read hardening', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('resolves unlinked premium-overlay secrets to undefined instead of throwing on import', async () => {
    mockResourceWithUnlinked();
    const warnSpy = mockWarn();

    const { Config } = await import('./config');

    expect(Config.OPTIHASHI_API_URL).toBeUndefined();
    expect(Config.OPTIHASHI_API_TOKEN).toBeUndefined();
    expect(Config.OPTIHASHI_WEBHOOK_SECRET).toBeUndefined();
    expect(Config.OPTIHASHI_WEBHOOK_SECRET_PREVIOUS).toBeUndefined();
    expect(Config.OVERWATCH_INGEST_ENABLED).toBeUndefined();
    expect(Config.OVERWATCH_INGEST_URL).toBeUndefined();
    expect(Config.OVERWATCH_INGEST_KEY).toBeUndefined();
    expect(Config.OVERWATCH_PRODUCT_INGEST_KEYS).toBeUndefined();
    expect(Config.OVERWATCH_PSEUDONYM_SALT).toBeUndefined();
    expect(Config.B4M_ANALYTICS_ENABLED).toBeUndefined();
    expect(Config.OAUTH_RSA_PRIVATE_KEY).toBeUndefined();
    expect(Config.GITHUB_LAKE_APP_ID).toBeUndefined();
    expect(Config.GITHUB_LAKE_APP_PRIVATE_KEY).toBeUndefined();
    expect(Config.GITHUB_LAKE_APP_CLIENT_SECRET).toBeUndefined();
    expect(Config.SECRET_ENCRYPTION_KEY_PREVIOUS).toBeUndefined();

    // Each unlinked field warns once with its own name, so a mis-provisioned
    // stage is diagnosable in logs rather than silently non-functional.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('OPTIHASHI_API_URL'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('OVERWATCH_INGEST_URL'));
  });

  it('does not let one unlinked premium secret take down the hard-required reads', async () => {
    mockResourceWithUnlinked();

    const { Config } = await import('./config');

    expect(Config.MONGODB_URI).toBe('mongodb://localhost/test');
    expect(Config.SESSION_SECRET).toBe('session');
    expect(Config.JWT_SECRET).toBe('jwt');
  });

  it('still fails fast when a hard-required secret is unlinked', async () => {
    vi.doMock('sst', () => ({
      Resource: new Proxy(
        { App: { stage: 'test' } },
        {
          get(target: Record<string, unknown>, prop: string) {
            if (prop in target) return (target as Record<string, unknown>)[prop];
            throw new Error(`${prop} is not linked`);
          },
        }
      ),
    }));

    await expect(import('./config')).rejects.toThrow(/MONGODB_URI is not linked/);
  });

  it('resolves premium-overlay secrets normally when linked', async () => {
    mockResourceWithUnlinked({
      OPTIHASHI_API_URL: { value: 'https://optihashi.example.com' },
      OVERWATCH_INGEST_ENABLED: { value: 'true' },
    });
    const warnSpy = mockWarn();

    const { Config } = await import('./config');

    expect(Config.OPTIHASHI_API_URL).toBe('https://optihashi.example.com');
    // The mock is live: unlinked siblings still warn, only the linked names stay silent.
    expect(warnSpy).toHaveBeenCalled();
    expect(Config.OVERWATCH_INGEST_ENABLED).toBe('true');
    // Linked fields never hit the catch, so no warning for them specifically.
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('OPTIHASHI_API_URL'));
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('OVERWATCH_INGEST_ENABLED'));
  });
});

describe('isE2EEnabled', () => {
  const ENV_KEYS = ['E2E_ENDPOINTS_ENABLED', 'IS_LOCAL', 'NODE_ENV'] as const;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    vi.resetModules();
    savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('is hard-false on production even when E2E_ENDPOINTS_ENABLED and dev-like env vars are set', async () => {
    mockResourceWithUnlinked({ App: { stage: 'production' } });
    process.env.E2E_ENDPOINTS_ENABLED = 'true';
    process.env.IS_LOCAL = 'true';
    process.env.NODE_ENV = 'development';

    const { isE2EEnabled } = await import('./config');

    expect(isE2EEnabled()).toBe(false);
  });

  it('is true on a non-production, non-staging stage when E2E_ENDPOINTS_ENABLED is set', async () => {
    mockResourceWithUnlinked({ App: { stage: 'preview' } });
    process.env.E2E_ENDPOINTS_ENABLED = 'true';
    delete process.env.IS_LOCAL;
    process.env.NODE_ENV = 'test';

    const { isE2EEnabled } = await import('./config');

    expect(isE2EEnabled()).toBe(true);
  });

  it('is false on staging with no E2E_ENDPOINTS_ENABLED flag, even though it is not production', async () => {
    mockResourceWithUnlinked({ App: { stage: 'staging' } });
    delete process.env.E2E_ENDPOINTS_ENABLED;
    process.env.IS_LOCAL = 'true';

    const { isE2EEnabled } = await import('./config');

    expect(isE2EEnabled()).toBe(false);
  });

  it('falls back to isDevelopment on a plain non-deployed stage with no E2E flag', async () => {
    mockResourceWithUnlinked({ App: { stage: 'test' } });
    delete process.env.E2E_ENDPOINTS_ENABLED;
    process.env.IS_LOCAL = 'true';
    delete process.env.NODE_ENV;

    const { isE2EEnabled } = await import('./config');

    expect(isE2EEnabled()).toBe(true);
  });
});

describe('preview OAuth callback configuration', () => {
  const client = {
    clientId: 'b4m_sample_1234abcd',
    ownerUserId: '0123456789abcdef01234567',
    hostPrefix: 'sample-pr-',
    hostSuffix: '.apps.example.test',
    callbackPath: '/api/auth/callback/provider',
  };
  const enabled = JSON.stringify({ version: 1, enabled: true, clients: [client] });

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('OAUTH_CALLBACK_POLICIES_JSON', undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, '', 'null', '{', 'not-configured', 'x'.repeat(4097)])(
    'keeps missing, unlinked, and invalid configuration closed without breaking other reads case %#',
    async raw => {
      mockResourceWithUnlinked({ App: { stage: 'staging' } });
      vi.stubEnv('OAUTH_CALLBACK_POLICIES_JSON', raw);
      const warn = mockWarn();
      const { Config, previewOAuthCallbackPolicy } = await import('./config');
      expect(previewOAuthCallbackPolicy).toBeNull();
      expect(Config.MONGODB_URI).toBe('mongodb://localhost/test');
      if (raw) expect(warn.mock.calls.flat().join(' ')).not.toContain(raw);
    }
  );

  it('resolves the enabled policy only from the server env and trusted staging resource', async () => {
    mockResourceWithUnlinked({ App: { stage: 'staging' } });
    vi.stubEnv('OAUTH_CALLBACK_POLICIES_JSON', enabled);
    const { Config, previewOAuthCallbackPolicy } = await import('./config');
    expect(Config.STAGE).toBe('staging');
    expect(previewOAuthCallbackPolicy).toEqual(client);
  });

  it.each(['production', 'preview', 'local', 'test'])('denies supplied policy on trusted stage %j', async stage => {
    mockResourceWithUnlinked({ App: { stage } });
    vi.stubEnv('OAUTH_CALLBACK_POLICIES_JSON', enabled);
    vi.stubEnv('STAGE', 'staging');
    const { previewOAuthCallbackPolicy } = await import('./config');
    expect(previewOAuthCallbackPolicy).toBeNull();
  });

  it('denies a disabled policy even with an entry configured', async () => {
    mockResourceWithUnlinked({ App: { stage: 'staging' } });
    vi.stubEnv('OAUTH_CALLBACK_POLICIES_JSON', JSON.stringify({ version: 1, enabled: false, clients: [client] }));
    const { previewOAuthCallbackPolicy } = await import('./config');
    expect(previewOAuthCallbackPolicy).toBeNull();
  });
});
