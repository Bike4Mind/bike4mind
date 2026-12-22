/**
 * Dispatches through real routes (baseApi, apiKeyAuth, the scope gate, apiKeyRateLimit) with key validation and the
 * DB mocked, as mcpOperationScopeGate.test.ts does, but past the auth chain into the handler.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const { mockValidate, mockFindUser, mockLogUsage, mockCheckRateLimit } = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindUser: vi.fn(),
  mockLogUsage: vi.fn(),
  mockCheckRateLimit: vi.fn(),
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
// The request path imports these per file (baseApi, apiKeyAuth), so the barrel mocks below do not reach them.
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
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
    userRepository: { findById: (...a: unknown[]) => mockFindUser(...a) },
    creditLotRepository: { findByOwner: vi.fn().mockResolvedValue([]) },
  };
});
// getMe's own reads, so the handler answers.
vi.mock('@bike4mind/database/models/billing/CreditLotModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  creditLotRepository: { findByOwner: vi.fn().mockResolvedValue([]) },
}));
vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({
  getRequestActiveSubscriptions: vi.fn().mockResolvedValue([]),
}));
vi.mock('@server/me/resolveCallerPlan', () => ({
  resolveCallerPlan: () => ({ tier: 'free', subscription: null, personalMonthlyCreditAllowance: 0 }),
}));
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({
  getUserEntitlements: vi.fn().mockResolvedValue({}),
  toEntitlementUser: (u: unknown) => u,
}));

import { API_KEY_RATE_LIMIT_HEADER_NAMES, ApiKeyScope, MCP_API_KEY_SCOPES } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { createInProcessTransport, dispatchUserAgent } from './inProcessTransport';
import { OPERATION_HANDLERS, OPTIONAL_ROUTE, STDIO_ONLY } from './operationHandlers';

const USER_ID = '65a000000000000000000001';
const outer = {
  headers: { authorization: 'Bearer b4m_live_test', host: 'app.example.com', 'x-forwarded-proto': 'https' },
  socket: { remoteAddress: '10.0.0.5' },
};

function withKey(scopes: readonly string[]) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: USER_ID,
    scopes: [...scopes],
    explicitScopeOnly: true,
    createdAt: new Date(),
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
}

type Options = Parameters<typeof createInProcessTransport>[0];
const transport = (handlers?: Options['handlers'], signal?: AbortSignal, optionalRoutes?: Options['optionalRoutes']) =>
  createInProcessTransport({
    outer,
    signal: signal ?? new AbortController().signal,
    mcpClient: 'claude-code',
    handlers,
    optionalRoutes,
  });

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
  withKey(MCP_API_KEY_SCOPES);
});

describe('createInProcessTransport through real routes', () => {
  it('runs the route scope gate: an MCP key without the scope gets the route 403', async () => {
    withKey(MCP_API_KEY_SCOPES.filter(s => s !== ApiKeyScope.ME_READ));
    const res = await transport().call('getMe');
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ required_scopes: [ApiKeyScope.ME_READ] });
  }, 60_000);

  it('answers getMe with 200 JSON and logs the inner call with the mcp source', async () => {
    const res = await transport().call('getMe');
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ id: USER_ID });
    expect(mockValidate).toHaveBeenCalledWith('b4m_live_test', expect.anything(), expect.anything());
    expect(mockLogUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: '/api/v1/me',
        statusCode: 200,
        source: 'mcp',
        mcpClient: 'claude-code',
        ipAddress: '10.0.0.5',
      })
    );
  }, 60_000);

  it('does not charge the key rate counters for a dispatched request; the same route over HTTP does', async () => {
    await transport().call('getMe');
    expect(mockCheckRateLimit).not.toHaveBeenCalled();

    const route = (await import('@pages/api/v1/me')).default as (req: unknown, res: unknown) => Promise<void>;
    const { req, res } = createMocks(
      { method: 'GET', url: '/api/v1/me', headers: { authorization: 'Bearer b4m_live_test' } } as never,
      { eventEmitter: EventEmitter }
    );
    await route(req, res);
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('answers a pending operation with 501 and never dispatches it', async () => {
    const res = await transport({ ...OPERATION_HANDLERS, getMcpConfirmation: null }).call('getMcpConfirmation', {
      params: { id: 'x' },
    });
    expect(res.status).toBe(501);
    expect(mockValidate).not.toHaveBeenCalled();
  });

  it('answers a stdio-only operation with 501 and never dispatches it', async () => {
    const res = await transport({ createSessionTurn: STDIO_ONLY }).call('createSessionTurn', { body: {} });
    expect(res).toMatchObject({ status: 501, json: { error: 'createSessionTurn is not available on this server.' } });
    expect(mockValidate).not.toHaveBeenCalled();
  });
});

describe('createInProcessTransport optional routes', () => {
  it('answers 501 "not available on this server" when the deployment does not serve the route', async () => {
    const res = await transport({ getMe: OPTIONAL_ROUTE }, undefined, {}).call('getMe');
    expect(res).toMatchObject({ status: 501, json: { error: 'getMe is not available on this server.' } });
    expect(mockValidate).not.toHaveBeenCalled();
  });

  it('runs the linked route keyed by its OPERATIONS path, with params, query and body intact', async () => {
    const seen = vi.fn();
    const handler = baseApi({ requiredScopes: [ApiKeyScope.ARTIFACTS_PUBLISH] }).post((req, res) => {
      seen({ method: req.method, url: req.url, query: req.query, body: req.body });
      res.status(202).json({ ok: true });
    });
    const res = await transport({ publishArtifact: OPTIONAL_ROUTE }, undefined, {
      '/api/v1/artifacts/{id}/publish': async () => ({ default: handler }),
    }).call('publishArtifact', { params: { id: 'a1' }, query: { view: 'agent' }, body: { title: 't' } });
    expect(res).toMatchObject({ status: 202, json: { ok: true } });
    expect(seen).toHaveBeenCalledWith({
      method: 'POST',
      url: '/api/v1/artifacts/a1/publish?view=agent',
      query: expect.objectContaining({ id: 'a1', view: 'agent' }),
      body: { title: 't' },
    });
  }, 60_000);
});

describe('createInProcessTransport dispatch mechanics', () => {
  const route = (handler: (req: never, res: never) => unknown) => async () => ({ default: handler });

  it('reports a 3xx as a redirect without following it', async () => {
    const handler = baseApi({ requiredScopes: [ApiKeyScope.ARTIFACTS_PUBLISH] }).get((_req, res) => {
      res.setHeader('Location', 'https://files.example.com/signed');
      res.status(303).end();
    });
    const res = await transport({ downloadPublishedPageFile: route(handler) }).call('downloadPublishedPageFile', {
      params: { public_id: 'p_1' },
      query: { path: 'index.html' },
    });
    expect(res).toMatchObject({ status: 303, redirect: 'https://files.example.com/signed' });
    expect(res.bytes).toBeUndefined();
  }, 60_000);

  it('hands back non-JSON bodies as bytes', async () => {
    const handler = baseApi({ auth: false }).get((_req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.send('hello');
    });
    const res = await transport({ listWhatsNew: route(handler) }).call('listWhatsNew');
    expect(res.status).toBe(200);
    expect(new TextDecoder().decode(res.bytes)).toBe('hello');
  }, 60_000);

  it('rejects on abort, destroying the response so its close hooks run', async () => {
    const closed = vi.fn();
    let running!: () => void;
    const started = new Promise<void>(resolve => (running = resolve));
    const handler = (_req: never, res: EventEmitter) => {
      res.on('close', closed);
      running();
      // Never answers.
    };
    const controller = new AbortController();
    const pending = transport({ getMe: route(handler) }, controller.signal).call('getMe');
    await started;
    controller.abort(new Error('budget spent'));
    await expect(pending).rejects.toThrow('budget spent');
    expect(closed).toHaveBeenCalled();
  });

  it('never runs the route when the abort lands while its module loads', async () => {
    const handler = vi.fn();
    const controller = new AbortController();
    const load = async () => {
      controller.abort(new Error('budget spent'));
      return { default: handler };
    };
    await expect(transport({ getMe: load }, controller.signal).call('getMe')).rejects.toThrow('budget spent');
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a body over the route's own bodyParser.sizeLimit with 413, before the route runs", async () => {
    const uploads = await import('@pages/api/v1/published-pages/uploads/index');
    const handler = vi.fn(uploads.default);
    const res = await transport({ createPublishedPageUpload: async () => ({ ...uploads, default: handler }) }).call(
      'createPublishedPageUpload',
      { body: { pad: 'x'.repeat(256 * 1024) } }
    );
    expect(res.status).toBe(413);
    expect(handler).not.toHaveBeenCalled();
    expect(mockValidate).not.toHaveBeenCalled();
  }, 60_000);

  it('honours the per-call signal as well as the transport one', async () => {
    const controller = new AbortController();
    controller.abort(new Error('tool gave up'));
    await expect(transport().call('getMe', { signal: controller.signal })).rejects.toThrow('tool gave up');
    expect(mockValidate).not.toHaveBeenCalled();
  });

  it('answers a generic 500 when the route throws or fails to load, logging the detail', async () => {
    const logger = { error: vi.fn() };
    const failing = (handlers: Parameters<typeof transport>[0]) =>
      createInProcessTransport({ outer, signal: new AbortController().signal, logger, handlers });

    for (const [handlers, detail] of [
      [{ getMe: route(() => Promise.reject(new Error('boom: /var/task/secret'))) }, 'boom'],
      [{ getMe: () => Promise.reject(new Error('Cannot find module /var/task/x')) }, 'Cannot find module'],
    ] as const) {
      const res = await failing(handlers).call('getMe');
      expect(res).toMatchObject({ status: 500, json: { error: 'Internal server error' } });
      expect(JSON.stringify(res.json)).not.toContain(detail);
      expect(logger.error).toHaveBeenLastCalledWith(
        'MCP in-process dispatch failed',
        expect.objectContaining({
          operation: 'getMe',
          error: expect.objectContaining({ message: expect.stringContaining(detail) }),
        })
      );
    }
  });

  it('hands onDispatch each request with its answer, and null before rethrowing a throw', async () => {
    const onDispatch = vi.fn();
    const answering = (status: number) =>
      route((_req: never, res: { status: (n: number) => { json: (b: unknown) => void } }) =>
        res.status(status).json({ status })
      );
    const controller = new AbortController();
    const traced = (handlers: Options['handlers']) =>
      createInProcessTransport({ outer, signal: controller.signal, handlers, onDispatch });

    for (const status of [200, 202, 403, 503]) {
      const request = { params: { public_id: 'p_1' } };
      await traced({ getPublishedPage: answering(status) }).call('getPublishedPage', request);
      expect(onDispatch).toHaveBeenLastCalledWith(request, expect.objectContaining({ status, json: { status } }));
    }

    controller.abort(new Error('budget spent'));
    await expect(traced({ getMe: answering(200) }).call('getMe')).rejects.toThrow('budget spent');
    expect(onDispatch).toHaveBeenLastCalledWith({}, null);
    expect(onDispatch).toHaveBeenCalledTimes(5);
  });

  it('refuses a path param that could reach another route before any route runs', async () => {
    await expect(transport().call('getPublishedPage', { params: { public_id: '../../me' } })).rejects.toThrow(
      /Invalid path parameter/
    );
    expect(mockValidate).not.toHaveBeenCalled();
  });
});

describe('dispatchUserAgent', () => {
  it('names the MCP host when well-formed, else hosted', () => {
    expect(dispatchUserAgent('claude-code')).toBe('b4m-mcp/claude-code');
    expect(dispatchUserAgent(undefined)).toBe('b4m-mcp/hosted');
    expect(dispatchUserAgent('bad name/1')).toBe('b4m-mcp/hosted');
  });
});
