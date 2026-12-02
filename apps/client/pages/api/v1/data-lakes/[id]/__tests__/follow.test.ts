// @vitest-environment node
/**
 * Route tests for POST/DELETE /api/v1/data-lakes/{id}/follow. `baseApi` is stubbed; the contract
 * prelude, its response drift check and the shared lakeFollow helpers run for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  ApiKeyScope,
  DATA_LAKE_WRITE_API_KEY_SCOPES,
  NotFoundError,
  followDataLakeContract,
  unfollowDataLakeContract,
} from '@bike4mind/common';
import { decideScopeGate } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';

const h = vi.hoisted(() => ({
  assertLakeAccessById: vi.fn(),
  follow: vi.fn(),
  unfollow: vi.fn(),
  adminReached: vi.fn(),
  baseApiOptions: [] as Array<Record<string, unknown> | undefined>,
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options?: Record<string, unknown>) => {
    h.baseApiOptions.push(options);
    type Mw = (req: unknown, res: unknown, next: () => void) => unknown;
    const used: Mw[] = [];
    const compose =
      (...handlers: Mw[]) =>
      async (req: unknown, res: unknown) => {
        for (const handler of [...used, ...handlers]) {
          let advanced = false;
          await handler(req, res, () => {
            advanced = true;
          });
          if (!advanced) return;
        }
      };
    const chain: Record<string, unknown> = {};
    chain.use = (mw: Mw) => {
      used.push(mw);
      return chain;
    };
    for (const verb of ['get', 'post', 'patch', 'delete', 'put']) chain[verb] = compose;
    return chain;
  },
  methodNotAllowedHandler: () => (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }) =>
    res.status(405).json({ error: 'Method not allowed' }),
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: () => 60 }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: async () => {
    h.adminReached();
    return { userId: 'u1', isAdmin: true, userTags: [], organizationIds: [] };
  },
  toMemberAccessContext: async () => ({ userId: 'u1', isAdmin: false, userTags: [], organizationIds: [] }),
}));
vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  lakeFollowRepository: { follow: h.follow, unfollow: h.unfollow },
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return { ...actual, dataLakeService: { ...actual.dataLakeService, assertLakeAccessById: h.assertLakeAccessById } };
});

const { default: handler } = await import('@pages/api/v1/data-lakes/[id]/follow');

const LAKE_ID = '65a000000000000000000001';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

async function call(method: 'POST' | 'DELETE', id = LAKE_ID) {
  const { req, res } = createMocks({ method, query: { id } });
  Object.assign(req, { user: { id: 'u1' }, logger });
  try {
    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  } catch (error) {
    return { status: (error as { statusCode?: number }).statusCode ?? 500, body: { error: (error as Error).message } };
  }
  return { status: res._getStatusCode(), body: res._getJSONData() as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.assertLakeAccessById.mockResolvedValue({ id: LAKE_ID, isPublic: true, status: 'active' });
});

describe('scopes', () => {
  it.each([
    ['followDataLake', followDataLakeContract],
    ['unfollowDataLake', unfollowDataLakeContract],
  ] as const)('%s needs a data-lake write scope', (_name, contract) => {
    const scopes = [...DATA_LAKE_WRITE_API_KEY_SCOPES];
    expect(contract.scopes).toEqual(scopes);
    expect(contract.auth).toBe('apiKeyOrJwt');
    expect(Object.keys(contract.responses)).toContain('403');
    expect(decideScopeGate(scopes, [ApiKeyScope.DATALAKE_READ], new Set())).toEqual({ outcome: 'deny' });
    expect(decideScopeGate(scopes, [scopes[0]], new Set())).toEqual({ outcome: 'allow' });
  });

  it('hands the write scopes to the API-key chain for both verbs', () => {
    const required = h.baseApiOptions.map(o => JSON.stringify(o?.requiredScopes));
    expect(required).toEqual([
      JSON.stringify(DATA_LAKE_WRITE_API_KEY_SCOPES),
      JSON.stringify(DATA_LAKE_WRITE_API_KEY_SCOPES),
    ]);
  });
});

describe('POST /api/v1/data-lakes/{id}/follow', () => {
  it('follows an active public lake through the member context', async () => {
    const res = await call('POST');
    expect(res).toEqual({ status: 200, body: { lake_id: LAKE_ID, followed: true } });
    expect(h.follow).toHaveBeenCalledWith('u1', LAKE_ID, 'user');
    expect(h.adminReached).not.toHaveBeenCalled();
  });

  it('answers a private lake, a draft lake, an unreadable lake and a malformed id with the same 404', async () => {
    const outcomes = [];
    h.assertLakeAccessById.mockResolvedValueOnce({ id: LAKE_ID, isPublic: false, status: 'active' });
    outcomes.push(await call('POST'));
    h.assertLakeAccessById.mockResolvedValueOnce({ id: LAKE_ID, isPublic: true, status: 'draft' });
    outcomes.push(await call('POST'));
    h.assertLakeAccessById.mockRejectedValueOnce(new NotFoundError('Data lake not found'));
    outcomes.push(await call('POST'));
    outcomes.push(await call('POST', 'handbook'));
    expect(outcomes.map(o => o.status)).toEqual([404, 404, 404, 404]);
    expect(new Set(outcomes.map(o => JSON.stringify(o.body))).size).toBe(1);
    expect(h.follow).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/v1/data-lakes/{id}/follow', () => {
  it('unfollows without a lake access check, and answers the same when repeated', async () => {
    const first = await call('DELETE');
    const second = await call('DELETE');
    expect(first).toEqual({ status: 200, body: { lake_id: LAKE_ID, followed: false } });
    expect(second).toEqual(first);
    expect(h.unfollow).toHaveBeenCalledTimes(2);
    expect(h.unfollow).toHaveBeenCalledWith('u1', LAKE_ID);
    expect(h.assertLakeAccessById).not.toHaveBeenCalled();
  });

  it('answers a slug with the same 404 as follow and never reaches the repository', async () => {
    const follow = await call('POST', 'handbook');
    const res = await call('DELETE', 'handbook');
    expect(res).toEqual(follow);
    expect(res.status).toBe(404);
    expect(h.unfollow).not.toHaveBeenCalled();
  });

  it('answers 405 for a verb the path does not serve', async () => {
    const { req, res } = createMocks({ method: 'GET', query: { id: LAKE_ID } });
    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
    expect(res._getStatusCode()).toBe(405);
  });
});
