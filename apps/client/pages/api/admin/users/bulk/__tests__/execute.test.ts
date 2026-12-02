import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope, type AdminPermissionId } from '@bike4mind/common';
import { ADMIN_USERS_BULK_ROUTE_PERMISSIONS } from '@bike4mind/server-utils/app/utils/adminUsersBulk';
import { AdminSettings } from '@bike4mind/database/infra';

vi.mock('@server/middlewares/adminApi', async () =>
  (await import('@server/admin/bulkAbuse/__tests__/bulkAbuseRouteMocks')).adminApiMock()
);
vi.mock('@server/middlewares/asyncHandler', async () =>
  (await import('@server/admin/bulkAbuse/__tests__/bulkAbuseRouteMocks')).asyncHandlerMock()
);
// Recorded at import, so a plain array that clearAllMocks does not reset.
const { rateLimitOptions } = vi.hoisted(() => ({ rateLimitOptions: [] as unknown[] }));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => (rateLimitOptions.push(options), () => undefined),
}));
const mockDeps = vi.fn(() => ({ deps: true }));
vi.mock('@bike4mind/server-utils/admin/usersBulk/adapters', () => ({
  usersBulkExecuteDeps: (...a: unknown[]) => mockDeps(...a),
}));
const mockExecute = vi.fn();
vi.mock('@bike4mind/server-utils/admin/usersBulk/execute', () => ({
  executeAdminUsersBulk: (...a: unknown[]) => mockExecute(...a),
}));
const mockGate = vi.fn();
vi.mock('@server/admin/usersBulk/approvalGate', () => ({
  requestUsersBulkApprovalIfNeeded: async (...a: unknown[]) => {
    const pending = await mockGate(...a);
    if (pending && 'pending' in pending) return pending;
    return pending ? { pending } : { pending: null, release: async () => undefined };
  },
}));

const CAP = vi.fn();
const mockGrantCap = vi.fn((..._args: unknown[]) => CAP);
vi.mock('@server/admin/creditGrants/tierCap', () => ({
  usersBulkCreditGrantCap: (...a: unknown[]) => mockGrantCap(...a),
}));

import handler from '../execute';

const ADMIN = { id: 'a'.repeat(24), isAdmin: true };
const delegate = (...adminPermissions: AdminPermissionId[]) => ({ ...ADMIN, isAdmin: false, adminPermissions });
const BODY = {
  target: { kind: 'ids', userIds: ['b'.repeat(24)] },
  action: { type: 'contain' },
  reason: 'Coordinated abuse from one campaign',
  idempotencyKey: '7b1f3c52-9a3e-4b8e-8f43-2f4a1c9d0e11',
  expectedCount: 1,
  cohortHash: 'c'.repeat(64),
};
const RESULT = {
  batchId: 'x',
  applied: 1,
  skipped: 0,
  failed: [],
  undoExpiresAt: '2026-10-27T00:00:30.000Z',
  blockedDomains: [],
};

const canEditSettings = (allowed: boolean) => ({ can: vi.fn(() => allowed) });

async function call(body: unknown, user: Record<string, unknown> = ADMIN, ability: unknown = canEditSettings(true)) {
  const { req, res } = createMocks({ method: 'POST', body });
  Object.assign(req, { user, ability, logger: { error: vi.fn() } });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return res;
}

describe('POST /api/admin/users/bulk/execute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecute.mockResolvedValue(RESULT);
    mockGate.mockResolvedValue(null);
  });

  it('requires JWT admin auth and a per-admin rate limit', () => {
    expect((handler as unknown as { _config: unknown })._config).toEqual({
      auth: 'jwtOnly',
      requiredScopes: [ApiKeyScope.ADMIN],
      adminPermissions: { POST: ADMIN_USERS_BULK_ROUTE_PERMISSIONS },
    });
    expect(rateLimitOptions).toContainEqual(expect.objectContaining({ limit: 10, windowMs: 60_000 }));
  });

  it('refuses a delegate holding none of the bulk permissions', async () => {
    await expect(call(BODY, delegate('support:read'))).rejects.toThrow(
      'Missing permission: users:moderate or credits:adjust or keys:revoke or settings:manage'
    );
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('refuses an action whose own permission the delegate lacks', async () => {
    const body = { ...BODY, action: { type: 'adjustCredits', mode: 'set', amount: 10 } };

    await expect(call(body, delegate('users:moderate'))).rejects.toThrow('Missing permission: credits:adjust');
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('admits a delegate holding every permission its action needs, as a non-full admin', async () => {
    const res = await call(BODY, delegate('users:moderate', 'credits:adjust'));

    expect(res._getStatusCode()).toBe(200);
    expect(mockExecute).toHaveBeenCalledWith(
      expect.anything(),
      { id: ADMIN.id, selfIds: [ADMIN.id], fullAdmin: false },
      { deps: true, capCreditGrant: CAP }
    );
  });

  it('runs a plan-filtered target for a full admin and refuses it to a delegate who cannot read plans', async () => {
    const target = { kind: 'filter', filter: { plan: 'paid' } };

    await expect(call({ ...BODY, target, action: { type: 'suspend' } }, delegate('users:moderate'))).rejects.toThrow(
      'Filtering by plan needs permission'
    );
    expect(mockGate).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
    expect((await call({ ...BODY, target }))._getStatusCode()).toBe(200);
    expect(mockExecute).toHaveBeenCalledWith(
      expect.objectContaining({ target }),
      expect.objectContaining({ fullAdmin: true }),
      { deps: true, capCreditGrant: CAP }
    );
  });

  it.each([
    ['a too-short reason', { reason: 'bad' }],
    ['a missing idempotency key', { idempotencyKey: undefined }],
    ['an expectedCount over the cap', { expectedCount: 501 }],
    ['a missing cohort hash', { cohortHash: undefined }],
    ['a malformed cohort hash', { cohortHash: 'C'.repeat(64) }],
  ])('rejects %s', async (_label, overrides) => {
    await expect(call({ ...BODY, ...overrides })).rejects.toThrow();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('executes as the calling admin with their reason', async () => {
    const res = await call(BODY);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual(RESULT);
    expect(mockDeps).toHaveBeenCalledWith(expect.anything(), BODY.reason, expect.anything());
    expect(mockExecute).toHaveBeenCalledWith(
      expect.objectContaining({ action: { type: 'contain' }, expectedCount: 1, cohortHash: BODY.cohortHash }),
      { id: ADMIN.id, selfIds: [ADMIN.id], fullAdmin: true },
      { deps: true, capCreditGrant: CAP }
    );
  });

  it('holds each recipient to the per-recipient grant cap as the calling admin', async () => {
    await call({ ...BODY, action: { type: 'adjustCredits', mode: 'add', amount: 100 } });
    expect(mockGrantCap).toHaveBeenCalledWith(ADMIN, expect.any(Function), BODY.reason);
    expect(mockExecute.mock.calls[0][2]).toMatchObject({ capCreditGrant: CAP });
  });

  it('passes the gated credit balances to the executor', async () => {
    const creditBalances = { ['b'.repeat(24)]: 1000 };
    mockGate.mockResolvedValueOnce({ pending: null, creditBalances, release: async () => undefined });
    await call({ ...BODY, action: { type: 'adjustCredits', mode: 'set', amount: 1000 } });
    expect(mockExecute).toHaveBeenCalledWith(
      expect.anything(),
      { id: ADMIN.id, selfIds: [ADMIN.id], fullAdmin: true, creditBalances },
      expect.anything()
    );
  });

  describe('blocking email domains', () => {
    const BLOCKING = { ...BODY, action: { type: 'contain', blockEmailDomains: true } };

    it('refuses with 403 when the admin cannot update admin settings', async () => {
      const ability = canEditSettings(false);
      await expect(call(BLOCKING, ADMIN, ability)).rejects.toMatchObject({ statusCode: 403 });
      expect(ability.can).toHaveBeenCalledWith('update', AdminSettings);
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('executes when the admin can update admin settings', async () => {
      const res = await call(BLOCKING, ADMIN, canEditSettings(true));
      expect(res._getStatusCode()).toBe(200);
      expect(mockExecute).toHaveBeenCalledWith(
        expect.objectContaining({ action: { type: 'contain', blockEmailDomains: true } }),
        expect.anything(),
        expect.anything()
      );
    });

    it('does not ask for that permission when the toggle is off', async () => {
      const ability = canEditSettings(false);
      const res = await call(BODY, ADMIN, ability);
      expect(res._getStatusCode()).toBe(200);
      expect(ability.can).not.toHaveBeenCalled();
    });
  });

  it('answers 202 and runs nothing when the batch needs a second admin', async () => {
    const pending = { approvalId: 'd'.repeat(24), status: 'pending', expiresAt: '2026-10-28T00:00:00.000Z' };
    mockGate.mockResolvedValueOnce(pending);
    const res = await call(BODY);
    expect(res._getStatusCode()).toBe(202);
    expect(res._getJSONData()).toEqual(pending);
    expect(mockGate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cohortHash: BODY.cohortHash }));
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('checks the email-domain permission before asking for approval', async () => {
    const blocking = { ...BODY, action: { type: 'contain', blockEmailDomains: true } };
    await expect(call(blocking, ADMIN, canEditSettings(false))).rejects.toMatchObject({ statusCode: 403 });
    expect(mockGate).not.toHaveBeenCalled();
  });

  it('propagates a conflict from execute', async () => {
    mockExecute.mockRejectedValueOnce(Object.assign(new Error('The matching users changed'), { statusCode: 409 }));
    await expect(call(BODY)).rejects.toMatchObject({ statusCode: 409 });
  });
});
