// @vitest-environment node
/**
 * How every organization artifact route signs a caller in, through each route's real baseApi chain. Only a
 * normal sign-in reaches the service, which is stubbed here; orgArtifacts.e2e.test.ts covers what it allows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';
import jwt from 'jsonwebtoken';

const USER_ID = '1'.repeat(24);
const ID = 'a'.repeat(24);

const mocks = vi.hoisted(() => ({
  findUserById: vi.fn(),
  findRotation: vi.fn(),
  validateApiKey: vi.fn(),
  service: vi.fn(async () => ({})),
}));

vi.mock('@bike4mind/server-utils/auth/mfaEnforcement', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  isMfaEnrollmentOwed: async () => false,
}));
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mocks.findUserById(...a) }),
    // desktopToken() carries a sid, and the verifier rejects a sid with no live AuthSession.
    authSessionRepository: {
      ...(actual.authSessionRepository as object),
      findBySid: async (sid: string) => ({
        sid,
        userId: sid.replace(/^sid-/, ''),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        revokedAt: null,
      }),
    },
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
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mocks.findUserById(...a) }),
  };
});
vi.mock('@bike4mind/database/models/auth/AuthSessionModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    authSessionRepository: {
      ...(actual.authSessionRepository as object),
      findBySid: async (sid: string) => ({
        sid,
        userId: sid.replace(/^sid-/, ''),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        revokedAt: null,
      }),
    },
  };
});
vi.mock('@bike4mind/database/infra', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    secretRotationRepository: {
      ...(actual.secretRotationRepository as object),
      findByKeyNameWithSecret: (...a: unknown[]) => mocks.findRotation(...a),
    },
  };
});
vi.mock('@bike4mind/database/models/infra/security/SecretRotationModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    secretRotationRepository: {
      ...(actual.secretRotationRepository as object),
      findByKeyNameWithSecret: (...a: unknown[]) => mocks.findRotation(...a),
    },
  };
});
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mocks.validateApiKey(...a),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: vi.fn().mockResolvedValue({ allowed: true, headers: {} }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', async () =>
  (await import('@server/generations/__test__/routeHarness')).rateLimitMiddlewareMock()
);
vi.mock('@server/middlewares/perUserRateLimit', () => ({
  perUserRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@server/analytics/analyticsMiddleware', () => ({
  analyticsMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/orgArtifacts/changes', () => ({
  shareOrgArtifact: mocks.service,
  updateOrgArtifact: mocks.service,
  undoOrgArtifactUpdate: mocks.service,
  changeOrgArtifactAccess: mocks.service,
  deleteOrgArtifact: mocks.service,
  restoreOrgArtifact: mocks.service,
  deleteEarlierOrgArtifactVersions: mocks.service,
}));
vi.mock('@bike4mind/server-utils/orgArtifacts/queries', () => ({
  listOrgArtifacts: mocks.service,
  readOrgArtifact: mocks.service,
  previewOrgArtifact: mocks.service,
  readOrgArtifactAccess: mocks.service,
}));

import { Config } from '@bike4mind/server-utils/utils/config';
import { REFRESH_COOKIE_NAME } from '@bike4mind/server-utils/auth/refreshCookie';
import { authTokenGenerator } from '@server/auth/tokenGenerator';
import { impersonationDecision } from '@server/middlewares/impersonationGate';
import collection from '../index';
import preview from '../preview';
import item from '../[id]/index';
import undo from '../[id]/undo';
import restore from '../[id]/restore';
import access from '../[id]/access';
import versions from '../[id]/versions';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type RouteCase = { name: string; handler: unknown; method: Method; path: string; body?: Record<string, unknown> };

const source = { artifactId: 'artifact-1', organizationId: 'b'.repeat(24) };
const ROUTES: RouteCase[] = [
  { name: 'list', handler: collection, method: 'GET', path: '' },
  { name: 'share', handler: collection, method: 'POST', path: '', body: source },
  { name: 'preview', handler: preview, method: 'POST', path: '/preview', body: source },
  { name: 'read', handler: item, method: 'GET', path: `/${ID}` },
  {
    name: 'update',
    handler: item,
    method: 'PUT',
    path: `/${ID}`,
    body: { artifactId: 'artifact-1', version: 1, baseVersion: 1 },
  },
  { name: 'delete', handler: item, method: 'DELETE', path: `/${ID}` },
  { name: 'undo', handler: undo, method: 'POST', path: `/${ID}/undo`, body: { version: 2 } },
  { name: 'restore', handler: restore, method: 'POST', path: `/${ID}/restore` },
  { name: 'read access', handler: access, method: 'GET', path: `/${ID}/access` },
  {
    name: 'change access',
    handler: access,
    method: 'PUT',
    path: `/${ID}/access`,
    body: { target: 'everyone', role: 'view' },
  },
  { name: 'delete earlier versions', handler: versions, method: 'DELETE', path: `/${ID}/versions` },
];
const urlOf = ({ path }: RouteCase) => `/api/org-artifacts${path}`;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const session = () => bearer(authTokenGenerator.signAccessToken(USER_ID, 0, { sid: `sid-${USER_ID}` }));
const oauthToken = () =>
  jwt.sign(
    { id: USER_ID, tokenVersion: 0, typ: 'access', kind: 'oauth', client_id: 'third-party-app', scope: 'profile' },
    String(Config.JWT_SECRET),
    { algorithm: 'HS256', expiresIn: '10m' }
  );

async function call(route: RouteCase, headers: Record<string, string> = {}): Promise<number> {
  const { req, res } = createMocks(
    {
      method: route.method,
      url: urlOf(route),
      query: route.path.startsWith(`/${ID}`) ? { id: ID } : {},
      body: route.body,
      headers: { ...(route.body ? { 'content-type': 'application/json' } : {}), ...headers },
    },
    { eventEmitter: EventEmitter }
  );
  await (route.handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res._getStatusCode();
}

describe('/api/org-artifacts sign-in (real baseApi chain)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findRotation.mockResolvedValue(null);
    mocks.findUserById.mockImplementation(async (id: string) => ({
      id,
      _id: id,
      isSystem: false,
      isBanned: false,
      disputePending: false,
      aupAcceptedVersion: 'grandfathered',
      tokenVersion: 0,
      tags: [],
      isAdmin: false,
      roles: [],
    }));
    mocks.validateApiKey.mockResolvedValue({
      isValid: true,
      keyId: 'k1',
      userId: USER_ID,
      scopes: ['notebooks:write'],
    });
  });

  it.each(ROUTES)('$name: accepts a normal sign-in', async route => {
    expect(await call(route, session())).toBeLessThan(300);
    expect(mocks.service).toHaveBeenCalledTimes(1);
  });

  it.each(ROUTES)('$name: refuses everything else', async route => {
    expect(await call(route)).toBe(401);
    expect(await call(route, { 'x-api-key': `b4m_live_${'0'.repeat(32)}` })).toBe(401);
    expect(await call(route, bearer(`b4m_live_${'0'.repeat(32)}`))).toBe(401);
    expect(await call(route, bearer(oauthToken()))).toBe(403);
    if (route.method !== 'GET') {
      expect(await call(route, { ...session(), cookie: `${REFRESH_COOKIE_NAME}=session` })).toBe(403);
    }
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
    expect(mocks.service).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('$name: is closed to an impersonated session, with or without write access', route => {
    for (const canWrite of [false, true]) {
      expect(impersonationDecision(route.method, urlOf(route), canWrite)).not.toBe('allow');
    }
  });
});
