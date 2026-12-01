// @vitest-environment node
/**
 * An MCP key (`explicitScopeOnly`, holding MCP_API_KEY_SCOPES) through the REAL baseApi chain on the routes the
 * Live Artifact tools use: it manages the comments of its owner's private page and downloads its files, gets the
 * same 404 as anyone on a page its owner does not manage, and meets the per-user limit on comment edits and deletes.
 * The page lookup and annotation services are mocked; loadManagedPage and the real rateLimit middleware run, the
 * latter over an in-memory counter. Same harness shape as ./scopes.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const {
  TIER_LIMIT,
  USER_ID,
  OWN_PAGE,
  OTHER_PAGE,
  counters,
  mockValidate,
  mockFindUser,
  mockList,
  mockCreate,
  mockUpdate,
  mockDelete,
  mockDownload,
} = vi.hoisted(() => ({
  TIER_LIMIT: 3,
  USER_ID: '65a000000000000000000001',
  OWN_PAGE: 'k3x9d2',
  OTHER_PAGE: 'k3x9d3',
  counters: new Map<string, number>(),
  mockValidate: vi.fn(),
  mockFindUser: vi.fn(),
  mockList: vi.fn(),
  mockCreate: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockDownload: vi.fn(),
}));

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
  resolveUserRateLimitPerMin: async () => TIER_LIMIT,
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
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
      ...(actual.cacheRepository as object),
      tryIncrementWithinLimitFixedWindow: async (key: string, limit: number, windowMs: number) => {
        const count = (counters.get(key) ?? 0) + 1;
        counters.set(key, count);
        return { success: count <= limit, expiresAt: new Date(Date.now() + windowMs) };
      },
    },
  };
});
vi.mock('@server/services/publish/managePublishedPages', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const { NotFoundError } = await import('@bike4mind/server-utils/utils/errors');
  const page = {
    publicId: OWN_PAGE,
    ownerId: USER_ID,
    tier: 'user',
    scopeId: USER_ID,
    slug: 'q3-report',
    title: 'Q3 report',
    visibility: 'private',
    commentPolicy: 'open',
    storageKeyPrefix: `pages/${OWN_PAGE}/`,
    manifest: [{ path: 'index.html' }],
    size: { totalBytes: 100, fileCount: 1 },
    publishedAt: new Date('2026-10-01T00:00:00Z'),
  };
  return {
    ...actual,
    getPublishedPage: async ({ publicId }: { publicId: string }) => {
      if (publicId === OWN_PAGE) return { artifact: page, isManager: true };
      if (publicId === OTHER_PAGE) {
        return { artifact: { ...page, publicId, ownerId: 'someone-else', visibility: 'public' }, isManager: false };
      }
      throw new NotFoundError('Artifact not found', { errorCode: 'not_found' });
    },
  };
});
vi.mock('@server/services/publish/annotations', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  listAnnotations: (...a: unknown[]) => mockList(...a),
  createAnnotation: (...a: unknown[]) => mockCreate(...a),
  updateAnnotation: (...a: unknown[]) => mockUpdate(...a),
  deleteAnnotation: (...a: unknown[]) => mockDelete(...a),
}));
vi.mock('@server/services/publish/resolveBundleDownload', () => ({
  resolveBundleDownload: (...a: unknown[]) => mockDownload(...a),
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getPublishedArtifactsStorage: () => ({}) }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: vi.fn() }));
vi.mock('@server/auth/auth', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  // any: node-mocks-http req/res aren't structurally the Express types this seam is typed for.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  auth: (_req: any, _res: any, next: any) => next(),
}));

import { MCP_API_KEY_SCOPES } from '@bike4mind/common';
import commentsRoute from '../[public_id]/comments/index';
import commentRoute from '../[public_id]/comments/[comment_id]';
import downloadRoute from '../[public_id]/files/download';

const COMMENT_ID = 'c1';
const COMMENT_DTO = {
  id: COMMENT_ID,
  publicId: OWN_PAGE,
  kind: 'comment',
  authorDisplayName: 'Ada',
  body: 'Looks right.',
  threadRootId: null,
  resolvedAt: null,
  createdAt: '2026-10-02T09:30:00.000Z',
};

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

// any: the handlers' Express-typed params vs node-mocks-http mocks.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fire(handler: any, method: Method, query: Record<string, string>, body?: object) {
  const { req, res } = createMocks(
    {
      method,
      url: `/api/v1/published-pages/${query.public_id}`,
      query,
      body,
      headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' },
    } as never,
    { eventEmitter: EventEmitter }
  );
  await handler(req, res);
  return res;
}

const comments = (publicId: string, method: 'GET' | 'POST') =>
  fire(commentsRoute, method, { public_id: publicId }, method === 'POST' ? { body: 'Looks right.' } : undefined);
const comment = (publicId: string, method: 'PATCH' | 'DELETE') =>
  fire(
    commentRoute,
    method,
    { public_id: publicId, comment_id: COMMENT_ID },
    method === 'PATCH' ? { resolved: true } : undefined
  );
const download = (publicId: string) => fire(downloadRoute, 'GET', { public_id: publicId, path: 'index.html' });

beforeEach(() => {
  vi.clearAllMocks();
  counters.clear();
  vi.stubEnv('APP_URL', 'https://app.example.com');
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: USER_ID,
    scopes: [...MCP_API_KEY_SCOPES],
    explicitScopeOnly: true,
    createdAt: new Date(),
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
  mockFindUser.mockResolvedValue({ id: USER_ID, _id: USER_ID, groups: [], isBanned: false, disputePending: false });
  mockList.mockResolvedValue({ annotations: [COMMENT_DTO], hasMore: false });
  mockCreate.mockResolvedValue(COMMENT_DTO);
  mockUpdate.mockResolvedValue({ ...COMMENT_DTO, resolvedAt: '2026-10-03T09:30:00.000Z' });
  mockDelete.mockResolvedValue(undefined);
  mockDownload.mockResolvedValue({ key: 'k', disposition: 'attachment', url: 'https://storage.example.com/signed' });
});

describe('an MCP key on its owner private page', () => {
  it('lists, creates, resolves and deletes comments', async () => {
    expect((await comments(OWN_PAGE, 'GET'))._getStatusCode()).toBe(200);
    expect((await comments(OWN_PAGE, 'POST'))._getStatusCode()).toBe(201);
    expect((await comment(OWN_PAGE, 'PATCH'))._getStatusCode()).toBe(200);
    expect((await comment(OWN_PAGE, 'DELETE'))._getStatusCode()).toBe(204);
  });

  it('downloads a file of the non-public bundle through a 303', async () => {
    const res = await download(OWN_PAGE);
    expect(res._getStatusCode()).toBe(303);
    expect(res._getHeaders().location).toBe('https://storage.example.com/signed');
    expect(res._getHeaders()['cache-control']).toBe('private, no-store');
  });

  it('gets a 404 on a page its owner does not manage, and no service runs', async () => {
    for (const publicId of [OTHER_PAGE, 'missing']) {
      expect((await download(publicId))._getStatusCode(), publicId).toBe(404);
      expect((await comments(publicId, 'GET'))._getStatusCode(), publicId).toBe(404);
      expect((await comment(publicId, 'DELETE'))._getStatusCode(), publicId).toBe(404);
    }
    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockList).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe('v1 comment edit and delete rate limit', () => {
  it.each(['PATCH', 'DELETE'] as const)('%s answers 429 past the tier limit', async method => {
    const service = method === 'PATCH' ? mockUpdate : mockDelete;
    for (let i = 0; i < TIER_LIMIT; i++) {
      expect((await comment(OWN_PAGE, method))._getStatusCode()).toBe(method === 'PATCH' ? 200 : 204);
    }
    const over = await comment(OWN_PAGE, method);
    expect(over._getStatusCode()).toBe(429);
    expect(over._getHeaders()['retry-after']).toBeDefined();
    expect(over._getJSONData()).toEqual(expect.objectContaining({ error: expect.any(String) }));
    expect(service).toHaveBeenCalledTimes(TIER_LIMIT);
    const bucket = `${method} /api/v1/published-pages/[public_id]/comments/[comment_id]`;
    expect(counters.get(`rate-limit:${USER_ID}:${bucket}`)).toBe(TIER_LIMIT + 1);
  });
});
