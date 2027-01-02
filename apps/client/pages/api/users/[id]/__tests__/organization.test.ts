import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * /api/users/[id]/organization has three handlers: GET reads the org document (billing + member
 * data), so only the user themselves or an admin may read it and billing identifiers are stripped
 * for non-owners; PUT saves the user's own pick; DELETE clears the active-org pointer (#1428 escape) delegating authz to the
 * service. All are captured below so none loses route-level coverage.
 */
const h = vi.hoisted(() => ({
  getHandler: null as null | ((req: any, res: any) => unknown),
  putHandler: null as null | ((req: unknown, res: unknown) => unknown),
  deleteHandler: null as null | ((req: any, res: any) => unknown),
  userRepository: { savePayerChoice: vi.fn() },
  findMembershipOrgIds: vi.fn(async (_userId: string): Promise<string[]> => []),
  findOrganizationById: vi.fn(async (id: string): Promise<unknown> => ({ id })),
  clearActiveOrganization: vi.fn(async () => undefined),
  findAccessibleById: vi.fn(async (_user: unknown, id: string): Promise<unknown> => ({ id })),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: (fn: any) => {
      h.getHandler = fn;
      return chain;
    },
    put: (fn: typeof h.putHandler) => {
      h.putHandler = fn;
      return chain;
    },
    delete: (fn: any) => {
      h.deleteHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const selectedFields = vi.hoisted(() => [] as string[]);
const findById = vi.hoisted(() =>
  vi.fn(() => ({
    populate: () => ({
      select: (fields: string) => {
        selectedFields.push(fields);
        return Promise.resolve({
          _id: 'me',
          groups: ['g1'],
          isAdmin: false,
          // Org owned by someone else -> the profile owner is a member, not owner.
          organizationId: {
            id: 'org1',
            userId: 'someoneElse',
            name: 'Acme',
            billingContact: 'billing@acme.com',
            stripeCustomerId: 'cus_SECRET',
          },
        });
      },
    }),
  }))
);
const organizationRepository = vi.hoisted(() => ({
  shareable: { findAccessibleById: (...args: [unknown, string]) => h.findAccessibleById(...args) },
  findById: (id: string) => h.findOrganizationById(id),
  findMembershipOrgIds: (userId: string) => h.findMembershipOrgIds(userId),
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ organizationRepository }));
vi.mock('@bike4mind/database', () => ({
  User: { findById },
  userRepository: h.userRepository,
  organizationRepository,
}));
vi.mock('@bike4mind/services', () => ({ organizationService: { clearActiveOrganization: h.clearActiveOrganization } }));

import '@pages/api/users/[id]/organization';

function getMocks(user: unknown, id: string) {
  const { req, res } = createMocks({ method: 'GET', query: { id } });
  (req as any).user = user;
  return { req, res };
}

describe('GET /api/users/[id]/organization - ownership gate', () => {
  beforeEach(() => findById.mockClear());

  it("rejects reading another user's org without querying the DB", async () => {
    const { req, res } = getMocks({ id: 'me', isAdmin: false }, 'someone-else');
    await expect(h.getHandler!(req, res)).rejects.toThrow(/not authorized/i);
    expect(findById).not.toHaveBeenCalled();
  });

  it('allows a user to read their own org', async () => {
    const { req, res } = getMocks({ id: 'me', isAdmin: false }, 'me');
    await h.getHandler!(req, res);
    expect(findById).toHaveBeenCalledWith('me');
    expect(res._getStatusCode()).toBe(200);
  });

  it('strips billing identifiers when the caller is a member (not owner) of their org', async () => {
    const { req, res } = getMocks({ id: 'me', isAdmin: false }, 'me');
    await h.getHandler!(req, res);
    const body = res._getJSONData();
    expect(body.name).toBe('Acme');
    expect('stripeCustomerId' in body).toBe(false);
    expect('billingContact' in body).toBe(false);
    expect(JSON.stringify(body)).not.toContain('cus_SECRET');
  });

  it("allows an admin to read any user's org", async () => {
    const { req, res } = getMocks({ id: 'admin1', isAdmin: true }, 'someone-else');
    await h.getHandler!(req, res);
    expect(findById).toHaveBeenCalledWith('someone-else');
  });
});

describe('GET /api/users/[id]/organization - stale home-org pointer', () => {
  beforeEach(() => {
    findById.mockClear();
    h.findAccessibleById.mockClear();
  });

  it('returns the org when the target user can still access it, checking the target user ACL', async () => {
    const { req, res } = getMocks({ id: 'admin1', isAdmin: true }, 'me');
    await h.getHandler!(req, res);
    expect(h.findAccessibleById).toHaveBeenCalledWith({ id: 'me', groups: ['g1'] }, 'org1');
    expect(res._getJSONData().name).toBe('Acme');
  });

  it('loads the target user groups and admin flag the ACL check reads', async () => {
    selectedFields.length = 0;
    const { req, res } = getMocks({ id: 'me', isAdmin: false }, 'me');
    await h.getHandler!(req, res);
    expect(selectedFields[0].split(' ')).toEqual(expect.arrayContaining(['organizationId', 'groups', 'isAdmin']));
  });

  it('fails the read rather than serving the org when the ACL lookup fails', async () => {
    h.findAccessibleById.mockRejectedValueOnce(new Error('db down'));
    const { req, res } = getMocks({ id: 'me', isAdmin: false }, 'me');
    await expect(h.getHandler!(req, res)).rejects.toThrow('db down');
    expect(res._isEndCalled()).toBe(false);
  });

  it('returns null when the pointer names an org the user no longer belongs to', async () => {
    h.findAccessibleById.mockResolvedValueOnce(null);
    const { req, res } = getMocks({ id: 'me', isAdmin: false }, 'me');
    await h.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toBeNull();
  });

  it('returns null for a stale pointer even when an admin is the caller', async () => {
    h.findAccessibleById.mockResolvedValueOnce(null);
    const { req, res } = getMocks({ id: 'admin1', isAdmin: true }, 'me');
    await h.getHandler!(req, res);
    expect(res._getJSONData()).toBeNull();
  });

  it('keeps the org for a target user who is a platform admin without an ACL row', async () => {
    findById.mockReturnValueOnce({
      populate: () => ({
        select: () =>
          Promise.resolve({
            _id: 'staff',
            groups: [],
            isAdmin: true,
            organizationId: { id: 'org1', userId: 'x', name: 'Acme' },
          }),
      }),
    });
    const { req, res } = getMocks({ id: 'staff', isAdmin: true }, 'staff');
    await h.getHandler!(req, res);
    expect(h.findAccessibleById).not.toHaveBeenCalled();
    expect(res._getJSONData().name).toBe('Acme');
  });

  it('returns null without an ACL check when the user has no org pointer', async () => {
    findById.mockReturnValueOnce({
      populate: () => ({
        select: () => Promise.resolve({ _id: 'me', groups: [], isAdmin: false, organizationId: null }),
      }),
    });
    const { req, res } = getMocks({ id: 'me', isAdmin: false }, 'me');
    await h.getHandler!(req, res);
    expect(h.findAccessibleById).not.toHaveBeenCalled();
    expect(res._getJSONData()).toBeNull();
  });
});

describe('DELETE /api/users/[id]/organization - clear the active-org pointer (#1428 escape)', () => {
  beforeEach(() => h.clearActiveOrganization.mockClear());

  it('delegates to clearActiveOrganization with the caller and target userId, then 204s', async () => {
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'u1' } });
    (req as any).user = { id: 'u1', isAdmin: false };

    await h.deleteHandler!(req, res);

    // authz (self-or-admin) lives in the service; the route just forwards the caller + target.
    expect(h.clearActiveOrganization).toHaveBeenCalledWith(
      { id: 'u1', isAdmin: false },
      { userId: 'u1' },
      { db: { users: h.userRepository } }
    );
    expect(res.statusCode).toBe(204);
  });
});

describe('PUT /api/users/[id]/organization - save the account the user picked', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findMembershipOrgIds.mockResolvedValue(['org1']);
    h.findAccessibleById.mockImplementation(async (_user: unknown, id: string) => ({ id }));
  });

  const put = async (body: unknown, caller: Record<string, unknown> = {}, id = 'me') => {
    const { apiKeyInfo, ...user } = caller;
    const { req, res } = createMocks({ method: 'PUT', query: { id }, body: body as Record<string, unknown> });
    Object.assign(req, { user: { id: 'me', isAdmin: false, ...user }, apiKeyInfo });
    await h.putHandler!(req, res);
    return res;
  };

  it('saves an organization the user belongs to', async () => {
    const res = await put({ organizationId: 'org1' });
    expect(res.statusCode).toBe(204);
    expect(h.userRepository.savePayerChoice).toHaveBeenCalledExactlyOnceWith('me', 'org1');
  });

  it('saves Personal as a choice', async () => {
    await put({ organizationId: null });
    expect(h.userRepository.savePayerChoice).toHaveBeenCalledExactlyOnceWith('me', null);
  });

  it.each([
    ['a former member', () => h.findAccessibleById.mockResolvedValue(null), { organizationId: 'org1' }, {}, 'me'],
    [
      'access without membership',
      () => h.findMembershipOrgIds.mockResolvedValue([]),
      { organizationId: 'org1' },
      {},
      'me',
    ],
    ['a platform admin outside the organization', () => {}, { organizationId: 'org2' }, { isAdmin: true }, 'me'],
    ['another user', () => {}, { organizationId: 'org1' }, {}, 'someone-else'],
    ['an admin acting for another user', () => {}, { organizationId: null }, { isAdmin: true }, 'someone-else'],
    ['an API key', () => {}, { organizationId: 'org1' }, { apiKeyInfo: { keyId: 'k' } }, 'me'],
    ['a body naming no account', () => {}, {}, {}, 'me'],
  ])('refuses %s and saves nothing', async (_case, arrange, body, caller, id) => {
    arrange();
    await expect(put(body, caller, id)).rejects.toThrow();
    expect(h.userRepository.savePayerChoice).not.toHaveBeenCalled();
  });
});
