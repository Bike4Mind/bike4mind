import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

// Capture the route handlers registered on the baseApi chain so each method can be
// invoked directly (same middleware-strip pattern as pages/api/email/__tests__/verify.test.ts).
// Everything referenced inside a vi.mock factory must live in vi.hoisted (mocks are hoisted
// above top-level const initialization).
const { handlers, repo, invalidatePartnerRuleCache, audit, findPackage, findGateValues } = vi.hoisted(() => ({
  handlers: {} as Record<string, (req: unknown, res: unknown) => unknown>,
  repo: { listRules: vi.fn(), findByDomain: vi.fn(), create: vi.fn() },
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

// Importing the route registers handlers.get / handlers.post via the mocked baseApi.
import '@pages/api/admin/partner-signup-rules/index';
import { SUBSCRIPTION_PLANS } from '@bike4mind/server-utils/lib/userSubscriptions/constants';

type ReqOverrides = { user?: unknown; body?: unknown; query?: unknown };
function makeReqRes(method: string, over: ReqOverrides = {}) {
  const { req, res } = createMocks({ method });
  (req as { user?: unknown }).user = 'user' in over ? over.user : { isAdmin: true, id: 'admin-1' };
  (req as { body?: unknown }).body = over.body ?? {};
  (req as { query?: unknown }).query = over.query ?? {};
  return { req, res };
}

const validRule = { domain: 'partner.com', entitlements: ['meetings:pro'], signupCredits: 150_000 };

describe('/api/admin/partner-signup-rules — create (POST)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.findByDomain.mockResolvedValue(null);
    repo.create.mockResolvedValue({ id: 'r1', ...validRule, enabled: true });
  });

  it('rejects a non-admin with 403 (ForbiddenError) and never writes', async () => {
    const { req, res } = makeReqRes('POST', { user: { isAdmin: false }, body: validRule });
    await expect(handlers.post(req, res)).rejects.toThrow(/missing permission/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an invalid body with a 400 (Zod message)', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...validRule, domain: 'gmail.com' } });
    await expect(handlers.post(req, res)).rejects.toThrow(/public mail providers/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown entitlement key with a 400 and never writes (issue #324)', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...validRule, entitlements: ['optihash:pro'] } });
    await expect(handlers.post(req, res)).rejects.toThrow(/unknown entitlement key/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects a subscription for an unknown plan with a 400 and never writes', async () => {
    const body = { ...validRule, subscription: { priceId: 'price_nope', durationMonths: 1 } };
    const { req, res } = makeReqRes('POST', { body });
    await expect(handlers.post(req, res)).rejects.toThrow(/unknown subscription plan/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('creates a rule with a catalog-plan subscription', async () => {
    const subscription = { priceId: SUBSCRIPTION_PLANS[0].priceId, durationMonths: 3 };
    const { req, res } = makeReqRes('POST', { body: { ...validRule, subscription } });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ subscription }));
  });

  it('rejects a duplicate domain (pre-check) with a 400', async () => {
    repo.findByDomain.mockResolvedValue({ id: 'existing', ...validRule });
    const { req, res } = makeReqRes('POST', { body: validRule });
    await expect(handlers.post(req, res)).rejects.toThrow(/already exists/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('maps a unique-index race (Mongo 11000) to a 400 instead of a 500', async () => {
    repo.create.mockRejectedValueOnce(Object.assign(new Error('E11000 dup key'), { code: 11000 }));
    const { req, res } = makeReqRes('POST', { body: validRule });
    await expect(handlers.post(req, res)).rejects.toThrow(/already exists/i);
  });

  it('rejects an unknown grant package with a 400 and never writes', async () => {
    findPackage.mockResolvedValue(null);
    const { req, res } = makeReqRes('POST', { body: { ...validRule, grantPackageId: 'pkg-missing' } });
    await expect(handlers.post(req, res)).rejects.toThrow(/grant package pkg-missing not found/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an empty grant package id with a 400', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...validRule, grantPackageId: ' ' } });
    await expect(handlers.post(req, res)).rejects.toThrow(/grant package id is required/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an inactive grant package with a 400 and never writes', async () => {
    findPackage.mockResolvedValue({ id: 'pkg-off', credits: 100, active: false });
    const { req, res } = makeReqRes('POST', { body: { ...validRule, grantPackageId: 'pkg-off' } });
    await expect(handlers.post(req, res)).rejects.toThrow(/grant package is inactive/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('records the linked grant package id in the create audit details', async () => {
    findPackage.mockResolvedValue({ id: 'pkg-1', credits: 100, active: true });
    repo.create.mockResolvedValue({ id: 'r1', ...validRule, grantPackageId: 'pkg-1', enabled: true });
    const { req, res } = makeReqRes('POST', { body: { ...validRule, grantPackageId: 'pkg-1' } });
    await handlers.post(req, res);
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ details: expect.objectContaining({ grantPackageId: 'pkg-1' }) })
    );
  });

  it('creates a rule linked to an existing grant package', async () => {
    findPackage.mockResolvedValue({ id: 'pkg-1', credits: 100, active: true });
    const { req, res } = makeReqRes('POST', { body: { ...validRule, grantPackageId: 'pkg-1' } });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ grantPackageId: 'pkg-1' }));
  });

  it('creates the rule (201), stamps createdBy, and busts the cache', async () => {
    const { req, res } = makeReqRes('POST', { body: validRule });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ domain: 'partner.com', createdBy: 'admin-1' }));
    expect(invalidatePartnerRuleCache).toHaveBeenCalledTimes(1);
  });

  it('records a strict org.partner_signup_rule.created entry after the create', async () => {
    const { req, res } = makeReqRes('POST', { body: validRule });
    await handlers.post(req, res);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'org.partner_signup_rule.created',
        target: { kind: 'settings', id: 'r1', displayName: 'partner.com' },
        details: expect.objectContaining({ grantPackageId: null }),
      })
    );
    expect(repo.create.mock.invocationCallOrder[0]).toBeLessThan(audit.mock.invocationCallOrder[0]);
  });

  it('does not report success or bust the cache when the audit write rejects', async () => {
    audit.mockRejectedValueOnce(new Error('audit down'));
    const { req, res } = makeReqRes('POST', { body: validRule });
    await expect(handlers.post(req, res)).rejects.toThrow(/audit down/);
    expect(res._isEndCalled()).toBe(false);
    expect(invalidatePartnerRuleCache).not.toHaveBeenCalled();
  });

  it('accepts a datalake:<slug> entitlement, unlisted but matching the registered key family (#1669)', async () => {
    const body = { ...validRule, entitlements: ['datalake:acme-legal'] };
    repo.create.mockResolvedValue({ id: 'r1', ...body, enabled: true });
    const { req, res } = makeReqRes('POST', { body });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ entitlements: ['datalake:acme-legal'] }));
  });

  it('still rejects a malformed datalake: key (empty slug) with a 400 and never writes', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...validRule, entitlements: ['datalake:'] } });
    await expect(handlers.post(req, res)).rejects.toThrow(/unknown entitlement key/i);
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe('/api/admin/partner-signup-rules — list (GET)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.listRules.mockResolvedValue({ data: [], meta: { currentPage: 1, totalPages: 0, total: 0 } });
  });

  it('rejects a non-admin', async () => {
    const { req, res } = makeReqRes('GET', { user: { isAdmin: false } });
    await expect(handlers.get(req, res)).rejects.toThrow(/missing permission/i);
    expect(repo.listRules).not.toHaveBeenCalled();
  });

  it('returns paginated rules for an admin with coerced query defaults', async () => {
    const { req, res } = makeReqRes('GET', { query: {} });
    await handlers.get(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.listRules).toHaveBeenCalledWith(expect.objectContaining({ page: 1, limit: 25 }));
  });
});

describe('/api/admin/partner-signup-rules - delegated admins (POST)', () => {
  const DELEGATE = { isAdmin: false, id: 'delegate-1', adminPermissions: ['settings:manage'] };

  beforeEach(() => {
    vi.clearAllMocks();
    repo.findByDomain.mockResolvedValue(null);
    repo.create.mockImplementation(async (data: object) => ({ id: 'r1', enabled: true, ...data }));
  });

  it('refuses a settings:manage delegate with a 403 and never writes', async () => {
    const { req, res } = makeReqRes('POST', { user: DELEGATE, body: validRule });
    await expect(handlers.post(req, res)).rejects.toThrow(/^Missing permission: identity:manage$/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('lets a full admin create a rule with a managed tag', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...validRule, tags: ['acme:pro'] } });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
  });
});

describe('/api/admin/partner-signup-rules - create (POST) by an identity:manage delegate', () => {
  const delegate = { isAdmin: false, id: 'delegate-1', adminPermissions: ['identity:manage'] };
  const plainRule = { domain: 'partner.com', entitlements: [], tags: ['beta'], signupCredits: 0 };

  beforeEach(() => {
    vi.clearAllMocks();
    repo.findByDomain.mockResolvedValue(null);
    repo.create.mockResolvedValue({ id: 'r1', ...plainRule, enabled: true });
  });

  it('creates a rule that only adds plain tags', async () => {
    const { req, res } = makeReqRes('POST', { user: delegate, body: plainRule });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledOnce();
  });

  it.each([
    ['entitlements', { entitlements: ['meetings:pro'] }],
    ['signup credits', { signupCredits: 100 }],
    ['a subscription', { subscription: { priceId: SUBSCRIPTION_PLANS[0].priceId, durationMonths: 3 } }],
    ['a grant package', { grantPackageId: 'pkg-1' }],
    ['an organization', { organizationId: 'a'.repeat(24) }],
  ])('refuses a rule that grants %s and never writes', async (label, extra) => {
    const { req, res } = makeReqRes('POST', { user: delegate, body: { ...plainRule, ...extra } });
    await expect(handlers.post(req, res)).rejects.toThrow(
      new RegExp(`^Only full administrators can save a partner signup rule that grants ${label}$`)
    );
    expect(repo.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a product tag', 'meetings'],
    ['an entitlement key tag', 'meetings:pro'],
    ['a lake gate tag', 'lake-readers'],
  ])('refuses a rule that adds %s and never writes', async (_name, tag) => {
    const { req, res } = makeReqRes('POST', { user: delegate, body: { ...plainRule, tags: ['beta', tag] } });
    await expect(handlers.post(req, res)).rejects.toThrow();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('lets a full admin create a rule with a lake gate tag', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...plainRule, tags: ['lake-readers'] } });
    await handlers.post(req, res);
    expect(repo.create).toHaveBeenCalledOnce();
  });

  it('lets a full admin create a rule that grants credits', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...plainRule, signupCredits: 100 } });
    await handlers.post(req, res);
    expect(repo.create).toHaveBeenCalledOnce();
  });
});
