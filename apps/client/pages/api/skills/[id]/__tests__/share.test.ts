import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

vi.mock('@client/server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const fn = (async (req: { method: string }, res: { status: (n: number) => { end: () => void } }) => {
      const handler = handlers[req.method];
      if (!handler) return res.status(405).end();
      return handler(req, res);
    }) as ((req: unknown, res: unknown) => unknown) & Record<string, (h: unknown) => unknown>;
    fn.put = (h: unknown) => ((handlers.PUT = h as never), fn);
    return fn;
  },
}));

const mockFindById = vi.fn();
const mockUpdate = vi.fn();
vi.mock('@bike4mind/database', () => ({
  skillRepository: {
    findById: (...a: unknown[]) => mockFindById(...a),
    update: (...a: unknown[]) => mockUpdate(...a),
  },
}));

vi.mock('@bike4mind/database/models/ai/SkillListingModel', () => ({
  CLOSED_LISTING_STATUSES: ['delisted', 'withdrawn'],
  SkillListing: { find: () => ({ lean: async () => [] }) },
}));

// skillAccess pulls organizationRepository for the org-admin override.
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: vi.fn().mockResolvedValue(null) },
}));

import handler from '@pages/api/skills/[id]/share';
import { ForbiddenError } from '@bike4mind/utils';

const OWNER = 'owner-1';
const SHARER = 'sharer-1';
const OUTSIDER = 'rando-1';

function skillDoc(overrides: Record<string, unknown> = {}) {
  return {
    id: 'skill-1',
    name: 'summarize',
    userId: OWNER,
    users: [{ userId: SHARER, permissions: ['share'] }],
    isGlobalRead: false,
    isGlobalWrite: false,
    ...overrides,
  };
}

function makeReqRes(userId: string, body: Record<string, unknown>) {
  const { req, res } = createMocks({ method: 'PUT', query: { id: 'skill-1' }, body });
  (req as unknown as { user: unknown }).user = { id: userId, isAdmin: false };
  return { req, res };
}

describe('/api/skills/[id]/share', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockResolvedValue(skillDoc());
    mockUpdate.mockImplementation(async (patch: Record<string, unknown>) => ({ ...skillDoc(), ...patch }));
  });

  it('lets the owner replace the share list', async () => {
    const { req, res } = makeReqRes(OWNER, {
      users: [{ userId: 'new-user', permissions: ['read', 'update'] }],
      isGlobalRead: false,
    });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    const patch = mockUpdate.mock.calls[0][0];
    expect(patch.users).toEqual([{ userId: 'new-user', permissions: ['read', 'update'] }]);
    expect(patch.isGlobalRead).toBe(false);
  });

  it('rejects a bare share-grantee — management is owner/admin/org-admin only', async () => {
    // A `share` grant does NOT confer management: honoring it let the grantee
    // flip global-write or self-elevate (privilege escalation). See skillAccess.
    const { req, res } = makeReqRes(SHARER, { users: [] });
    await expect(handler(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('rejects a share-grantee trying to escalate via isGlobalWrite', async () => {
    const { req, res } = makeReqRes(SHARER, { isGlobalWrite: true });
    await expect(handler(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('rejects a share-grantee trying to self-grant elevated permissions', async () => {
    const { req, res } = makeReqRes(SHARER, {
      users: [{ userId: SHARER, permissions: ['update', 'delete', 'share'] }],
    });
    await expect(handler(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('lets a super-admin manage sharing', async () => {
    const { req, res } = createMocks({ method: 'PUT', query: { id: 'skill-1' }, body: { isGlobalRead: true } });
    (req as unknown as { user: unknown }).user = { id: 'admin-1', isAdmin: true };
    await handler(req, res);
    expect(mockUpdate).toHaveBeenCalled();
  });

  it('rejects a user with no access at all', async () => {
    const { req, res } = makeReqRes(OUTSIDER, { users: [] });
    await expect(handler(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('drops a self-share on the owner and de-dupes by userId (last wins)', async () => {
    const { req, res } = makeReqRes(OWNER, {
      users: [
        { userId: OWNER, permissions: ['read'] }, // self-share — stripped
        { userId: 'dup', permissions: ['read'] },
        { userId: 'dup', permissions: ['update', 'delete'] }, // last wins
      ],
    });
    await handler(req, res);
    const patch = mockUpdate.mock.calls[0][0];
    expect(patch.users).toEqual([{ userId: 'dup', permissions: ['update', 'delete'] }]);
  });

  it('coerces isGlobalRead to true when isGlobalWrite is set (write implies read)', async () => {
    // The API otherwise accepts the flags a la carte; enforce the invariant the
    // UI couples so a direct caller can't persist global-write without global-read.
    const { req, res } = createMocks({
      method: 'PUT',
      query: { id: 'skill-1' },
      body: { isGlobalWrite: true, isGlobalRead: false },
    });
    (req as unknown as { user: unknown }).user = { id: 'admin-1', isAdmin: true };
    await handler(req, res);
    const patch = mockUpdate.mock.calls[0][0];
    expect(patch.isGlobalWrite).toBe(true);
    expect(patch.isGlobalRead).toBe(true);
  });

  it('rejects a user-share with no permissions (schema requires at least one)', async () => {
    const { req, res } = makeReqRes(OWNER, { users: [{ userId: 'x', permissions: [] }] });
    await expect(handler(req, res)).rejects.toBeTruthy();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  describe('global flags are super-admin only (publishing goes through the Skill Market)', () => {
    it.each([{ isGlobalRead: true }, { isGlobalWrite: true }])('refuses an owner setting %o', async body => {
      const { req, res } = makeReqRes(OWNER, body);
      await expect(handler(req, res)).rejects.toBeInstanceOf(ForbiddenError);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('still lets an owner retract a legacy global skill', async () => {
      mockFindById.mockResolvedValue(skillDoc({ isGlobalRead: true, isGlobalWrite: true }));
      const { req, res } = makeReqRes(OWNER, { isGlobalRead: false, isGlobalWrite: false });
      await handler(req, res);
      expect(mockUpdate.mock.calls[0][0]).toMatchObject({ isGlobalRead: false, isGlobalWrite: false });
    });
  });
});

describe('/api/skills/[id]/share - API key exposure ceiling', () => {
  const asKey = (ceiling: 'private' | 'organization' | 'public' | undefined, body: Record<string, unknown>) => {
    const reqRes = makeReqRes(OWNER, body);
    (reqRes.req as unknown as { apiKeyInfo: unknown }).apiKeyInfo = { keyId: 'key-1', exposureCeiling: ceiling };
    return reqRes;
  };
  const addCarol = { users: [...skillDoc().users, { userId: 'carol', permissions: ['read'] }] };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockResolvedValue(skillDoc());
    mockUpdate.mockImplementation(async (patch: Record<string, unknown>) => ({ ...skillDoc(), ...patch }));
  });

  it('refuses sharing with another person under a private ceiling', async () => {
    const { req, res } = asKey('private', addCarol);
    const error = await (handler(req, res) as Promise<unknown>).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).additionalInfo).toEqual({
      errorCode: 'exposure_ceiling_exceeded',
      exposure_ceiling: 'private',
      audience: 'organization',
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('shares under an organization or public ceiling, and without one', async () => {
    for (const ceiling of ['organization', 'public', undefined] as const) {
      const { req, res } = asKey(ceiling, addCarol);
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
    }
    expect(mockUpdate).toHaveBeenCalledTimes(3);
  });

  it('lets a private-ceiling key remove people', async () => {
    const { req, res } = asKey('private', { users: [] });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockUpdate.mock.calls[0][0].users).toEqual([]);
  });
});
