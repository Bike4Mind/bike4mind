// @vitest-environment node
/**
 * POST /api/chat is deprecated in favour of /api/v1/turns. This drives the real
 * adapter chain with the real `chatContract` (the same contract pages/api/chat.ts
 * wraps) and a stub handler, and asserts the deprecation headers reach callers on
 * a handled response and on a rejected one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const { mockValidate, mockFindById, mockApiKeyRateLimit, mockCheckClientVersion, mockAccessTier } = vi.hoisted(() => ({
  mockAccessTier: vi.fn(async (): Promise<'full' | 'nonSpending' | 'none'> => 'full'),
  mockValidate: vi.fn(),
  mockFindById: vi.fn(),
  mockApiKeyRateLimit: vi.fn(),
  mockCheckClientVersion: vi.fn(),
}));

// The gate's own logic is covered in server-utils; here only its place in the prelude matters.
vi.mock('@bike4mind/server-utils/middlewares/clientVersionGate', () => ({
  checkClientVersion: mockCheckClientVersion,
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  // extractApiKeyFromHeaders stays real - apiKeyAuth's header parsing is under test.
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockApiKeyRateLimit(...a),
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({
  API_KEY_ACCESS_DENIED_MESSAGE: 'API keys require an active paid subscription',
  resolveApiKeyAccessTier: mockAccessTier,
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
// Trust is not under test here; pass the key's own rate limit through.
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

import { ApiKeyScope, chatContract, CHAT_ROUTE_DEPRECATION } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';

type RouteArgs = Parameters<ReturnType<typeof nextRouteForContract>>;

const fire = (body: unknown) => {
  const payload = JSON.stringify(body);
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/chat',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        'x-api-key': 'b4m_live_x',
      },
      body,
    },
    { eventEmitter: EventEmitter }
  );
  return { req: req as unknown as RouteArgs[0] & typeof req, res: res as unknown as RouteArgs[1] & typeof res };
};

const expectDeprecationHeaders = (res: { getHeader(name: string): unknown }) => {
  expect(res.getHeader('Deprecation')).toBe('@1796947200');
  expect(res.getHeader('Sunset')).toBe('Wed, 30 Jun 2027 00:00:00 GMT');
  expect(res.getHeader('Link')).toBe('</api/v1/turns>; rel="successor-version"');
};

describe('POST /api/chat deprecation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockResolvedValue({
      id: 'user-1',
      _id: 'user-1',
      isBanned: false,
      disputePending: false,
      aupAcceptedVersion: 'test',
    });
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

  it('declares the sunset and successor on the contract', () => {
    expect(chatContract.deprecated).toBe(CHAT_ROUTE_DEPRECATION);
    expect(CHAT_ROUTE_DEPRECATION).toEqual({ since: '2026-12-11', sunset: '2027-06-30', successor: '/api/v1/turns' });
  });

  it('sends Deprecation, Sunset and Link on a successful response', async () => {
    const route = nextRouteForContract(chatContract).post((_req, res) => res.status(200).json({ id: 'q1' }));
    const { req, res } = fire({ message: 'hi' });
    await route(req, res);
    expect(res._getStatusCode()).toBe(200);
    expectDeprecationHeaders(res);
  });

  it('sends them on a 4xx the handler raises', async () => {
    const route = nextRouteForContract(chatContract).post((_req, res) => res.status(404).json({ error: 'nope' }));
    const { req, res } = fire({ message: 'hi' });
    await route(req, res);
    expect(res._getStatusCode()).toBe(404);
    expectDeprecationHeaders(res);
  });

  it('sends them when the body fails validation', async () => {
    const route = nextRouteForContract(chatContract).post(vi.fn());
    const { req, res } = fire({ message: 123 });
    await route(req, res);
    expect(res._getStatusCode()).toBe(422);
    expectDeprecationHeaders(res);
  });
});
