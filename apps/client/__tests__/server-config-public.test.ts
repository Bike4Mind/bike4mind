// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const mockConfig = vi.hoisted(() => ({
  TURNSTILE_SECRET_KEY: 'configured-test-secret',
  SUPPORT_EMAIL: undefined as string | undefined,
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: mockConfig,
  isDeployedStage: () => false,
}));

// Mock only the repositories; settingsMap (zod parsing) stays real so the
// boolean/string/missing setting-value handling is exercised for real.
const mockFindBySettingName = vi.fn();
const mockUserCount = vi.fn();

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  adminSettingsRepository: {
    findBySettingName: (...a: unknown[]) => mockFindBySettingName(...a),
  },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  userRepository: {
    count: (...a: unknown[]) => mockUserCount(...a),
  },
}));

// Strip the middleware chain (DB connect, logging) the same way otc-verify.test.ts does,
// so the test exercises the route logic itself.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = (handler: (...a: unknown[]) => unknown) => handler;
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (handler: (...a: unknown[]) => unknown) => handler,
}));

describe('/api/settings/serverConfigPublic — self-host first-user bootstrap', () => {
  let handler: (req: unknown, res: unknown) => Promise<unknown>;
  const originalSelfHost = process.env.B4M_SELF_HOST;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockFindBySettingName.mockResolvedValue(null); // no persisted setting -> default (false)
    const mod = await import('@pages/api/settings/serverConfigPublic');
    handler = mod.default as typeof handler;
  });

  afterEach(() => {
    if (originalSelfHost === undefined) {
      delete process.env.B4M_SELF_HOST;
    } else {
      process.env.B4M_SELF_HOST = originalSelfHost;
    }
  });

  const run = async () => {
    const { req, res } = createMocks({ method: 'GET', headers: { host: 'localhost:3000' } });
    await handler(req, res);
    return JSON.parse(res._getData()) as { allowOpenRegistration: boolean; supportEmail: string };
  };

  it('propagates a Turnstile settings lookup failure instead of advertising protection as disabled', async () => {
    delete process.env.B4M_SELF_HOST;
    mockFindBySettingName.mockImplementation(async (name: string) => {
      if (name === 'turnstileEnabled') throw new Error('settings unavailable');
      return null;
    });
    await expect(run()).rejects.toThrow('settings unavailable');
  });

  it('reports closed registration outside self-host even with zero users', async () => {
    delete process.env.B4M_SELF_HOST;
    mockUserCount.mockResolvedValue(0);

    const body = await run();

    expect(body.allowOpenRegistration).toBe(false);
    // The user count must not even be consulted outside self-host.
    expect(mockUserCount).not.toHaveBeenCalled();
  });

  it.each([
    ['help@example.com', 'help@example.com'],
    ['not-configured', ''],
    [undefined, ''],
  ])('serves SUPPORT_EMAIL %j as supportEmail %j', async (configured, served) => {
    mockConfig.SUPPORT_EMAIL = configured;
    try {
      expect((await run()).supportEmail).toBe(served);
    } finally {
      mockConfig.SUPPORT_EMAIL = undefined;
    }
  });

  it('opens the bootstrap window on a fresh self-host install (zero users)', async () => {
    process.env.B4M_SELF_HOST = 'true';
    mockUserCount.mockResolvedValue(0);

    const body = await run();

    expect(body.allowOpenRegistration).toBe(true);
  });

  it('closes the window again once the first self-host account exists', async () => {
    process.env.B4M_SELF_HOST = 'true';
    mockUserCount.mockResolvedValue(1);

    const body = await run();

    expect(body.allowOpenRegistration).toBe(false);
  });

  it('honors an explicitly enabled allowOpenRegistration setting without counting users', async () => {
    process.env.B4M_SELF_HOST = 'true';
    mockFindBySettingName.mockImplementation(async (name: string) =>
      name === 'allowOpenRegistration' ? { settingValue: true } : null
    );

    const body = await run();

    expect(body.allowOpenRegistration).toBe(true);
    expect(mockUserCount).not.toHaveBeenCalled();
  });
});
