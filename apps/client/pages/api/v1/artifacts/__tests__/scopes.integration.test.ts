// @vitest-environment node
/**
 * Scope enforcement for /api/v1/artifacts through the REAL baseApi chain (apiKeyAuth included), so the
 * contracts' `scopes` are proven to reach the gate: reads accept notebooks:read OR notebooks:write,
 * writes accept notebooks:write only, and a rejected key never reaches the artifact code.
 * Same harness shape as pages/api/v1/files/__tests__/scopes.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: vi.fn() }));
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const {
  mockValidate,
  mockFindUser,
  mockRateLimit,
  mockList,
  mockSearch,
  mockGet,
  mockCreate,
  mockUpdate,
  mockDelete,
  mockPublish,
  mockRepublish,
  mockUnpublish,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindUser: vi.fn(),
  mockRateLimit: vi.fn(),
  mockList: vi.fn(),
  mockSearch: vi.fn(),
  mockGet: vi.fn(),
  mockCreate: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockPublish: vi.fn(),
  mockRepublish: vi.fn(),
  mockUnpublish: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@bike4mind/server-utils/installedApps/installedAppAdapters', () => ({
  revokeAppAdapters: () => ({ kind: 'revoke' }),
}));
vi.mock('@bike4mind/services', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    artifactService: {
      ...(actual.artifactService as object),
      get: (...a: unknown[]) => mockGet(...a),
      create: (...a: unknown[]) => mockCreate(...a),
      update: (...a: unknown[]) => mockUpdate(...a),
      delete: (...a: unknown[]) => mockDelete(...a),
    },
  };
});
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
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
    userRepository: { findById: (...a: unknown[]) => mockFindUser(...a) },
    artifactRepository: {
      listOwnedBeforeId: (...a: unknown[]) => mockList(...a),
      searchOwnedBeforeId: (...a: unknown[]) => mockSearch(...a),
      findOne: vi.fn(),
    },
    artifactContentRepository: { findLatestContent: vi.fn().mockResolvedValue(null) },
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
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
    userRepository: { findById: (...a: unknown[]) => mockFindUser(...a) },
  };
});

vi.mock('@server/artifacts/loadPublishedUrls', () => ({ loadPublishedUrls: vi.fn().mockResolvedValue(new Map()) }));

vi.mock('@server/services/publish/publishStoredArtifact', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  publishStoredArtifact: (...a: unknown[]) => mockPublish(...a),
  republishStoredArtifact: (...a: unknown[]) => mockRepublish(...a),
  unpublishStoredArtifact: (...a: unknown[]) => mockUnpublish(...a),
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: vi.fn() }));

vi.mock('@server/auth/auth', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  // any: node-mocks-http req/res aren't structurally the Express types this seam is typed for.
  auth: (_req: any, _res: any, next: any) => next(),
}));

import {
  ApiKeyScope,
  ForbiddenError,
  PUBLIC_SHARING_BLOCKED,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
} from '@bike4mind/common';
import listOrCreate from '../index';
import byId from '../[id]/index';
import versions from '../[id]/versions/index';
import search from '../search';
import types from '../types';
import publishRoute from '../[id]/publish';
import republishRoute from '../[id]/republish';

const ARTIFACT_ID = 'mermaid-signup-flow-1';
const ARTIFACT = {
  _id: '65a000000000000000000001',
  id: ARTIFACT_ID,
  type: 'mermaid',
  title: 'Signup flow',
  version: 1,
  status: 'draft',
  tags: [],
  visibility: 'private',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

function withScopes(scopes: ApiKeyScope[]) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
}

type FireInit = { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; query?: object; body?: object };

// any: the handlers' Express-typed params vs node-mocks-http mocks.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fire(handler: any, init: FireInit) {
  const { req, res } = createMocks(
    { ...init, headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' } } as never,
    { eventEmitter: EventEmitter }
  );
  await handler(req, res);
  return res;
}

const list = (query: object = {}) => fire(listOrCreate, { method: 'GET', url: '/api/v1/artifacts', query });
const create = (body: object = { type: 'mermaid', title: 'Signup flow', content: 'graph TD; A-->B' }) =>
  fire(listOrCreate, { method: 'POST', url: '/api/v1/artifacts', body });
const getOne = () => fire(byId, { method: 'GET', url: `/api/v1/artifacts/${ARTIFACT_ID}`, query: { id: ARTIFACT_ID } });
const patchOne = (body: object = { title: 'Renamed' }) =>
  fire(byId, { method: 'PATCH', url: `/api/v1/artifacts/${ARTIFACT_ID}`, query: { id: ARTIFACT_ID }, body });
const deleteOne = () =>
  fire(byId, { method: 'DELETE', url: `/api/v1/artifacts/${ARTIFACT_ID}`, query: { id: ARTIFACT_ID } });

const createVersion = (body: object = { content: 'graph TD; A-->B-->C' }) =>
  fire(versions, {
    method: 'POST',
    url: `/api/v1/artifacts/${ARTIFACT_ID}/versions`,
    query: { id: ARTIFACT_ID },
    body,
  });
const searchFor = () => fire(search, { method: 'GET', url: '/api/v1/artifacts/search', query: { q: 'signup' } });
const listTypes = () => fire(types, { method: 'GET', url: '/api/v1/artifacts/types' });

const PUBLISHED_PAGE = {
  publicId: 'pub1',
  slug: 'signup-flow',
  path: '/p/u/user-1/signup-flow',
  visibility: 'public',
  accessGateKind: null,
  publishedVersion: 1,
  publishedAt: new Date('2026-01-01T00:00:00.000Z'),
};

const publishOne = (body: object = { visibility: 'public' }) =>
  fire(publishRoute, {
    method: 'POST',
    url: `/api/v1/artifacts/${ARTIFACT_ID}/publish`,
    query: { id: ARTIFACT_ID },
    body,
  });
const republishOne = (query: Record<string, string> = {}) =>
  fire(republishRoute, {
    method: 'POST',
    url: `/api/v1/artifacts/${ARTIFACT_ID}/republish`,
    query: { id: ARTIFACT_ID, ...query },
    body: {},
  });
const unpublishOne = () =>
  fire(publishRoute, {
    method: 'DELETE',
    url: `/api/v1/artifacts/${ARTIFACT_ID}/publish`,
    query: { id: ARTIFACT_ID },
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockPublish.mockResolvedValue(PUBLISHED_PAGE);
  mockRepublish.mockResolvedValue(PUBLISHED_PAGE);
  mockUnpublish.mockResolvedValue(undefined);
  mockSearch.mockResolvedValue({ data: [], hasMore: false });
  mockFindUser.mockResolvedValue({ id: 'user-1', _id: 'user-1', groups: [], isBanned: false, disputePending: false });
  mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: {} });
  mockList.mockResolvedValue({ data: [ARTIFACT], hasMore: false });
  mockGet.mockResolvedValue({ artifact: ARTIFACT, content: { content: 'graph TD; A-->B' } });
  mockCreate.mockResolvedValue({ artifact: ARTIFACT });
  mockUpdate.mockResolvedValue({ artifact: ARTIFACT });
  mockDelete.mockResolvedValue({ success: true });
});

describe('/api/v1/artifacts scope enforcement (real middleware chain)', () => {
  it.each([[ApiKeyScope.READ_NOTEBOOKS], [ApiKeyScope.WRITE_NOTEBOOKS]])('a %s key can list and get', async scope => {
    withScopes([scope]);
    expect((await list())._getStatusCode()).toBe(200);
    expect((await getOne())._getStatusCode()).toBe(200);
  });

  it('meters reads against the per-minute limit only, and writes against the daily one too', async () => {
    withScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
    await list();
    await getOne();
    await patchOne();
    const meterDaily = mockRateLimit.mock.calls.map(call => call[3].meterDailyLimit);
    expect(meterDaily).toEqual([false, false, true]);
  });

  it('a key without a notebooks scope can neither list nor get (403)', async () => {
    withScopes([ApiKeyScope.READ_FILES]);
    expect((await list())._getStatusCode()).toBe(403);
    expect((await getOne())._getStatusCode()).toBe(403);
    expect(mockList).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a read-only key can neither create, update nor delete (403) and nothing is written', async () => {
    withScopes([ApiKeyScope.READ_NOTEBOOKS]);
    for (const res of [await create(), await patchOne(), await deleteOne()]) {
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData().required_scopes).toEqual([ApiKeyScope.WRITE_NOTEBOOKS]);
    }
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('an invalid key is refused (401) on every method', async () => {
    mockValidate.mockResolvedValue({ isValid: false });
    for (const res of [await list(), await create(), await getOne(), await patchOne(), await deleteOne()]) {
      expect(res._getStatusCode()).toBe(401);
    }
    expect(mockList).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('a write key can create (201), update (200) and delete (204)', async () => {
    withScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
    expect((await create())._getStatusCode()).toBe(201);
    expect((await patchOne())._getStatusCode()).toBe(200);
    expect((await deleteOne())._getStatusCode()).toBe(204);
  });

  it('an unknown body field is a 422 through the real error handler', async () => {
    withScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
    expect((await patchOne({ visibility: 'public' }))._getStatusCode()).toBe(422);
    expect((await create({ type: 'mermaid', title: 't', content: 'c', sessionId: 's' }))._getStatusCode()).toBe(422);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('a bad cursor is a 422 through the real error handler', async () => {
    withScopes([ApiKeyScope.READ_NOTEBOOKS]);
    expect((await list({ cursor: 'not-a-cursor' }))._getStatusCode()).toBe(422);
    expect(mockList).not.toHaveBeenCalled();
  });
});

describe('/api/v1/artifacts version-create, search and types scope enforcement (real middleware chain)', () => {
  it.each([[ApiKeyScope.READ_NOTEBOOKS], [ApiKeyScope.WRITE_NOTEBOOKS]])(
    'a %s key can search and list types',
    async scope => {
      withScopes([scope]);
      expect((await searchFor())._getStatusCode()).toBe(200);
      expect((await listTypes())._getStatusCode()).toBe(200);
    }
  );

  it('a key without a notebooks scope can neither search nor list types (403) and nothing is read', async () => {
    withScopes([ApiKeyScope.READ_FILES]);
    for (const res of [await searchFor(), await listTypes()]) {
      expect(res._getStatusCode()).toBe(403);
    }
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('a read-only key cannot create a version (403) and nothing is written', async () => {
    withScopes([ApiKeyScope.READ_NOTEBOOKS]);
    const res = await createVersion();
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().required_scopes).toEqual([ApiKeyScope.WRITE_NOTEBOOKS]);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('a key without a notebooks scope cannot create a version (403)', async () => {
    withScopes([ApiKeyScope.READ_FILES]);
    expect((await createVersion())._getStatusCode()).toBe(403);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('a write key can create a version (201)', async () => {
    withScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
    expect((await createVersion())._getStatusCode()).toBe(201);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it('an invalid key is refused (401) on all three routes', async () => {
    mockValidate.mockResolvedValue({ isValid: false });
    for (const res of [await createVersion(), await searchFor(), await listTypes()]) {
      expect(res._getStatusCode()).toBe(401);
    }
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockSearch).not.toHaveBeenCalled();
  });
});

describe('/api/v1/artifacts publish, republish and unpublish scope enforcement (real middleware chain)', () => {
  beforeEach(() => {
    vi.stubEnv('APP_URL', 'https://app.example.com');
    mockGet.mockResolvedValue({ access: 'owner', artifact: ARTIFACT, content: { content: 'graph TD; A-->B' } });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([[ApiKeyScope.READ_NOTEBOOKS], [ApiKeyScope.WRITE_NOTEBOOKS], [ApiKeyScope.WRITE_FILES]])(
    'a %s key is refused (403) on all three routes and nothing is published',
    async scope => {
      withScopes([scope]);
      for (const res of [await publishOne(), await republishOne(), await unpublishOne()]) {
        expect(res._getStatusCode()).toBe(403);
        expect(res._getJSONData().required_scopes).toEqual([ApiKeyScope.ARTIFACTS_PUBLISH]);
      }
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
      expect(mockRepublish).not.toHaveBeenCalled();
      expect(mockUnpublish).not.toHaveBeenCalled();
      expect(recordRequestFeatureUsed).not.toHaveBeenCalled();
    }
  );

  it('an artifacts:publish key can publish (201), republish (200) and unpublish (204)', async () => {
    withScopes([ApiKeyScope.ARTIFACTS_PUBLISH]);
    const published = await publishOne();
    expect(published._getStatusCode()).toBe(201);
    expect(published._getJSONData()).toMatchObject({
      artifact_id: ARTIFACT_ID,
      public_id: 'pub1',
      url: 'https://app.example.com/p/u/user-1/signup-flow',
    });
    expect((await republishOne())._getStatusCode()).toBe(200);
    expect((await unpublishOne())._getStatusCode()).toBe(204);
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockRepublish).toHaveBeenCalledTimes(1);
    expect(mockUnpublish).toHaveBeenCalledTimes(1);
    // Once, for the publish: republish and unpublish are not counted.
    expect(recordRequestFeatureUsed).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'artifact_published');
  });

  it('passes the API key to publish and republish as a publication credential', async () => {
    withScopes([ApiKeyScope.ARTIFACTS_PUBLISH]);
    await publishOne();
    await republishOne();
    const credential = { billingOrganizationId: null, keyId: 'k1' };
    expect(mockPublish).toHaveBeenCalledWith(expect.objectContaining({ credential }));
    expect(mockRepublish).toHaveBeenCalledWith(expect.objectContaining({ credential }));
  });

  it('republishes the page named by public_id, and the newest page without it', async () => {
    withScopes([ApiKeyScope.ARTIFACTS_PUBLISH]);
    await republishOne({ public_id: 'pub2' });
    await republishOne();
    expect(mockRepublish.mock.calls[0][0]).toMatchObject({ publicId: 'pub2' });
    expect(mockRepublish.mock.calls[1][0].publicId).toBeUndefined();
  });

  it('answers an organization policy refusal as 403 with its message and errorCode', async () => {
    withScopes([ApiKeyScope.ARTIFACTS_PUBLISH]);
    const refusal = () => new ForbiddenError(PUBLIC_SHARING_BLOCKED, { errorCode: PUBLIC_SHARING_BLOCKED_ERROR_CODE });
    mockPublish.mockRejectedValueOnce(refusal());
    mockRepublish.mockRejectedValueOnce(refusal());
    for (const res of [await publishOne(), await republishOne()]) {
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData()).toMatchObject({
        error: PUBLIC_SHARING_BLOCKED,
        errorCode: PUBLIC_SHARING_BLOCKED_ERROR_CODE,
      });
    }
  });

  it('an artifacts:publish key cannot read or write artifacts (403)', async () => {
    withScopes([ApiKeyScope.ARTIFACTS_PUBLISH]);
    for (const res of [await list(), await getOne(), await create(), await patchOne(), await deleteOne()]) {
      expect(res._getStatusCode()).toBe(403);
    }
    expect(mockList).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('an invalid key is refused (401) on all three routes', async () => {
    mockValidate.mockResolvedValue({ isValid: false });
    for (const res of [await publishOne(), await republishOne(), await unpublishOne()]) {
      expect(res._getStatusCode()).toBe(401);
    }
    expect(mockPublish).not.toHaveBeenCalled();
  });
});
