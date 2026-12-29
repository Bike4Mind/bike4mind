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
    fn.get = (h: unknown) => ((handlers.GET = h as never), fn);
    fn.post = (h: unknown) => ((handlers.POST = h as never), fn);
    return fn;
  },
}));

const mockCreate = vi.fn();
const mockSearchAccessible = vi.fn();
vi.mock('@bike4mind/database/models/ai/SkillModel', () => ({
  skillRepository: {
    create: (...a: unknown[]) => mockCreate(...a),
    searchAccessible: (...a: unknown[]) => mockSearchAccessible(...a),
  },
}));

vi.mock('@bike4mind/database/models/ai/SkillListingModel', () => ({
  CLOSED_LISTING_STATUSES: ['delisted', 'withdrawn'],
  SkillListing: { find: () => ({ lean: async () => [] }) },
}));

const mockFindIdsAdministeredBy = vi.fn();
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findIdsAdministeredBy: (...a: unknown[]) => mockFindIdsAdministeredBy(...a) },
}));

const mockVerifyOrgPermission = vi.fn();
vi.mock('@bike4mind/server-utils/utils/orgAccess', () => ({
  verifyOrgPermission: (...a: unknown[]) => mockVerifyOrgPermission(...a),
}));

import handler from '@pages/api/skills/index';
import { BadRequestError, ForbiddenError } from '@bike4mind/utils';

const USER = 'user-1';
const ORG = '6650000000000000000000aa';

function makeReqRes(body: Record<string, unknown>, isAdmin = false) {
  const { req, res } = createMocks({ method: 'POST', body });
  (req as unknown as { user: unknown }).user = { id: USER, isAdmin };
  return { req, res };
}

const baseBody = { name: 'summarize', description: 'Summarize text', body: 'Summarize: $ARGUMENTS' };

describe('/api/skills POST — scope creation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ id: 'new', ...doc }));
    mockVerifyOrgPermission.mockResolvedValue({ id: ORG, userId: USER });
  });

  it('defaults to user-scoped when no scope is supplied', async () => {
    const { req, res } = makeReqRes(baseBody);
    await handler(req, res);
    expect(res._getStatusCode()).toBe(201);
    const doc = mockCreate.mock.calls[0][0];
    expect(doc.userId).toBe(USER);
    expect(doc.organizationId).toBeUndefined();
    expect(doc.isSystem).toBeUndefined();
  });

  it('creates an org-scoped skill when the caller passes org access', async () => {
    const { req, res } = makeReqRes({ ...baseBody, scope: { organizationId: ORG } });
    await handler(req, res);
    expect(mockVerifyOrgPermission).toHaveBeenCalledWith({ id: USER, isAdmin: false }, ORG, 'manageContent');
    const doc = mockCreate.mock.calls[0][0];
    expect(doc.organizationId).toBe(ORG);
    expect(doc.userId).toBeUndefined();
  });

  it('refuses an org-scoped skill from an API key whose exposure ceiling is private, and admits a wider one', async () => {
    const asKey = (ceiling: 'private' | 'organization' | 'public' | undefined, scope?: Record<string, unknown>) => {
      const reqRes = makeReqRes({ ...baseBody, ...(scope && { scope }) });
      (reqRes.req as unknown as { apiKeyInfo: unknown }).apiKeyInfo = { keyId: 'key-1', exposureCeiling: ceiling };
      return reqRes;
    };
    const refused = asKey('private', { organizationId: ORG });
    const error = await (handler(refused.req, refused.res) as Promise<unknown>).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).additionalInfo).toEqual({
      errorCode: 'exposure_ceiling_exceeded',
      exposure_ceiling: 'private',
      audience: 'organization',
    });
    expect(mockCreate).not.toHaveBeenCalled();

    for (const ceiling of ['organization', 'public', undefined] as const) {
      const { req, res } = asKey(ceiling, { organizationId: ORG });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(201);
    }
    // A skill of the caller's own is private, so any ceiling admits it.
    const own = asKey('private');
    await handler(own.req, own.res);
    expect(own.res._getStatusCode()).toBe(201);
  });

  it('rejects org-scoped creation when verifyOrgPermission throws', async () => {
    mockVerifyOrgPermission.mockRejectedValue(new ForbiddenError('no access'));
    const { req, res } = makeReqRes({ ...baseBody, scope: { organizationId: ORG } });
    await expect(handler(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('allows a platform admin who has no org role', async () => {
    mockVerifyOrgPermission.mockResolvedValue({ id: ORG, userId: 'owner-1' });
    const { req, res } = makeReqRes({ ...baseBody, scope: { organizationId: ORG } }, true);
    await handler(req, res);
    expect(mockCreate.mock.calls[0][0].organizationId).toBe(ORG);
  });

  it('rejects system-scoped creation for a non-admin', async () => {
    const { req, res } = makeReqRes({ ...baseBody, scope: { isSystem: true } }, false);
    await expect(handler(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('allows system-scoped creation for a super-admin', async () => {
    const { req, res } = makeReqRes({ ...baseBody, scope: { isSystem: true } }, true);
    await handler(req, res);
    const doc = mockCreate.mock.calls[0][0];
    expect(doc.isSystem).toBe(true);
    expect(doc.userId).toBeUndefined();
  });

  it('stores valid supporting files and rejects a path outside scripts/ or references/', async () => {
    const files = [{ path: 'scripts/run.py', content: '' }];
    const ok = makeReqRes({ ...baseBody, files });
    await handler(ok.req, ok.res);
    expect(mockCreate.mock.calls[0][0].files).toEqual(files);

    const bad = makeReqRes({ ...baseBody, files: [{ path: '../evil.sh', content: 'x' }] });
    await expect(handler(bad.req, bad.res)).rejects.toBeInstanceOf(BadRequestError);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('rejects a scope that is both org and system', async () => {
    const { req, res } = makeReqRes({ ...baseBody, scope: { organizationId: ORG, isSystem: true } }, true);
    await expect(handler(req, res)).rejects.toBeTruthy();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('persists Claude Code allowed-tools, one tool per entry', async () => {
    const { req, res } = makeReqRes({ ...baseBody, claudeCodeAllowedTools: ['Bash(git:*)', 'Read, Grep'] });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreate.mock.calls[0][0].claudeCodeAllowedTools).toEqual(['Bash(git:*)', 'Read', 'Grep']);
  });

  it('persists a trimmed Claude Code model and rejects an unusable one', async () => {
    const ok = makeReqRes({ ...baseBody, claudeCodeModel: ' haiku ' });
    await handler(ok.req, ok.res);
    expect(mockCreate.mock.calls[0][0].claudeCodeModel).toBe('haiku');
    mockCreate.mockClear();
    const bad = makeReqRes({ ...baseBody, claudeCodeModel: 'two words' });
    await expect(handler(bad.req, bad.res)).rejects.toBeTruthy();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('rejects Claude Code allowed-tools that are not a string list', async () => {
    const { req, res } = makeReqRes({ ...baseBody, claudeCodeAllowedTools: 'Bash' });
    await expect(handler(req, res)).rejects.toBeTruthy();
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('/api/skills GET — scope visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchAccessible.mockResolvedValue({ data: [], hasMore: false, total: 0 });
    mockFindIdsAdministeredBy.mockResolvedValue([ORG]);
  });

  function makeGetReqRes(isAdmin = false) {
    const { req, res } = createMocks({ method: 'GET', query: {} });
    (req as unknown as { user: unknown }).user = { id: USER, isAdmin };
    return { req, res };
  }

  it('passes isAdmin + administered org ids as the scope to searchAccessible', async () => {
    const { req, res } = makeGetReqRes(true);
    await handler(req, res);
    expect(mockFindIdsAdministeredBy).toHaveBeenCalledWith(USER, 'manageContent');
    const scope = mockSearchAccessible.mock.calls[0][5];
    expect(scope).toEqual({ isAdmin: true, adminOrganizationIds: [ORG] });
  });

  it('leaves supporting files out of list rows', async () => {
    mockSearchAccessible.mockResolvedValue({
      data: [{ id: 'mine', name: 'mine', userId: USER, files: [{ path: 'scripts/run.py', content: 'x' }] }],
      hasMore: false,
      total: 1,
    });
    const { req, res } = makeGetReqRes(false);
    await handler(req, res);
    expect(res._getJSONData().data[0]).not.toHaveProperty('files');
  });

  it('passes isAdmin=false for a non-admin caller', async () => {
    const { req, res } = makeGetReqRes(false);
    await handler(req, res);
    const scope = mockSearchAccessible.mock.calls[0][5];
    expect(scope.isAdmin).toBe(false);
  });

  it('redacts the roster of a global-read skill the caller does not manage, but keeps their own', async () => {
    mockFindIdsAdministeredBy.mockResolvedValue([]);
    mockSearchAccessible.mockResolvedValue({
      data: [
        // Owned by caller -> manager -> full roster retained.
        {
          id: 'mine',
          name: 'mine',
          userId: USER,
          users: [{ userId: 'someone', permissions: ['read'] }],
          groups: [{ groupId: 'g1', permissions: ['read'] }],
        },
        // Global-read, owned by another, caller has a plain read share ->
        // not a manager -> roster redacted to the caller's own row only.
        {
          id: 'global',
          name: 'global',
          userId: 'owner-x',
          isGlobalRead: true,
          users: [
            { userId: USER, permissions: ['read'] },
            { userId: 'other', permissions: ['update'] },
          ],
          groups: [{ groupId: 'g2', permissions: ['read'] }],
        },
      ],
      hasMore: false,
      total: 2,
    });

    const { req, res } = makeGetReqRes(false);
    await handler(req, res);
    const body = res._getJSONData();

    const mine = body.data.find((s: { id: string }) => s.id === 'mine');
    expect(mine.users).toHaveLength(1); // owner sees the full roster
    expect(mine.groups).toBeDefined();

    const global = body.data.find((s: { id: string }) => s.id === 'global');
    expect(global.users).toEqual([{ userId: USER, permissions: ['read'] }]); // own row only
    expect(global.groups).toBeUndefined(); // groups stripped
  });
});
