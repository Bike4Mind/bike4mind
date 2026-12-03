// @vitest-environment node
/**
 * The hosted MCP endpoint through the real baseApi chain (apiKeyAuth, the scope gate, apiKeyRateLimit), with key
 * validation, the DB and the in-flight lease mocked, as server/mcp/hosted/inProcessTransport.test.ts does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const { mockValidate, mockFindUser, mockLogUsage, mockCheckRateLimit, mockAcquire, mockRelease } = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindUser: vi.fn(),
  mockLogUsage: vi.fn(),
  mockCheckRateLimit: vi.fn(),
  mockAcquire: vi.fn(),
  mockRelease: vi.fn(),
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
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
    userRepository: { findById: (...a: unknown[]) => mockFindUser(...a) },
    cacheRepository: {
      tryAcquireLease: (...a: unknown[]) => mockAcquire(...a),
      releaseLease: (...a: unknown[]) => mockRelease(...a),
    },
  };
});

import { API_KEY_RATE_LIMIT_HEADER_NAMES, ApiKeyScope, CreditHolderType, MCP_API_KEY_SCOPES } from '@bike4mind/common';
import { CREDENTIAL_MESSAGES } from '@server/mcp/hosted/credential';
import route from '../index';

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
  withKey();
});

afterEach(() => vi.unstubAllEnvs());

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
  }, 60_000);

  it('charges the key rate limit for a tool call but not for the handshake', async () => {
    await post(initialize('2025-11-25'));
    await post(rpc('notifications/initialized', undefined, null));
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    await post(toolCall('about_bike4mind'));
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
  }, 60_000);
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
