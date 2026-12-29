// @vitest-environment node
/**
 * Drives the five REAL installed-apps route modules through the REAL contract route chain
 * (nextRouteForContract -> baseApi auth), so the HTTP layer is covered: jwtOnly rejects api keys
 * before validating them, and service errors map to their HTTP status. Only the data/AWS edges and
 * the service itself are stubbed. Mocking approach mirrors server/middlewares/defineNextRoute.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { createMocks } from 'node-mocks-http';

const { mockValidate, mockFindById, mockApiKeyRateLimit, mockCheckClientVersion, service } = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindById: vi.fn(),
  mockApiKeyRateLimit: vi.fn(),
  mockCheckClientVersion: vi.fn(),
  service: { install: vi.fn(), list: vi.fn(), revoke: vi.fn(), getBundle: vi.fn(), availability: vi.fn() },
}));

vi.mock('@bike4mind/server-utils/middlewares/clientVersionGate', () => ({
  checkClientVersion: mockCheckClientVersion,
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockApiKeyRateLimit(...a),
}));

vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));

vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));

vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindById(...a) }),
  };
});
vi.mock('@bike4mind/database/connect', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindById(...a) }),
  };
});

// An nc() sub-router like the real export, rejecting when there is no JWT (see defineNextRoute.test.ts).
const JWT_USER = {
  id: '64a0000000000000000000a1',
  _id: '64a0000000000000000000a1',
  isBanned: false,
  disputePending: false,
};
vi.mock('@server/auth/auth', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const nc = (await import('next-connect')).default;
  const { UnauthorizedError: Unauthorized } = await import('@bike4mind/server-utils/utils/errors');
  const authRouter = nc<IncomingMessage & { user?: unknown }, ServerResponse>().use((req, _res, next) => {
    if (req.user) return next();
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ') && !header.includes('b4m_')) {
      req.user = JWT_USER;
      return next();
    }
    next(new Unauthorized('Unauthorized'));
  });
  return { ...actual, auth: authRouter };
});

vi.mock('@bike4mind/services', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  installedAppService: service,
}));
vi.mock('@bike4mind/server-utils/installedApps/installedAppAdapters', () => ({
  installAppAdapters: () => ({ kind: 'install' }),
  revokeAppAdapters: () => ({ kind: 'revoke' }),
  installedAppBundleAdapters: () => ({ kind: 'bundle' }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@server/middlewares/perUserRateLimit', () => ({
  perUserRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  blockedAtZeroTierLimit: () => () => 6,
}));

import { ApiKeyScope, ForbiddenError, NotFoundError } from '@bike4mind/common';
import collectionHandler from '../index';
import revokeHandler from '../[appId]/index';
import bundleHandler from '../[appId]/bundle';
import availabilityHandler from '../availability';

type Method = 'GET' | 'POST' | 'DELETE';
type Handler = (req: unknown, res: unknown) => Promise<unknown>;

const APP_ID = 'a0123456789abcdef01234567';
const INSTALL_BODY = { artifact_id: 'artifact_html_x_1_1', artifact_version: 1, grants: [] };

type Endpoint = {
  name: string;
  handler: Handler;
  method: Method;
  query: Record<string, string>;
  body?: unknown;
  serviceFn: ReturnType<typeof vi.fn>;
};

const endpoints: Endpoint[] = [
  { name: 'GET list', handler: collectionHandler as Handler, method: 'GET', query: {}, serviceFn: service.list },
  {
    name: 'POST install',
    handler: collectionHandler as Handler,
    method: 'POST',
    query: {},
    body: INSTALL_BODY,
    serviceFn: service.install,
  },
  {
    name: 'DELETE revoke',
    handler: revokeHandler as Handler,
    method: 'DELETE',
    query: { appId: APP_ID },
    serviceFn: service.revoke,
  },
  {
    name: 'GET bundle',
    handler: bundleHandler as Handler,
    method: 'GET',
    query: { appId: APP_ID },
    serviceFn: service.getBundle,
  },
  {
    name: 'GET availability',
    handler: availabilityHandler as Handler,
    method: 'GET',
    query: { artifact_id: INSTALL_BODY.artifact_id },
    serviceFn: service.availability,
  },
];

const [listEndpoint, installEndpoint, revokeEndpoint, bundleEndpoint] = endpoints;

async function fire(endpoint: Endpoint, auth: { apiKey?: string; jwt?: boolean }) {
  const payload = endpoint.body === undefined ? '' : JSON.stringify(endpoint.body);
  const { req, res } = createMocks(
    {
      method: endpoint.method,
      url: '/api/v1/installed-apps',
      query: endpoint.query,
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        ...(auth.apiKey ? { 'x-api-key': auth.apiKey } : {}),
        ...(auth.jwt ? { authorization: 'Bearer header.payload.sig' } : {}),
      },
      body: endpoint.body,
    },
    { eventEmitter: EventEmitter }
  );
  await endpoint.handler(req, res);
  return res;
}

describe('installed-apps HTTP layer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockResolvedValue({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false });
    mockApiKeyRateLimit.mockResolvedValue({ allowed: true, headers: {} });
    mockCheckClientVersion.mockResolvedValue(undefined);
    mockValidate.mockResolvedValue({
      isValid: true,
      keyId: 'k1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
  });

  it.each(endpoints)(
    '$name: 401s an api-key caller without validating the key or calling the service',
    async endpoint => {
      const res = await fire(endpoint, { apiKey: 'b4m_live_key' });

      expect(res._getStatusCode()).toBe(401);
      expect(endpoint.serviceFn).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
    }
  );

  it.each(endpoints)('$name: maps a NotFoundError from the service to 404', async endpoint => {
    endpoint.serviceFn.mockRejectedValue(new NotFoundError('Installed app not found'));

    const res = await fire(endpoint, { jwt: true });

    expect(res._getStatusCode()).toBe(404);
    expect(endpoint.serviceFn).toHaveBeenCalledTimes(1);
  });

  it.each([installEndpoint, bundleEndpoint])('$name: maps a ForbiddenError from the service to 403', async endpoint => {
    endpoint.serviceFn.mockRejectedValue(new ForbiddenError('Installed apps are turned off'));

    const res = await fire(endpoint, { jwt: true });

    expect(res._getStatusCode()).toBe(403);
  });

  it('GET list: 200 with an empty page, never refused by the setting', async () => {
    service.list.mockResolvedValue({ items: [], nextAfterId: null });

    const res = await fire(listEndpoint, { jwt: true });

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ data: [], next_cursor: null });
  });

  it('DELETE revoke: 200 with the revoked record', async () => {
    service.revoke.mockResolvedValue({ id: APP_ID, status: 'revoked' });

    const res = await fire(revokeEndpoint, { jwt: true });

    expect(res._getStatusCode()).toBe(200);
    expect(service.revoke).toHaveBeenCalledWith(JWT_USER.id, APP_ID, { kind: 'revoke' });
  });

  it('POST install: a JWT caller reaches the service with req.user.id first', async () => {
    service.install.mockResolvedValue({ id: APP_ID });

    const res = await fire(installEndpoint, { jwt: true });

    expect(res._getStatusCode()).toBe(201);
    expect(service.install).toHaveBeenCalledWith(JWT_USER.id, expect.objectContaining(INSTALL_BODY), {
      kind: 'install',
    });
  });
});
