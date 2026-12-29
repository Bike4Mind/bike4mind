// @vitest-environment node
/**
 * The standing agent permission routes through the REAL baseApi chain: a signed-in manager grants and revokes
 * it, a non-manager gets the missing-page 404, and an API key (MCP or ordinary, with every scope) is refused on
 * both methods because `jwtOnly` never installs the key chain. `auth` stands in for the JWT check: it admits a
 * request the key chain already authenticated, or one carrying the test bearer token, so a route that dropped
 * `jwtOnly` would let the key through here and fail. Same harness shape as ./mcpKey.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const { USER_ID, OWN_PAGE, OTHER_PAGE, pages, mockValidate, mockFindUser, mockSet } = vi.hoisted(() => {
  const USER_ID = '65a000000000000000000001';
  const page = (publicId: string, ownerId: string) => ({
    publicId,
    ownerId,
    tier: 'user',
    scopeId: ownerId,
    slug: 'q3-report',
    title: 'Q3 report',
    visibility: 'organization',
  });
  return {
    USER_ID,
    OWN_PAGE: 'k3x9d2',
    OTHER_PAGE: 'k3x9d3',
    pages: new Map([
      ['k3x9d2', page('k3x9d2', USER_ID)],
      ['k3x9d3', page('k3x9d3', '65a000000000000000000002')],
    ]),
    mockValidate: vi.fn(),
    mockFindUser: vi.fn(),
    mockSet: vi.fn(),
  };
});

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: async () => ({ allowed: true, retryAfter: undefined, headers: {} }),
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveUserRateLimitPerMin: async () => 100,
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/connect', () => ({ connectDB: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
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
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
  };
});
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    cacheRepository: {
      ...(actual.cacheRepository as object),
      tryIncrementWithinLimitFixedWindow: async (_key: string, _limit: number, windowMs: number) => ({
        success: true,
        expiresAt: new Date(Date.now() + windowMs),
      }),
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
    PublishedArtifact: {
      findOne: ({ publicId }: { publicId: string }) => ({
        select: () => ({ lean: async () => pages.get(publicId) ?? null }),
      }),
    },
    cacheRepository: {
      ...(actual.cacheRepository as object),
      tryIncrementWithinLimitFixedWindow: async (_key: string, _limit: number, windowMs: number) => ({
        success: true,
        expiresAt: new Date(Date.now() + windowMs),
      }),
    },
  };
});
vi.mock('@server/services/publish/loadLiveOwner', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  loadLivePublisher: async () => ({ name: 'Owner', username: 'owner', referralCode: null, canRefer: false }),
}));
vi.mock('@server/services/publish/managePublishedPages', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  setAgentUpdatePermission: (...a: unknown[]) => mockSet(...a),
}));
vi.mock('@server/auth/auth', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  // any: node-mocks-http req/res aren't structurally the Express types this seam is typed for.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  auth: (req: any, res: any, next: any) => {
    if (req.user) return next();
    if (req.headers.authorization === 'Bearer session-jwt') {
      req.user = { id: USER_ID, _id: USER_ID, groups: [], isAdmin: false };
      return next();
    }
    res.status(401).json({ error: 'Unauthorized' });
  },
}));

import { ApiKeyScope, MCP_API_KEY_SCOPES } from '@bike4mind/common';
import agentPermissionRoute from '../[public_id]/agent-permission';

type Method = 'PUT' | 'DELETE';
const SESSION = { authorization: 'Bearer session-jwt' };
const KEY = { 'x-api-key': 'sk-test-valid-key' };

async function fire(method: Method, publicId: string, headers: Record<string, string>) {
  const { req, res } = createMocks(
    {
      method,
      url: `/api/v1/published-pages/${publicId}/agent-permission`,
      query: { public_id: publicId },
      headers: { ...headers, 'content-type': 'application/json' },
    } as never,
    { eventEmitter: EventEmitter }
  );
  await (agentPermissionRoute as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
}

const GRANTED_AT = new Date('2026-12-04T10:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_URL', 'https://app.example.com');
  mockFindUser.mockResolvedValue({ id: USER_ID, _id: USER_ID, groups: [], isBanned: false, disputePending: false });
  mockSet.mockImplementation(async ({ on }: { on: boolean }) =>
    on ? { visibility: 'organization', grantedAt: GRANTED_AT } : null
  );
});

describe('a signed-in manager', () => {
  it('grants at the page visibility, then revokes', async () => {
    const put = await fire('PUT', OWN_PAGE, SESSION);
    expect(put._getStatusCode()).toBe(200);
    expect(put._getJSONData()).toEqual({
      agent_update_permission: { visibility: 'organization', granted_at: GRANTED_AT.toISOString() },
    });
    expect(mockSet).toHaveBeenLastCalledWith(
      expect.objectContaining({ publicId: OWN_PAGE, on: true, user: expect.objectContaining({ id: USER_ID }) })
    );

    const del = await fire('DELETE', OWN_PAGE, SESSION);
    expect(del._getStatusCode()).toBe(200);
    expect(del._getJSONData()).toEqual({ agent_update_permission: null });
    expect(mockSet).toHaveBeenLastCalledWith(expect.objectContaining({ publicId: OWN_PAGE, on: false }));
  });

  it("gets the missing-page 404 on another user's page and on a missing one", async () => {
    for (const publicId of [OTHER_PAGE, 'missing']) {
      expect((await fire('PUT', publicId, SESSION))._getStatusCode(), publicId).toBe(404);
      expect((await fire('DELETE', publicId, SESSION))._getStatusCode(), publicId).toBe(404);
    }
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("answers a manager's refused grant with the declared 404 and the service's reason", async () => {
    const { ForbiddenError } = await import('@bike4mind/server-utils/utils/errors');
    mockSet.mockRejectedValueOnce(
      new ForbiddenError('Only the page owner can allow agent updates', { errorCode: 'forbidden' })
    );
    const put = await fire('PUT', OWN_PAGE, SESSION);
    expect(put._getStatusCode()).toBe(404);
    expect(put._getJSONData()).toMatchObject({ error: 'Only the page owner can allow agent updates' });
  });
});

describe('an API key', () => {
  const asKey = (scopes: string[], explicitScopeOnly: boolean) =>
    mockValidate.mockResolvedValue({
      isValid: true,
      keyId: 'k1',
      userId: USER_ID,
      scopes,
      explicitScopeOnly,
      createdAt: new Date(),
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });

  it.each([
    ['an MCP key', [...MCP_API_KEY_SCOPES], true],
    ['an ordinary key with every scope', Object.values(ApiKeyScope) as string[], false],
  ])('%s is refused on PUT and DELETE, and the key is never validated', async (_name, scopes, explicit) => {
    asKey(scopes, explicit);
    for (const method of ['PUT', 'DELETE'] as const) {
      expect((await fire(method, OWN_PAGE, KEY))._getStatusCode(), method).toBe(401);
    }
    expect(mockValidate).not.toHaveBeenCalled();
    expect(mockSet).not.toHaveBeenCalled();
  });
});
