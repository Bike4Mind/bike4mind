import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  assignments: { findLive: vi.fn(), reserveAddresses: vi.fn(), listLiveForUser: vi.fn() },
  invites: { findById: vi.fn(), find: vi.fn(), closeIfOpen: vi.fn(), countPendingDelegated: vi.fn() },
  packages: { findById: vi.fn() },
  userFind: vi.fn(),
  audit: vi.fn(),
  budget: vi.fn(),
  send: vi.fn(),
  resend: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = {
      use: () => chain,
      get: (...fns: unknown[]) => fns[fns.length - 1],
      post: (...fns: unknown[]) => fns[fns.length - 1],
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => undefined }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ outboundActionGate: () => undefined }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
vi.mock('@server/utils/recipientSendLimits', () => ({ reserveRecipientSendBudget: h.budget }));
vi.mock('@bike4mind/database', () => ({
  packageInviterAssignmentRepository: h.assignments,
  registrationInviteRepository: h.invites,
  grantPackageRepository: h.packages,
  User: { find: () => ({ collation: () => ({ select: () => ({ lean: h.userFind }) }) }) },
}));
vi.mock('@server/invites/delegatedInvites', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/invites/delegatedInvites')>()),
  sendDelegatedInvites: h.send,
  resendDelegatedInvite: h.resend,
}));

import sendHandler from '../send';
import mineHandler from '../mine';
import assignmentsHandler from '../assignments';
import cancelHandler from '../[id]/cancel';
import resendHandler from '../[id]/resend';

type Handler = (req: unknown, res: unknown) => Promise<void>;
const call = async (handler: unknown, over: { body?: unknown; query?: unknown; user?: object } = {}) => {
  const { req, res } = createMocks({ method: 'POST' });
  Object.assign(req, {
    body: over.body ?? {},
    query: over.query ?? {},
    user: { id: 'u1', email: 'u1@example.com', emailVerified: true, ...over.user },
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  });
  let error: unknown = null;
  try {
    await (handler as Handler)(req, res);
  } catch (e) {
    error = e;
  }
  return { req, res, error: error as (Error & { statusCode?: number }) | null };
};

const ASSIGNMENT = { id: 'as1', pendingCap: 3 };
const PKG = { id: 'pk1', name: 'Partner prospect', active: true, landingPath: null, inviterDefaultPendingCap: 5 };
const mkInvite = (over = {}) => ({
  id: 'inv1',
  userId: 'u1',
  source: 'delegated',
  grantPackageId: 'pk1',
  email: 'a@example.com',
  code: 'SECRETCODE',
  status: 'open',
  used: null,
  expiresAt: new Date(Date.now() + 86400000),
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.assignments.findLive.mockResolvedValue(ASSIGNMENT);
  h.assignments.reserveAddresses.mockResolvedValue(true);
  h.packages.findById.mockResolvedValue(PKG);
  h.budget.mockResolvedValue(undefined);
  h.invites.countPendingDelegated.mockResolvedValue(1);
  h.send.mockImplementation(async ({ emails }) =>
    emails.map((email: string) => ({ email, outcome: 'sent', code: 'X' }))
  );
  h.userFind.mockResolvedValue([]);
});

describe('POST /api/reg-invites/delegated/send', () => {
  const body = { grantPackageId: 'pk1', emails: ['A@Example.com', 'a@example.com', 'b@example.com'] };

  it('sends normalized addresses and writes one audit row with counts only', async () => {
    const { res, error } = await call(sendHandler, { body });
    expect(error).toBeNull();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ emails: ['a@example.com', 'b@example.com'] }));
    expect(h.audit).toHaveBeenCalledTimes(1);
    const details = h.audit.mock.calls[0][1].details;
    expect(details).toEqual({ grantPackageId: 'pk1', requested: 2, outcomes: { sent: 2 } });
    expect(res._getJSONData()).toMatchObject({ pendingCount: 1, pendingCap: 3 });
  });

  it.each([
    ['no live assignment', () => h.assignments.findLive.mockResolvedValue(null), 404],
    ['an inactive package', () => h.packages.findById.mockResolvedValue({ ...PKG, active: false }), 400],
    [
      'a package with no pending cap',
      () => h.packages.findById.mockResolvedValue({ ...PKG, inviterDefaultPendingCap: null }),
      403,
    ],
  ])('refuses %s', async (_name, arrange, status) => {
    arrange();
    const { error } = await call(sendHandler, { body });
    expect(error?.statusCode).toBe(status);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('refuses more than 20 addresses and unknown fields such as tags or a landing path', async () => {
    const many = Array.from({ length: 21 }, (_, n) => `u${n}@example.com`);
    expect((await call(sendHandler, { body: { grantPackageId: 'pk1', emails: many } })).error).toBeTruthy();
    expect((await call(sendHandler, { body: { ...body, tags: ['x'] } })).error).toBeTruthy();
    expect((await call(sendHandler, { body: { ...body, landingPath: '/x' } })).error).toBeTruthy();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('refuses an unverified sender and the sender own address', async () => {
    expect((await call(sendHandler, { body, user: { emailVerified: false } })).error).toBeTruthy();
    const own = { grantPackageId: 'pk1', emails: ['u1@example.com'] };
    expect((await call(sendHandler, { body: own })).error).toBeTruthy();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('charges the recipient budget for every address and answers rate_limited with Retry-After', async () => {
    h.budget.mockResolvedValue({ retryAfter: 42 });
    const { res } = await call(sendHandler, { body });
    expect(h.budget).toHaveBeenCalledWith(['a@example.com', 'b@example.com']);
    expect(h.send).not.toHaveBeenCalled();
    expect(res._getJSONData().results.map((r: { outcome: string }) => r.outcome)).toEqual([
      'rate_limited',
      'rate_limited',
    ]);
    expect(res.getHeader('Retry-After')).toBe(42);
  });

  it('answers rate_limited without touching the recipient budget when the address budget is spent', async () => {
    h.assignments.reserveAddresses.mockResolvedValue(false);
    const { res } = await call(sendHandler, { body });
    expect(h.budget).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(res._getJSONData().results[0].outcome).toBe('rate_limited');
  });
});

describe('GET /api/reg-invites/delegated/mine and assignments', () => {
  it('never returns the code and derives state', async () => {
    h.invites.find.mockResolvedValue([
      mkInvite(),
      mkInvite({ id: 'inv2', status: 'used', used: new Date(), cancelledAt: new Date() }),
    ]);
    const { res } = await call(mineHandler);
    const data = res._getJSONData().data;
    expect(JSON.stringify(data)).not.toContain('SECRETCODE');
    expect(data.map((d: { state: string }) => d.state)).toEqual(['open', 'cancelled']);
    expect(data[0].packageName).toBe('Partner prospect');
  });

  it('omits assignments on a package with no pending cap', async () => {
    h.assignments.listLiveForUser.mockResolvedValue([{ id: 'as1', grantPackageId: 'pk1', pendingCap: 3 }]);
    h.packages.findById.mockResolvedValue({ ...PKG, inviterDefaultPendingCap: null });
    const { res } = await call(assignmentsHandler);
    expect(res._getJSONData().data).toEqual([]);
  });

  it('lists what a package grants, its entitlement keys after its tags', async () => {
    h.assignments.listLiveForUser.mockResolvedValue([{ id: 'as1', grantPackageId: 'pk1', pendingCap: 3 }]);
    h.packages.findById.mockResolvedValue({ ...PKG, tags: ['cohort'], entitlements: ['partner:pro'] });
    const { res } = await call(assignmentsHandler);
    expect(res._getJSONData().data[0].package.tags).toEqual(['cohort', 'partner:pro']);
  });

  it('lists only live assignments on active packages', async () => {
    h.assignments.listLiveForUser.mockResolvedValue([
      { id: 'as1', grantPackageId: 'pk1', pendingCap: 3 },
      { id: 'as2', grantPackageId: 'pk2', pendingCap: 3 },
    ]);
    h.packages.findById.mockImplementation(async (id: string) =>
      id === 'pk1' ? PKG : { ...PKG, id: 'pk2', active: false }
    );
    const { res } = await call(assignmentsHandler);
    expect(res._getJSONData().data).toEqual([
      { id: 'as1', package: { id: 'pk1', name: 'Partner prospect', tags: [] }, pendingCap: 3, pendingCount: 1 },
    ]);
  });
});

describe('POST /api/reg-invites/delegated/[id]/cancel and resend', () => {
  const query = { id: 'inv1' };

  it('cancels an own open invite and refuses a foreign one as not found', async () => {
    h.invites.findById.mockResolvedValue(mkInvite());
    h.invites.closeIfOpen.mockResolvedValue({});
    expect((await call(cancelHandler, { query })).error).toBeNull();
    expect(h.invites.closeIfOpen).toHaveBeenCalledWith('inv1', expect.any(Date), { cancelled: true });

    h.invites.findById.mockResolvedValue(mkInvite({ userId: 'other' }));
    expect((await call(cancelHandler, { query })).error?.statusCode).toBe(404);
  });

  it('refuses a cancel after revoke and a 409 when the invite is no longer open', async () => {
    h.invites.findById.mockResolvedValue(mkInvite());
    h.assignments.findLive.mockResolvedValue(null);
    expect((await call(cancelHandler, { query })).error?.statusCode).toBe(404);
    h.assignments.findLive.mockResolvedValue(ASSIGNMENT);
    h.invites.closeIfOpen.mockResolvedValue(null);
    expect((await call(cancelHandler, { query })).error?.statusCode).toBe(409);
  });

  it('resends an own live invite after charging both budgets', async () => {
    h.invites.findById.mockResolvedValue(mkInvite());
    const { res, error } = await call(resendHandler, { query });
    expect(error).toBeNull();
    expect(h.assignments.reserveAddresses).toHaveBeenCalledWith('as1', 1);
    expect(h.budget).toHaveBeenCalledWith(['a@example.com']);
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(res._getJSONData()).toEqual({ id: 'inv1', outcome: 'resent' });
  });

  it('refuses resend for a foreign, closed, revoked or inactive-package invite', async () => {
    h.invites.findById.mockResolvedValue(mkInvite({ userId: 'other' }));
    expect((await call(resendHandler, { query })).error?.statusCode).toBe(404);
    h.invites.findById.mockResolvedValue(mkInvite({ status: 'used', used: new Date() }));
    expect((await call(resendHandler, { query })).error?.statusCode).toBe(400);
    h.invites.findById.mockResolvedValue(mkInvite());
    h.assignments.findLive.mockResolvedValue(null);
    expect((await call(resendHandler, { query })).error?.statusCode).toBe(404);
    h.assignments.findLive.mockResolvedValue(ASSIGNMENT);
    h.packages.findById.mockResolvedValue({ ...PKG, active: false });
    expect((await call(resendHandler, { query })).error?.statusCode).toBe(400);
    h.packages.findById.mockResolvedValue({ ...PKG, inviterDefaultPendingCap: null });
    expect((await call(resendHandler, { query })).error?.statusCode).toBe(403);
    expect(h.resend).not.toHaveBeenCalled();
  });
});
