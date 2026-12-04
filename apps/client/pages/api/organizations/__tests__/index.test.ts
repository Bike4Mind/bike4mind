import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';

/**
 * GET /api/organizations must (1) scope non-admins to their OWN orgs so the search
 * cannot enumerate other tenants, and (2) route every result through
 * toSafeOrganization so billing identifiers never reach a non-owner. Admins keep
 * cross-tenant querying (org-management UIs) and see billingContact.
 */

const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | ((req: any, res: any) => unknown),
  postHandler: null as null | ((req: any, res: any) => unknown),
  lastSearchParams: undefined as any,
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: (fn: any) => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const search = vi.hoisted(() =>
  vi.fn(async () => ({
    data: [
      {
        id: 'org1',
        userId: 'owner1',
        name: 'Acme',
        billingContact: 'billing@acme.com',
        stripeCustomerId: 'cus_SECRET',
      },
    ],
    hasMore: false,
    total: 1,
  }))
);
const create = vi.hoisted(() =>
  vi.fn(async () => ({
    id: 'orgNew',
    userId: 'creator1',
    name: 'Acme',
    billingContact: 'billing@acme.com',
    stripeCustomerId: 'cus_SECRET',
  }))
);
vi.mock('@bike4mind/services/organizationService/search', () => ({ search }));
vi.mock('@bike4mind/services/organizationService/create', () => ({ create }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ organizationRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: {} }));
const audit = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: audit }));

const recordOrganizationRead = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@server/utils/orgReadAudit', () => ({ recordOrganizationRead }));

import '@pages/api/organizations/index';

function mocks(user: unknown, query: Record<string, unknown> = {}) {
  const { req, res } = createMocks({ method: 'GET', query });
  (req as any).user = user;
  return { req, res };
}

describe('GET /api/organizations - scoping + safe serialization', () => {
  beforeEach(() => search.mockClear());

  it('forces filters.userId to self for a non-admin', async () => {
    const { req, res } = mocks({ id: 'u1', isAdmin: false });
    await mockRefs.getHandler!(req, res);
    const params = search.mock.calls[0][1];
    expect(params.filters.userId).toBe('u1');
  });

  it('does NOT force a userId filter for an admin', async () => {
    const { req, res } = mocks({ id: 'admin1', isAdmin: true });
    await mockRefs.getHandler!(req, res);
    const params = search.mock.calls[0][1];
    expect(params.filters?.userId).toBeUndefined();
  });

  it('lists across tenants for a delegate holding only orgs:manage', async () => {
    const { req, res } = mocks({ id: 'd1', isAdmin: false, adminPermissions: ['orgs:manage'] });
    await mockRefs.getHandler!(req, res);
    const params = search.mock.calls[0][1];
    expect(params.filters?.userId).toBeUndefined();
  });

  it('scopes a delegate without orgs:manage to their own organizations', async () => {
    const otherPermissions = ['support:read', 'users:moderate', 'settings:manage', 'credits:adjust'];
    const { req, res } = mocks({ id: 'd1', isAdmin: false, adminPermissions: otherPermissions });
    await mockRefs.getHandler!(req, res);
    const params = search.mock.calls[0][1];
    expect(params.filters.userId).toBe('d1');
  });

  it('scopes an orgs:manage delegate calling with an API key that lacks the admin scope', async () => {
    const { req, res } = mocks(withholdAdminRole({ id: 'd1', isAdmin: false, adminPermissions: ['orgs:manage'] }));
    await mockRefs.getHandler!(req, res);
    const params = search.mock.calls[0][1];
    expect(params.filters.userId).toBe('d1');
  });

  it('scopes an admin calling with an API key that lacks the admin scope to their own organizations', async () => {
    // API key auth applies withholdAdminRole to a key without ApiKeyScope.ADMIN.
    const { req, res } = mocks(withholdAdminRole({ id: 'admin1', isAdmin: true }));
    await mockRefs.getHandler!(req, res);
    const params = search.mock.calls[0][1];
    expect(params.filters.userId).toBe('admin1');
  });

  it('returns only member-visible fields to a plain member of a listed organization', async () => {
    search.mockResolvedValueOnce({
      data: [
        {
          id: 'org1',
          userId: 'owner1',
          name: 'Acme',
          systemPrompt: 'internal enterprise context',
          users: [{ userId: 'u1', permissions: ['read'] }],
        },
      ],
      hasMore: false,
      total: 1,
    } as never);
    const { req, res } = mocks({ id: 'u1', isAdmin: false });
    await mockRefs.getHandler!(req, res);
    const [org] = res._getJSONData().data;
    expect(org.name).toBe('Acme');
    expect(org).not.toHaveProperty('systemPrompt');
  });

  it('overrides an attacker-supplied filters.userId for a non-admin', async () => {
    // A non-admin cannot widen scope by passing someone else's id in the query.
    const { req, res } = mocks({ id: 'u1', isAdmin: false }, { 'filters[userId]': 'victim' });
    await mockRefs.getHandler!(req, res);
    const params = search.mock.calls[0][1];
    expect(params.filters.userId).toBe('u1');
  });

  it('strips stripeCustomerId (always) and billingContact (non-owner non-admin) from results', async () => {
    const { req, res } = mocks({ id: 'u1', isAdmin: false });
    await mockRefs.getHandler!(req, res);
    const body = res._getJSONData();
    expect(body.data[0].name).toBe('Acme');
    expect('stripeCustomerId' in body.data[0]).toBe(false);
    expect('billingContact' in body.data[0]).toBe(false);
    expect(JSON.stringify(body)).not.toContain('cus_SECRET');
  });

  it('keeps billingContact for an admin caller', async () => {
    const { req, res } = mocks({ id: 'admin1', isAdmin: true });
    await mockRefs.getHandler!(req, res);
    const body = res._getJSONData();
    expect(body.data[0].billingContact).toBe('billing@acme.com');
    expect('stripeCustomerId' in body.data[0]).toBe(false);
  });
});

describe('GET /api/organizations - staff read audit', () => {
  beforeEach(() => recordOrganizationRead.mockClear());

  it('records the returned organizations as a list read before responding', async () => {
    const { req, res } = mocks({ id: 'admin1', isAdmin: true });
    await mockRefs.getHandler!(req, res);
    expect(recordOrganizationRead).toHaveBeenCalledWith(req, [expect.objectContaining({ id: 'org1' })], {
      view: 'list',
    });
    expect(res._getStatusCode()).toBe(200);
  });

  it('fails the read when the audit write fails', async () => {
    recordOrganizationRead.mockRejectedValueOnce(new Error('audit down'));
    const { req, res } = mocks({ id: 'admin1', isAdmin: true });
    await expect(mockRefs.getHandler!(req, res)).rejects.toThrow('audit down');
    expect(res._isEndCalled()).toBe(false);
  });
});

describe('POST /api/organizations - admin gate + safe serialization', () => {
  beforeEach(() => {
    create.mockClear();
    audit.mockClear();
  });

  it('rejects a non-admin caller and does not create (#1428)', async () => {
    // The route creates an org and re-points the caller's own billing/scope (#1405) onto a
    // 0-credit org, so it must be admin-only - a stray authenticated caller can't self-brick.
    const { req, res } = mocks({ id: 'creator1', isAdmin: false });
    Object.assign(req, { body: { name: 'Acme' } });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow('Missing permission: orgs:manage');
    expect(create).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects a delegate without orgs:manage and does not create', async () => {
    const otherPermissions = ['support:read', 'users:moderate', 'settings:manage', 'credits:adjust'];
    const { req, res } = mocks({ id: 'd1', isAdmin: false, adminPermissions: otherPermissions });
    Object.assign(req, { body: { name: 'Acme' } });
    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(create).not.toHaveBeenCalled();
  });

  it('creates and audits for a delegate holding only orgs:manage', async () => {
    const { req, res } = mocks({ id: 'd1', isAdmin: false, adminPermissions: ['orgs:manage'] });
    Object.assign(req, { body: { name: 'Acme' } });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(create).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(req, expect.objectContaining({ action: 'org.created' }));
  });

  it.each([
    { field: 'seats', value: 50 },
    { field: 'billingOwnerId', value: 'someone-else' },
    { field: 'personal', value: true },
  ])('rejects an orgs:manage delegate sending $field and does not create', async ({ field, value }) => {
    const { req, res } = mocks({ id: 'd1', isAdmin: false, adminPermissions: ['orgs:manage'] });
    Object.assign(req, { body: { name: 'Acme', [field]: value } });
    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(create).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('lets a full administrator set seats, billingOwnerId and personal', async () => {
    const { req, res } = mocks({ id: 'admin1', isAdmin: true });
    Object.assign(req, { body: { name: 'Acme', seats: 50, billingOwnerId: 'someone-else', personal: false } });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ seats: 50, billingOwnerId: 'someone-else', personal: false }),
      expect.anything()
    );
  });

  it('records a best-effort org.created entry after the create (admin)', async () => {
    const { req, res } = mocks({ id: 'admin1', isAdmin: true });
    Object.assign(req, { body: { name: 'Acme' } });
    await mockRefs.postHandler!(req, res);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'org.created',
        target: { kind: 'organization', id: 'orgNew', displayName: 'Acme' },
      })
    );
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(audit.mock.invocationCallOrder[0]);
  });

  it('strips stripeCustomerId from the created org before returning it (admin)', async () => {
    const { req, res } = mocks({ id: 'admin1', isAdmin: true });
    Object.assign(req, { body: { name: 'Acme' } });
    await mockRefs.postHandler!(req, res);
    const body = res._getJSONData();
    // owner view keeps billingContact, but stripeCustomerId never leaks
    expect(body.name).toBe('Acme');
    expect('stripeCustomerId' in body).toBe(false);
    expect(body.billingContact).toBe('billing@acme.com');
    expect(JSON.stringify(body)).not.toContain('cus_SECRET');
  });
});
