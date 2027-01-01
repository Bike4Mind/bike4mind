import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

// Same middleware-strip pattern as index.test.ts: capture the handlers registered on the
// baseApi chain so PUT/DELETE can be invoked directly. Everything referenced inside a
// vi.mock factory must live in vi.hoisted (mocks are hoisted above const initialization).
const { handlers, repo, invalidatePartnerRuleCache, audit, findPackage, findGateValues } = vi.hoisted(() => ({
  handlers: {} as Record<string, (req: unknown, res: unknown) => unknown>,
  repo: { update: vi.fn(), findById: vi.fn(), delete: vi.fn() },
  invalidatePartnerRuleCache: vi.fn(),
  audit: vi.fn(),
  findPackage: vi.fn(),
  findGateValues: vi.fn(async () => ({ userTags: ['lake-readers'], entitlements: [] })),
}));

vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const middlewares: Array<(req: unknown, res: unknown, next: () => void) => void> = [];
    const chain: Record<string, unknown> = {
      use: (middleware: (req: unknown, res: unknown, next: () => void) => void) => {
        middlewares.push(middleware);
        return chain;
      },
    };
    for (const method of ['get', 'post', 'put', 'delete']) {
      chain[method] = (fn: (req: unknown, res: unknown) => unknown) => {
        handlers[method] = async (req: unknown, res: unknown) => {
          for (const middleware of middlewares) middleware(req, res, () => undefined);
          return fn(req, res);
        };
        return chain;
      };
    }
    return chain;
  },
}));

vi.mock('@bike4mind/database', () => ({
  partnerSignupRuleRepository: repo,
  grantPackageRepository: { findById: findPackage },
  dataLakeRepository: { findGateValues },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: audit }));
// Keep assertKnownEntitlements real (exercises the actual known-key validation); spy only on invalidate.
vi.mock('@bike4mind/server-utils/entitlements/partnerRules', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/entitlements/partnerRules')>()),
  invalidatePartnerRuleCache,
}));

// Importing the route registers handlers.put / handlers.delete via the mocked baseApi.
import '@pages/api/admin/partner-signup-rules/[id]';
import { SUBSCRIPTION_PLANS } from '@bike4mind/server-utils/lib/userSubscriptions/constants';

type ReqOverrides = { user?: unknown; body?: unknown; query?: unknown };
function makeReqRes(method: string, over: ReqOverrides = {}) {
  const { req, res } = createMocks({ method });
  (req as { user?: unknown }).user = 'user' in over ? over.user : { isAdmin: true, id: 'admin-1' };
  (req as { body?: unknown }).body = over.body ?? {};
  (req as { query?: unknown }).query = over.query ?? { id: 'r1' };
  return { req, res };
}

describe('/api/admin/partner-signup-rules/[id] — update (PUT)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.findById.mockResolvedValue(null);
    repo.update.mockResolvedValue({ id: 'r1', domain: 'partner.com', entitlements: ['meetings:pro'], enabled: true });
  });

  it('rejects a non-admin with 403 (ForbiddenError) and never writes', async () => {
    const { req, res } = makeReqRes('PUT', { user: { isAdmin: false }, body: { enabled: false } });
    await expect(handlers.put(req, res)).rejects.toThrow(/missing permission/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects a missing id with a 400', async () => {
    const { req, res } = makeReqRes('PUT', { query: {}, body: { enabled: false } });
    await expect(handlers.put(req, res)).rejects.toThrow(/rule id required/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  // Symmetric to the POST guard: a typo'd key must 400 on the update path too (issue #324).
  it('rejects an unknown entitlement key with a 400 and never writes', async () => {
    const { req, res } = makeReqRes('PUT', { body: { entitlements: ['optihash:pro'] } });
    await expect(handlers.put(req, res)).rejects.toThrow(/unknown entitlement key/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  // The assert is guarded by `if (data.entitlements)`, so an entitlements-less delta must not trip it.
  it('applies an enabled-only update without touching entitlement validation', async () => {
    const { req, res } = makeReqRes('PUT', { body: { enabled: false } });
    await handlers.put(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1', enabled: false }));
    expect(invalidatePartnerRuleCache).toHaveBeenCalledTimes(1);
  });

  it('rejects linking an unknown grant package with a 400 and never writes', async () => {
    findPackage.mockResolvedValue(null);
    const { req, res } = makeReqRes('PUT', { body: { grantPackageId: 'pkg-missing' } });
    await expect(handlers.put(req, res)).rejects.toThrow(/grant package pkg-missing not found/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects changing the link to an inactive grant package and never writes', async () => {
    repo.findById.mockResolvedValue({ id: 'r1', grantPackageId: 'pkg-1' });
    findPackage.mockResolvedValue({ id: 'pkg-off', credits: 100, active: false });
    const { req, res } = makeReqRes('PUT', { body: { grantPackageId: 'pkg-off' } });
    await expect(handlers.put(req, res)).rejects.toThrow(/grant package is inactive/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('keeps a rule editable when it re-sends the same, since-deactivated package id', async () => {
    repo.findById.mockResolvedValue({ id: 'r1', grantPackageId: 'pkg-off' });
    findPackage.mockResolvedValue({ id: 'pkg-off', credits: 100, active: false });
    const { req, res } = makeReqRes('PUT', { body: { grantPackageId: 'pkg-off', enabled: false } });
    await handlers.put(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1', grantPackageId: 'pkg-off' }));
  });

  it('links an existing grant package and unlinks it with null', async () => {
    findPackage.mockResolvedValue({ id: 'pkg-1', credits: 100, active: true });
    const link = makeReqRes('PUT', { body: { grantPackageId: 'pkg-1' } });
    await handlers.put(link.req, link.res);
    expect(repo.update).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'r1', grantPackageId: 'pkg-1' }));

    findPackage.mockClear();
    const unlink = makeReqRes('PUT', { body: { grantPackageId: null } });
    await handlers.put(unlink.req, unlink.res);
    expect(repo.update).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'r1', grantPackageId: null }));
    expect(findPackage).not.toHaveBeenCalled();
  });

  it('applies a valid entitlements update (200) and busts the cache', async () => {
    const { req, res } = makeReqRes('PUT', { body: { entitlements: ['meetings:pro'] } });
    await handlers.put(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1', entitlements: ['meetings:pro'] }));
    expect(invalidatePartnerRuleCache).toHaveBeenCalledTimes(1);
  });

  it('accepts a datalake:<slug> entitlement update (#1669), same as the create route', async () => {
    repo.update.mockResolvedValue({ id: 'r1', domain: 'partner.com', entitlements: ['datalake:acme-legal'] });
    const { req, res } = makeReqRes('PUT', { body: { entitlements: ['datalake:acme-legal'] } });
    await handlers.put(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'r1', entitlements: ['datalake:acme-legal'] })
    );
  });

  it('rejects a malformed datalake: key (empty slug) with a 400 and never writes', async () => {
    const { req, res } = makeReqRes('PUT', { body: { entitlements: ['datalake:'] } });
    await expect(handlers.put(req, res)).rejects.toThrow(/unknown entitlement key/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects a subscription for an unknown plan with a 400 and never writes', async () => {
    const body = { subscription: { priceId: 'price_nope', durationMonths: 1 } };
    const { req, res } = makeReqRes('PUT', { body });
    await expect(handlers.put(req, res)).rejects.toThrow(/unknown subscription plan/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('sets a catalog-plan subscription and clears it with null', async () => {
    const subscription = { priceId: SUBSCRIPTION_PLANS[0].priceId, durationMonths: 2 };
    const set = makeReqRes('PUT', { body: { subscription } });
    await handlers.put(set.req, set.res);
    expect(repo.update).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'r1', subscription }));

    const { req, res } = makeReqRes('PUT', { body: { subscription: null } });
    await handlers.put(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.update).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'r1', subscription: null }));
  });

  it('keeps a rule editable when its stored plan was removed, but rejects switching to an unknown plan', async () => {
    const stale = { priceId: 'price_removed', durationMonths: 2 };
    repo.findById.mockResolvedValue({ id: 'r1', subscription: stale });

    const same = makeReqRes('PUT', { body: { subscription: stale, enabled: false } });
    await handlers.put(same.req, same.res);
    expect(same.res._getStatusCode()).toBe(200);

    const other = makeReqRes('PUT', { body: { subscription: { priceId: 'price_nope', durationMonths: 2 } } });
    await expect(handlers.put(other.req, other.res)).rejects.toThrow(/unknown subscription plan/i);
  });

  it('returns 404 when the row was deleted between check and write', async () => {
    repo.update.mockResolvedValue(null);
    const { req, res } = makeReqRes('PUT', { body: { enabled: true } });
    await expect(handlers.put(req, res)).rejects.toThrow(/not found/i);
    expect(invalidatePartnerRuleCache).not.toHaveBeenCalled();
  });
});

describe('/api/admin/partner-signup-rules/[id] - admin audit', () => {
  const stored = { id: 'r1', domain: 'partner.com', entitlements: ['meetings:pro'], enabled: true };

  beforeEach(() => {
    vi.clearAllMocks();
    repo.findById.mockResolvedValue(stored);
    repo.update.mockResolvedValue({ ...stored, enabled: false });
    repo.delete.mockResolvedValue(undefined);
    audit.mockResolvedValue(null);
  });

  it('records a strict .updated entry with the before/after diff of the sent fields', async () => {
    const { req, res } = makeReqRes('PUT', { body: { enabled: false, entitlements: ['meetings:pro'] } });
    await handlers.put(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'org.partner_signup_rule.updated',
        target: { kind: 'settings', id: 'r1', displayName: 'partner.com' },
        changes: [{ field: 'enabled', before: true, after: false }],
      })
    );
    expect(repo.update.mock.invocationCallOrder[0]).toBeLessThan(audit.mock.invocationCallOrder[0]);
  });

  it('does not report an update as success when the audit write rejects', async () => {
    audit.mockRejectedValueOnce(new Error('audit down'));
    const { req, res } = makeReqRes('PUT', { body: { enabled: false } });
    await expect(handlers.put(req, res)).rejects.toThrow(/audit down/);
    expect(res._isEndCalled()).toBe(false);
    expect(invalidatePartnerRuleCache).not.toHaveBeenCalled();
  });

  it('records a strict .deleted entry after the delete', async () => {
    const { req, res } = makeReqRes('DELETE');
    await handlers.delete(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'org.partner_signup_rule.deleted',
        target: { kind: 'settings', id: 'r1', displayName: 'partner.com' },
      })
    );
    expect(repo.delete.mock.invocationCallOrder[0]).toBeLessThan(audit.mock.invocationCallOrder[0]);
  });

  it('does not report a delete as success when the audit write rejects', async () => {
    audit.mockRejectedValueOnce(new Error('audit down'));
    const { req, res } = makeReqRes('DELETE');
    await expect(handlers.delete(req, res)).rejects.toThrow(/audit down/);
    expect(res._isEndCalled()).toBe(false);
    expect(invalidatePartnerRuleCache).not.toHaveBeenCalled();
  });

  it('does not audit a delete of a missing rule', async () => {
    repo.findById.mockResolvedValue(null);
    const { req, res } = makeReqRes('DELETE');
    await expect(handlers.delete(req, res)).rejects.toThrow(/not found/i);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('/api/admin/partner-signup-rules/[id] - delegated admins (PUT)', () => {
  const DELEGATE = { isAdmin: false, id: 'delegate-1', adminPermissions: ['settings:manage'] };

  beforeEach(() => {
    vi.clearAllMocks();
    repo.findById.mockResolvedValue({ id: 'r1', domain: 'partner.com', tags: ['beta', 'acme:pro'] });
    repo.update.mockResolvedValue({ id: 'r1', domain: 'partner.com', enabled: true });
  });

  it('refuses a settings:manage delegate with a 403 and never writes', async () => {
    const { req, res } = makeReqRes('PUT', { user: DELEGATE, body: { organizationId: 'org-2' } });
    await expect(handlers.put(req, res)).rejects.toThrow(/^Missing permission: identity:manage$/);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('lets a full admin remove a managed tag', async () => {
    const { req, res } = makeReqRes('PUT', { body: { tags: ['beta'] } });
    await handlers.put(req, res);
    expect(res._getStatusCode()).toBe(200);
  });
});

describe('/api/admin/partner-signup-rules/[id] - update (PUT) by an identity:manage delegate', () => {
  const delegate = { isAdmin: false, id: 'delegate-1', adminPermissions: ['identity:manage'] };
  const plainStored = {
    id: 'r1',
    domain: 'partner.com',
    entitlements: [],
    tags: ['beta'],
    signupCredits: 0,
    enabled: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    repo.findById.mockResolvedValue(plainStored);
    repo.update.mockResolvedValue({ ...plainStored, enabled: false });
  });

  it('edits a rule that grants nothing', async () => {
    const { req, res } = makeReqRes('PUT', { user: delegate, query: { id: 'r1' }, body: { enabled: false } });
    await handlers.put(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.update).toHaveBeenCalledOnce();
  });

  it.each([
    ['entitlements', { entitlements: ['meetings:pro'] }],
    ['signup credits', { signupCredits: 100 }],
    ['a subscription', { subscription: { priceId: SUBSCRIPTION_PLANS[0].priceId, durationMonths: 3 } }],
    ['a grant package', { grantPackageId: 'pkg-1' }],
    ['an organization', { organizationId: 'a'.repeat(24) }],
  ])('refuses an edit that adds %s and never writes', async (label, body) => {
    const { req, res } = makeReqRes('PUT', { user: delegate, query: { id: 'r1' }, body });
    await expect(handlers.put(req, res)).rejects.toThrow(
      new RegExp(`^Only full administrators can save a partner signup rule that grants ${label}$`)
    );
    expect(repo.update).not.toHaveBeenCalled();
  });

  it.each([
    ['entitlements', { entitlements: ['meetings:pro'] }],
    ['signup credits', { signupCredits: 100 }],
    ['a subscription', { subscription: { priceId: 'price_kept', durationMonths: 3 } }],
    ['a grant package', { grantPackageId: 'pkg-1' }],
    ['an organization', { organizationId: 'a'.repeat(24) }],
  ])('refuses any edit to a stored rule that grants %s', async (label, stored) => {
    repo.findById.mockResolvedValue({ ...plainStored, ...stored });
    const { req, res } = makeReqRes('PUT', { user: delegate, query: { id: 'r1' }, body: { label: 'Renamed' } });
    await expect(handlers.put(req, res)).rejects.toThrow(
      new RegExp(`^Only full administrators can save a partner signup rule that grants ${label}$`)
    );
    expect(repo.update).not.toHaveBeenCalled();
  });

  it.each([
    ['adds a managed tag', {}, { tags: ['beta', 'meetings'] }],
    ['adds a lake gate tag', {}, { tags: ['beta', 'lake-readers'] }],
    ['keeps a stored managed tag', { tags: ['meetings'] }, { label: 'Renamed' }],
    ['keeps a stored lake gate tag', { tags: ['lake-readers'] }, { enabled: true }],
  ])('refuses an edit that %s', async (_name, stored, body) => {
    repo.findById.mockResolvedValue({ ...plainStored, ...stored });
    const { req, res } = makeReqRes('PUT', { user: delegate, query: { id: 'r1' }, body });
    await expect(handlers.put(req, res)).rejects.toThrow(/^Only full administrators can assign/);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('lets the delegate change plain tags', async () => {
    const { req, res } = makeReqRes('PUT', { user: delegate, query: { id: 'r1' }, body: { tags: ['cohort-b'] } });
    await handlers.put(req, res);
    expect(repo.update).toHaveBeenCalledOnce();
  });

  it('lets the delegate clear every grant from a rule', async () => {
    repo.findById.mockResolvedValue({
      ...plainStored,
      entitlements: ['meetings:pro'],
      signupCredits: 100,
      grantPackageId: 'pkg-1',
    });
    const body = { entitlements: [], signupCredits: 0, grantPackageId: null, organizationId: null, subscription: null };
    const { req, res } = makeReqRes('PUT', { user: delegate, query: { id: 'r1' }, body });
    await handlers.put(req, res);
    expect(repo.update).toHaveBeenCalledOnce();
  });

  it('lets a full admin edit a rule that grants credits', async () => {
    repo.findById.mockResolvedValue({ ...plainStored, signupCredits: 100 });
    const { req, res } = makeReqRes('PUT', { query: { id: 'r1' }, body: { label: 'Renamed' } });
    await handlers.put(req, res);
    expect(repo.update).toHaveBeenCalledOnce();
  });
});
