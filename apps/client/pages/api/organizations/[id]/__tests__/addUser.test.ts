import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';

/**
 * POST /api/organizations/[id]/addUser gained an explicit authorization gate during the
 * organizationManager consolidation (the route was previously unauthenticated). It now shares
 * `canAdministerOrganization` with addMember and revokeAccess, so the appointed manager - whom the
 * old inline owner-or-admin check excluded - is admitted here too. These assert the gate in both
 * directions and delegation to organizationService.addMember on the allow path.
 */

const mockRefs = vi.hoisted(() => ({
  postHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: () => chain,
    post: (fn: any) => {
      mockRefs.postHandler = fn;
      return chain;
    },
    delete: () => chain,
  };
  return { baseApi: () => chain };
});

const addMember = vi.hoisted(() => vi.fn().mockResolvedValue({ organization: {}, user: {} }));
// The gate predicate is pulled from its real source rather than stubbed: these cases assert who is
// admitted, so a hand-written stand-in here could drift from the shared predicate and keep passing.
vi.mock('@bike4mind/services', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    organizationService: {
      addMember,
      canAdministerOrganization: actual.organizationService.canAdministerOrganization,
    },
  };
});

const findById = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/infra', () => ({ organizationRepository: { findById } }));
vi.mock('@bike4mind/database/auth', () => ({ userRepository: {} }));
vi.mock('@bike4mind/database', () => ({ withTransaction: (fn: any) => fn() }));

const refreshSeatEntitlements = vi.hoisted(() => vi.fn());
vi.mock('@server/organizations/refreshSeatEntitlements', () => ({ refreshSeatEntitlements }));

import '@pages/api/organizations/[id]/addUser';

describe('POST /api/organizations/[id]/addUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findById.mockResolvedValue({ id: 'org1', userId: 'owner1' });
  });

  it('lets a platform admin add a user and delegates to addMember', async () => {
    const { req, res } = createMocks({ method: 'POST', query: { id: 'org1' }, body: { userId: 'u1' } });
    Object.assign(req, { user: { id: 'someone-else', isAdmin: true } });
    await mockRefs.postHandler!(req, res);

    expect(addMember).toHaveBeenCalledWith(
      req.user,
      { organizationId: 'org1', userId: 'u1' },
      expect.objectContaining({ db: expect.any(Object) })
    );
    expect(refreshSeatEntitlements).toHaveBeenCalledWith('u1');
    expect(res._getStatusCode()).toBe(200);
  });

  it.each([
    ['the billing owner', 'owner1'],
    ['an org manager', 'manager1'],
    ['a stranger', 'intruder'],
  ])('refuses %s before looking anything up: members join by invitation', async (_label, callerId) => {
    findById.mockResolvedValue({
      id: 'org1',
      userId: 'owner1',
      adminUserIds: ['manager1'],
      users: [{ userId: 'manager1', permissions: ['read'] }],
    });
    const { req, res } = createMocks({ method: 'POST', query: { id: 'org1' }, body: { userId: 'u1' } });
    Object.assign(req, { user: { id: callerId, isAdmin: false } });

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(ForbiddenError);
    expect(findById).not.toHaveBeenCalled();
    expect(addMember).not.toHaveBeenCalled();
  });

  it('lets a delegate holding only orgs:manage add a user to an org they are not in', async () => {
    const { req, res } = createMocks({ method: 'POST', query: { id: 'org1' }, body: { userId: 'u1' } });
    Object.assign(req, { user: { id: 'delegate1', isAdmin: false, adminPermissions: ['orgs:manage'] } });
    await mockRefs.postHandler!(req, res);

    expect(addMember).toHaveBeenCalledWith(req.user, { organizationId: 'org1', userId: 'u1' }, expect.any(Object));
    expect(res._getStatusCode()).toBe(200);
  });

  it('refuses a delegate without orgs:manage before looking anything up', async () => {
    const { req, res } = createMocks({ method: 'POST', query: { id: 'org1' }, body: { userId: 'u1' } });
    Object.assign(req, {
      user: {
        id: 'delegate1',
        isAdmin: false,
        adminPermissions: ['support:read', 'users:moderate', 'settings:manage', 'credits:adjust'],
      },
    });

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(ForbiddenError);
    expect(findById).not.toHaveBeenCalled();
    expect(addMember).not.toHaveBeenCalled();
  });

  it('rejects with NotFoundError when the organization does not exist', async () => {
    findById.mockResolvedValue(null);
    const { req, res } = createMocks({ method: 'POST', query: { id: 'ghost' }, body: { userId: 'u1' } });
    Object.assign(req, { user: { id: 'admin1', isAdmin: true } });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(NotFoundError);
    expect(addMember).not.toHaveBeenCalled();
  });
});
