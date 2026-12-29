// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ADMIN_AUDIT_CATALOGUE } from '@bike4mind/common';

const baseApiOptions = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.value = options;
    const middlewares: ((req: unknown, res: unknown, next: () => void) => unknown)[] = [];
    type Handler = (req: unknown, res: unknown) => Promise<unknown>;
    const handlers: Record<string, Handler> = {};
    const register = (method: string) => (handler: Handler) => {
      handlers[method] = handler;
      return chain;
    };
    const chain = Object.assign(
      async (req: { method: string }, res: unknown) => {
        for (const middleware of middlewares) await middleware(req, res, () => {});
        return handlers[req.method](req, res);
      },
      {
        use: (middleware: (req: unknown, res: unknown, next: () => void) => unknown) => {
          middlewares.push(middleware);
          return chain;
        },
        get: register('GET'),
        put: register('PUT'),
      }
    );
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));

const mockFindById = vi.fn();
const mockFind = vi.fn();
const mockSetOfficialPublishing = vi.fn();
const mockCountDocuments = vi.fn();
vi.mock('@bike4mind/database', () => ({
  PublishedArtifact: { countDocuments: (...args: unknown[]) => mockCountDocuments(...args) },
  organizationRepository: {
    findById: (...args: unknown[]) => mockFindById(...args),
    find: (...args: unknown[]) => mockFind(...args),
    setOfficialPublishing: (...args: unknown[]) => mockSetOfficialPublishing(...args),
  },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
const mockInvalidateOfficialPostsCdn = vi.fn();
vi.mock('@bike4mind/server-utils/services/publish/invalidateOfficialPostsCdn', () => ({
  invalidateOfficialPostsCdn: (...args: unknown[]) => mockInvalidateOfficialPostsCdn(...args),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));

import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import handler from '../official-publishing';

type HandlerFn = (req: unknown, res: unknown) => Promise<unknown>;

const REASON = 'Verified team';
const ADMIN = { id: 'admin-1', isAdmin: true };
const DELEGATE = { id: 'delegate', isAdmin: false, adminPermissions: ['orgs:manage'] };

const call = async (body: unknown, user: Record<string, unknown> = ADMIN, method: 'GET' | 'PUT' = 'PUT') => {
  const { req, res } = createMocks({ method, query: { id: 'org-1' }, body });
  Object.assign(req, { user, logger: { info: vi.fn(), warn: vi.fn() } });
  await (handler as HandlerFn)(req, res);
  return { req, res };
};

describe('GET /api/admin/organizations/[id]/official-publishing', () => {
  it('counts only the live official posts of the organization', async () => {
    mockCountDocuments.mockResolvedValue(3);
    const { res } = await call(undefined, DELEGATE, 'GET');
    expect(res._getJSONData()).toEqual({ postCount: 3 });
    expect(mockCountDocuments).toHaveBeenCalledWith({
      tier: 'organization',
      scopeId: 'org-1',
      publishedAs: 'organization',
      deletedAt: null,
    });
  });

  it('refuses a caller without orgs:manage', async () => {
    mockCountDocuments.mockClear();
    const outsider = { id: 'd', isAdmin: false, adminPermissions: ['support:read'] };
    await expect(call(undefined, outsider, 'GET')).rejects.toMatchObject({ statusCode: 403 });
    expect(mockCountDocuments).not.toHaveBeenCalled();
  });
});

describe('PUT /api/admin/organizations/[id]/official-publishing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockResolvedValue({ id: 'org-1', name: 'Acme' });
    mockFind.mockResolvedValue([]);
    mockSetOfficialPublishing.mockReset();
  });

  it('declares first-party JWT-only authentication for GET and PUT', () => {
    expect(baseApiOptions.value).toMatchObject({ auth: 'jwtOnly', allowedMethods: ['GET', 'PUT'] });
  });

  it('refuses a caller without orgs:manage before writing', async () => {
    await expect(
      call(
        { enabled: true, slug: 'acme', reason: REASON },
        { id: 'delegate', isAdmin: false, adminPermissions: ['support:read'] }
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('turns on, stamps verifiedAt, and audits strictly with the reason', async () => {
    const { res } = await call({ enabled: true, slug: 'acme', reason: REASON });

    expect(mockSetOfficialPublishing).toHaveBeenCalledWith('org-1', {
      enabled: true,
      slug: 'acme',
      verifiedAt: expect.any(Date),
    });
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.official_publishing.changed',
        reason: REASON,
        target: expect.objectContaining({ kind: 'organization', id: 'org-1' }),
      })
    );
    expect(res.statusCode).toBe(200);
    expect(res._getJSONData()).toMatchObject({ slug: 'acme', officialPublishing: { enabled: true } });
    expect(res._getJSONData().officialPublishing.verifiedAt).toEqual(expect.any(String));
    expect(ADMIN_AUDIT_CATALOGUE['org.official_publishing.changed']).toMatchObject({ write: 'strict' });
  });

  it('normalises capitals and surrounding spaces in the address', async () => {
    await call({ enabled: true, slug: '  Acme-News ', reason: REASON });
    expect(mockSetOfficialPublishing).toHaveBeenCalledWith('org-1', expect.objectContaining({ slug: 'acme-news' }));
    expect(mockFind).toHaveBeenCalledWith({ slug: 'acme-news' });
  });

  it('rejects a malformed address with a 400', async () => {
    await expect(call({ enabled: true, slug: 'a_b', reason: REASON })).rejects.toMatchObject({ statusCode: 400 });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
  });

  it('refuses a personal org', async () => {
    mockFindById.mockResolvedValue({ id: 'org-1', name: 'Me', personal: true });
    await expect(call({ enabled: true, slug: 'acme', reason: REASON })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Official publishing is for teams, not personal accounts.',
    });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
  });

  it('refuses a reserved address from an orgs:manage delegate but allows a full admin', async () => {
    await expect(call({ enabled: true, slug: 'official', reason: REASON }, DELEGATE)).rejects.toMatchObject({
      statusCode: 403,
      message: 'That address is reserved.',
    });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();

    await call({ enabled: true, slug: 'official', reason: REASON }, ADMIN);
    expect(mockSetOfficialPublishing).toHaveBeenCalledWith('org-1', expect.objectContaining({ slug: 'official' }));
  });

  it('refuses a reserved address typed with capitals and spaces from a delegate', async () => {
    await expect(call({ enabled: true, slug: ' Bike4Mind ', reason: REASON }, DELEGATE)).rejects.toMatchObject({
      statusCode: 403,
      message: 'That address is reserved.',
    });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
  });

  it('lets a delegate re-enable an org whose stored address is reserved', async () => {
    mockFindById.mockResolvedValue({
      id: 'org-1',
      name: 'Acme',
      slug: 'official',
      officialPublishing: { enabled: false, verifiedAt: null },
    });
    const { res } = await call({ enabled: true, slug: 'official', reason: REASON }, DELEGATE);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSetOfficialPublishing).toHaveBeenCalledWith('org-1', expect.objectContaining({ slug: 'official' }));
  });

  it('lets a delegate set an ordinary address', async () => {
    await call({ enabled: true, slug: 'acme', reason: REASON }, DELEGATE);
    expect(mockSetOfficialPublishing).toHaveBeenCalled();
  });

  it('answers 409 when another org already holds the address', async () => {
    mockFind.mockResolvedValue([{ id: 'org-2' }]);
    await expect(call({ enabled: true, slug: 'acme', reason: REASON })).rejects.toMatchObject({
      statusCode: 409,
      message: 'That address is already used by another organization.',
    });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
  });

  it('answers 409, not 500, when two orgs claim the address at the same time', async () => {
    mockSetOfficialPublishing.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
    await expect(call({ enabled: true, slug: 'acme', reason: REASON })).rejects.toMatchObject({
      statusCode: 409,
      message: 'That address is already used by another organization.',
    });
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('rethrows an unrelated write failure', async () => {
    mockSetOfficialPublishing.mockRejectedValue(new Error('network'));
    await expect(call({ enabled: true, slug: 'acme', reason: REASON })).rejects.toThrow('network');
  });

  it('refuses to change the address while on', async () => {
    mockFindById.mockResolvedValue({
      id: 'org-1',
      name: 'Acme',
      slug: 'acme',
      officialPublishing: { enabled: true, verifiedAt: new Date() },
    });
    await expect(call({ enabled: true, slug: 'other', reason: REASON })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Turn off official publishing to change the address.',
    });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
  });

  it('treats turning on with the same address while on as a no-op with no write and no audit', async () => {
    mockFindById.mockResolvedValue({
      id: 'org-1',
      name: 'Acme',
      slug: 'acme',
      officialPublishing: { enabled: true, verifiedAt: new Date() },
    });
    const { res } = await call({ enabled: true, slug: 'ACME', reason: REASON });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  it('turns off while keeping the address, then on again with it', async () => {
    const verifiedAt = new Date('2026-12-01T00:00:00Z');
    mockFindById.mockResolvedValue({
      id: 'org-1',
      name: 'Acme',
      slug: 'acme',
      publisherUserIds: ['writer'],
      officialPublishing: { enabled: true, verifiedAt },
    });

    const off = await call({ enabled: false, reason: REASON });
    expect(mockSetOfficialPublishing).toHaveBeenCalledWith('org-1', { enabled: false, slug: 'acme', verifiedAt });
    expect(off.res._getJSONData()).toMatchObject({ slug: 'acme', officialPublishing: { enabled: false } });
    expect(mockInvalidateOfficialPostsCdn).toHaveBeenCalledWith('org-1', off.req.logger);
    expect(mockSetOfficialPublishing.mock.invocationCallOrder[0]).toBeLessThan(
      mockInvalidateOfficialPostsCdn.mock.invocationCallOrder[0]
    );
    mockInvalidateOfficialPostsCdn.mockClear();

    mockFindById.mockResolvedValue({
      id: 'org-1',
      name: 'Acme',
      slug: 'acme',
      publisherUserIds: ['writer'],
      officialPublishing: { enabled: false, verifiedAt },
    });
    mockFind.mockResolvedValue([{ id: 'org-1' }]);
    const on = await call({ enabled: true, slug: 'acme', reason: REASON });
    expect(mockInvalidateOfficialPostsCdn).not.toHaveBeenCalled();
    expect(mockSetOfficialPublishing).toHaveBeenLastCalledWith(
      'org-1',
      expect.objectContaining({ enabled: true, slug: 'acme' })
    );
    expect(on.res.statusCode).toBe(200);
  });

  it('treats turning off an org that is not on as a no-op', async () => {
    await call({ enabled: false, reason: REASON });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown org', async () => {
    mockFindById.mockResolvedValue(null);
    await expect(call({ enabled: true, slug: 'acme', reason: REASON })).rejects.toMatchObject({ statusCode: 404 });
  });

  it.each([
    ['missing', {}],
    ['too short', { reason: 'no' }],
  ])('rejects a %s reason with no write and no audit', async (_label, extra) => {
    await expect(call({ enabled: true, slug: 'acme', ...extra })).rejects.toMatchObject({ statusCode: 400 });
    expect(mockSetOfficialPublishing).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });
});
