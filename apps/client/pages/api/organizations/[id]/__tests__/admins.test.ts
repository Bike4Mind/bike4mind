import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ORG_ROLE_PERMISSIONS } from '@bike4mind/common';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';

/**
 * PUT /api/organizations/[id]/admins sets `adminUserIds`, gated to the billing owner or a platform
 * admin. The eligibility half is the interesting one: an appointee must hold an ACL row that
 * actually CONFERS membership, not merely a row that exists.
 *
 * That is the write-time half of #2005. Checking `userId` alone let a permission-less row pass
 * appointment and then fail `findMembershipOrgIds`, minting a principal with admin rights over an
 * org that was unselectable in their own account switcher. The read-time half - such a principal
 * still being able to DISCOVER the org's lakes - is pinned in
 * `DataLakeModel.orgScopeAgreement.test.ts`.
 */

const mockRefs = vi.hoisted(() => ({
  putHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: () => chain,
    post: () => chain,
    delete: () => chain,
    put: (fn: any) => {
      mockRefs.putHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const findById = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/infra', () => ({ organizationRepository: { findById, update } }));
vi.mock('@bike4mind/database/auth', () => ({ userRepository: {} }));
const transaction = vi.hoisted(() => ({ depth: 0 }));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async <T>(fn: () => Promise<T>) => {
    transaction.depth += 1;
    try {
      return await fn();
    } finally {
      transaction.depth -= 1;
    }
  },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));

import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import '@pages/api/organizations/[id]/admins';

/** An org owned by `owner1`, whose `users[]` roster is supplied per test. */
const org = (users: { userId: string; permissions?: string[] }[]) => ({
  id: 'org1',
  userId: 'owner1',
  users,
});

const put = (adminUserIds: string[], user = { id: 'owner1', isAdmin: false }) => {
  const { req, res } = createMocks({ method: 'PUT', query: { id: 'org1' }, body: { adminUserIds } });
  (req as any).user = user;
  return { req: req as any, res, run: () => mockRefs.putHandler!(req, res) };
};

describe('PUT /api/organizations/[id]/admins - appointee eligibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    update.mockImplementation(async ({ adminUserIds }: { adminUserIds: string[] }) => ({ adminUserIds }));
  });

  it('appoints a member whose ACL row grants read', async () => {
    findById.mockResolvedValue(org([{ userId: 'member1', permissions: ['read'] }]));

    const { res, run } = put(['member1']);
    await run();

    expect(update).toHaveBeenCalledWith({ id: 'org1', adminUserIds: ['member1'], billingManagerUserIds: [] });
    expect(res._getStatusCode()).toBe(200);
  });

  it('takes an appointed manager off their custom role, and audits it', async () => {
    const role = { id: 'r1', name: 'Auditor', description: '', permissions: ['viewAudit'] };
    findById.mockResolvedValue({
      ...org([
        { userId: 'member1', permissions: ['read'] },
        { userId: 'member2', permissions: ['read'] },
      ]),
      customRoles: [{ ...role, memberUserIds: ['member1', 'member2'] }],
    });
    await put(['member1']).run();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ adminUserIds: ['member1'], customRoles: [{ ...role, memberUserIds: ['member2'] }] })
    );
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        changes: expect.arrayContaining([
          { field: 'customRoles', before: [{ userId: 'member1', role: 'Auditor' }], after: [] },
        ]),
      })
    );
  });

  it('moves an appointed billing manager off the billing list, keeping the others', async () => {
    const depthAt = { read: -1, write: -1 };
    findById.mockImplementation(async () => {
      depthAt.read = transaction.depth;
      return {
        ...org([
          { userId: 'member1', permissions: ['read'] },
          { userId: 'member2', permissions: ['read'] },
        ]),
        billingManagerUserIds: ['member1', 'member2'],
      };
    });
    update.mockImplementation(async ({ adminUserIds }: { adminUserIds: string[] }) => {
      depthAt.write = transaction.depth;
      return { adminUserIds };
    });

    const { run } = put(['member1']);
    await run();

    expect(depthAt).toEqual({ read: 1, write: 1 });

    expect(update).toHaveBeenCalledWith({ id: 'org1', adminUserIds: ['member1'], billingManagerUserIds: ['member2'] });
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        changes: [
          { field: 'adminUserIds', before: [], after: ['member1'] },
          { field: 'billingManagerUserIds', before: ['member1', 'member2'], after: ['member2'] },
        ],
      })
    );
  });

  it('records org.admins.updated as an organization-scope action', async () => {
    findById.mockResolvedValue(org([{ userId: 'member1', permissions: ['read'] }]));

    const { run } = put(['member1']);
    await run();

    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.admins.updated',
        actorScope: 'organization',
        target: expect.objectContaining({ kind: 'organization', id: 'org1' }),
        changes: [{ field: 'adminUserIds', before: [], after: ['member1'] }],
      })
    );
  });

  // The #2005 write-time gap. The appointment route is the only way to reach `adminUserIds`, so
  // refusing here is what stops the divergent state from being created at all.
  it('refuses a member whose ACL row carries no permissions, and does not write', async () => {
    findById.mockResolvedValue(org([{ userId: 'member1' }]));

    const { run } = put(['member1']);

    await expect(run()).rejects.toThrow(BadRequestError);
    expect(update).not.toHaveBeenCalled();
  });

  // A share-only row is not membership either - `orgMembershipFilter` excludes it, and this route
  // has to agree or the same divergence reappears through a different permission value.
  it('refuses a member whose ACL row grants only share', async () => {
    findById.mockResolvedValue(org([{ userId: 'member1', permissions: ['share'] }]));

    const { run } = put(['member1']);

    await expect(run()).rejects.toThrow(BadRequestError);
    expect(update).not.toHaveBeenCalled();
  });

  it('names only the ineligible appointees in the error, and rejects the whole batch', async () => {
    findById.mockResolvedValue(
      org([
        { userId: 'good1', permissions: ['read'] },
        { userId: 'bad1', permissions: [] },
      ])
    );

    const { run } = put(['good1', 'bad1']);

    // Whole-batch refusal, not a partial write: the route is a full REPLACE of adminUserIds, so
    // persisting the eligible half would silently de-appoint whoever the caller did not resend.
    await expect(run()).rejects.toThrow(/bad1/);
    expect(update).not.toHaveBeenCalled();
  });

  // Eligibility binds what this call ADDS, not the roster's history. PUT is a full replace, so a
  // sitting admin is resent on every save; refusing them would let one row appointed before the
  // check existed block every later edit of the roster (#2005).
  it('grandfathers a sitting admin whose ACL row confers no membership', async () => {
    findById.mockResolvedValue({
      ...org([{ userId: 'legacy1' }, { userId: 'member1', permissions: ['read'] }]),
      adminUserIds: ['legacy1'],
    });

    const { res, run } = put(['legacy1', 'member1']);
    await run();

    expect(update).toHaveBeenCalledWith({
      id: 'org1',
      adminUserIds: ['legacy1', 'member1'],
      billingManagerUserIds: [],
    });
    expect(res._getStatusCode()).toBe(200);
  });

  // The grandfather clause must not become a hole: it waives the permissions requirement for an
  // existing appointment only, never for a new one arriving in the same batch.
  it('still refuses a NEW permission-less appointee alongside a grandfathered one', async () => {
    findById.mockResolvedValue({
      ...org([{ userId: 'legacy1' }, { userId: 'bad1' }]),
      adminUserIds: ['legacy1'],
    });

    const { run } = put(['legacy1', 'bad1']);

    // Names bad1 and only bad1 - the grandfathered id is not an error the operator must act on.
    await expect(run()).rejects.toThrow(/^Not organization members with read access: bad1$/);
    expect(update).not.toHaveBeenCalled();
  });

  // Roster membership is not waived by the grandfather clause. A sitting admin removed from the org
  // entirely has no users[] row, so resending them is still an outsider reference.
  it('does not grandfather a sitting admin who has been removed from the roster', async () => {
    findById.mockResolvedValue({
      ...org([{ userId: 'member1', permissions: ['read'] }]),
      adminUserIds: ['departed1'],
    });

    const { run } = put(['departed1', 'member1']);

    await expect(run()).rejects.toThrow(/departed1/);
    expect(update).not.toHaveBeenCalled();
  });

  it('still refuses a user with no ACL row at all (the pre-existing outsider check)', async () => {
    findById.mockResolvedValue(org([{ userId: 'member1', permissions: ['read'] }]));

    const { run } = put(['outsider']);

    await expect(run()).rejects.toThrow(BadRequestError);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects a non-owner, non-admin before reading the roster', async () => {
    findById.mockResolvedValue(org([{ userId: 'member1', permissions: ['read'] }]));

    const { run } = put(['member1'], { id: 'intruder', isAdmin: false });

    await expect(run()).rejects.toThrow(ForbiddenError);
    expect(update).not.toHaveBeenCalled();
  });

  describe('from a co-owner', () => {
    const rows = ['co', 'co2', 'mgr', 'a'].map(userId => ({ userId, permissions: ['read'] }));
    const actor = { id: 'co', isAdmin: false };
    beforeEach(() => {
      findById.mockResolvedValue({ ...org(rows), coOwnerUserIds: ['co', 'co2'], adminUserIds: ['mgr'] });
    });

    it('appoints and removes managers', async () => {
      await put(['a'], actor).run();
      expect(update).toHaveBeenCalledWith({ id: 'org1', adminUserIds: ['a'], billingManagerUserIds: [] });
    });

    it.each([
      ['a co-owner', actor],
      ['the owner', { id: 'owner1', isAdmin: false }],
    ])('refuses to list a co-owner as a manager, even for %s', async (_label, user) => {
      await expect(put(['mgr', 'co2'], user).run()).rejects.toThrow(BadRequestError);
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses a manager, who lacks manageRoles', async () => {
      await expect(put(['mgr', 'a'], { id: 'mgr', isAdmin: false }).run()).rejects.toThrow(ForbiddenError);
      expect(update).not.toHaveBeenCalled();
    });
  });

  describe('from a custom role with manageRoles', () => {
    const actor = { id: 'lead', isAdmin: false };
    const teamWhereLeadHolds = (permissions: string[]) => ({
      ...org(['lead', 'mgr', 'a'].map(userId => ({ userId, permissions: ['read'] }))),
      adminUserIds: ['mgr'],
      customRoles: [{ id: 'r1', name: 'Lead', description: '', permissions, memberUserIds: ['lead'] }],
    });

    it.each([
      ['add', ['mgr', 'a']],
      ['remove', []],
    ])('refuses to %s a manager without the permissions a manager has', async (_label, adminUserIds) => {
      findById.mockResolvedValue(teamWhereLeadHolds(['manageRoles']));
      await expect(put(adminUserIds, actor).run()).rejects.toThrow(ForbiddenError);
      expect(update).not.toHaveBeenCalled();
    });

    it('adds and removes managers with every permission a manager has', async () => {
      findById.mockResolvedValue(teamWhereLeadHolds(['manageRoles', ...ORG_ROLE_PERMISSIONS.manager]));
      await put(['a'], actor).run();
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ adminUserIds: ['a'] }));
    });
  });

  it('lets a platform admin appoint an eligible member', async () => {
    findById.mockResolvedValue(org([{ userId: 'member1', permissions: ['read'] }]));

    const { run } = put(['member1'], { id: 'someone-else', isAdmin: true });
    await run();

    expect(update).toHaveBeenCalledWith({ id: 'org1', adminUserIds: ['member1'], billingManagerUserIds: [] });
  });
});
