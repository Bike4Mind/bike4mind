// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { PAID_PLAN_ENTITLEMENT_KEY, Permission } from '@bike4mind/common';

const { baseApiOptions, repo, getSubscriptions, refresh } = vi.hoisted(() => ({
  baseApiOptions: { value: undefined as unknown },
  repo: { findById: vi.fn(), getEntitlementGrants: vi.fn(), setEntitlementGrants: vi.fn() },
  getSubscriptions: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.value = options;
    type Middleware = (req: unknown, res: unknown, next: () => void) => unknown;
    const middlewares: Middleware[] = [];
    const routes: Record<string, (req: unknown, res: unknown) => Promise<unknown>> = {};
    const chain = Object.assign(
      async (req: { method: string }, res: unknown) => {
        for (const middleware of middlewares) await middleware(req, res, () => {});
        return routes[req.method](req, res);
      },
      {
        use: (middleware: Middleware) => (middlewares.push(middleware), chain),
        get: (fn: (typeof routes)[string]) => ((routes.GET = fn), chain),
        put: (fn: (typeof routes)[string]) => ((routes.PUT = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: repo,
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({
  getActiveSubscriptionsForOrganization: getSubscriptions,
}));
vi.mock('@bike4mind/server-utils/entitlements/paidStanding', () => ({ entitlementsForPaidSubscription: () => [] }));
vi.mock('@bike4mind/server-utils/lib/entitlements/registry', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/lib/entitlements/registry')>()),
  ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS: ['alpha:pro', 'beta:pro'],
  entitlementsForPriceIds: (ids: string[]) => (ids.includes('price_beta') ? ['beta:pro'] : []),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));
vi.mock('@server/organizations/refreshSeatEntitlements', () => ({ refreshSeatEntitlements: refresh }));

import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import handler from '../product-access';

const REASON = 'Partner agreement';
const ADMIN = { id: 'admin-1', isAdmin: true };
const delegate = (...adminPermissions: string[]) => ({ id: 'delegate-1', isAdmin: false, adminPermissions });
const grant = (key: string) => ({ key, grantedBy: 'earlier-admin', grantedAt: new Date('2026-01-01') });

const call = async (method: 'GET' | 'PUT', body?: Record<string, unknown>, user: Record<string, unknown> = ADMIN) => {
  const { req, res } = createMocks({ method, query: { id: 'org-1' }, body });
  Object.assign(req, { user });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return res;
};
const put = (entitlements: unknown, expectedEntitlements: unknown, extra: Record<string, unknown> = {}) =>
  call('PUT', { entitlements, expectedEntitlements, reason: REASON, ...extra });

const expectNothingWritten = () => {
  expect(repo.setEntitlementGrants).not.toHaveBeenCalled();
  expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  repo.findById.mockResolvedValue({
    id: 'org-1',
    name: 'Acme',
    userId: 'owner',
    adminUserIds: ['manager'],
    users: [
      { userId: 'owner', permissions: [Permission.read] },
      { userId: 'member', permissions: [Permission.read] },
      { userId: 'not-a-member', permissions: [] },
    ],
  });
  repo.getEntitlementGrants.mockResolvedValue([grant('alpha:pro')]);
  getSubscriptions.mockResolvedValue([]);
});

describe('/api/admin/organizations/[id]/product-access', () => {
  it('reports stored, grantable and plan products, and counts each member once', async () => {
    getSubscriptions.mockResolvedValue([{ priceId: 'price_beta' }]);
    const res = await call('GET');
    expect(res._getJSONData()).toEqual({
      entitlements: ['alpha:pro'],
      grantable: ['alpha:pro', 'beta:pro'],
      planEntitlements: ['beta:pro'],
      memberCount: 3,
    });
  });

  it('adds and removes, keeps an untouched grant as it was, audits, then refreshes the members', async () => {
    repo.getEntitlementGrants.mockResolvedValue([grant('alpha:pro'), grant('retired:pro')]);
    const res = await put(['alpha:pro', ' Beta:Pro '], ['retired:pro', 'alpha:pro']);

    expect(repo.setEntitlementGrants).toHaveBeenCalledWith('org-1', [
      grant('alpha:pro'),
      { key: 'beta:pro', grantedBy: 'admin-1', grantedAt: expect.any(Date) },
    ]);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.product_access.changed',
        organizationId: 'org-1',
        reason: REASON,
        changes: [
          {
            field: 'grantedEntitlements',
            before: ['alpha:pro', 'retired:pro'],
            after: ['alpha:pro', 'beta:pro'],
          },
        ],
      })
    );
    expect(refresh.mock.calls.map(([userId]) => userId).sort()).toEqual(['manager', 'member', 'owner']);
    expect(res._getJSONData()).toEqual({ entitlements: ['alpha:pro', 'beta:pro'] });
  });

  it('works for an organization with no plan', async () => {
    expect((await put(['alpha:pro', 'beta:pro'], ['alpha:pro'])).statusCode).toBe(200);
    expect(getSubscriptions).not.toHaveBeenCalled();
  });

  it('answers 409 when the stored set moved since the caller read it', async () => {
    await expect(put(['beta:pro'], [])).rejects.toMatchObject({
      statusCode: 409,
      message: 'Product access changed since you opened this. Reopen it and try again.',
    });
    expectNothingWritten();
  });

  it.each(['nonsense:pro', PAID_PLAN_ENTITLEMENT_KEY])('refuses to add %s', async key => {
    await expect(put(['alpha:pro', key], ['alpha:pro'])).rejects.toMatchObject({ statusCode: 400 });
    expectNothingWritten();
  });

  it('keeps a stored product this deployment no longer knows', async () => {
    repo.getEntitlementGrants.mockResolvedValue([grant('retired:pro')]);
    expect((await put(['retired:pro', 'beta:pro'], ['retired:pro'])).statusCode).toBe(200);
  });

  it('treats an unchanged set as a no-op', async () => {
    expect((await put(['alpha:pro'], ['alpha:pro'])).statusCode).toBe(200);
    expectNothingWritten();
  });

  it.each([
    ['a missing reason', { reason: undefined }],
    ['a short reason', { reason: 'no' }],
    ['a malformed list', { entitlements: 'alpha:pro' }],
    ['no expected list', { expectedEntitlements: undefined }],
  ])('refuses %s', async (_what, extra) => {
    await expect(put(['beta:pro'], ['alpha:pro'], extra)).rejects.toMatchObject({ statusCode: 400 });
    expectNothingWritten();
  });

  it('refuses a personal organization and a missing one', async () => {
    repo.findById.mockResolvedValue({ id: 'org-1', name: 'Me', personal: true });
    await expect(call('GET')).rejects.toMatchObject({ statusCode: 400 });
    await expect(put(['beta:pro'], ['alpha:pro'])).rejects.toMatchObject({ statusCode: 400 });
    repo.findById.mockResolvedValue(null);
    await expect(put(['beta:pro'], ['alpha:pro'])).rejects.toMatchObject({ statusCode: 404 });
    expectNothingWritten();
  });

  it('takes first-party sessions only, and reads need a credits read permission', async () => {
    expect(baseApiOptions.value).toMatchObject({ auth: 'jwtOnly' });
    expect((await call('GET', undefined, delegate('support:read'))).statusCode).toBe(200);
    await expect(call('GET', undefined, delegate('orgs:manage'))).rejects.toMatchObject({ statusCode: 403 });
  });

  it('records the real admin as the granter during impersonation', async () => {
    const body = { entitlements: ['beta:pro'], expectedEntitlements: ['alpha:pro'], reason: REASON };
    await call('PUT', body, { ...ADMIN, impersonatedBy: 'real-admin' });
    expect(repo.setEntitlementGrants).toHaveBeenCalledWith('org-1', [
      expect.objectContaining({ key: 'beta:pro', grantedBy: 'real-admin' }),
    ]);
  });

  it.each(['orgs:manage', 'credits:adjust'])('refuses a write from a delegate holding %s', async permission => {
    const body = { entitlements: ['beta:pro'], expectedEntitlements: ['alpha:pro'], reason: REASON };
    await expect(call('PUT', body, delegate(permission))).rejects.toMatchObject({ statusCode: 403 });
    expectNothingWritten();
  });
});
