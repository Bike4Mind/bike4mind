import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Middleware = (req: unknown, res: unknown, next: () => void) => unknown;
type Handler = (req: unknown, res: unknown) => Promise<unknown>;
type Route = { options: Record<string, unknown>; middleware: Middleware[]; handler?: Handler };

const h = vi.hoisted(() => ({
  routes: [] as Route[],
  findById: vi.fn(),
  list: vi.fn(),
  reset: vi.fn(),
  auditAppend: vi.fn(),
}));

// adminApi, csrfProtection, the reason rule and the self and admin-target guards stay real.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: Record<string, unknown>) => {
    const route: Route = { options, middleware: [] };
    h.routes.push(route);
    const chain = {
      use: (fn: Middleware) => (route.middleware.push(fn), chain),
      get: (fn: Handler) => ((route.handler = fn), chain),
      post: (fn: Handler) => ((route.handler = fn), chain),
    };
    return chain;
  },
}));
vi.mock('@bike4mind/database', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database')>()),
  userRepository: { findById: h.findById },
}));
vi.mock('@bike4mind/database/models/infra/admin/AdminAuditLogModel', () => ({
  adminAuditLogRepository: { append: h.auditAppend },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: h.findById } }));
vi.mock('@server/services/gears/claimReset', () => ({ listGearClaims: h.list, resetGearClaim: h.reset }));

await import('../gear-claims/index');
const listRoute = h.routes.at(-1)!;
await import('../gear-claims/reset');
const resetRoute = h.routes.at(-1)!;

const USER_ID = '65f000000000000000000abc';
const REASON = 'QA retest';
const BODY = { kind: 'gear', key: 'voice', reason: REASON };

type Actor = { id?: string; isAdmin?: boolean; adminPermissions?: string[]; impersonatedBy?: string };
const FULL_ADMIN: Actor = { isAdmin: true };
const DELEGATE: Actor = { isAdmin: false, adminPermissions: ['gears:reset_claims'] };

type CallOptions = {
  as?: Actor;
  body?: unknown;
  userId?: string;
  headers?: Record<string, string>;
  apiKeyScopes?: string[];
};
const call = async (
  route: Route,
  {
    as = FULL_ADMIN,
    body,
    userId = USER_ID,
    headers = { authorization: 'Bearer a.b.c' },
    apiKeyScopes,
  }: CallOptions = {}
) => {
  const method = (route.options.allowedMethods as ['GET' | 'POST'])[0];
  const { req, res } = createMocks({ method, query: { userId }, headers });
  Object.assign(req, {
    body,
    user: { id: 'admin-1', username: 'admin', ...as },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...(apiKeyScopes && { apiKeyInfo: { keyId: 'key-1', scopes: apiKeyScopes } }),
  });
  try {
    for (const middleware of route.middleware) await middleware(req, res, () => undefined);
    await route.handler!(req, res);
  } catch (error) {
    const { statusCode, message } = error as { statusCode?: number; message: string };
    if (!statusCode) throw error;
    return { status: statusCode, body: { error: message } };
  }
  return { status: res._getStatusCode(), body: res._getJSONData() };
};

beforeEach(() => {
  vi.clearAllMocks();
  h.findById.mockResolvedValue({ id: USER_ID, username: 'u', email: 'user@example.com', currentCredits: 340 });
  h.list.mockResolvedValue({ claims: [] });
  h.reset.mockResolvedValue({ outcome: 'reset', was: 'paid', creditsTakenBack: 250, balance: 90 });
});

describe.each([
  ['GET gear-claims', () => call(listRoute, { as: { isAdmin: false } }), listRoute],
  ['POST gear-claims/reset', () => call(resetRoute, { as: { isAdmin: false }, body: BODY }), resetRoute],
])('%s access', (_name, asUser, route) => {
  it('takes a signed-in session only, never an API key', () => {
    expect(route.options).toMatchObject({ auth: 'jwtOnly' });
    expect(route.options.requiredScopes).toBeUndefined();
  });

  it('answers 403 to a user session', async () => {
    expect(await asUser()).toMatchObject({ status: 403 });
    expect(h.findById).not.toHaveBeenCalled();
  });

  it("answers 403 to an API key, even an admin's", async () => {
    expect(await call(route, { body: BODY, apiKeyScopes: ['ai:chat'] })).toMatchObject({ status: 403 });
    expect(h.findById).not.toHaveBeenCalled();
  });
});

describe('GET /api/admin/users/[userId]/gear-claims', () => {
  it.each(['support:read', 'credits:adjust', 'gears:reset_claims'])('opens to a %s delegate', async permission => {
    const result = await call(listRoute, { as: { isAdmin: false, adminPermissions: [permission] } });
    expect(result).toEqual({ status: 200, body: { claims: [] } });
    expect(h.list).toHaveBeenCalledExactlyOnceWith(USER_ID, { balance: 340, actorBlock: null });
  });

  it('refuses a delegate with an unrelated permission', async () => {
    const as = { isAdmin: false, adminPermissions: ['settings:manage'] };
    expect(await call(listRoute, { as })).toMatchObject({ status: 403 });
  });

  it.each([
    ['their own account', { ...FULL_ADMIN, id: USER_ID }],
    ['an account they impersonate from', { ...FULL_ADMIN, impersonatedBy: USER_ID }],
  ])('says up front that an admin cannot reset %s', async (_name, as) => {
    await call(listRoute, { as });
    expect(h.list.mock.calls[0][1].actorBlock).toBe('Admins cannot perform this action on their own account.');
  });

  it('says up front that a delegate cannot reset an account with admin access', async () => {
    h.findById.mockResolvedValue({ id: USER_ID, isAdmin: true });
    await call(listRoute, { as: DELEGATE });
    expect(h.list.mock.calls[0][1]).toEqual({
      balance: 0,
      actorBlock: 'Only full administrators can reset gear claims of users with admin access',
    });
  });

  it('answers 404 for an unknown user', async () => {
    h.findById.mockResolvedValue(null);
    expect(await call(listRoute)).toMatchObject({ status: 404 });
  });
});

describe('POST /api/admin/users/[userId]/gear-claims/reset', () => {
  it.each([
    ['a full admin', FULL_ADMIN],
    ['a delegate with gears:reset_claims', DELEGATE],
  ])('lets %s reset a claim', async (_name, as) => {
    const result = await call(resetRoute, { as, body: { ...BODY, reason: `  ${REASON} ` } });
    expect(result).toEqual({
      status: 200,
      body: { outcome: 'reset', was: 'paid', creditsTakenBack: 250, balance: 90 },
    });
    expect(h.reset).toHaveBeenCalledExactlyOnceWith({
      userId: USER_ID,
      item: { kind: 'gear', key: 'voice' },
      actorId: 'admin-1',
      reason: REASON,
      audit: expect.any(Function),
    });
  });

  it('names the real admin, not the impersonated account, as the actor', async () => {
    await call(resetRoute, { as: { ...FULL_ADMIN, impersonatedBy: 'admin-2' }, body: BODY });
    expect(h.reset.mock.calls[0][0].actorId).toBe('admin-2');
  });

  it.each([
    { kind: 'gear', key: 'image' },
    { kind: 'promotion', key: 'voice' },
  ])('resets the named item only: $kind $key', async item => {
    expect(await call(resetRoute, { body: { ...item, reason: REASON } })).toMatchObject({ status: 200 });
    expect(h.reset.mock.calls[0][0].item).toEqual(item);
  });

  it('resets under the stored lower-case id when the path carries another case', async () => {
    await call(resetRoute, { body: BODY, userId: USER_ID.toUpperCase() });
    expect(h.reset.mock.calls[0][0].userId).toBe(USER_ID);
  });

  it.each([['support:read'], ['credits:adjust'], ['users:moderate']])(
    'refuses an admin holding only %s',
    async permission => {
      const as = { isAdmin: false, adminPermissions: [permission] };
      expect(await call(resetRoute, { as, body: BODY })).toMatchObject({ status: 403 });
      expect(h.reset).not.toHaveBeenCalled();
    }
  );

  it('refuses an admin on their own account', async () => {
    const result = await call(resetRoute, { as: { ...FULL_ADMIN, id: USER_ID }, body: BODY });
    expect(result).toEqual({
      status: 403,
      body: { error: 'Admins cannot perform this action on their own account.' },
    });
    expect(h.reset).not.toHaveBeenCalled();
  });

  it('refuses a delegate on an account with admin access', async () => {
    h.findById.mockResolvedValue({ id: USER_ID, adminPermissions: ['support:read'] });
    expect(await call(resetRoute, { as: DELEGATE, body: BODY })).toMatchObject({ status: 403 });
    expect(h.reset).not.toHaveBeenCalled();
  });

  it('refuses a cross-site request that carries no bearer token', async () => {
    const result = await call(resetRoute, { body: BODY, headers: { 'sec-fetch-site': 'cross-site' } });
    expect(result).toMatchObject({ status: 403 });
    expect(h.reset).not.toHaveBeenCalled();
  });

  it.each([
    ['no reason', { kind: 'gear', key: 'voice' }],
    ['an empty reason', { ...BODY, reason: '' }],
    ['a 4-character reason', { ...BODY, reason: 'abcd' }],
    ['a reason padded to 5 characters', { ...BODY, reason: 'abcd ' }],
    ['a 501-character reason', { ...BODY, reason: 'a'.repeat(501) }],
    ['no kind', { key: 'voice', reason: REASON }],
    ['an unknown kind', { ...BODY, kind: 'all' }],
    ['no key', { kind: 'gear', reason: REASON }],
    ['an unknown gear', { ...BODY, key: 'nope' }],
    ['an empty promotion key', { kind: 'promotion', key: '', reason: REASON }],
    ['a wildcard key', { kind: 'promotion', key: '*', reason: REASON }],
    ['a key with a transaction id separator', { kind: 'promotion', key: 'a:b', reason: REASON }],
    ['a list of keys', { ...BODY, key: ['voice', 'image'] }],
    ['an operator as the key', { kind: 'promotion', key: { $ne: null }, reason: REASON }],
    ['an extra field', { ...BODY, userIds: ['x'] }],
    ['a list of items', [BODY]],
  ])('answers 400 to %s', async (_name, body) => {
    expect(await call(resetRoute, { body })).toMatchObject({ status: 400 });
    expect(h.reset).not.toHaveBeenCalled();
  });

  it('answers 200 when there is nothing to reset', async () => {
    h.reset.mockResolvedValue({ outcome: 'nothing_to_reset' });
    expect(await call(resetRoute, { body: BODY })).toEqual({ status: 200, body: { outcome: 'nothing_to_reset' } });
  });
});
