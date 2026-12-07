// @vitest-environment node
/**
 * The hosted MCP endpoint through the real baseApi chain (apiKeyAuth, the scope gate, apiKeyRateLimit), with key
 * validation, the DB and the in-flight lease mocked, as server/mcp/hosted/inProcessTransport.test.ts does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const {
  mockValidate,
  mockFindUser,
  mockLogUsage,
  mockCheckRateLimit,
  mockAcquire,
  mockRelease,
  mockHandshakeWindow,
  mockRegister,
  mockTransportOptions,
  innerRoute,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindUser: vi.fn(),
  mockLogUsage: vi.fn(),
  mockCheckRateLimit: vi.fn(),
  mockAcquire: vi.fn(),
  mockRelease: vi.fn(),
  mockHandshakeWindow: vi.fn(),
  mockRegister: vi.fn(),
  mockTransportOptions: vi.fn(),
  innerRoute: vi.fn(),
}));

vi.mock('@server/middlewares/apiKeyAnomalyDetection', () => ({
  apiKeyAnomalyDetection: () => (_req: unknown, _res: unknown, next: () => void) => next(),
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
vi.mock('@bike4mind/mcp-server', async orig => {
  const actual = await orig<typeof import('@bike4mind/mcp-server')>();
  mockRegister.mockImplementation(actual.registerBike4MindTools);
  return { ...actual, registerBike4MindTools: (...a: unknown[]) => mockRegister(...a) };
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
      default: baseApi({ requiredScopes: ['me:read'] as never }).get((req, res) => {
        innerRoute(req);
        res.json({ items: [], next_cursor: null });
      }),
    };
  };
  return { ...actual, OPERATION_HANDLERS: { ...actual.OPERATION_HANDLERS, listWhatsNew } };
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

import { API_KEY_RATE_LIMIT_HEADER_NAMES, ApiKeyScope, CreditHolderType, MCP_API_KEY_SCOPES } from '@bike4mind/common';
import { CREDENTIAL_MESSAGES } from '@server/mcp/hosted/credential';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { routeBodyLimit } from '@server/mcp/hosted/operationHandlers';
import route, { config, MCP_ROUTE_SCOPES } from '../index';

const USER_ID = '65a000000000000000000001';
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
  { headers = {}, query = {} }: { headers?: Record<string, string>; query?: Record<string, string> } = {}
) {
  const search = new URLSearchParams(query).toString();
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: `/api/mcp${search ? `?${search}` : ''}`,
      query,
      headers: {
        authorization: KEY,
        host: 'localhost:3000',
        'x-forwarded-proto': 'https',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        'user-agent': 'claude-code/2.1.0',
        ...headers,
      },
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
  mockCheckRateLimit.mockResolvedValue({
    allowed: true,
    headers: Object.fromEntries(API_KEY_RATE_LIMIT_HEADER_NAMES.map(h => [h, '1'])),
  });
  mockAcquire.mockResolvedValue(true);
  mockRelease.mockResolvedValue(undefined);
  mockHandshakeWindow.mockResolvedValue({ success: true, count: 1, expiresAt: new Date(Date.now() + 60_000) });
  withKey();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('credential screen', () => {
  it.each([
    ['no credential', { authorization: '' }, {}, CREDENTIAL_MESSAGES.missing],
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

  it('answers a refused tools/call with HTTP 200 and a tool error, so the client does not start OAuth', async () => {
    mockValidate.mockResolvedValue({ isValid: false, reason: 'expired' });
    const res = await post(toolCall('about_bike4mind'));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: CREDENTIAL_MESSAGES.expired }], isError: true },
    });

    const early = await post(toolCall('about_bike4mind'), { headers: { authorization: '' } });
    expect(early.status).toBe(200);
    expect(early.json).toMatchObject({ result: { isError: true } });
  }, 60_000);
});

describe('protocol', () => {
  it.each(['2025-06-18', '2025-11-25'])(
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

  it('names exactly the MCP key scopes on its door', () => {
    expect([...MCP_ROUTE_SCOPES].sort()).toEqual([...MCP_API_KEY_SCOPES].sort());
  });

  it('refuses GET', async () => {
    const { req, res } = createMocks({ method: 'GET', url: '/api/mcp', headers: { authorization: KEY } } as never, {
      eventEmitter: EventEmitter,
    });
    await route(req as never, res as never);
    expect(res._getStatusCode()).toBe(405);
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
  it('(AC) lists the publish prompt and serves the publish rules', async () => {
    const prompts = await post(rpc('prompts/list'));
    expect((prompts.json.result.prompts as { name: string }[]).map(p => p.name)).toEqual(['publish-live-artifact']);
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

  it('logs an unknown tool name as unknown', async () => {
    await post(toolCall('no_such_tool'));
    expect(mockLogUsage).toHaveBeenCalledWith(expect.objectContaining({ mcpTool: 'unknown' }));
  }, 60_000);

  it('refuses the call past the in-flight cap with a tool error and runs nothing', async () => {
    mockAcquire.mockResolvedValue(false);
    const res = await post(toolCall('about_bike4mind'));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id: 1, result: { isError: true } });
    expect(res.json.result.content[0].text).toMatch(/already has 4 tool calls running/);
    expect(mockRelease).not.toHaveBeenCalled();
    expect(mockRegister).not.toHaveBeenCalled();
    expect(mockLogUsage).toHaveBeenCalledTimes(1);
    expect(mockLogUsage.mock.calls[0][0].mcpTool).toBeUndefined();
  }, 60_000);

  it('charges the key rate limit for a tool call but not for the handshake', async () => {
    await post(initialize('2025-11-25'));
    await post(rpc('notifications/initialized', undefined, null));
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    await post(toolCall('about_bike4mind'));
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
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
