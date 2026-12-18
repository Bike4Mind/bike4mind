import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError, NotFoundError } from '@bike4mind/common';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

const refs = vi.hoisted(() => ({
  handlers: {} as Record<string, Handler>,
  uses: [] as unknown[],
  current: '',
  rateLimits: [] as unknown[],
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: Record<string, unknown> = {
    use: (fn: unknown) => {
      refs.uses.push({ route: refs.current, fn });
      return chain;
    },
    get: (fn: Handler) => {
      refs.handlers[refs.current] = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: (name: string) => ({ flag: name }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => {
    refs.rateLimits.push(options);
    return { rateLimit: options };
  },
}));

const db = vi.hoisted(() => ({
  orgs: { findById: vi.fn() },
  spaces: { listLiveByParentOrganization: vi.fn(), findLiveById: vi.fn() },
  users: { findByIds: vi.fn() },
  claims: { countBySpace: vi.fn(), listBySpace: vi.fn() },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ organizationRepository: db.orgs }));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: db.orgs,
  spaceRepository: db.spaces,
  userRepository: db.users,
  orgDomainClaimRepository: db.claims,
}));

vi.mock('@bike4mind/services', () => ({ spaceService: {} }));
vi.mock('@server/managers/createDocumentInvite', () => ({ generateInviteLink: () => '' }));

const ORG_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_ORG_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const SPACE_ID = 'cccccccccccccccccccccccc';

const ORG = {
  id: ORG_ID,
  name: 'Acme',
  personal: false,
  userId: 'owner1',
  adminUserIds: ['mgr1'],
  users: [
    { userId: 'mgr1', permissions: ['read'] },
    { userId: 'member1', permissions: ['read', 'update'] },
  ],
};

const space = (overrides: Record<string, unknown> = {}) => ({
  id: SPACE_ID,
  name: 'Platform',
  description: null,
  ownerUserId: 'member1',
  parentOrganizationId: ORG_ID,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  members: [
    { userId: 'mgr1', role: 'admin', joinedVia: 'invite', joinedAt: new Date('2026-01-02T00:00:00Z') },
    { userId: 'guest1', role: 'member', joinedVia: 'link', joinedAt: new Date('2026-01-03T00:00:00Z') },
  ],
  ...overrides,
});

const USERS = [
  { id: 'member1', username: 'mia', email: 'mia@acme.com', photoUrl: 'mia.png' },
  { id: 'mgr1', username: 'max', email: 'max@acme.com', photoUrl: null },
  { id: 'guest1', username: 'gus', email: 'gus@elsewhere.com', photoUrl: null },
];

let list: Handler;
let detail: Handler;

beforeAll(async () => {
  refs.current = 'list';
  await import('@pages/api/organizations/[id]/spaces/index');
  refs.current = 'detail';
  await import('@pages/api/organizations/[id]/spaces/[spaceId]');
  list = refs.handlers.list;
  detail = refs.handlers.detail;
});

const call = (
  handler: Handler,
  {
    userId = 'owner1',
    isAdmin = false,
    query = { id: ORG_ID, spaceId: SPACE_ID } as Record<string, unknown>,
  }: { userId?: string; isAdmin?: boolean; query?: Record<string, unknown> } = {}
) => {
  const { req, res } = createMocks({ query: query as Record<string, string> });
  (req as unknown as { user: unknown }).user = { id: userId, isAdmin };
  return { res, run: () => handler(req, res) };
};

beforeEach(() => {
  vi.clearAllMocks();
  db.orgs.findById.mockResolvedValue(ORG);
  db.spaces.listLiveByParentOrganization.mockResolvedValue([space()]);
  db.spaces.findLiveById.mockResolvedValue(space());
  db.users.findByIds.mockResolvedValue(USERS);
  db.claims.countBySpace.mockResolvedValue(2);
  db.claims.listBySpace.mockResolvedValue([
    { id: 'd1', domain: 'acme.com', status: 'verified', verificationToken: 'secret-token' },
  ]);
});

describe('org Spaces routes - gating', () => {
  it('requires the EnableSpaces flag and rate limits both routes', () => {
    for (const route of ['list', 'detail']) {
      const uses = refs.uses.filter(entry => (entry as { route: string }).route === route);
      expect(uses.map(entry => (entry as { fn: unknown }).fn)).toContainEqual({ flag: 'EnableSpaces' });
    }
    expect(refs.rateLimits).toHaveLength(2);
    expect(refs.rateLimits[0]).toMatchObject({ bucket: 'organizations/spaces' });
  });

  it.each([
    ['owner', 'owner1', false],
    ['manager', 'mgr1', false],
    ['platform admin', 'outsider', true],
  ])('lets the %s list Spaces', async (_label, userId, isAdmin) => {
    const { res, run } = call(list, { userId, isAdmin });
    await run();
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it.each([
    ['plain member', 'member1'],
    ['stranger', 'stranger'],
  ])('answers NotFound to a %s on both routes, before reading any Space', async (_label, userId) => {
    for (const handler of [list, detail]) {
      await expect(call(handler, { userId }).run()).rejects.toThrow(NotFoundError);
    }
    expect(db.spaces.listLiveByParentOrganization).not.toHaveBeenCalled();
    expect(db.spaces.findLiveById).not.toHaveBeenCalled();
  });

  it('answers NotFound for a personal org', async () => {
    db.orgs.findById.mockResolvedValue({ ...ORG, personal: true });
    for (const handler of [list, detail]) {
      await expect(call(handler).run()).rejects.toThrow(NotFoundError);
    }
  });

  it('rejects a malformed id', async () => {
    await expect(call(list, { query: { id: 'nope' } }).run()).rejects.toThrow(BadRequestError);
    await expect(call(detail, { query: { id: ORG_ID, spaceId: 'nope' } }).run()).rejects.toThrow(BadRequestError);
  });
});

describe('GET /api/organizations/:id/spaces', () => {
  it('asks only for this org, sorted by name with a cap one past the limit', async () => {
    await call(list).run();
    expect(db.spaces.listLiveByParentOrganization).toHaveBeenCalledWith(ORG_ID, { sortByName: true, limit: 501 });
  });

  it('counts the owner in memberCount and shows emails only for org members', async () => {
    const { res, run } = call(list);
    await run();
    const body = res._getJSONData();
    expect(body.truncated).toBe(false);
    expect(body.spaces).toHaveLength(1);
    expect(body.spaces[0]).toMatchObject({
      id: SPACE_ID,
      name: 'Platform',
      memberCount: 3,
      orgMemberCount: 2,
      domainCount: 2,
      owner: { userId: 'member1', inOrg: true, email: 'mia@acme.com' },
    });
    expect(body.spaces[0]).not.toHaveProperty('members');
    expect(JSON.stringify(body)).not.toContain('gus@elsewhere.com');
  });

  it('hides the email of an owner who is not in the org', async () => {
    db.spaces.listLiveByParentOrganization.mockResolvedValue([space({ ownerUserId: 'guest1', members: [] })]);
    const { res, run } = call(list);
    await run();
    const { owner } = res._getJSONData().spaces[0];
    expect(owner).toMatchObject({ userId: 'guest1', inOrg: false, username: 'gus' });
    expect(owner).not.toHaveProperty('email');
  });

  it('flags a truncated list and returns only the first 500', async () => {
    db.spaces.listLiveByParentOrganization.mockResolvedValue(
      Array.from({ length: 501 }, (_, i) => space({ id: `s${i}`, members: [] }))
    );
    const { res, run } = call(list);
    await run();
    const body = res._getJSONData();
    expect(body.truncated).toBe(true);
    expect(body.spaces).toHaveLength(500);
  });
});

describe('GET /api/organizations/:id/spaces/:spaceId', () => {
  it('returns owner, members with inOrg, and the domains, with no token or invite data', async () => {
    const { res, run } = call(detail);
    await run();
    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(body.space).toMatchObject({ id: SPACE_ID, name: 'Platform', owner: { userId: 'member1', inOrg: true } });
    expect(
      body.space.members.map((m: { userId: string; inOrg: boolean; email?: string }) => [m.userId, m.inOrg, m.email])
    ).toEqual([
      ['mgr1', true, 'max@acme.com'],
      ['guest1', false, undefined],
    ]);
    expect(body.domains).toEqual([{ id: 'd1', domain: 'acme.com', status: 'verified' }]);
    expect(JSON.stringify(body)).not.toContain('secret-token');
    expect(JSON.stringify(body)).not.toContain('gus@elsewhere.com');
  });

  it('answers NotFound for a Space whose parent is another org', async () => {
    db.spaces.findLiveById.mockResolvedValue(space({ parentOrganizationId: OTHER_ORG_ID }));
    await expect(call(detail).run()).rejects.toThrow(NotFoundError);
  });

  it('answers NotFound for a Space with no parent, and for a missing or deleted one', async () => {
    db.spaces.findLiveById.mockResolvedValue(space({ parentOrganizationId: null }));
    await expect(call(detail).run()).rejects.toThrow(NotFoundError);
    db.spaces.findLiveById.mockResolvedValue(null);
    await expect(call(detail).run()).rejects.toThrow(NotFoundError);
  });
});
