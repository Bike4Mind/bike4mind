import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { handlers, repo, audit, usageRepos } = vi.hoisted(() => ({
  handlers: {} as Record<string, (req: unknown, res: unknown) => unknown>,
  usageRepos: { usageByGrantPackage: vi.fn(), countByGrantPackage: vi.fn() },
  repo: {
    listPackages: vi.fn(),
    create: vi.fn(),
    findById: vi.fn(),
    updatePackage: vi.fn(),
    referenceCounts: vi.fn(),
    deletePackage: vi.fn(),
  },
  audit: vi.fn(),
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
    for (const method of ['get', 'post', 'patch', 'delete']) {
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
  grantPackageRepository: repo,
  registrationInviteRepository: { usageByGrantPackage: usageRepos.usageByGrantPackage },
  partnerSignupRuleRepository: { countByGrantPackage: usageRepos.countByGrantPackage },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
  dataLakeRepository: { findGateValues: async () => ({ userTags: ['lake-gate'], entitlements: [] }) },
}));
// Keep parseAdminActionReason real so the 400 is the production one.
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: audit,
  loadCreditGrantPolicy: async () => ({
    singleGrantCredits: 50_000,
    dailyTotalCredits: 200_000,
    sumCreditsGranted: async () => 0,
  }),
}));

import { KNOWN_ENTITLEMENT_KEYS } from '@bike4mind/server-utils/lib/entitlements/registry';
import '@pages/api/admin/grant-packages/index';
import '@pages/api/admin/grant-packages/[id]';

function makeReqRes(method: string, over: { user?: unknown; body?: unknown; query?: unknown } = {}) {
  const { req, res } = createMocks({ method });
  (req as { user?: unknown }).user = 'user' in over ? over.user : { isAdmin: true, id: 'admin-1' };
  (req as { body?: unknown }).body = over.body ?? {};
  (req as { query?: unknown }).query = over.query ?? {};
  return { req, res };
}

const DELEGATE = { isAdmin: false, id: 'delegate-1', adminPermissions: ['settings:manage'] };
const small = { name: 'Launch', credits: 100, totalCap: 1, dailyCap: null };

describe('/api/admin/grant-packages (POST)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.create.mockImplementation(async input => ({ id: 'p1', redeemedTotal: 0, capHits: 0, active: true, ...input }));
  });

  it('rejects a non-admin with 403 and never writes', async () => {
    const { req, res } = makeReqRes('POST', { user: { isAdmin: false }, body: small });
    await expect(handlers.post(req, res)).rejects.toThrow(/missing permission/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects a daily cap above the total cap and never writes', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...small, totalCap: 5, dailyCap: 6 } });
    await expect(handlers.post(req, res)).rejects.toThrow(/dailyCap: must not exceed totalCap/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('creates a package under the threshold without a reason and audits it', async () => {
    const { req, res } = makeReqRes('POST', { body: small });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith({ ...small, createdBy: 'admin-1', reason: null });
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ action: 'credits.grant_package.created', reason: undefined })
    );
  });

  it('stores and audits a landingPath on create, and rejects an invalid one', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...small, landingPath: '/some/route' } });
    await handlers.post(req, res);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ landingPath: '/some/route' }));
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ details: expect.objectContaining({ landingPath: '/some/route' }) })
    );

    vi.clearAllMocks();
    const bad = makeReqRes('POST', { body: { ...small, landingPath: '//evil.example' } });
    await expect(handlers.post(bad.req, bad.res)).rejects.toThrow(/landingPath/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('refuses a large package without a reason', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...small, credits: 60_000 } });
    await expect(handlers.post(req, res)).rejects.toThrow(/outdated version/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('refuses an uncapped package with credits when the reason is too short', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...small, totalCap: null, reason: 'x' } });
    await expect(handlers.post(req, res)).rejects.toThrow(/at least 5 characters/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('creates a large package with a reason, storing and auditing it', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...small, totalCap: null, reason: 'Pilot or partner access' } });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Pilot or partner access' }));
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        reason: 'Pilot or partner access',
        details: expect.objectContaining({ reasonRequired: true }),
      })
    );
  });

  it.each([0, '', 'ten', 2.5])('rejects totalCap %j with a 400', async cap => {
    const { req, res } = makeReqRes('POST', { body: { ...small, totalCap: cap } });
    await expect(handlers.post(req, res)).rejects.toThrow(/totalCap/);
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe('/api/admin/grant-packages (POST) managed tags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.create.mockImplementation(async input => ({ id: 'p1', redeemedTotal: 0, capHits: 0, active: true, ...input }));
  });

  it('refuses a managed tag from a delegated admin and never writes', async () => {
    const { req, res } = makeReqRes('POST', { user: DELEGATE, body: { ...small, tags: ['Developer'] } });
    await expect(handlers.post(req, res)).rejects.toThrow(/full administrators/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('lets a delegated admin create a package with ordinary tags', async () => {
    const { req, res } = makeReqRes('POST', { user: DELEGATE, body: { ...small, tags: ['beta-cohort'] } });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ tags: ['beta-cohort'] }));
  });

  it('refuses a lake gate tag from a delegated admin and never writes', async () => {
    const { req, res } = makeReqRes('POST', { user: DELEGATE, body: { ...small, tags: ['Lake-Gate'] } });
    await expect(handlers.post(req, res)).rejects.toThrow('tags that gate data lake access');
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('lets a full admin create a package with a managed tag', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...small, tags: ['Developer'] } });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ tags: ['Developer'] }));
  });
});

describe('/api/admin/grant-packages (POST) entitlements', () => {
  const key = KNOWN_ENTITLEMENT_KEYS[0];
  beforeEach(() => {
    vi.clearAllMocks();
    repo.create.mockImplementation(async input => ({ id: 'p1', redeemedTotal: 0, capHits: 0, active: true, ...input }));
  });

  it('stores and audits known entitlement keys from a full admin', async () => {
    const { req, res } = makeReqRes('POST', {
      body: { ...small, entitlements: [key.toUpperCase()], tags: ['cohort'] },
    });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ entitlements: [key], tags: ['cohort'] }));
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ details: expect.objectContaining({ entitlements: [key], tags: ['cohort'] }) })
    );
  });

  it('refuses an unknown entitlement key with a 400 and never writes', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...small, entitlements: ['partner:typo'] } });
    await expect(handlers.post(req, res)).rejects.toThrow(/Unknown entitlement key\(s\): partner:typo/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('refuses entitlement keys from a delegated admin, as managed tags', async () => {
    const { req, res } = makeReqRes('POST', { user: DELEGATE, body: { ...small, entitlements: [key] } });
    await expect(handlers.post(req, res)).rejects.toThrow(/full administrators/i);
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe('/api/admin/grant-packages (POST) inviter cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.create.mockImplementation(async input => ({ id: 'p1', redeemedTotal: 0, capHits: 0, active: true, ...input }));
  });

  it('refuses an assignable package with no daily cap and never writes', async () => {
    const { req, res } = makeReqRes('POST', { body: { ...small, inviterDefaultPendingCap: 3 } });
    await expect(handlers.post(req, res)).rejects.toThrow(/inviterDefaultPendingCap/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('refuses a delegate setting the cap that makes a package assignable', async () => {
    const body = { ...small, totalCap: 10, dailyCap: 5, inviterDefaultPendingCap: 3 };
    const { req, res } = makeReqRes('POST', { user: DELEGATE, body });
    await expect(handlers.post(req, res)).rejects.toThrow();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('lets a full admin create it and audits the cap', async () => {
    const body = { ...small, totalCap: 10, dailyCap: 5, inviterDefaultPendingCap: 3 };
    const { req, res } = makeReqRes('POST', { body });
    await handlers.post(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ details: expect.objectContaining({ inviterDefaultPendingCap: 3 }) })
    );
  });
});

describe('/api/admin/grant-packages (GET)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the page with the live reason thresholds', async () => {
    repo.listPackages.mockResolvedValue({ data: [], meta: { currentPage: 1, totalPages: 0, total: 0 } });
    const { req, res } = makeReqRes('GET', { query: { page: '2' } });
    await handlers.get(req, res);
    expect(repo.listPackages).toHaveBeenCalledWith({ page: 2, limit: 25, status: 'all' });
    expect(res._getJSONData().reasonPolicy).toEqual({ singleGrantCredits: 50_000, dailyTotalCredits: 200_000 });
    expect(usageRepos.usageByGrantPackage).not.toHaveBeenCalled();
    expect(usageRepos.countByGrantPackage).not.toHaveBeenCalled();
  });

  it('merges linked-code and partner-domain usage per row only when usage=1', async () => {
    repo.listPackages.mockResolvedValue({
      data: [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ],
      meta: { currentPage: 1, totalPages: 1, total: 2 },
    });
    usageRepos.usageByGrantPackage.mockResolvedValue(
      new Map([['a', { codes: 3, activeCodes: 2, nextExpiry: new Date('2026-07-01T00:00:00Z') }]])
    );
    usageRepos.countByGrantPackage.mockResolvedValue(new Map([['a', { domains: 2, enabledDomains: 1 }]]));

    const { req, res } = makeReqRes('GET', { query: { usage: '1' } });
    await handlers.get(req, res);

    expect(repo.listPackages).toHaveBeenCalledWith({ page: 1, limit: 25, status: 'all' });
    expect(usageRepos.usageByGrantPackage).toHaveBeenCalledWith(['a', 'b']);
    expect(usageRepos.countByGrantPackage).toHaveBeenCalledWith(['a', 'b']);
    const [a, b] = res._getJSONData().data;
    expect(a.usage).toEqual({
      codes: 3,
      activeCodes: 2,
      nextCodeExpiry: '2026-07-01T00:00:00.000Z',
      partnerDomains: 2,
      enabledPartnerDomains: 1,
    });
    expect(b.usage).toEqual({
      codes: 0,
      activeCodes: 0,
      nextCodeExpiry: null,
      partnerDomains: 0,
      enabledPartnerDomains: 0,
    });
  });

  it.each(['active', 'inactive', 'all'])('passes status=%s to the repository', async status => {
    repo.listPackages.mockResolvedValue({ data: [], meta: { currentPage: 1, totalPages: 0, total: 0 } });
    const { req, res } = makeReqRes('GET', { query: { status } });
    await handlers.get(req, res);
    expect(repo.listPackages).toHaveBeenCalledWith({ page: 1, limit: 25, status });
  });

  it('rejects an unknown status with a 400', async () => {
    const { req, res } = makeReqRes('GET', { query: { status: 'archived' } });
    await expect(handlers.get(req, res)).rejects.toThrow(/status:/);
    expect(repo.listPackages).not.toHaveBeenCalled();
  });

  it.each(['0', 'false', 'true'])('rejects usage=%s with a 400', async value => {
    const { req, res } = makeReqRes('GET', { query: { usage: value } });
    await expect(handlers.get(req, res)).rejects.toThrow(/usage:/);
    expect(repo.listPackages).not.toHaveBeenCalled();
  });
});

describe('/api/admin/grant-packages/[id] (PATCH)', () => {
  const stored = { id: 'p1', ...small, redeemedTotal: 1, capHits: 0, active: true, createdBy: 'admin-1' };

  beforeEach(() => {
    vi.clearAllMocks();
    repo.findById.mockResolvedValue(stored);
    repo.updatePackage.mockImplementation(async (_id, patch) => ({ ...stored, ...patch }));
  });

  it('requires a reason to remove the cap', async () => {
    const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { totalCap: null } });
    await expect(handlers.patch(req, res)).rejects.toThrow(/outdated version/i);
    expect(repo.updatePackage).not.toHaveBeenCalled();
  });

  it('removes the cap with a reason and audits the change', async () => {
    const { req, res } = makeReqRes('PATCH', {
      query: { id: 'p1' },
      body: { totalCap: null, reason: 'Sales-approved campaign' },
    });
    await handlers.patch(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.updatePackage).toHaveBeenCalledWith('p1', { totalCap: null, reason: 'Sales-approved campaign' });
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'credits.grant_package.updated',
        changes: [{ field: 'totalCap', before: 1, after: null }],
      })
    );
  });

  it('audits a landingPath change', async () => {
    const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { landingPath: '/some/route' } });
    await handlers.patch(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.updatePackage).toHaveBeenCalledWith('p1', { landingPath: '/some/route' });
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ changes: [{ field: 'landingPath', before: null, after: '/some/route' }] })
    );
  });

  it('clears a landingPath with null', async () => {
    repo.findById.mockResolvedValue({ ...stored, landingPath: '/some/route' });
    const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { landingPath: null } });
    await handlers.patch(req, res);
    expect(repo.updatePackage).toHaveBeenCalledWith('p1', { landingPath: null });
  });

  it.each(['//evil.example', '/\\evil', 'https://evil.example', '/login', '/a\nb'])(
    'rejects landingPath %j with a 400 and never writes',
    async landingPath => {
      const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { landingPath } });
      await expect(handlers.patch(req, res)).rejects.toThrow(/landingPath/);
      expect(repo.updatePackage).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    }
  );

  it('returns the stored package without a write or audit entry when nothing changed', async () => {
    const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { active: true, totalCap: 1 } });
    await handlers.patch(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: 'p1' });
    expect(repo.updatePackage).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects an edit that leaves the daily cap above the stored total cap', async () => {
    repo.findById.mockResolvedValue({ ...stored, totalCap: 10, dailyCap: 5 });
    const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { dailyCap: 11 } });
    await expect(handlers.patch(req, res)).rejects.toThrow(/dailyCap: must not exceed totalCap/);
    expect(repo.updatePackage).not.toHaveBeenCalled();
  });

  it('deactivates without a reason', async () => {
    const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { active: false } });
    await handlers.patch(req, res);
    expect(repo.updatePackage).toHaveBeenCalledWith('p1', { active: false });
  });

  it('404s an unknown package', async () => {
    repo.findById.mockResolvedValue(null);
    const { req, res } = makeReqRes('PATCH', { query: { id: 'nope' }, body: { active: false } });
    await expect(handlers.patch(req, res)).rejects.toThrow(/not found/i);
  });

  it('rejects a non-admin with 403', async () => {
    const { req, res } = makeReqRes('PATCH', {
      user: { isAdmin: false },
      query: { id: 'p1' },
      body: { active: false },
    });
    await expect(handlers.patch(req, res)).rejects.toThrow(/missing permission/i);
  });

  describe('entitlements', () => {
    const key = KNOWN_ENTITLEMENT_KEYS[0];

    it('audits an entitlements change', async () => {
      const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { entitlements: [key] } });
      await handlers.patch(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(repo.updatePackage).toHaveBeenCalledWith('p1', { entitlements: [key] });
      expect(audit).toHaveBeenCalledWith(
        req,
        expect.objectContaining({ changes: [{ field: 'entitlements', before: [], after: [key] }] })
      );
    });

    it('refuses an added unknown entitlement key and never writes', async () => {
      const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { entitlements: ['partner:typo'] } });
      await expect(handlers.patch(req, res)).rejects.toThrow(/Unknown entitlement key/);
      expect(repo.updatePackage).not.toHaveBeenCalled();
    });

    it('keeps a stored key the registry no longer knows, so other fields still save', async () => {
      repo.findById.mockResolvedValue({ ...stored, entitlements: ['partner:retired'] });
      const { req, res } = makeReqRes('PATCH', {
        query: { id: 'p1' },
        body: { name: 'Renamed', entitlements: ['partner:retired'] },
      });
      await handlers.patch(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(repo.updatePackage).toHaveBeenCalledWith('p1', expect.objectContaining({ name: 'Renamed' }));
    });

    it('treats a missing entitlements field as empty, so an unchanged save writes nothing', async () => {
      expect(stored).not.toHaveProperty('entitlements');
      const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { entitlements: [] } });
      await handlers.patch(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(repo.updatePackage).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it('refuses a delegated admin adding or removing an entitlement', async () => {
      for (const [before, after] of [
        [[], [key]],
        [[key], []],
      ]) {
        repo.findById.mockResolvedValue({ ...stored, entitlements: before });
        const { req, res } = makeReqRes('PATCH', {
          user: DELEGATE,
          query: { id: 'p1' },
          body: { entitlements: after },
        });
        await expect(handlers.patch(req, res)).rejects.toThrow(/full administrators/i);
      }
      expect(repo.updatePackage).not.toHaveBeenCalled();
    });

    it('lets a delegated admin edit tags on a package whose entitlements stay the same', async () => {
      repo.findById.mockResolvedValue({ ...stored, tags: ['beta-cohort'], entitlements: [key] });
      const { req, res } = makeReqRes('PATCH', {
        user: DELEGATE,
        query: { id: 'p1' },
        body: { tags: ['alpha-cohort'], entitlements: [key] },
      });
      await handlers.patch(req, res);
      expect(res._getStatusCode()).toBe(200);
    });
  });

  describe('managed tags', () => {
    it('refuses a delegated admin adding a managed tag', async () => {
      repo.findById.mockResolvedValue({ ...stored, tags: ['beta-cohort'] });
      const { req, res } = makeReqRes('PATCH', {
        user: DELEGATE,
        query: { id: 'p1' },
        body: { tags: ['beta-cohort', 'Developer'] },
      });
      await expect(handlers.patch(req, res)).rejects.toThrow(/full administrators/i);
      expect(repo.updatePackage).not.toHaveBeenCalled();
    });

    it.each([
      ['re-casing a stored managed tag', ['DEVELOPER'], ['Developer']],
      ['adding an exact spelling beside a stored variant', ['DEVELOPER'], ['DEVELOPER', 'Developer']],
    ])('refuses a delegated admin %s', async (_label, before, after) => {
      repo.findById.mockResolvedValue({ ...stored, tags: before });
      const { req, res } = makeReqRes('PATCH', { user: DELEGATE, query: { id: 'p1' }, body: { tags: after } });
      await expect(handlers.patch(req, res)).rejects.toThrow(/full administrators/i);
      expect(repo.updatePackage).not.toHaveBeenCalled();
    });

    it('refuses a delegated admin removing a stored managed tag', async () => {
      repo.findById.mockResolvedValue({ ...stored, tags: ['Developer', 'beta-cohort'] });
      const { req, res } = makeReqRes('PATCH', {
        user: DELEGATE,
        query: { id: 'p1' },
        body: { tags: ['beta-cohort'] },
      });
      await expect(handlers.patch(req, res)).rejects.toThrow(/full administrators/i);
      expect(repo.updatePackage).not.toHaveBeenCalled();
    });

    it('lets a delegated admin change ordinary tags while keeping a stored managed tag', async () => {
      repo.findById.mockResolvedValue({ ...stored, tags: ['Developer', 'beta-cohort'] });
      const { req, res } = makeReqRes('PATCH', {
        user: DELEGATE,
        query: { id: 'p1' },
        body: { tags: ['Developer', 'alpha-cohort'] },
      });
      await handlers.patch(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(repo.updatePackage).toHaveBeenCalledWith('p1', { tags: ['Developer', 'alpha-cohort'] });
    });

    it('judges a delegate against the package as read inside the transaction', async () => {
      repo.findById
        .mockResolvedValueOnce({ ...stored, tags: ['beta-cohort'] })
        .mockResolvedValueOnce({ ...stored, tags: ['beta-cohort', 'Developer'] });
      const { req, res } = makeReqRes('PATCH', {
        user: DELEGATE,
        query: { id: 'p1' },
        body: { tags: ['alpha-cohort'] },
      });
      await expect(handlers.patch(req, res)).rejects.toThrow(/full administrators/i);
      expect(repo.updatePackage).not.toHaveBeenCalled();
    });

    it('refuses a delegated admin adding or removing a lake gate tag', async () => {
      for (const [before, after] of [
        [['beta-cohort'], ['beta-cohort', 'lake-gate']],
        [['lake-gate', 'beta-cohort'], ['beta-cohort']],
      ]) {
        repo.findById.mockResolvedValue({ ...stored, tags: before });
        const { req, res } = makeReqRes('PATCH', { user: DELEGATE, query: { id: 'p1' }, body: { tags: after } });
        await expect(handlers.patch(req, res)).rejects.toThrow('tags that gate data lake access');
      }
      expect(repo.updatePackage).not.toHaveBeenCalled();
    });

    it('lets a full admin add a lake gate tag', async () => {
      repo.findById.mockResolvedValue({ ...stored, tags: [] });
      const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { tags: ['lake-gate'] } });
      await handlers.patch(req, res);
      expect(res._getStatusCode()).toBe(200);
    });

    it('lets a full admin add a managed tag', async () => {
      repo.findById.mockResolvedValue({ ...stored, tags: [] });
      const { req, res } = makeReqRes('PATCH', { query: { id: 'p1' }, body: { tags: ['Developer'] } });
      await handlers.patch(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(repo.updatePackage).toHaveBeenCalledWith('p1', { tags: ['Developer'] });
    });
  });
});

describe('/api/admin/grant-packages/[id] (DELETE)', () => {
  const stored = { id: 'p1', ...small, redeemedTotal: 0, capHits: 0, active: false, createdBy: 'admin-1' };
  const none = { redemptions: 0, invites: 0, partnerRules: 0, assignments: 0, users: 0 };
  const del = (over: { user?: unknown; body?: unknown } = {}) =>
    makeReqRes('DELETE', { query: { id: 'p1' }, body: { reason: 'Created in error' }, ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    repo.findById.mockResolvedValue(stored);
    repo.referenceCounts.mockResolvedValue(none);
    repo.deletePackage.mockResolvedValue(true);
  });

  it('refuses a settings:manage delegate who is not a full admin', async () => {
    const { req, res } = del({ user: DELEGATE });
    await expect(handlers.delete(req, res)).rejects.toThrow();
    expect(repo.deletePackage).not.toHaveBeenCalled();
  });

  it('requires a reason', async () => {
    const { req, res } = del({ body: {} });
    await expect(handlers.delete(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(repo.deletePackage).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing package', async () => {
    repo.findById.mockResolvedValue(null);
    const { req, res } = del();
    await expect(handlers.delete(req, res)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('refuses an active package with GRANT_PACKAGE_ACTIVE', async () => {
    repo.findById.mockResolvedValue({ ...stored, active: true });
    const { req, res } = del();
    await expect(handlers.delete(req, res)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { code: 'GRANT_PACKAGE_ACTIVE' },
    });
    expect(repo.deletePackage).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it.each(Object.keys(none))('refuses a package with %s, reporting the counts', async key => {
    const counts = { ...none, [key]: 3 };
    repo.referenceCounts.mockResolvedValue(counts);
    const { req, res } = del();
    await expect(handlers.delete(req, res)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { code: 'GRANT_PACKAGE_IN_USE', counts },
      message: expect.stringMatching(/\(3 [a-z ]+\)/),
    });
    expect(repo.deletePackage).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('deletes an unused inactive package and audits it with the snapshot', async () => {
    const { req, res } = del();
    await handlers.delete(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(repo.deletePackage).toHaveBeenCalledWith('p1');
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'credits.grant_package.deleted',
        target: expect.objectContaining({ id: 'p1', displayName: 'Launch' }),
        reason: 'Created in error',
        details: { package: stored },
      })
    );
  });
});
