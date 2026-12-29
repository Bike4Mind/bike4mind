// @vitest-environment node
/**
 * The hosted MCP endpoint through the real baseApi chain (apiKeyAuth, the scope gate, apiKeyRateLimit), with key
 * validation, the DB and the in-flight lease mocked, as server/mcp/hosted/inProcessTransport.test.ts does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const IMAGE_JOB_DATES = {
  created_at: '2026-12-10T01:00:00.000Z',
  updated_at: '2026-12-10T01:02:00.000Z',
};

const {
  mockValidate,
  mockExpiredKey,
  mockFindUser,
  mockLogUsage,
  mockCheckRateLimit,
  mockAcquire,
  mockRelease,
  mockHandshakeWindow,
  mockRegister,
  mockTransportOptions,
  innerRoute,
  notebookRoute,
  mockBlockedIP,
  whatsNewStub,
  mockCallerModels,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockExpiredKey: vi.fn(),
  mockFindUser: vi.fn(),
  mockLogUsage: vi.fn(),
  mockCheckRateLimit: vi.fn(),
  mockAcquire: vi.fn(),
  mockRelease: vi.fn(),
  mockHandshakeWindow: vi.fn(),
  mockRegister: vi.fn(),
  mockTransportOptions: vi.fn(),
  mockCallerModels: vi.fn(),
  innerRoute: vi.fn(),
  notebookRoute: vi.fn(),
  mockBlockedIP: vi.fn(),
  // The real route is public; the keyed charge test makes the stub authenticate so the inner key check is visible.
  whatsNewStub: { public: false },
}));

vi.mock('@server/middlewares/checkBlockedIP', () => ({
  checkBlockedIP:
    (options: unknown) =>
    (
      req: { headers: Record<string, string> },
      res: { status: (n: number) => { json: (b: unknown) => void } },
      next: () => void
    ) => {
      mockBlockedIP(options);
      if (req.headers['cloudfront-viewer-address']?.startsWith(BLOCKED_IP))
        return res.status(403).json({ error: 'blocked' });
      next();
    },
}));

const mockRecordFeatureUsed = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('@bike4mind/server-utils/analytics/featureUsed', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  recordRequestFeatureUsed: mockRecordFeatureUsed,
}));

const mockResolveConnector = vi.hoisted(() => vi.fn());
vi.mock('@server/auth/mcpConnector/accessToken', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveConnectorAccessToken: (...a: unknown[]) => mockResolveConnector(...a),
}));

const mockAccessTier = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveApiKeyAccessTier: async (...a: unknown[]) => (await mockAccessTier(...a)) ?? 'full',
}));

const mockTouchLastUsed = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/auth/OAuthGrantModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  oauthGrantRepository: { touchLastUsed: (...a: unknown[]) => mockTouchLastUsed(...a) },
}));

vi.mock('@server/middlewares/apiKeyAnomalyDetection', () => ({
  apiKeyAnomalyDetection: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
// Fire-and-forget write: with no connection here it would warn in the middle of an unrelated assertion.
vi.mock('@server/users/recordUserActivity', async orig => ({
  ...(await orig<typeof import('@server/users/recordUserActivity')>()),
  recordUserActivity: vi.fn(),
}));
vi.mock('@server/middlewares/clientUsage', () => ({
  clientUsageMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/server-utils/managers/apiKeyUsageManager', () => ({
  ApiKeyUsageManager: { logUsage: (...a: unknown[]) => mockLogUsage(...a) },
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockCheckRateLimit(...a),
}));
vi.mock('@bike4mind/services', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    userApiKeyService: {
      ...(actual.userApiKeyService as object),
      validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
    },
  };
});
// The request path imports these per file (baseApi, apiKeyAuth, inFlight), so the barrel mocks below do not reach them.
vi.mock('@bike4mind/database/connect', () => ({ connectDB: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
  isExpiredExplicitScopeOnlyKey: (...a: unknown[]) => mockExpiredKey(...a),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
  };
});
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  cacheRepository: {
    tryAcquireLease: (...a: unknown[]) => mockAcquire(...a),
    releaseLease: (...a: unknown[]) => mockRelease(...a),
    tryIncrementWithinLimitFixedWindow: (...a: unknown[]) => mockHandshakeWindow(...a),
  },
}));
vi.mock('@server/mcp/hosted/inProcessTransport', async orig => {
  const actual = await orig<typeof import('@server/mcp/hosted/inProcessTransport')>();
  return {
    ...actual,
    createInProcessTransport: (options: Parameters<typeof actual.createInProcessTransport>[0]) => {
      mockTransportOptions(options);
      return actual.createInProcessTransport(options);
    },
  };
});
// Keep listModels' REAL contract/auth/scope/route path; only replace catalog I/O.
vi.mock('@server/utils/callerModelList', () => ({
  getCallerModelList: (...args: unknown[]) => mockCallerModels(...args),
}));
vi.mock('@bike4mind/mcp-server', async orig => {
  const actual = await orig<typeof import('@bike4mind/mcp-server')>();
  mockRegister.mockImplementation(actual.registerBike4MindTools);
  const { ApiKeyScope } = await import('@bike4mind/common');
  const aboutTemplate = actual.ALL_TOOLS.find(tool => tool.toolset === 'about');
  if (!aboutTemplate) throw new Error('Missing about tool fixture template');
  const scopedAboutFixture = {
    ...aboutTemplate,
    name: 'scoped_about_fixture',
    scope: ApiKeyScope.ME_READ,
  } satisfies (typeof actual.ALL_TOOLS)[number];
  // Gated on a scope no connector may request, so no consent could reveal it.
  const adminAboutFixture = {
    ...aboutTemplate,
    name: 'admin_about_fixture',
    scope: ApiKeyScope.ADMIN,
  } satisfies (typeof actual.ALL_TOOLS)[number];
  const allTools = [...actual.ALL_TOOLS, scopedAboutFixture, adminAboutFixture];
  return {
    ...actual,
    ALL_TOOLS: allTools,
    // The real one defaults to its own module's ALL_TOOLS, which never sees the fixtures above.
    hiddenTools: (ctx: Parameters<typeof actual.hiddenTools>[0], tools = allTools) => actual.hiddenTools(ctx, tools),
    registerBike4MindTools: (...a: unknown[]) => mockRegister(...a),
  };
});
// whats_new dispatches listWhatsNew: a baseApi stub stands in for the route, so the inner chain (auth, limiter) runs.
// A storage that signs nothing, so the blob client checks hosts against the deployment origin alone.
vi.mock('@server/mcp/hosted/blobs', async orig => {
  const actual = await orig<typeof import('@server/mcp/hosted/blobs')>();
  return {
    ...actual,
    createHostedBlobs: (baseUrl: string) =>
      actual.createHostedBlobs(baseUrl, async () => ({
        browserSigningOrigin: async () => '',
        getSignedUrl: async () => {
          throw new Error('no presign');
        },
      })),
  };
});

vi.mock('@server/mcp/hosted/operationHandlers', async orig => {
  const actual = await orig<typeof import('@server/mcp/hosted/operationHandlers')>();
  const listWhatsNew = async () => {
    const { baseApi } = await import('@server/middlewares/baseApi');
    return {
      default: baseApi(whatsNewStub.public ? { auth: false } : { requiredScopes: ['me:read'] as never }).get(
        (req, res) => {
          innerRoute(req);
          res.json({
            data: [{ id: 'n1', release_tag: 'v1', published_at: '2026-01-01', headline: 'Hello', summary: 'World' }],
            next_cursor: null,
          });
        }
      ),
    };
  };
  // The notebook resource's routes, stubbed so resources/list and resources/read dispatch without a DB.
  const notebook = async () => ({ default: (req: unknown, res: unknown) => notebookRoute(req, res) });
  // generate_image dispatches createImageJob: the stub answers with a queued job.
  const createImageJob = async () => {
    const { baseApi } = await import('@server/middlewares/baseApi');
    return {
      default: baseApi({ requiredScopes: ['ai:generate'] as never }).post((req, res) => {
        innerRoute(req);
        res.status(202).json({ group_id: 'g', data: [{ id: '65a0000000000000000000aa', state: 'pending' }] });
      }),
    };
  };
  // tasks/get on an image job dispatches getImageJob: the stub reports it still running.
  const getImageJob = async () => {
    const { baseApi } = await import('@server/middlewares/baseApi');
    return {
      default: baseApi({ requiredScopes: ['ai:generate'] as never }).get(async (req, res) => {
        await innerRoute(req);
        res.status(200).json({ id: '65a0000000000000000000aa', state: 'running', ...IMAGE_JOB_DATES });
      }),
    };
  };
  // get_live_artifact dispatches getPublishedPage: the stub answers that the page is gone.
  const getPublishedPage = async () => {
    const { baseApi } = await import('@server/middlewares/baseApi');
    return {
      default: baseApi({ requiredScopes: ['artifacts:publish'] as never }).get((req, res) => {
        innerRoute(req);
        res.status(404).json({ error: 'not found' });
      }),
    };
  };
  return {
    ...actual,
    OPERATION_HANDLERS: {
      ...actual.OPERATION_HANDLERS,
      getPublishedPage,
      listWhatsNew,
      createImageJob,
      getImageJob,
      listSessions: notebook,
      getSessionById: notebook,
      listSessionQuests: notebook,
    },
  };
});
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
    userRepository: { findById: (...a: unknown[]) => mockFindUser(...a) },
  };
});

import {
  API_KEY_RATE_LIMIT_HEADER_NAMES,
  ApiKeyScope,
  CreditHolderType,
  MCP_API_KEY_SCOPES,
  MCP_ROUTE_CONFINED_SCOPE_FAMILIES,
} from '@bike4mind/common';
import { CREDENTIAL_MESSAGES, KEYLESS_INITIALIZE_REFUSED_CLIENTS } from '@server/mcp/hosted/credential';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { ALL_TOOLS } from '@bike4mind/mcp-server';
import { routeBodyLimit } from '@server/mcp/hosted/operationHandlers';
import route, { config, MCP_KEYLESS_REQUESTS_PER_MINUTE, MCP_ROUTE_SCOPES } from '../index';

const USER_ID = '65a000000000000000000001';
const BLOCKED_IP = '6.6.6.6';
const KEY = 'Bearer b4m_live_test';

function withKey(overrides: Record<string, unknown> = {}) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: USER_ID,
    scopes: [...MCP_API_KEY_SCOPES],
    explicitScopeOnly: true,
    createdAt: new Date(),
    rateLimit: { requestsPerMinute: 240, requestsPerDay: 5000 },
    ...overrides,
  });
}

type Rpc = Record<string, unknown> | unknown[];
const rpc = (method: string, params?: Record<string, unknown>, id: number | null = 1) => ({
  jsonrpc: '2.0',
  ...(id === null ? {} : { id }),
  method,
  ...(params ? { params } : {}),
});
const initialize = (protocolVersion: string) =>
  rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '0' } });
const toolCall = (name: string, args: Record<string, unknown> = {}) => rpc('tools/call', { name, arguments: args });

async function post(
  body: Rpc,
  { headers = {}, query = {} }: { headers?: Record<string, string | undefined>; query?: Record<string, string> } = {}
) {
  const search = new URLSearchParams(query).toString();
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: `/api/mcp${search ? `?${search}` : ''}`,
      query,
      // An undefined value drops the header, as a client that never sends it.
      headers: Object.fromEntries(
        Object.entries({
          authorization: KEY,
          host: 'localhost:3000',
          'x-forwarded-proto': 'https',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          'user-agent': 'claude-code/2.1.0',
          ...headers,
        }).filter(([, v]) => v !== undefined)
      ),
      body,
    } as never,
    { eventEmitter: EventEmitter }
  );
  await route(req as never, res as never);
  const raw = res._getData() as string | object;
  const json = typeof raw === 'string' ? (raw ? JSON.parse(raw) : undefined) : raw;
  return { status: res._getStatusCode(), headers: res._getHeaders(), json };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockExpiredKey.mockReset().mockResolvedValue(false);
  mockFindUser.mockResolvedValue({
    id: USER_ID,
    _id: USER_ID,
    groups: [],
    tags: [],
    isBanned: false,
    disputePending: false,
    aupAcceptedVersion: 'v1',
  });
  mockLogUsage.mockResolvedValue(undefined);
  mockCallerModels.mockResolvedValue({ models: [] });
  mockCheckRateLimit.mockResolvedValue({
    allowed: true,
    headers: Object.fromEntries(API_KEY_RATE_LIMIT_HEADER_NAMES.map(h => [h, '1'])),
  });
  mockAcquire.mockResolvedValue(true);
  mockRelease.mockResolvedValue(undefined);
  mockHandshakeWindow.mockResolvedValue({ success: true, count: 1, expiresAt: new Date(Date.now() + 60_000) });
  notebookRoute.mockImplementation((_req, res: { status: (n: number) => { json: (b: unknown) => void } }) =>
    res.status(200).json({ id: '0123456789abcdef01234567', name: 'Plan', data: [], next_cursor: null })
  );
  withKey();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('credential screen', () => {
  it.each([
    ['a Basic credential', { authorization: 'Basic dXNlcjpwYXNz' }, {}, CREDENTIAL_MESSAGES.notMcpKey],
    [
      'a session JWT as Bearer',
      { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.x' },
      {},
      CREDENTIAL_MESSAGES.notMcpKey,
    ],
    ['a malformed b4m_ Bearer value', { authorization: 'Bearer b4m_abc-def' }, {}, CREDENTIAL_MESSAGES.notMcpKey],
    ['a key in x-api-key', { authorization: '', 'x-api-key': 'b4m_live_test' }, {}, CREDENTIAL_MESSAGES.xApiKey],
    ['a key in the URL', {}, { api_key: 'b4m_live_test' }, CREDENTIAL_MESSAGES.inUrl],
  ])('refuses %s with a 401 Bearer challenge before any key lookup', async (_label, headers, query, message) => {
    const res = await post(initialize('2025-06-18'), { headers, query });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.json).toMatchObject({ error: message });
    expect(mockValidate).not.toHaveBeenCalled();
  });

  it.each([
    ['a general API key', { explicitScopeOnly: false }],
    ['an OAuth exchange key', { oauthExchangeClientId: 'client-1' }],
    ['an org-owned key', { organizationId: 'org-1', billingOwnerType: CreditHolderType.Organization }],
  ])(
    'refuses %s after it authenticates',
    async (_label, overrides) => {
      withKey(overrides);
      const res = await post(initialize('2025-06-18'));
      expect(res.status).toBe(401);
      expect(res.json).toMatchObject({ error: CREDENTIAL_MESSAGES.notMcpKey });
    },
    60_000
  );

  it('serves a personal key confined to the email campaign scope only the tools that need no scope', async () => {
    withKey({ explicitScopeOnly: undefined, scopes: [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE] });
    expect((await post(initialize('2025-06-18'))).status).toBe(200);

    const list = await post(rpc('tools/list'));
    expect(list.status).toBe(200);
    const unscoped = new Set(ALL_TOOLS.filter(tool => tool.scope === null).map(tool => tool.name));
    const names = list.json.result.tools.map((tool: { name: string }) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name: string) => !unscoped.has(name))).toEqual([]);
  }, 60_000);

  it('refuses a key holding none of the MCP scopes with the MCP-key message, not a scope 403', async () => {
    withKey({ explicitScopeOnly: false, scopes: [ApiKeyScope.CHAT_COMPLETIONS] });
    const res = await post(initialize('2025-06-18'));
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ error: CREDENTIAL_MESSAGES.notMcpKey });
  }, 60_000);

  it.each([
    ['expired', CREDENTIAL_MESSAGES.expired],
    ['not_found', CREDENTIAL_MESSAGES.invalid],
  ])(
    'says why a %s key is refused',
    async (reason, message) => {
      mockValidate.mockResolvedValue({ isValid: false, reason });
      const res = await post(initialize('2025-06-18'));
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.json).toMatchObject({ error: message });
    },
    60_000
  );

  it('says the key was refused, not that it is the wrong kind, when the chain refuses it without a reason', async () => {
    mockFindUser.mockResolvedValue(null);
    const res = await post(initialize('2025-06-18'));
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ error: CREDENTIAL_MESSAGES.refused });
  }, 60_000);

  it('preserves the expired-key reason and renewal metadata after a prefix lookup miss', async () => {
    vi.stubEnv('APP_URL', 'https://app.example.test');
    mockValidate.mockResolvedValue({ isValid: false, reason: 'not_found' });
    mockExpiredKey.mockResolvedValue(true);

    const res = await post(initialize('2025-06-18'));

    expect(mockExpiredKey).toHaveBeenCalledWith('b4m_live_test', expect.any(Object));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="https://app.example.test/.well-known/oauth-protected-resource/mcp"'
    );
    expect(res.json).toMatchObject({
      error: CREDENTIAL_MESSAGES.expired,
      errorCode: 'api_key_expired',
      renewal: { renew_url: 'https://app.example.test/profile?tab=api-keys' },
    });
    expect(mockRegister).not.toHaveBeenCalled();
    expect(mockAcquire).not.toHaveBeenCalled();
  }, 60_000);

  it('answers an expired key on tools/call with the typed 401 and renewal link', async () => {
    vi.stubEnv('APP_URL', 'https://app.example.test');
    mockValidate.mockResolvedValue({ isValid: false, reason: 'not_found' });
    mockExpiredKey.mockResolvedValue(true);

    const res = await post(toolCall('about_bike4mind'));

    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="https://app.example.test/.well-known/oauth-protected-resource/mcp"'
    );
    expect(res.json).toMatchObject({
      error: CREDENTIAL_MESSAGES.expired,
      errorCode: 'api_key_expired',
      renewal: { renew_url: 'https://app.example.test/profile?tab=api-keys' },
    });
    expect(mockRegister).not.toHaveBeenCalled();
  }, 60_000);

  it('keeps an expired key typed when no renewal origin is configured', async () => {
    vi.stubEnv('APP_URL', '');
    mockValidate.mockResolvedValue({ isValid: false, reason: 'not_found' });
    mockExpiredKey.mockResolvedValue(true);

    const res = await post(initialize('2025-06-18'));

    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ error: CREDENTIAL_MESSAGES.expired, errorCode: 'api_key_expired' });
    expect(res.json).not.toHaveProperty('renewal');
  }, 60_000);

  it.each(['unknown', 'lookup failure'])(
    'keeps %s key refusals generic without expiry metadata',
    async state => {
      mockValidate.mockResolvedValue({ isValid: false, reason: 'not_found' });
      if (state === 'lookup failure') mockExpiredKey.mockRejectedValue(new Error('unavailable'));

      const res = await post(initialize('2025-06-18'));

      expect(res.status).toBe(401);
      expect(res.json).toMatchObject({ error: CREDENTIAL_MESSAGES.invalid });
      expect(res.json).not.toHaveProperty('errorCode');
      expect(res.json).not.toHaveProperty('renewal');
    },
    60_000
  );

  const everyMethod = [
    ['initialize', initialize('2025-06-18')],
    ['ping', rpc('ping')],
    ['tools/list', rpc('tools/list')],
    ['prompts/list', rpc('prompts/list')],
    ['resources/list', rpc('resources/list')],
    ['an id-less notification', rpc('notifications/initialized', undefined, null)],
    ['tools/call on an about tool', toolCall('about_bike4mind')],
    ['tools/call on another tool', toolCall('wait_for_job')],
  ] as const;

  it.each(everyMethod)(
    'refuses a malformed Authorization header on %s with a 401',
    async (_label, body) => {
      const res = await post(body, { headers: { authorization: 'Bearer b4m_abc-def' } });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.json).toMatchObject({ error: CREDENTIAL_MESSAGES.notMcpKey });
      expect(mockRegister).not.toHaveBeenCalled();
    },
    60_000
  );

  it.each(everyMethod)(
    'refuses a key the chain rejects on %s with a 401',
    async (_label, body) => {
      mockValidate.mockResolvedValue({ isValid: false, reason: 'expired' });
      const res = await post(body);
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.json).toMatchObject({ error: CREDENTIAL_MESSAGES.expired });
      expect(mockRegister).not.toHaveBeenCalled();
    },
    60_000
  );
});

describe('keyless', () => {
  const keyless = (body: Rpc, query: Record<string, string> = {}, headers: Record<string, string> = {}) =>
    post(body, { headers: { authorization: undefined, ...headers }, query });
  const refused = KEYLESS_INITIALIZE_REFUSED_CLIENTS as Set<string>;
  let shippedRefused: string[];
  beforeEach(() => {
    shippedRefused = [...refused];
    whatsNewStub.public = true;
  });
  afterEach(() => {
    refused.clear();
    shippedRefused.forEach(n => refused.add(n));
    whatsNewStub.public = false;
  });
  const names = (r: Awaited<ReturnType<typeof post>>) => (r.json.result.tools as { name: string }[]).map(t => t.name);

  it('initializes without looking up a key', async () => {
    const res = await keyless(initialize('2025-11-25'));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ result: { serverInfo: { name: 'bike4mind' } } });
    expect(mockValidate).not.toHaveBeenCalled();
    expect(mockFindUser).not.toHaveBeenCalled();

    const emptyHeader = await post(initialize('2025-11-25'), { headers: { authorization: '' } });
    expect(emptyHeader.status).toBe(200);
  }, 60_000);

  it('answers ping and accepts an id-less notification', async () => {
    const ping = await keyless(rpc('ping'));
    expect(ping.status).toBe(200);
    expect(ping.json).toMatchObject({ id: 1, result: {} });
    const note = await keyless(rpc('notifications/initialized', undefined, null));
    expect(note.status).toBe(202);
  }, 60_000);

  it('lists every default tool unfiltered by scope, and honours ?toolsets=', async () => {
    const list = await keyless(rpc('tools/list'));
    expect(list.status).toBe(200);
    expect(mockRegister).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scopes: 'all' }));
    expect(names(list)).toContain('about_bike4mind');

    // Same list a key holding every scope sees.
    withKey({ scopes: [...MCP_API_KEY_SCOPES] });
    const keyed = await post(rpc('tools/list'));
    expect(names(list)).toEqual(names(keyed));

    const jobsOnly = await keyless(rpc('tools/list'), { toolsets: 'jobs' });
    expect(names(jobsOnly)).not.toContain('about_bike4mind');
    expect(names(jobsOnly).length).toBeGreaterThan(0);
  }, 60_000);

  it('passes prompts/list and resources/list to the server, which has none to list, as with a key', async () => {
    for (const method of ['prompts/list', 'resources/list']) {
      const res = await keyless(rpc(method));
      expect(res.status, method).toBe(200);
      expect(res.json, method).toMatchObject({ id: 1, error: { code: -32601 } });
      expect(mockRegister, method).toHaveBeenCalled();
    }
  }, 60_000);

  it('runs an about tool without a key, a slot or a charge', async () => {
    const res = await keyless(toolCall('about_bike4mind'));
    expect(res.status).toBe(200);
    expect(res.json.result.isError).toBeFalsy();
    expect(res.json.result.structuredContent).toMatchObject({ result: { app_url: 'https://localhost:3000' } });
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockLogUsage).not.toHaveBeenCalled();
  }, 60_000);

  const expectNoKeyWork = () => {
    expect(mockValidate).not.toHaveBeenCalled();
    expect(mockFindUser).not.toHaveBeenCalled();
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockLogUsage).not.toHaveBeenCalled();
  };

  it('runs whats_new without a key through its public route', async () => {
    const res = await keyless(toolCall('whats_new'));
    expect(res.status).toBe(200);
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(innerRoute).toHaveBeenCalledTimes(1);
    expect(res.json.result.isError).toBeFalsy();
    expect(res.json.result.structuredContent).toMatchObject({
      result: { notes: [{ id: 'n1', untrusted_title: 'Hello', untrusted_body: 'World' }] },
    });
    expectNoKeyWork();
  }, 60_000);

  it('answers list_public_models without a key with its own needs-a-key text, not a 401', async () => {
    const res = await keyless(toolCall('list_public_models'));
    expect(res.status).toBe(200);
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toContain('Listing models needs a Bike4Mind key with the me:read');
    expectNoKeyWork();
  }, 60_000);

  it.each(['wait_for_job', 'no_such_tool'])(
    'answers %s with a 401 whose challenge points at the protected-resource metadata, which starts sign-in',
    async name => {
      vi.stubEnv('APP_URL', 'https://app.example.test');
      const res = await keyless(toolCall(name));
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe(
        'Bearer resource_metadata="https://app.example.test/.well-known/oauth-protected-resource/mcp"'
      );
      const text = res.json.error as string;
      expect(text).toContain(
        'claude mcp add --transport http bike4mind https://localhost:3000/mcp --scope user --header'
      );
      expect(mockRegister).not.toHaveBeenCalled();
    },
    60_000
  );

  it('counts every keyless request against a per-IP limit, and returns its 429', async () => {
    for (const ip of ['8.8.8.8', '9.9.9.9']) {
      // x-forwarded-for is the spoofable fallback; the deployed key is the CloudFront viewer address.
      await keyless(rpc('tools/list'), {}, { 'cloudfront-viewer-address': `${ip}:4711`, 'x-forwarded-for': '1.2.3.4' });
      expect(mockHandshakeWindow).toHaveBeenLastCalledWith(
        `rate-limit:${ip}:POST /api/mcp keyless`,
        MCP_KEYLESS_REQUESTS_PER_MINUTE,
        60_000
      );
    }
    expect(mockBlockedIP).toHaveBeenCalledWith({ surface: 'app' });

    mockRegister.mockClear();
    mockHandshakeWindow.mockResolvedValue({ success: false, count: 120, expiresAt: new Date(Date.now() + 30_000) });
    const limited = await keyless(toolCall('about_bike4mind'));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(mockRegister).not.toHaveBeenCalled();
  }, 60_000);

  it('refuses a blocked IP on the keyless path before any tool is served', async () => {
    const res = await keyless(toolCall('about_bike4mind'), {}, { 'cloudfront-viewer-address': `${BLOCKED_IP}:4711` });
    expect(res.status).toBe(403);
    expect(mockRegister).not.toHaveBeenCalled();
  }, 60_000);

  it('refuses a keyless batch with a 401 and serves nothing', async () => {
    const res = await keyless([rpc('tools/list'), toolCall('about_bike4mind', {})] as unknown as Rpc);
    expect(res.status).toBe(401);
    expect(mockRegister).not.toHaveBeenCalled();
  }, 60_000);

  it('refuses a scope-bearing about fixture before tool registration', async () => {
    const res = await keyless(toolCall('scoped_about_fixture'));
    expect(res.status).toBe(401);
    expect(mockRegister).not.toHaveBeenCalled();
    expect(res.json.error as string).toContain('claude mcp add --transport http bike4mind');
    expectNoKeyWork();
  }, 60_000);

  it('only serves about tools that need no scope without a key', async () => {
    const { ALL_TOOLS } = await vi.importActual<typeof import('@bike4mind/mcp-server')>('@bike4mind/mcp-server');
    const about = ALL_TOOLS.filter(t => t.toolset === 'about');
    expect(about.length).toBeGreaterThan(0);
    expect(about.every(t => t.scope === null)).toBe(true);
  });

  it('does not run the keyless limiter or IP check on a keyed request', async () => {
    await post(toolCall('about_bike4mind'));
    // baseApi's own writes-only check still runs on the keyed path.
    expect(mockBlockedIP).not.toHaveBeenCalledWith({ surface: 'app' });
    expect(mockHandshakeWindow).not.toHaveBeenCalledWith(
      expect.stringContaining('keyless'),
      expect.anything(),
      expect.anything()
    );
  }, 60_000);

  it('refuses a keyless method outside the keyless set as a missing credential', async () => {
    const res = await keyless(rpc('resources/read', { uri: 'x' }));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.json).toMatchObject({ error: CREDENTIAL_MESSAGES.missing });
  }, 60_000);

  it('answers a keyless initialize with a 401 for a client listed as refused, and keeps discovery for others', async () => {
    refused.add('legacy-client');
    const init = (name: string) =>
      rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '0' } });
    const listed = await keyless(init('Legacy-Client'));
    expect(listed.status).toBe(401);
    expect(listed.headers['www-authenticate']).toBe('Bearer');
    expect(listed.json).toMatchObject({ error: CREDENTIAL_MESSAGES.missing });

    const other = await keyless(init('claude-code'));
    expect(other.status).toBe(200);
  }, 60_000);
});

describe('protocol', () => {
  it.each(['2025-03-26', '2025-06-18', '2025-11-25'])(
    'initializes at %s and answers tools/list',
    async version => {
      const init = await post(initialize(version));
      expect(init.status).toBe(200);
      expect(init.json).toMatchObject({ result: { protocolVersion: version, serverInfo: { name: 'bike4mind' } } });

      const list = await post(rpc('tools/list'), { headers: { 'mcp-protocol-version': version } });
      expect(list.status).toBe(200);
      const names = (list.json.result.tools as { name: string }[]).map(t => t.name);
      expect(names).toContain('about_bike4mind');
    },
    60_000
  );

  it('accepts the initialized notification with 202 and an empty body', async () => {
    const res = await post(rpc('notifications/initialized', undefined, null));
    expect(res.status, JSON.stringify(res.json)).toBe(202);
  }, 60_000);

  it('refuses a batch', async () => {
    const res = await post([rpc('tools/list')]);
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ error: { code: -32600 } });
  }, 60_000);

  it('refuses a body over 6 MB with 413', async () => {
    const res = await post(rpc('tools/list'), { headers: { 'content-length': String(6 * 1024 * 1024 + 1) } });
    expect(res.status).toBe(413);
  }, 60_000);

  it('takes a body up to its 6 MB limit, past the 1 MB default', async () => {
    const res = await post(rpc('tools/list'), { headers: { 'content-length': String(5 * 1024 * 1024) } });
    expect(res.status).toBe(200);
  }, 60_000);

  it("sets Next's body parser to at least the 6 MB baseApi limit", () => {
    expect(routeBodyLimit({ config })).toBeGreaterThanOrEqual(6 * 1024 * 1024);
  });

  it('names exactly the MCP key scopes and the admitted confined families on its door', () => {
    expect([...MCP_ROUTE_SCOPES].sort()).toEqual(
      [...MCP_API_KEY_SCOPES, ...MCP_ROUTE_CONFINED_SCOPE_FAMILIES.flat()].sort()
    );
  });

  it('refuses GET', async () => {
    const { req, res } = createMocks({ method: 'GET', url: '/api/mcp', headers: { authorization: KEY } } as never, {
      eventEmitter: EventEmitter,
    });
    await route(req as never, res as never);
    expect(res._getStatusCode()).toBe(405);
  }, 60_000);
});

describe('protocol 2026-07-28', () => {
  const MODERN = '2026-07-28';
  const TASKS_EXT = 'io.modelcontextprotocol/tasks';
  /** A per-request-envelope message and the headers the SDK requires to match it. */
  const modern = (
    method: string,
    params: Record<string, unknown> = {},
    {
      version = MODERN,
      tasks = true,
      name,
      headers = {},
    }: { version?: string; tasks?: boolean; name?: string; headers?: Record<string, string | undefined> } = {}
  ) =>
    post(
      rpc(method, {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
          'io.modelcontextprotocol/clientCapabilities': tasks ? { extensions: { [TASKS_EXT]: {} } } : {},
        },
      }),
      {
        headers: {
          'mcp-protocol-version': version,
          'mcp-method': method,
          ...(name === undefined ? {} : { 'mcp-name': name }),
          ...headers,
        },
      }
    );
  const toolNames = (r: Awaited<ReturnType<typeof post>>) =>
    (r.json.result.tools as { name: string }[]).map(t => t.name).sort();
  const IMAGE_JOB = 'image_job:65a0000000000000000000aa';
  const listCapabilities = {
    tools: { listChanged: false },
    prompts: { listChanged: false },
    resources: { listChanged: false, subscribe: false },
  };

  it('answers server/discover with server info and the Tasks extension, uncharged', async () => {
    const warn = vi.spyOn(console, 'warn');
    const res = await modern('server/discover');
    // The SDK's json-mode notice goes to the request logger's filter, not console, on every request.
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.result).toMatchObject({
      supportedVersions: [MODERN],
      capabilities: { ...listCapabilities, extensions: { [TASKS_EXT]: {} } },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'bike4mind' } },
    });
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockHandshakeWindow).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('answers server/discover without a key', async () => {
    const res = await modern('server/discover', {}, { headers: { authorization: undefined } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.result.supportedVersions).toEqual([MODERN]);
    expect(res.json.result.capabilities).toMatchObject({ tools: listCapabilities.tools });
    expect(res.json.result.capabilities).not.toHaveProperty('prompts');
    expect(res.json.result.capabilities).not.toHaveProperty('resources');
    expect(mockValidate).not.toHaveBeenCalled();
  }, 60_000);

  it.each(['2025-06-18', '2025-03-26'])(
    'lists the same tools as a client initialized at %s',
    async version => {
      const init = await post(initialize(version));
      expect(init.json).toMatchObject({ result: { protocolVersion: version, capabilities: listCapabilities } });
      const legacy = await post(rpc('tools/list'), { headers: { 'mcp-protocol-version': version } });
      const current = await modern('tools/list');
      expect(current.status).toBe(200);
      expect(toolNames(current)).toContain('about_bike4mind');
      expect(toolNames(current)).toEqual(toolNames(legacy));
    },
    60_000
  );

  it('refuses a protocol version it does not serve', async () => {
    const res = await modern('tools/list', {}, { version: '2099-01-01' });
    expect(res.status).toBe(400);
    expect(res.json.error).toBeDefined();
  }, 60_000);

  it('returns a task for a job-starting tool call when the client declares Tasks, and the envelope otherwise', async () => {
    const args = { name: 'generate_image', arguments: { prompt: 'a bicycle', model: 'gpt-image-1', wait_seconds: 0 } };
    const task = await modern('tools/call', args, { name: 'generate_image' });
    expect(task.status, JSON.stringify(task.json)).toBe(200);
    expect(task.json.result).toMatchObject({
      resultType: 'task',
      taskId: IMAGE_JOB,
      status: 'working',
      createdAt: IMAGE_JOB_DATES.created_at,
      lastUpdatedAt: IMAGE_JOB_DATES.updated_at,
    });
    const outcomes = () =>
      mockLogUsage.mock.calls
        .map(([p]) => p)
        .filter(p => p.endpoint === '/api/mcp')
        .map(p => p.mcpOutcome);
    expect(outcomes()).toEqual(['pending']);

    const plain = await modern('tools/call', args, { name: 'generate_image', tasks: false });
    expect(plain.json.result).toMatchObject({ structuredContent: { status: 'pending', job: IMAGE_JOB } });
    expect(outcomes()).toEqual(['pending', 'pending']);
    expect(innerRoute.mock.calls.map(([request]) => request.method)).toEqual(['POST', 'GET', 'POST']);
  }, 60_000);

  it('refuses a keyless tasks/get with the Bearer challenge', async () => {
    const res = await modern(
      'tasks/get',
      { taskId: IMAGE_JOB },
      { name: IMAGE_JOB, headers: { authorization: undefined } }
    );
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(mockAcquire).not.toHaveBeenCalled();
  }, 60_000);

  it.each(['tasks/get', 'tasks/cancel'])(
    'holds an in-flight slot for %s and labels its usage row',
    async method => {
      const res = await modern(method, { taskId: 'nope:1' }, { name: 'nope:1' });
      expect(res.json.error).toMatchObject({ code: -32602 });
      expect(mockAcquire).toHaveBeenCalledTimes(1);
      expect(mockRelease).toHaveBeenCalledWith('mcp-inflight:k1', mockAcquire.mock.calls[0][1]);
      expect(mockLogUsage).toHaveBeenCalledWith(expect.objectContaining({ mcpTool: method }));
    },
    60_000
  );

  it("polls a task under the caller's key and holds the slot until the dispatch ends", async () => {
    const order: string[] = [];
    innerRoute.mockImplementationOnce(async () => {
      order.push('dispatch start');
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push('dispatch end');
    });
    mockRelease.mockImplementationOnce(async () => {
      order.push('release');
    });
    const res = await modern('tasks/get', { taskId: IMAGE_JOB }, { name: IMAGE_JOB });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.result).toMatchObject({
      resultType: 'complete',
      taskId: IMAGE_JOB,
      status: 'working',
      createdAt: IMAGE_JOB_DATES.created_at,
      lastUpdatedAt: IMAGE_JOB_DATES.updated_at,
    });
    expect(innerRoute).toHaveBeenCalledTimes(1);
    expect(innerRoute.mock.calls[0][0].headers.authorization).toBe(KEY);
    expect(mockAcquire).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['dispatch start', 'dispatch end', 'release']);
  }, 60_000);

  it('refuses tasks/get when the key has every slot busy', async () => {
    mockAcquire.mockResolvedValue(false);
    const res = await modern('tasks/get', { taskId: IMAGE_JOB }, { name: IMAGE_JOB });
    expect(res.json.error).toMatchObject({ code: -32000, message: expect.stringContaining('calls running') });
  }, 60_000);
});

describe('connector access token (OAuth sign-in)', () => {
  const CONNECTOR = 'Bearer b4mc_fam1.secret';
  const grant = (scopes: string[]) => ({
    ok: true,
    grant: {
      user: { id: USER_ID, _id: USER_ID, groups: [], tags: [], aupAcceptedVersion: 'v1' },
      clientId: 'https://claude.example/client.json',
      scopes,
      familyId: 'fam1',
      grantId: '65a0000000000000000000aa',
      exposureCeiling: 'organization',
    },
  });

  beforeEach(() => {
    mockTouchLastUsed.mockResolvedValue(undefined);
  });

  it('serves the tools the grant holds, without an API key lookup', async () => {
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ]));
    const res = await post(rpc('tools/list'), { headers: { authorization: CONNECTOR } });
    expect(res.status).toBe(200);
    expect(mockResolveConnector).toHaveBeenCalledWith('b4mc_fam1.secret');
    expect(mockValidate).not.toHaveBeenCalled();
    expect((res.json.result.tools as unknown[]).length).toBeGreaterThan(0);
    expect(mockTouchLastUsed).toHaveBeenCalledWith('65a0000000000000000000aa');
  }, 60_000);

  it("passes the grant's exposure ceiling to the tools", async () => {
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ]));
    await post(toolCall('whoami'), { headers: { authorization: CONNECTOR } });
    expect(mockRegister).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ exposureCeiling: 'organization' })
    );
  }, 60_000);

  it('answers a tool its scopes hide with 403 insufficient_scope naming the scopes to ask for', async () => {
    vi.stubEnv('APP_URL', 'https://app.example.test');
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ]));
    const res = await post(toolCall('list_artifacts'), { headers: { authorization: CONNECTOR } });

    expect(res.status).toBe(403);
    expect(res.headers['www-authenticate']).toBe(
      'Bearer error="insufficient_scope", scope="me:read notebooks:read", ' +
        'resource_metadata="https://app.example.test/.well-known/oauth-protected-resource/mcp"'
    );
    expect(res.json).toMatchObject({ jsonrpc: '2.0', id: 1, error: { code: -32000 } });
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockRegister).not.toHaveBeenCalled();
  }, 60_000);

  it('logs a usage row under the grant id for a connector tool call, with its outcome', async () => {
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ]));
    await post(toolCall('whoami'), { headers: { authorization: CONNECTOR } });
    const rows = mockLogUsage.mock.calls.map(([p]) => p).filter(p => p.endpoint === '/api/mcp');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      keyId: '65a0000000000000000000aa',
      userId: USER_ID,
      source: 'mcp',
      mcpTool: 'whoami',
      mcpOutcome: 'ok',
    });
  }, 60_000);

  it('counts one API request for a tool call that succeeds, and none for one that fails', async () => {
    mockRecordFeatureUsed.mockClear();
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ARTIFACTS_PUBLISH]));
    await post(toolCall('get_live_artifact', { page: 'aB3dE5gH7jK9' }), { headers: { authorization: CONNECTOR } });
    expect(mockRecordFeatureUsed).not.toHaveBeenCalled();

    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ]));
    await post(toolCall('whoami'), { headers: { authorization: CONNECTOR } });
    expect(mockRecordFeatureUsed.mock.calls.map(([, feature]) => feature)).toEqual(['api_request']);
  }, 60_000);

  it('logs the page a connector live-artifact call acted on, with its cause', async () => {
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ARTIFACTS_PUBLISH]));
    await post(toolCall('get_live_artifact', { page: 'aB3dE5gH7jK9' }), { headers: { authorization: CONNECTOR } });
    const rows = mockLogUsage.mock.calls.map(([p]) => p).filter(p => p.endpoint === '/api/mcp');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      keyId: '65a0000000000000000000aa',
      mcpTool: 'get_live_artifact',
      mcpOutcome: 'tool_error',
      mcpErrorCause: 'not_found',
      mcpPage: 'aB3dE5gH7jK9',
    });
  }, 60_000);

  it('logs a connector step-up refusal as a missing-scope protocol error', async () => {
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ]));
    await post(toolCall('list_artifacts'), { headers: { authorization: CONNECTOR } });
    const rows = mockLogUsage.mock.calls.map(([p]) => p).filter(p => p.endpoint === '/api/mcp');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      keyId: '65a0000000000000000000aa',
      statusCode: 403,
      mcpOutcome: 'protocol_error',
      mcpErrorCause: 'missing_scope',
    });
  }, 60_000);

  it('sends no step-up for a tool gated on a scope no connector may request', async () => {
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ]));
    const res = await post(toolCall('admin_about_fixture'), { headers: { authorization: CONNECTOR } });
    expect(res.status).toBe(200);
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(mockAcquire).toHaveBeenCalled();
  }, 60_000);

  it('sends no step-up for a paid scope the grant holds once the account is non-spending', async () => {
    mockAccessTier.mockResolvedValueOnce('nonSpending');
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ, ApiKeyScope.AI_GENERATE]));
    const res = await post(toolCall('generate_image'), { headers: { authorization: CONNECTOR } });
    expect(res.status).toBe(200);
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(mockAcquire).toHaveBeenCalled();
  }, 60_000);

  it('keeps the unknown-tool answer for a tool that does not exist', async () => {
    mockResolveConnector.mockResolvedValue(grant([ApiKeyScope.ME_READ]));
    const res = await post(toolCall('no_such_tool'), { headers: { authorization: CONNECTOR } });
    expect(res.status).toBe(200);
    expect(res.headers['www-authenticate']).toBeUndefined();
  }, 60_000);

  it('keeps the unknown-tool answer for an API key whose scopes hide the tool', async () => {
    withKey({ scopes: [ApiKeyScope.ME_READ] });
    const res = await post(toolCall('list_artifacts'));
    expect(res.status).toBe(200);
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(mockAcquire).toHaveBeenCalled();
    const row = mockLogUsage.mock.calls.map(([p]) => p).find(p => p.endpoint === '/api/mcp');
    expect(row).toMatchObject({
      mcpTool: 'list_artifacts',
      mcpOutcome: 'protocol_error',
      mcpErrorCause: 'missing_scope',
    });
  }, 60_000);

  it('answers a revoked grant with a 401 that sends the client back to sign-in', async () => {
    vi.stubEnv('APP_URL', 'https://app.example.test');
    mockResolveConnector.mockResolvedValue({ ok: false, reason: 'revoked' });
    const res = await post(rpc('tools/list'), { headers: { authorization: CONNECTOR } });
    expect(res.status).toBe(401);
    expect(res.json.error).toBe(CREDENTIAL_MESSAGES.connectorToken);
    expect(res.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="https://app.example.test/.well-known/oauth-protected-resource/mcp"'
    );
  }, 60_000);
});

describe('toolsets', () => {
  it('limits tools/list to ?toolsets= plus the always-on jobs toolset', async () => {
    const all = await post(rpc('tools/list'));
    const about = await post(rpc('tools/list'), { query: { toolsets: 'jobs' } });
    const names = (r: typeof all) => (r.json.result.tools as { name: string }[]).map(t => t.name);
    expect(names(all)).toContain('about_bike4mind');
    expect(names(about)).not.toContain('about_bike4mind');
    expect(names(about).length).toBeGreaterThan(0);
  }, 60_000);

  it('answers an unknown toolset with 400', async () => {
    const res = await post(rpc('tools/list'), { query: { toolsets: 'nope' } });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/Unknown toolset/);
  }, 60_000);
});

describe('prompts and resources', () => {
  it('(AC) lists the publish and triage prompts, the page templates, and serves the publish rules', async () => {
    const prompts = await post(rpc('prompts/list'));
    expect((prompts.json.result.prompts as { name: string }[]).map(p => p.name)).toEqual([
      'publish-live-artifact',
      'continue-notebook',
      'triage-comments',
    ]);
    const templates = await post(rpc('resources/templates/list'));
    expect((templates.json.result.resourceTemplates as { uriTemplate: string }[]).map(t => t.uriTemplate)).toEqual([
      'b4m://live-artifact/{publicId}',
      'b4m://live-artifact/{publicId}/comments',
      'b4m://notebook/{id}',
    ]);
    const resources = await post(rpc('resources/list'));
    expect(resources.json.result.resources).toEqual([
      expect.objectContaining({ uri: 'b4m://docs/publish-rules', mimeType: 'text/markdown' }),
    ]);
    const doc = await post(rpc('resources/read', { uri: 'b4m://docs/publish-rules' }));
    expect(doc.json.result.contents[0].text).toMatch(/^# Publishing Live Artifacts/);
  }, 60_000);

  it('lists neither without the live_artifacts toolset', async () => {
    const prompts = await post(rpc('prompts/list'), { query: { toolsets: 'about' } });
    expect(prompts.json.result.prompts).toEqual([]);
  }, 60_000);
});

describe('tool context', () => {
  const ctx = () => mockRegister.mock.calls[0][1] as { exposureCeiling?: string; blobs: unknown; baseUrl: string };

  it("carries the key's own exposure ceiling and a blob client", async () => {
    withKey({ exposureCeiling: 'organization' });
    await post(rpc('tools/list'));
    expect(ctx()).toMatchObject({ exposureCeiling: 'organization', baseUrl: 'https://localhost:3000' });
    expect(ctx().blobs).toEqual({
      resolve: expect.any(Function),
      get: expect.any(Function),
      put: expect.any(Function),
    });
  }, 60_000);

  it('leaves the ceiling out for an uncapped key', async () => {
    await post(rpc('tools/list'));
    expect(ctx().exposureCeiling).toBeUndefined();
  }, 60_000);

  it('allows blob transfers to the configured origin, never one the Host header names, on self-host too', async () => {
    // Self-host is where the Host header could otherwise pick the origin, so this is the case that discriminates.
    vi.stubEnv('B4M_SELF_HOST', 'true');
    vi.stubEnv('APP_URL', 'https://app.configured.example');
    try {
      await post(rpc('tools/list'), { headers: { host: '10.0.0.5:8080', 'x-forwarded-proto': 'http' } });
      const blobs = ctx().blobs as { resolve: (url: string) => Promise<string> };
      await expect(blobs.resolve('http://10.0.0.5:8080/api/publish/artifact/draft-upload')).rejects.toThrow(/Refused/);
      await expect(blobs.resolve('/api/publish/artifact/draft-upload?draftId=d')).resolves.toBe(
        'https://app.configured.example/api/publish/artifact/draft-upload?draftId=d'
      );
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('hands tools the budget signal the transport runs under', async () => {
    await post(rpc('tools/list'));
    const signal = (ctx() as { signal?: unknown }).signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal).toBe(mockTransportOptions.mock.calls[0][0].signal);
  }, 60_000);
});

describe('resources and prompts', () => {
  it('lists the notebook resource template and the continue-notebook prompt', async () => {
    const templates = await post(rpc('resources/templates/list'));
    expect(templates.json.result.resourceTemplates).toContainEqual(
      expect.objectContaining({ uriTemplate: 'b4m://notebook/{id}', mimeType: 'text/markdown' })
    );
    const prompts = await post(rpc('prompts/list'));
    expect((prompts.json.result.prompts as { name: string }[]).map(p => p.name)).toContain('continue-notebook');
  }, 60_000);

  it('holds an in-flight slot for resources/read and refuses it past the cap', async () => {
    mockAcquire.mockResolvedValue(false);
    const res = await post(rpc('resources/read', { uri: 'b4m://notebook/0123456789abcdef01234567' }));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      id: 1,
      error: { code: -32000, message: expect.stringMatching(/already has 4 calls/) },
    });
    expect(mockRegister).not.toHaveBeenCalled();
  }, 60_000);

  const NOTEBOOK_URI = 'b4m://notebook/0123456789abcdef01234567';
  const expectSlotReleased = () => {
    expect(mockAcquire).toHaveBeenCalledTimes(1);
    expect(mockAcquire).toHaveBeenCalledWith('mcp-inflight:k1', expect.any(String), 4, expect.any(Number));
    expect(mockRelease).toHaveBeenCalledWith('mcp-inflight:k1', mockAcquire.mock.calls[0][1]);
  };

  it('acquires and releases one in-flight slot for a resources/read that succeeds', async () => {
    const res = await post(rpc('resources/read', { uri: NOTEBOOK_URI }));
    expect(res.json.result.contents[0].text).toContain('# Notebook 0123456789abcdef01234567');
    expect(notebookRoute).toHaveBeenCalled();
    expectSlotReleased();
  }, 60_000);

  it.each([
    [
      'answers 404',
      () =>
        notebookRoute.mockImplementationOnce((_req, res: { status: (n: number) => { json: (b: unknown) => void } }) =>
          res.status(404).json({ error: 'Not found' })
        ),
    ],
    [
      'throws',
      () =>
        notebookRoute.mockImplementationOnce(() => {
          throw new Error('route failed');
        }),
    ],
  ])(
    'releases the slot when the resources/read route %s',
    async (_label, arrange) => {
      arrange();
      const res = await post(rpc('resources/read', { uri: NOTEBOOK_URI }));
      expect(res.json.error).toBeDefined();
      expectSlotReleased();
    },
    60_000
  );

  it('acquires and releases one in-flight slot for resources/list', async () => {
    const res = await post(rpc('resources/list'));
    expect(res.json.result.resources).toEqual([expect.objectContaining({ uri: 'b4m://docs/publish-rules' })]);
    expect(notebookRoute).toHaveBeenCalledTimes(1);
    expectSlotReleased();
  }, 60_000);
});

describe('credit-spending tools', () => {
  const listed = async () => ((await post(rpc('tools/list'))).json.result.tools as { name: string }[]).map(t => t.name);
  const AI_SCOPES: string[] = [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE];

  it('lists generate_image and send_message only to a key that opted into their scopes', async () => {
    withKey({ scopes: MCP_API_KEY_SCOPES.filter(scope => !AI_SCOPES.includes(scope)) });
    expect(await listed()).not.toContain('generate_image');
    expect(await listed()).not.toContain('send_message');
    withKey({ scopes: [ApiKeyScope.ME_READ, ApiKeyScope.AI_GENERATE] });
    expect(await listed()).toContain('generate_image');
    expect(await listed()).not.toContain('send_message');
    withKey({ scopes: [ApiKeyScope.ME_READ, ApiKeyScope.AI_CHAT] });
    expect(await listed()).toContain('send_message');
    expect(await listed()).not.toContain('generate_image');
  }, 60_000);

  it('starts an image through the in-process route and returns its job', async () => {
    const res = await post(
      toolCall('generate_image', { prompt: 'a lighthouse', model: 'gpt-image-1', wait_seconds: 0 })
    );
    expect(res.status).toBe(200);
    expect(res.json.result.structuredContent).toMatchObject({
      status: 'pending',
      job: 'image_job:65a0000000000000000000aa',
    });
    expect(innerRoute.mock.calls[0][0].body).toEqual({
      model: 'gpt-image-1',
      mode: 'generate',
      prompt: 'a lighthouse',
    });
  }, 60_000);
});

describe('tools/call', () => {
  it('runs the tool, holds and releases one in-flight slot, and logs the tool name', async () => {
    const res = await post(toolCall('about_bike4mind'));
    expect(res.status).toBe(200);
    expect(res.json.result.structuredContent).toMatchObject({ result: { app_url: 'https://localhost:3000' } });
    expect(mockAcquire).toHaveBeenCalledWith('mcp-inflight:k1', expect.any(String), 4, expect.any(Number));
    expect(mockRelease).toHaveBeenCalledWith('mcp-inflight:k1', mockAcquire.mock.calls[0][1]);
    expect(mockLogUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: '/api/mcp',
        mcpTool: 'about_bike4mind',
        source: 'mcp',
        mcpClient: 'claude-code',
      })
    );
  }, 60_000);

  it("passes the key's exposure ceiling and expiry to the tools, and whoami reports them", async () => {
    withKey({
      exposureCeiling: 'organization',
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      scopes: [ApiKeyScope.READ_FILES],
    });
    const res = await post(toolCall('whoami'));
    expect(mockRegister).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ exposureCeiling: 'organization', credentialExpiresAt: '2027-01-01T00:00:00.000Z' })
    );
    expect(res.json.result.structuredContent).toMatchObject({
      status: 'done',
      result: {
        credential: {
          kind: 'http',
          scopes: [ApiKeyScope.READ_FILES],
          exposure_ceiling: 'organization',
          expires_at: '2027-01-01T00:00:00.000Z',
        },
        account: null,
      },
    });
    expect(mockLogUsage).toHaveBeenCalledWith(expect.objectContaining({ mcpTool: 'whoami' }));
  }, 60_000);

  it('keeps a key with no expiry or stored ceiling as never-expiring and uncapped', async () => {
    const res = await post(toolCall('whoami'));
    expect(mockRegister).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ exposureCeiling: undefined, credentialExpiresAt: null })
    );
    expect(res.json.result.structuredContent.result.credential).toMatchObject({
      exposure_ceiling: null,
      expires_at: null,
    });
  }, 60_000);

  it('logs an ok outcome for a tool that succeeds', async () => {
    await post(toolCall('whats_new'));
    const row = mockLogUsage.mock.calls.map(([p]) => p).find(p => p.endpoint === '/api/mcp');
    expect(row).toMatchObject({ mcpTool: 'whats_new', mcpOutcome: 'ok' });
    expect(row.mcpErrorCause).toBeUndefined();
  }, 60_000);

  it('logs a tool error caused by a missing scope on the route the tool dispatched', async () => {
    // whats_new is visible to any key; its route stub requires me:read, which this key lacks.
    withKey({ scopes: [ApiKeyScope.READ_FILES] });
    const res = await post(toolCall('whats_new'));
    expect(res.json.result.isError).toBe(true);
    const row = mockLogUsage.mock.calls.map(([p]) => p).find(p => p.endpoint === '/api/mcp');
    expect(row).toMatchObject({ mcpTool: 'whats_new', mcpOutcome: 'tool_error', mcpErrorCause: 'missing_scope' });
  }, 60_000);

  it('logs the page a live-artifact call acted on, with its cause', async () => {
    const res = await post(toolCall('get_live_artifact', { page: 'aB3dE5gH7jK9' }));
    expect(res.json.result.isError).toBe(true);
    expect(innerRoute.mock.calls[0][0].query).toMatchObject({ public_id: 'aB3dE5gH7jK9' });
    const row = mockLogUsage.mock.calls.map(([p]) => p).find(p => p.endpoint === '/api/mcp');
    expect(row).toMatchObject({
      mcpTool: 'get_live_artifact',
      mcpOutcome: 'tool_error',
      mcpErrorCause: 'not_found',
      mcpPage: 'aB3dE5gH7jK9',
    });
  }, 60_000);

  it('logs an unknown tool name as unknown', async () => {
    await post(toolCall('no_such_tool'));
    expect(mockLogUsage).toHaveBeenCalledWith(expect.objectContaining({ mcpTool: 'unknown' }));
  }, 60_000);

  it('refuses the call past the in-flight cap with a tool error and runs nothing', async () => {
    mockAcquire.mockResolvedValue(false);
    const res = await post(toolCall('about_bike4mind'));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id: 1, result: { isError: true } });
    expect(res.json.result.content[0].text).toMatch(/already has 4 calls running/);
    expect(mockRelease).not.toHaveBeenCalled();
    expect(mockRegister).not.toHaveBeenCalled();
    expect(mockLogUsage).toHaveBeenCalledTimes(1);
    expect(mockLogUsage.mock.calls[0][0].mcpTool).toBeUndefined();
    expect(mockLogUsage.mock.calls[0][0]).toMatchObject({
      mcpOutcome: 'protocol_error',
      mcpErrorCause: 'rate_limited',
    });
  }, 60_000);

  it('charges the key rate limit for a tool call but not for the handshake', async () => {
    await post(initialize('2025-11-25'));
    await post(rpc('notifications/initialized', undefined, null));
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    await post(toolCall('about_bike4mind'));
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
  }, 60_000);
});

describe('hosted model catalog authorization', () => {
  it('serves the real model route through a mintable personal MCP key with me:read', async () => {
    withKey({ scopes: [ApiKeyScope.ME_READ], billingOwnerType: CreditHolderType.User });
    const res = await post(toolCall('list_public_models'));
    expect(res.status).toBe(200);
    expect(res.json.result.isError).toBeFalsy();
    expect(res.json.result.structuredContent).toEqual({
      status: 'done',
      result: { models: [], next_cursor: null },
    });
    expect(mockValidate).toHaveBeenCalledTimes(2);
    expect(mockCallerModels).toHaveBeenCalledTimes(1);
    expect(mockCallerModels.mock.calls[0][0].id).toBe(USER_ID);
    expect(mockCallerModels.mock.calls[0][2]).toEqual({ organizationId: undefined, viaApiKey: true });
  }, 60_000);

  it('keeps a different mintable MCP scope from reading the account catalog', async () => {
    withKey({ scopes: [ApiKeyScope.READ_FILES], billingOwnerType: CreditHolderType.User });
    const res = await post(toolCall('list_public_models'));
    expect(res.status).toBe(200);
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toContain('me:read');
    expect(mockCallerModels).not.toHaveBeenCalled();
  }, 60_000);
});

describe('handshake volume', () => {
  it("counts handshakes in their own per-key window of twice the key's per-minute ceiling", async () => {
    await post(initialize('2025-11-25'));
    expect(mockHandshakeWindow).toHaveBeenCalledWith('mcp-handshake:k1', 480, 60_000);
    await post(rpc('notifications/initialized', undefined, null));
    expect(mockHandshakeWindow).toHaveBeenCalledTimes(2);
    expect(mockHandshakeWindow).toHaveBeenLastCalledWith('mcp-handshake:k1', 480, 60_000);
    await post(toolCall('about_bike4mind'));
    expect(mockHandshakeWindow).toHaveBeenCalledTimes(2);
  }, 60_000);

  it('refuses a handshake past that window with 429 and Retry-After', async () => {
    mockHandshakeWindow.mockResolvedValue({ success: false, count: 480, expiresAt: new Date(Date.now() + 30_000) });
    const res = await post(initialize('2025-11-25'));
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(mockRegister).not.toHaveBeenCalled();
  }, 60_000);
});

describe('one charge per tool call', () => {
  it('charges the key once for a tool call whose tool dispatches a route, and never for the inner route', async () => {
    const res = await post(toolCall('whats_new'));
    expect(res.status).toBe(200);
    expect(innerRoute).toHaveBeenCalledTimes(1);
    // Outer request and inner route each authenticate the key; only the outer one is charged.
    expect(mockValidate).toHaveBeenCalledTimes(2);
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
  }, 60_000);
});

describe('in-flight slot release', () => {
  const heldSlot = () => mockAcquire.mock.calls[0][1];

  it.each([
    [
      'tool registration throws',
      () =>
        mockRegister.mockImplementationOnce(() => {
          throw new Error('register failed');
        }),
    ],
    [
      'the transport throws',
      () =>
        vi
          .spyOn(WebStandardStreamableHTTPServerTransport.prototype, 'handleRequest')
          .mockRejectedValueOnce(new Error('transport failed')),
    ],
    [
      'server.close() rejects',
      () => vi.spyOn(McpServer.prototype, 'close').mockRejectedValueOnce(new Error('close failed')),
    ],
  ])(
    'releases the slot when %s',
    async (_label, arrange) => {
      arrange();
      await post(toolCall('about_bike4mind'));
      expect(mockRelease).toHaveBeenCalledWith('mcp-inflight:k1', heldSlot());
    },
    60_000
  );
});

describe('self-host', () => {
  it('answers with the request origin, over http when no proxy says https', async () => {
    vi.stubEnv('B4M_SELF_HOST', 'true');
    const res = await post(toolCall('about_bike4mind'), {
      headers: { host: 'b4m.lan:8080', 'x-forwarded-proto': '' },
    });
    expect(res.status).toBe(200);
    expect(res.json.result.structuredContent).toMatchObject({ result: { app_url: 'http://b4m.lan:8080' } });
  }, 60_000);
});
