import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  ChatModels,
  CreditHolderType,
  ForbiddenError,
  ImageModels,
  ModelBackend,
  type ImageModelCapabilities,
} from '@bike4mind/common';

/**
 * T9, the /api/models parity suite. The route delegates its fan-out to
 * getAvailableModels, so the real llm-adapters module stays unmocked and only the
 * two backends that reach the network are faked: LocalImage through axios and
 * Ollama through the global fetch its client is handed. Everything the parity
 * rows assert is therefore observed in the route's own response body.
 */

const mockGetEffectiveLLMApiKeys = vi.fn();
const mockCacheFind = vi.fn();
const mockCacheCreateOrUpdate = vi.fn();
const mockFindOrg = vi.fn();
const mockResolveActiveOrg = vi.fn();

vi.mock('@bike4mind/database', () => ({
  apiKeyRepository: {},
  adminSettingsRepository: {},
  organizationRepository: { findById: (...a: unknown[]) => mockFindOrg(...a) },
  cacheRepository: {
    find: (...a: unknown[]) => mockCacheFind(...a),
    createOrUpdate: (...a: unknown[]) => mockCacheCreateOrUpdate(...a),
  },
}));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({ apiKeyRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: (...a: unknown[]) => mockFindOrg(...a) },
}));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({
  cacheRepository: {
    find: (...a: unknown[]) => mockCacheFind(...a),
    createOrUpdate: (...a: unknown[]) => mockCacheCreateOrUpdate(...a),
  },
}));
vi.mock('@bike4mind/auth/apiKeyService', () => ({
  getEffectiveLLMApiKeys: (...a: unknown[]) => mockGetEffectiveLLMApiKeys(...a),
}));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsByNames: vi.fn(),
  getSettingsMap: vi.fn(async () => ({})),
  getSettingsValue: vi.fn(() => false),
}));
vi.mock('@bike4mind/server-utils/utils/resolveActiveOrg', () => ({
  resolveActiveOrg: (...a: unknown[]) => mockResolveActiveOrg(...a),
}));
vi.mock('@bike4mind/services', () => ({
  apiKeyService: { getEffectiveLLMApiKeys: (...a: unknown[]) => mockGetEffectiveLLMApiKeys(...a) },
}));
// Credits off, so every listed model reaches the parity rows; the unpriced-text filter is
// covered in server/utils/callerModelList.test.ts.
vi.mock('@bike4mind/utils', () => ({
  getSettingsByNames: vi.fn(),
  getSettingsMap: vi.fn(async () => ({})),
  getSettingsValue: vi.fn(() => false),
}));

// The free-tier gate is off here (no admin setting), so entitlements are never read; the mock only
// keeps the Mongoose model chain out. The gate itself is covered in server/utils/callerModelList.test.ts.
const mockLoadFreeTierAllowedModels = vi.fn();
vi.mock('@bike4mind/services/llm/modelAdmission', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/llm/modelAdmission')>()),
  loadFreeTierAllowedModels: (...a: unknown[]) => mockLoadFreeTierAllowedModels(...a),
}));

vi.mock('@bike4mind/server-utils/entitlements/index', () => ({
  getUserEntitlements: vi.fn(async () => []),
  toEntitlementUser: (user: unknown) => user,
}));

// Strip the middleware chain (DB connect, auth, logging) so the test exercises
// the route body, matching the other pages/api suites.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = (handler: (...a: unknown[]) => unknown) => handler;
    return chain;
  },
}));

vi.mock('axios', () => ({
  default: { get: vi.fn(async () => ({ data: [{ title: 'sd15.safetensors [x]', model_name: 'sd15' }] })) },
}));

const LOCAL_IMAGE_MODEL = 'local-image/sd15';
const PRIVATE_BFL_MODEL = ImageModels.FLUX_PRO_FILL;
const PUBLIC_BFL_MODEL = ImageModels.FLUX_PRO_1_1;

const noKeys = {
  openai: null,
  anthropic: null,
  gemini: null,
  bfl: null,
  ollama: null,
  xai: null,
  voyageai: null,
  imageGen: null,
};

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Ollama listing that names the host it came from, so a shared cache entry is visible as a wrong id. */
const ollamaModelId = (host: string) => `model-at-${host}`;

let hangOllama = false;

const { default: handler } = await import('@pages/api/models');
const { setModelPriceRowsProvider } = await import('@bike4mind/llm-adapters');

const savedSelfHost = process.env.B4M_SELF_HOST;

beforeEach(() => {
  vi.clearAllMocks();
  hangOllama = false;
  mockGetEffectiveLLMApiKeys.mockResolvedValue(noKeys);
  mockCacheFind.mockResolvedValue([]);
  mockCacheCreateOrUpdate.mockResolvedValue(undefined);
  mockLoadFreeTierAllowedModels.mockResolvedValue(undefined);
  mockFindOrg.mockResolvedValue(null);
  mockResolveActiveOrg.mockImplementation(async (_req: unknown, orgId?: string) => orgId);
  delete process.env.B4M_SELF_HOST;
  // Also clears the llm-adapters module-level model cache, so each case re-runs
  // the fan-out instead of reusing the previous case's list.
  setModelPriceRowsProvider(null);

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = String(input instanceof URL ? input.href : input);
      if (hangOllama) return new Promise<Response>(() => {});
      const host = new URL(url).host;
      if (url.includes('/api/tags')) return jsonResponse({ models: [{ name: ollamaModelId(host) }] });
      if (url.includes('/api/show')) {
        return jsonResponse({ capabilities: ['tools'], model_info: { 'test.context_length': 4096 } });
      }
      return jsonResponse({});
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  setModelPriceRowsProvider(null);
  if (savedSelfHost === undefined) delete process.env.B4M_SELF_HOST;
  else process.env.B4M_SELF_HOST = savedSelfHost;
});

async function callRouteBody(
  userId?: string,
  extra: { query?: Record<string, string>; apiKeyInfo?: object; clientId?: string } = {}
) {
  const { req, res } = createMocks({ method: 'GET', query: extra.query ?? {} });
  Object.assign(req, {
    user: userId ? { id: userId, clientId: extra.clientId } : undefined,
    apiKeyInfo: extra.apiKeyInfo,
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
  });
  await (handler as unknown as (rq: unknown, rs: unknown) => Promise<unknown>)(req, res);
  const body = JSON.parse(res._getData()) as {
    models: Array<{
      id: string;
      backend: string;
      type: string;
      private?: boolean;
      disabled?: boolean;
      image?: ImageModelCapabilities;
    }>;
    lockedModels: Array<{ id: string; access?: { locked: boolean; reason: string } }>;
    modelListRevision: string | null;
    catalogUnavailable: boolean;
  };
  return body;
}

async function callRoute(userId?: string) {
  return (await callRouteBody(userId)).models;
}

describe('/api/models provider coverage', () => {
  /**
   * The route used to hand-build its ApiKeyTable, so a provider absent from that
   * literal was a provider no user could select - Kimi shipped that way and the
   * gap was invisible to a smoke test, because the two Bedrock-served Kimi ids
   * come from UndifferentiatedBedrockBackend and appeared regardless. The route
   * now goes through buildApiKeyTable; these cases hold that line.
   */
  // The positive case (a Moonshot key yields the five direct ids) lives in
  // llm-adapters' buildApiKeyTable.test.ts instead: this suite runs in a
  // browser-like environment where the OpenAI SDK refuses to construct, so no
  // SDK-backed backend can be instantiated here at all.
  it('lists no direct Kimi model without a Moonshot key', async () => {
    const models = await callRoute('user-1');
    expect(models.some(m => m.backend === ModelBackend.Kimi)).toBe(false);
  });

  it('offers Bedrock-served Kimi without any provider key, which is why it cannot stand in for the direct check', async () => {
    const models = await callRoute('user-1');
    expect(models.some(m => m.id === 'moonshotai.kimi-k2.5')).toBe(true);
  });
});

describe('/api/models parity with getAvailableModels', () => {
  it('filters private models out of the picker response', async () => {
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noKeys, bfl: 'bfl-key' });
    const models = await callRoute('user-1');

    expect(models.some(m => m.id === PRIVATE_BFL_MODEL)).toBe(false);
    // Control: a keyed BFL listing still contributes its public model.
    expect(models.some(m => m.id === PUBLIC_BFL_MODEL)).toBe(true);
    expect(models.every(m => !m.private)).toBe(true);
  });

  it('keeps a disabled model for the picker, unlike the public v1 list', async () => {
    const models = await callRoute('user-1');

    expect(models.find(m => m.id === ChatModels.CLAUDE_FABLE_5_BEDROCK)).toMatchObject({ disabled: true });
  });

  it('omits BFL entirely when no BFL key is configured', async () => {
    const models = await callRoute('user-1');
    expect(models.some(m => m.id === PUBLIC_BFL_MODEL)).toBe(false);
  });

  it('omits Bedrock and AWS under self-host and offers them otherwise', async () => {
    const hosted = await callRoute('user-1');
    expect(hosted.some(m => m.backend === ModelBackend.Bedrock)).toBe(true);
    expect(hosted.some(m => m.backend === ModelBackend.AWS)).toBe(true);

    process.env.B4M_SELF_HOST = 'true';
    setModelPriceRowsProvider(null);

    const selfHosted = await callRoute('user-1');
    expect(selfHosted.some(m => m.backend === ModelBackend.Bedrock)).toBe(false);
    expect(selfHosted.some(m => m.backend === ModelBackend.AWS)).toBe(false);
  });

  it('honors the per-backend timeout: a hung backend degrades instead of hanging the route', async () => {
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noKeys, ollama: 'http://hung:11434' });
    hangOllama = true;

    const models = await callRoute('user-1');

    expect(models.some(m => m.backend === ModelBackend.Ollama)).toBe(false);
    // The rest of the fan-out still answered: the deadline is per backend.
    expect(models.some(m => m.backend === ModelBackend.Bedrock)).toBe(true);
  });

  it('maps the imageGen key onto local-image, so local image models are not dropped', async () => {
    // B4M_SELF_HOST stays unset, which disables resolveListingKey's env fallback:
    // the model can only appear if the route normalized the key onto the backend.
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noKeys, imageGen: 'http://imagegen:7860' });

    const models = await callRoute('user-1');

    expect(models.some(m => m.id === LOCAL_IMAGE_MODEL)).toBe(true);
  });

  it('attaches image capabilities to known image models only', async () => {
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noKeys, bfl: 'bfl-key', imageGen: 'http://imagegen:7860' });

    const models = await callRoute('user-1');

    expect(models.find(m => m.id === PUBLIC_BFL_MODEL)?.image?.sizing.kind).toBe('dimensions');
    expect(models.find(m => m.id === LOCAL_IMAGE_MODEL)).toBeDefined();
    expect(models.find(m => m.id === LOCAL_IMAGE_MODEL)?.image).toBeUndefined();
    const textModels = models.filter(m => m.type === 'text');
    expect(textModels.length).toBeGreaterThan(0);
    expect(textModels.every(m => m.image === undefined)).toBe(true);
  });

  it('gives two callers with different Ollama base URLs different lists', async () => {
    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noKeys, ollama: 'http://a:11434' });
    const first = await callRoute('user-a');

    mockGetEffectiveLLMApiKeys.mockResolvedValue({ ...noKeys, ollama: 'http://b:11434' });
    const second = await callRoute('user-b');

    expect(first.some(m => m.id === ollamaModelId('a:11434'))).toBe(true);
    expect(second.some(m => m.id === ollamaModelId('b:11434'))).toBe(true);
    expect(second.some(m => m.id === ollamaModelId('a:11434'))).toBe(false);
  });
});

describe('/api/models cache identity', () => {
  it('caches an authenticated caller under its own user id', async () => {
    await callRoute('user-1');

    expect(mockCacheFind).toHaveBeenCalledWith({
      key: { $in: ['model-list:user-1:credits-off', 'model-list-revision'] },
    });
    expect(mockCacheCreateOrUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'model-list:user-1:credits-off' })
    );
  });

  it('passes null down for an unauthenticated caller and keys it away from "system"', async () => {
    await callRoute();

    expect(mockGetEffectiveLLMApiKeys).toHaveBeenCalledWith(null, expect.anything());
    expect(mockCacheFind).toHaveBeenCalledWith({
      key: { $in: ['model-list:anonymous:credits-off', 'model-list-revision'] },
    });
    expect(mockCacheCreateOrUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ key: 'model-list:system' }));
  });

  it('reports the model-list revision the list was built under', async () => {
    mockCacheFind.mockResolvedValue([{ key: 'model-list-revision', result: { revision: 'rev-9' } }]);

    const body = await callRouteBody('user-1');

    expect(body.modelListRevision).toBe('rev-9');
    expect(body.catalogUnavailable).toBe(false);
    expect(mockCacheCreateOrUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ modelListRevision: 'rev-9' }) })
    );
  });

  it('serves a cache hit without rebuilding the model list', async () => {
    mockCacheFind.mockResolvedValue([
      { key: 'model-list:user-1:credits-off', result: { models: [{ id: 'cached-model' }] } },
    ]);

    const models = await callRoute('user-1');

    expect(models).toEqual([{ id: 'cached-model' }]);
    expect(mockGetEffectiveLLMApiKeys).not.toHaveBeenCalled();
  });
});

describe('/api/models locked models', () => {
  it('serves paid-only models in lockedModels, apart from models, for a free caller', async () => {
    mockCacheFind.mockResolvedValue([
      {
        key: 'model-list:user-1:credits-off',
        result: { models: [{ id: 'free-model' }, { id: 'paid-model' }], supersededModels: [] },
      },
    ]);
    mockLoadFreeTierAllowedModels.mockResolvedValue(new Set(['free-model']));

    const body = await callRouteBody('user-1');

    expect(body.models.map(m => m.id)).toEqual(['free-model']);
    expect(body.lockedModels).toEqual([{ id: 'paid-model', access: { locked: true, reason: 'requires_paid_plan' } }]);
  });
});

describe('/api/models models blocked for free API use', () => {
  it.each([
    ['b4m-cli', true],
    ['b4m-desktop', true],
    ['b4m-host', true],
    ['b4m-desktop-web-session', false],
    ['b4m-ios-app', false],
    [undefined, false],
  ])('for a session issued to %s, locked: %s', async (clientId, locked) => {
    mockCacheFind.mockResolvedValue([
      {
        key: 'model-list:user-1:credits-off',
        result: {
          models: [
            { id: 'free-model', type: 'text' },
            { id: 'blocked-model', type: 'text' },
          ],
          supersededModels: [],
        },
      },
    ]);
    mockLoadFreeTierAllowedModels.mockResolvedValue(
      Object.assign(new Set(['free-model', 'blocked-model']), { apiBlockedModels: ['blocked-*'] })
    );

    const body = await callRouteBody('user-1', { clientId });

    expect(body.models.map(m => m.id)).toEqual(locked ? ['free-model'] : ['free-model', 'blocked-model']);
    expect(body.lockedModels.map(m => m.id)).toEqual(locked ? ['blocked-model'] : []);
  });
});

describe('/api/models org model policy', () => {
  const cachedList = () =>
    mockCacheFind.mockResolvedValue([
      {
        key: 'model-list:user-1:credits-off',
        result: { models: [{ id: 'allowed-model' }, { id: 'other-model' }], supersededModels: [] },
      },
    ]);
  const policyRow = {
    modelPolicy: { allowedProviders: null, allowedModels: ['allowed-model'], allowedTools: null },
  };

  it('locks models the active org does not allow, after validating membership', async () => {
    cachedList();
    mockFindOrg.mockResolvedValue(policyRow);

    const body = await callRouteBody('user-1', { query: { organizationId: 'org-1' } });

    expect(mockResolveActiveOrg).toHaveBeenCalledWith(expect.anything(), 'org-1');
    expect(mockFindOrg).toHaveBeenCalledWith('org-1');
    expect(body.models.map(m => m.id)).toEqual(['allowed-model']);
    expect(body.lockedModels).toEqual([{ id: 'other-model', access: { locked: true, reason: 'org_policy' } }]);
  });

  it('refuses an org the caller does not belong to', async () => {
    cachedList();
    mockResolveActiveOrg.mockRejectedValue(new ForbiddenError('Not a member'));

    await expect(callRouteBody('user-1', { query: { organizationId: 'org-x' } })).rejects.toThrow('Not a member');
    expect(mockFindOrg).not.toHaveBeenCalled();
  });

  it("lists an org-billed key under its own org, ignoring the query's", async () => {
    cachedList();
    mockFindOrg.mockResolvedValue(policyRow);

    const body = await callRouteBody('user-1', {
      query: { organizationId: 'org-1' },
      apiKeyInfo: { billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' },
    });

    expect(mockResolveActiveOrg).not.toHaveBeenCalled();
    expect(mockFindOrg).toHaveBeenCalledWith('key-org');
    expect(body.models.map(m => m.id)).toEqual(['allowed-model']);
  });

  it('applies no policy in the Personal context', async () => {
    cachedList();

    const body = await callRouteBody('user-1');

    expect(mockFindOrg).not.toHaveBeenCalled();
    expect(body.models.map(m => m.id)).toEqual(['allowed-model', 'other-model']);
  });
});
