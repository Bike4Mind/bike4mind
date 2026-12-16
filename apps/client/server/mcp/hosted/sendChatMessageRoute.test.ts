// @vitest-environment node
/**
 * The hosted MCP sendChatMessage route runs the same chat turn chain as POST /api/chat, minus the deprecation
 * headers. Driven through the real adapter chain; a rejected body keeps it clear of the handler's data edges.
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
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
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

import { ApiKeyScope } from '@bike4mind/common';

type Route = (req: unknown, res: unknown) => Promise<void>;

const fire = (body: unknown, scopes: ApiKeyScope[]) => {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    explicitScopeOnly: true,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
  const payload = JSON.stringify(body);
  return createMocks(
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
};

const expectNoDeprecationHeaders = (res: { getHeader(name: string): unknown }) => {
  expect(res.getHeader('Deprecation')).toBeUndefined();
  expect(res.getHeader('Sunset')).toBeUndefined();
  expect(res.getHeader('Link')).toBeUndefined();
};

describe('hosted sendChatMessage route', () => {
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
  });

  it('rejects an invalid body with 422 and no deprecation headers', async () => {
    const hosted = (await import('./sendChatMessageRoute')).default as Route;
    const { req, res } = fire({ message: 123 }, [ApiKeyScope.AI_CHAT]);
    await hosted(req, res);
    expect(res._getStatusCode()).toBe(422);
    expectNoDeprecationHeaders(res);
  });

  it('rejects an under-scoped key with 403 and no deprecation headers', async () => {
    const hosted = (await import('./sendChatMessageRoute')).default as Route;
    const { req, res } = fire({ message: 'hi' }, []);
    await hosted(req, res);
    expect(res._getStatusCode()).toBe(403);
    expectNoDeprecationHeaders(res);
  });

  it('still sends them on the pages route for the same body', async () => {
    const pages = (await import('@pages/api/chat')).default as Route;
    const { req, res } = fire({ message: 123 }, [ApiKeyScope.AI_CHAT]);
    await pages(req, res);
    expect(res._getStatusCode()).toBe(422);
    expect(res.getHeader('Deprecation')).toBe('@1796947200');
  });
});
