import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';

/**
 * GET /api/organizations/users names individual members and their login/export/download
 * counts, so it is an owner/manager view - it now gates on verifyOrgPermission (which answers
 * NotFoundError identically for a missing org and one the caller may not administer) before
 * ever reading the organization.
 *
 * The route's handler body is wrapped in a single try/catch that used to turn EVERY error into a
 * 500, which would have reported these refusals as server faults. It now re-throws anything
 * carrying a numeric statusCode, so a gate rejection propagates with its own status and only
 * genuinely unexpected failures still collapse to a 500.
 */

const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const verifyOrgPermission = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/orgAccess', () => ({ verifyOrgPermission }));

vi.mock('@bike4mind/server-utils/organizations/requestWorkingOrganization', () => ({
  requestWorkingOrganizationId: async (req: { user: { organizationId?: string } }) => req.user.organizationId,
}));

const findById = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database', () => ({
  Organization: { findById },
  User: { aggregate: vi.fn() },
  UserActivityCounter: { find: vi.fn(async () => []) },
  convertIds: (ids: unknown) => ids,
  mongoose: { Types: { ObjectId: class {} } },
}));

const recordOrganizationRead = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@server/utils/orgReadAudit', () => ({ recordOrganizationRead }));

import '@pages/api/organizations/users';

type ChainableQuery<T> = Promise<T> & { select: () => ChainableQuery<T> };

function chainable<T>(result: T): ChainableQuery<T> {
  const query = Promise.resolve(result) as ChainableQuery<T>;
  query.select = () => query;
  return query;
}

function mocks(user: unknown, query: Record<string, unknown> = {}) {
  const { req, res } = createMocks({
    method: 'GET',
    query: { pageSize: '10', pageNumber: '1', ...query },
  });
  (req as any).user = user;
  return { req, res };
}

describe('GET /api/organizations/users - verifyOrgPermission gate', () => {
  beforeEach(() => {
    verifyOrgPermission.mockReset();
    findById.mockReset();
  });

  it('calls verifyOrgPermission with the resolved org id before Organization.findById runs', async () => {
    const order: string[] = [];
    verifyOrgPermission.mockImplementation(async (_user: unknown, orgId: string) => {
      order.push(`verifyOrgPermission:${orgId}`);
      return { id: orgId };
    });
    findById.mockImplementation(() => {
      order.push('findById');
      return chainable(null);
    });

    const { req, res } = mocks({ id: 'u1', isAdmin: false, organizationId: 'org1' });
    // findById resolves null here, so the route's own not-found throw ends the run - the ordering
    // is what this pins, and stubbing the whole aggregation pipeline to reach a 200 would add a
    // large fixture that proves nothing extra about the gate.
    await expect(mockRefs.getHandler!(req, res)).rejects.toMatchObject({ statusCode: 404 });

    expect(order).toEqual(['verifyOrgPermission:org1', 'findById']);
    expect(verifyOrgPermission).toHaveBeenCalledWith(req.user, 'org1', 'manageMembers');
  });

  it('records the organization returned by the gate as a member-activity read', async () => {
    recordOrganizationRead.mockClear();
    verifyOrgPermission.mockResolvedValueOnce({ id: 'org2', name: 'Globex' });
    findById.mockImplementation(() => chainable(null));

    const { req, res } = mocks(
      { id: 'admin1', isAdmin: true, organizationId: 'org1' },
      {
        filters: { orgId: '507f1f77bcf86cd799439022' },
      }
    );
    await expect(mockRefs.getHandler!(req, res)).rejects.toMatchObject({ statusCode: 404 });

    expect(recordOrganizationRead).toHaveBeenCalledWith(req, [{ id: 'org2', name: 'Globex' }], {
      view: 'member_activity',
    });
  });

  it('stops before reading member activity when the audit write fails', async () => {
    recordOrganizationRead.mockRejectedValueOnce(new Error('audit down'));
    verifyOrgPermission.mockResolvedValueOnce({ id: 'org2', name: 'Globex' });

    const { req, res } = mocks({ id: 'admin1', isAdmin: true, organizationId: 'org1' });
    await mockRefs.getHandler!(req, res);

    expect(findById).not.toHaveBeenCalled();
    expect(res._getStatusCode()).toBe(500);
  });

  it('never reaches Organization.findById when verifyOrgPermission rejects', async () => {
    verifyOrgPermission.mockRejectedValueOnce(new NotFoundError('Organization not found'));

    const { req, res } = mocks({ id: 'u1', isAdmin: false, organizationId: 'org1' });
    await expect(mockRefs.getHandler!(req, res)).rejects.toMatchObject({ statusCode: 404 });

    expect(findById).not.toHaveBeenCalled();
    expect(res._getStatusCode()).not.toBe(500);
  });

  it('produces a NotFoundError, not a TypeError, when the caller has no organization', async () => {
    // No organizationId and no admin-supplied filters.orgId: orgId is undefined, so this exercises
    // the `if (!orgId)` guard rather than the `orgId.toString()` call a couple of lines below it.
    // A TypeError has no statusCode, so it would be swallowed into a 500 instead of propagating -
    // which is exactly what distinguishes the two here.
    const { req, res } = mocks({ id: 'u1', isAdmin: false });
    await expect(mockRefs.getHandler!(req, res)).rejects.toMatchObject({
      statusCode: 404,
      name: 'NotFoundError',
    });

    expect(verifyOrgPermission).not.toHaveBeenCalled();
    expect(findById).not.toHaveBeenCalled();
  });

  // The other half of the catch-all change: an UNEXPECTED failure must still collapse to a 500
  // rather than escaping, or this fix would have turned every incidental throw into an unhandled
  // rejection.
  it('still answers 500 for an unexpected error carrying no statusCode', async () => {
    verifyOrgPermission.mockRejectedValueOnce(new TypeError('boom'));

    const { req, res } = mocks({ id: 'u1', isAdmin: false, organizationId: 'org1' });
    await expect(mockRefs.getHandler!(req, res)).resolves.toBeUndefined();

    expect(res._getStatusCode()).toBe(500);
  });

  it('ignores filters.orgId for an admin calling with an API key that lacks the admin scope', async () => {
    verifyOrgPermission.mockImplementation(async (_user: unknown, orgId: string) => ({ id: orgId }));
    findById.mockImplementation(() => chainable(null));
    const otherOrgId = '0123456789abcdef01234567';

    // API key auth applies withholdAdminRole to a key without ApiKeyScope.ADMIN.
    const keyUser = withholdAdminRole({ id: 'admin1', isAdmin: true, organizationId: 'org1' });
    const { req, res } = mocks(keyUser, { 'filters[orgId]': otherOrgId });
    await expect(mockRefs.getHandler!(req, res)).rejects.toMatchObject({ statusCode: 404 });

    expect(verifyOrgPermission).toHaveBeenCalledWith(req.user, 'org1', 'manageMembers');
    expect(verifyOrgPermission).not.toHaveBeenCalledWith(expect.anything(), otherOrgId, expect.anything());
  });
});
