import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, Record<string, (req: unknown, res: unknown) => unknown>>,
  current: '',
  assignments: { list: vi.fn(), assign: vi.fn(), findById: vi.fn(), updateLimits: vi.fn(), revoke: vi.fn() },
  invites: { countPendingDelegated: vi.fn(), countRedeemedDelegated: vi.fn() },
  packages: { findById: vi.fn(), reserveRedemption: vi.fn() },
  users: { findById: vi.fn(), findByIds: vi.fn(), addTagsToUser: vi.fn() },
  userUpdateOne: vi.fn(),
  addCredits: vi.fn(),
  audit: vi.fn(),
  seedCheck: vi.fn(),
  gate: vi.fn(),
  release: vi.fn(),
  requireActive: vi.fn(),
  send: vi.fn(),
  findLive: vi.fn(),
}));

vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const middlewares: Array<(req: unknown, res: unknown, next: () => void) => void> = [];
    const key = h.current;
    h.handlers[key] = {};
    const chain: Record<string, unknown> = {
      use: (middleware: (req: unknown, res: unknown, next: () => void) => void) => {
        middlewares.push(middleware);
        return chain;
      },
    };
    for (const method of ['get', 'post', 'patch', 'delete']) {
      chain[method] = (fn: (req: unknown, res: unknown) => unknown) => {
        h.handlers[key][method] = async (req: unknown, res: unknown) => {
          for (const middleware of middlewares) middleware(req, res, () => undefined);
          return fn(req, res);
        };
        return chain;
      };
    }
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  packageInviterAssignmentRepository: { ...h.assignments, findLive: h.findLive },
  registrationInviteRepository: h.invites,
  grantPackageRepository: h.packages,
  userRepository: h.users,
  User: { updateOne: h.userUpdateOne },
  creditTransactionRepository: {},
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/services', () => ({
  creditService: { addCreditsWithLedgerRow: h.addCredits },
  referService: { requireActiveGrantPackage: h.requireActive },
}));
vi.mock('@server/invites/delegatedInvites', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/invites/delegatedInvites')>()),
  sendDelegatedInvites: h.send,
}));
vi.mock('@server/admin/creditGrants/gate', () => ({ creditGrantNeedsApproval: h.gate }));
vi.mock('@server/admin/assertCanSeedAccount', () => ({ assertCanSeedAccount: h.seedCheck }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: h.audit,
  auditBalanceCapRefusal: vi.fn(),
}));

const load = async (name: string, loader: () => Promise<unknown>) => {
  h.current = name;
  await loader();
};
await load('index', () => import('../assignments/index'));
await load('id', () => import('../assignments/[id]'));
await load('send', () => import('../send'));
await load('apply', () => import('../apply-to-existing'));

const FULL = { id: 'admin-1', isAdmin: true };
const DELEGATE = { id: 'delegate-1', isAdmin: false, adminPermissions: ['settings:manage'] };
const REASON = 'Approved by the partnerships lead';

const call = async (route: string, method: string, over: { user?: object; body?: unknown; query?: unknown } = {}) => {
  const { req, res } = createMocks({ method: method.toUpperCase() as 'GET' });
  Object.assign(req, { user: over.user ?? FULL, body: over.body ?? {}, query: over.query ?? {} });
  let error: (Error & { statusCode?: number }) | null = null;
  try {
    await h.handlers[route][method](req, res);
  } catch (e) {
    error = e as Error;
  }
  return { req, res, error };
};

const PKG = {
  id: 'pk1',
  name: 'Partner prospect',
  active: true,
  credits: 100,
  tags: ['prospect'],
  landingPath: null,
  inviterDefaultPendingCap: 5,
  dailyCap: 10,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.seedCheck.mockReset();
  h.packages.findById.mockResolvedValue(PKG);
  h.requireActive.mockResolvedValue(PKG);
  h.users.findById.mockResolvedValue({ id: 'u1', email: 'u1@example.com', isAdmin: false });
  h.assignments.assign.mockResolvedValue({ id: 'as1', userId: 'u1', grantPackageId: 'pk1', pendingCap: 5 });
  h.packages.reserveRedemption.mockResolvedValue({ outcome: 'reserved' });
  h.addCredits.mockResolvedValue({ creditTransactionId: 'ct1' });
  h.release.mockResolvedValue(undefined);
  h.gate.mockResolvedValue({ policy: null, release: h.release });
});

describe('assignments', () => {
  it('lists each assignment with its user, package name and counts', async () => {
    h.assignments.list.mockResolvedValue([{ id: 'as1', userId: 'u1', grantPackageId: 'pk1', pendingCap: 5 }]);
    h.users.findByIds.mockResolvedValue([{ id: 'u1', email: 'u1@example.com', name: 'Una One' }]);
    h.invites.countPendingDelegated.mockResolvedValue(2);
    h.invites.countRedeemedDelegated.mockResolvedValue(3);
    const { res, error } = await call('index', 'get');
    expect(error).toBeNull();
    expect(h.invites.countRedeemedDelegated).toHaveBeenCalledWith('u1', 'pk1');
    expect(res._getJSONData().data).toEqual([
      {
        id: 'as1',
        userId: 'u1',
        grantPackageId: 'pk1',
        pendingCap: 5,
        pendingCount: 2,
        redeemedCount: 3,
        packageName: 'Partner prospect',
        user: { id: 'u1', email: 'u1@example.com', name: 'Una One' },
      },
    ]);
  });

  it('assigns with the package default cap and audits it', async () => {
    const { res, error } = await call('index', 'post', { body: { userId: 'u1', grantPackageId: 'pk1' } });
    expect(error).toBeNull();
    expect(res._getStatusCode()).toBe(201);
    expect(h.assignments.assign).toHaveBeenCalledWith(expect.objectContaining({ pendingCap: 5, grantedBy: 'admin-1' }));
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.delegated_invite.assignment_created' })
    );
  });

  it('refuses a package that is not assignable or lacks a daily cap, and a live duplicate', async () => {
    const body = { userId: 'u1', grantPackageId: 'pk1' };
    h.packages.findById.mockResolvedValue({ ...PKG, inviterDefaultPendingCap: null });
    expect((await call('index', 'post', { body })).error?.statusCode).toBe(400);
    h.packages.findById.mockResolvedValue({ ...PKG, dailyCap: null });
    expect((await call('index', 'post', { body })).error?.statusCode).toBe(400);
    h.packages.findById.mockResolvedValue({ ...PKG, active: false });
    expect((await call('index', 'post', { body })).error?.statusCode).toBe(400);
    h.packages.findById.mockResolvedValue(PKG);
    h.assignments.assign.mockResolvedValue(null);
    expect((await call('index', 'post', { body })).error?.statusCode).toBe(409);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('refuses every write from a settings:manage delegate who is not a full admin', async () => {
    expect(
      (await call('index', 'post', { user: DELEGATE, body: { userId: 'u1', grantPackageId: 'pk1' } })).error
    ).toBeTruthy();
    expect(
      (await call('id', 'patch', { user: DELEGATE, query: { id: 'as1' }, body: { pendingCap: 9, reason: REASON } }))
        .error
    ).toBeTruthy();
    expect((await call('id', 'delete', { user: DELEGATE, query: { id: 'as1' } })).error).toBeTruthy();
    expect(
      (await call('apply', 'post', { user: DELEGATE, body: { userId: 'u1', grantPackageId: 'pk1', reason: REASON } }))
        .error
    ).toBeTruthy();
    expect(h.assignments.assign).not.toHaveBeenCalled();
    expect(h.assignments.revoke).not.toHaveBeenCalled();
    expect(h.packages.reserveRedemption).not.toHaveBeenCalled();
  });

  it('records the cap change with a reason and audits a revoke', async () => {
    h.assignments.findById.mockResolvedValue({
      id: 'as1',
      userId: 'u1',
      grantPackageId: 'pk1',
      pendingCap: 5,
      addressBudget: 50,
    });
    h.assignments.updateLimits.mockResolvedValue({
      id: 'as1',
      userId: 'u1',
      grantPackageId: 'pk1',
      pendingCap: 9,
      addressBudget: 50,
    });
    const patched = await call('id', 'patch', { query: { id: 'as1' }, body: { pendingCap: 9, reason: REASON } });
    expect(patched.error).toBeNull();
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.delegated_invite.assignment_updated',
        changes: [{ field: 'pendingCap', before: 5, after: 9 }],
      })
    );
    expect((await call('id', 'patch', { query: { id: 'as1' }, body: { pendingCap: 9 } })).error).toBeTruthy();

    h.assignments.revoke.mockResolvedValue({ id: 'as1', userId: 'u1', grantPackageId: 'pk1' });
    expect((await call('id', 'delete', { query: { id: 'as1' } })).error).toBeNull();
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.delegated_invite.assignment_revoked' })
    );
  });
});

describe('apply-to-existing', () => {
  const body = { userId: 'u1', grantPackageId: 'pk1', reason: REASON };

  it('merges tags, reserves once, grants credits and audits', async () => {
    const { res, error } = await call('apply', 'post', { body });
    expect(error).toBeNull();
    expect(h.seedCheck).toHaveBeenCalled();
    expect(h.packages.reserveRedemption).toHaveBeenCalledWith('pk1', 'u1');
    expect(h.users.addTagsToUser).toHaveBeenCalledWith('u1', ['prospect']);
    expect(h.addCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'u1', credits: 100 }),
      expect.anything()
    );
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.grant_package.applied' })
    );
    expect(res._getJSONData()).toMatchObject({ applied: true, credits: 100 });
  });

  it('merges the package entitlement keys with its tags and shows the seed check both', async () => {
    h.requireActive.mockResolvedValue({ ...PKG, entitlements: ['partner:pro'] });
    const { res, error } = await call('apply', 'post', { body });
    expect(error).toBeNull();
    expect(h.seedCheck).toHaveBeenCalledWith(expect.anything(), {
      credits: 100,
      tags: ['prospect', 'partner:pro'],
    });
    expect(h.users.addTagsToUser).toHaveBeenCalledWith('u1', ['prospect', 'partner:pro']);
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: expect.objectContaining({ tags: ['prospect', 'partner:pro'], entitlements: ['partner:pro'] }),
      })
    );
    expect(res._getJSONData()).toMatchObject({ tags: ['prospect', 'partner:pro'] });
  });

  it('runs the credit gate with the package credits and releases the window afterwards', async () => {
    expect((await call('apply', 'post', { body })).error).toBeNull();
    expect(h.gate).toHaveBeenCalledWith(100, 'admin-1', { heldSelfGrant: false });
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('refuses without applying anything when the gate holds the credits', async () => {
    h.gate.mockResolvedValue({ policy: { enabled: true } });
    const { error } = await call('apply', 'post', { body });
    expect(error?.statusCode).toBe(409);
    expect(error?.message).toMatch(/standard credit grant flow/);
    expect(h.packages.reserveRedemption).not.toHaveBeenCalled();
    expect(h.users.addTagsToUser).not.toHaveBeenCalled();
    expect(h.addCredits).not.toHaveBeenCalled();
  });

  it('holds a self-target as a self grant for an admin without credits:self_grant', async () => {
    h.users.findById.mockResolvedValue({ id: 'delegate-1', email: 'd@example.com', isAdmin: false });
    h.gate.mockResolvedValue({ policy: { enabled: false } });
    const { error } = await call('apply', 'post', {
      user: { ...FULL, id: 'delegate-1', isAdmin: true, impersonatedBy: 'someone' },
      body: { ...body, userId: 'delegate-1' },
    });
    expect(h.gate).toHaveBeenCalledWith(100, 'delegate-1', { heldSelfGrant: true });
    expect(error?.statusCode).toBe(409);
    expect(h.addCredits).not.toHaveBeenCalled();
  });

  it('applies under the threshold and releases the window reservation when the apply fails', async () => {
    h.addCredits.mockRejectedValue(new Error('ledger down'));
    expect((await call('apply', 'post', { body })).error?.message).toMatch(/ledger down/);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('raises the storage limit to the package value and never lowers it', async () => {
    h.requireActive.mockResolvedValue({ ...PKG, storageMb: 5000 });
    h.users.findById.mockResolvedValue({
      id: 'u1',
      email: 'u1@example.com',
      isAdmin: false,
      storageLimitOverride: 1000,
    });
    const raised = await call('apply', 'post', { body });
    expect(h.userUpdateOne).toHaveBeenCalledWith(
      { _id: 'u1' },
      { $set: { storageLimitOverride: 5000, storageLimit: 5000 } },
      { runValidators: true }
    );
    expect(raised.res._getJSONData()).toMatchObject({ storageLimitMb: 5000 });

    h.userUpdateOne.mockClear();
    h.users.findById.mockResolvedValue({
      id: 'u1',
      email: 'u1@example.com',
      isAdmin: false,
      storageLimitOverride: 9000,
    });
    const kept = await call('apply', 'post', { body });
    expect(h.userUpdateOne).not.toHaveBeenCalled();
    expect(kept.res._getJSONData()).toMatchObject({ storageLimitMb: 9000 });
  });

  it('grants nothing on a repeat or a refused reservation', async () => {
    h.packages.reserveRedemption.mockResolvedValue({ outcome: 'already' });
    expect((await call('apply', 'post', { body })).error?.statusCode).toBe(409);
    h.packages.reserveRedemption.mockResolvedValue({ outcome: 'refused', reason: 'total_cap' });
    expect((await call('apply', 'post', { body })).error?.statusCode).toBe(409);
    expect(h.addCredits).not.toHaveBeenCalled();
    expect(h.users.addTagsToUser).not.toHaveBeenCalled();
  });

  it('stops before reserving when the seed check refuses', async () => {
    h.seedCheck.mockRejectedValue(new Error('seed refused'));
    expect((await call('apply', 'post', { body })).error?.message).toMatch(/seed refused/);
    expect(h.packages.reserveRedemption).not.toHaveBeenCalled();
    expect(h.addCredits).not.toHaveBeenCalled();
  });
});

describe('admin send', () => {
  const body = { grantPackageId: 'pk1', emails: ['a@example.com'] };
  beforeEach(() => {
    h.send.mockResolvedValue([{ email: 'a@example.com', outcome: 'sent', code: 'X' }]);
    h.findLive.mockResolvedValue({ id: 'as1' });
  });

  it('sends without a cap, runs the seed check and audits counts', async () => {
    const { error } = await call('send', 'post', { body });
    expect(error).toBeNull();
    expect(h.seedCheck).toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ assignment: null, sentByAdminId: undefined }));
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.delegated_invite.admin_sent',
        details: expect.objectContaining({ outcomes: { sent: 1 } }),
      })
    );
  });

  it('shows the seed check the package entitlement keys as well as its tags', async () => {
    h.requireActive.mockResolvedValue({ ...PKG, entitlements: ['partner:pro'] });
    expect((await call('send', 'post', { body })).error).toBeNull();
    expect(h.seedCheck).toHaveBeenCalledWith(expect.anything(), {
      credits: 100,
      tags: ['prospect', 'partner:pro'],
    });
  });

  it('sends on behalf of an assigned user and records the admin on the invite', async () => {
    await call('send', 'post', { body: { ...body, onBehalfOfUserId: 'u1' } });
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        inviter: expect.objectContaining({ id: 'u1' }),
        sentByAdminId: 'admin-1',
        assignment: null,
      })
    );
    h.findLive.mockResolvedValue(null);
    expect((await call('send', 'post', { body: { ...body, onBehalfOfUserId: 'u1' } })).error?.statusCode).toBe(400);
  });

  it('refuses a delegate, more than 500 addresses and a bad landing path', async () => {
    expect((await call('send', 'post', { user: DELEGATE, body })).error).toBeTruthy();
    const many = Array.from({ length: 501 }, (_, n) => `u${n}@example.com`);
    expect((await call('send', 'post', { body: { ...body, emails: many } })).error).toBeTruthy();
    expect((await call('send', 'post', { body: { ...body, landingPath: '//evil.example' } })).error).toBeTruthy();
  });
});
