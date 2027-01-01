import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { z } from 'zod';
import { ApiKeyScope, ForbiddenError } from '@bike4mind/common';

const {
  mockUserFindById,
  mockAdminUpdateUser,
  mockUpdateUser,
  mockSessionEnded,
  mockRequireStepUp,
  mockPropagateAccountRisk,
  mockCancelAccountSubscriptions,
  mockRecord,
  mockDeny,
  mockSetThrottleTier,
  mockGradeDetections,
  mockEmailSuspensionNotice,
  mockRequestApproval,
  txnState,
} = vi.hoisted(() => ({
  mockRequestApproval: vi.fn(),
  mockEmailSuspensionNotice: vi.fn(),
  mockGradeDetections: vi.fn(),
  mockSetThrottleTier: vi.fn(),
  mockRecord: vi.fn(),
  mockDeny: vi.fn(),
  mockUserFindById: vi.fn(),
  mockAdminUpdateUser: vi.fn(),
  mockUpdateUser: vi.fn(),
  mockSessionEnded: vi.fn(),
  mockRequireStepUp: vi.fn(),
  mockPropagateAccountRisk: vi.fn(),
  mockCancelAccountSubscriptions: vi.fn(),
  // Records whether a findById read ran inside the change callback, so a test can pin the
  // session-end snapshot to the write's own transaction instead of a stale read before it.
  txnState: { changeRunning: false, snapshotReadInsideChange: undefined as boolean | undefined },
}));
const grantCap = vi.hoisted(() => ({
  received: vi.fn(async (..._args: unknown[]) => 0),
  rows: new Map<string, { recipientId: string; kind: string; amount: number }>(),
  // Whether each reservation was written while the change callback (the write's transaction) was running.
  reservedInChange: [] as boolean[],
}));

// Runs the change and the session-end decision exactly as the real helper does (its transaction
// and revoke are covered in server/auth/endUserSessions.test.ts); a decided end is recorded.
vi.mock('@server/auth/endUserSessions', () => ({
  commitWithSessionEnd: async (
    _req: unknown,
    change: () => Promise<unknown>,
    sessionEndFor: (result: unknown) => unknown
  ) => {
    txnState.changeRunning = true;
    let result: unknown;
    try {
      result = await change();
    } finally {
      txnState.changeRunning = false;
    }
    const end = sessionEndFor(result);
    if (end) await mockSessionEnded(end);
    return result;
  },
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'PUT']?.(req, res),
      {
        use: () => chain,
        put: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.PUT = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));

vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: (req: unknown, res: unknown) => unknown) => fn,
}));

vi.mock('@server/utils/telemetryDeletion', () => ({
  triggerTelemetryDeletion: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/utils/ip', () => ({
  getClientIp: () => '127.0.0.1',
  truncateIp: (ip: string) => ip,
}));

vi.mock('@bike4mind/services', async orig => ({
  adminAuditService: { REDACTED_PLACEHOLDER: '[REDACTED]' },
  userService: {
    // The real block-state rules, so a snapshot missing any block field is caught.
    entersBlockedState: (await orig<typeof import('@bike4mind/services')>()).userService.entersBlockedState,
    accountBlockReasons: (await orig<typeof import('@bike4mind/services')>()).userService.accountBlockReasons,
    entersSuspension: (await orig<typeof import('@bike4mind/services')>()).userService.entersSuspension,
    adminUpdateUser: (...a: unknown[]) => mockAdminUpdateUser(...a),
    adminCreditGrant: (await orig<typeof import('@bike4mind/services')>()).userService.adminCreditGrant,
    MODERATION_UPDATE_FIELDS: (await orig<typeof import('@bike4mind/services')>()).userService.MODERATION_UPDATE_FIELDS,
    setThrottleTier: (...a: unknown[]) => mockSetThrottleTier(...a),
    updateUser: (...a: unknown[]) => mockUpdateUser(...a),
    // Both stand-ins are real allowlists (not passthrough) so the discarded-field
    // detection under test actually exercises Zod's strip-unknown-keys behavior.
    adminUpdateUserSchema: z.object({
      id: z.string(),
      name: z.string().optional(),
      email: z.string().optional(),
      password: z.string().optional(),
      isAdmin: z.boolean().optional(),
      tags: z.array(z.string()).nullable().optional(),
      currentCredits: z.number().optional(),
      creditReason: z.string().optional(),
      creditDelta: z.number().int().optional(),
      roleChangeReason: z.string().optional(),
      password: z.string().nullable().optional(),
      email: z.string().optional(),
      isBanned: z.boolean().optional(),
      isModerated: z.boolean().optional(),
      statusChangeReason: z.string().optional(),
      moderationStatus: z.string().optional(),
      throttleTier: z.enum(['none', 'shadow']).optional(),
      throttleReason: z.string().optional(),
      preferences: z.object({ contextTelemetryLevel: z.enum(['none', 'basic', 'enhanced']).optional() }).optional(),
    }),
    updateUserSchema: z.object({
      name: z.string().optional(),
      role: z.string().optional(),
      password: z.string().nullable().optional(),
      preferences: z.object({ contextTelemetryLevel: z.enum(['none', 'basic', 'enhanced']).optional() }).optional(),
    }),
  },
}));

vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { findBySettingName: vi.fn() },
  realtimeConnectionRepository: { endConnections: vi.fn().mockResolvedValue({ connectionIds: [] }) },
  User: {
    findById: (...a: unknown[]) => {
      const result = mockUserFindById(...a);
      // Mirrors Mongoose's Query: chainable via .select()/.lean(), but also
      // directly awaitable (the handler awaits User.findById(userId) bare in
      // its post-update refetch), so `then` needs to resolve to the same result.
      let projected = result;
      const query = {
        // Applies the projection like Mongo would, so a field dropped from a .select() is absent.
        select: (fields: string) => {
          // A dotted path keeps its top-level field, as a nested projection would.
          const keep = fields.split(' ').map(field => field.split('.')[0]);
          // The session-end snapshot is the only read that asks for every block field; note
          // whether it happened inside the change callback (the transaction) or before it.
          if (
            fields === 'email isBanned suspensionReasonCategory isModerated disputePending moderation organizationId'
          ) {
            txnState.snapshotReadInsideChange = txnState.changeRunning;
          }
          projected =
            result && typeof result === 'object'
              ? Object.fromEntries(Object.entries(result).filter(([key]) => keep.includes(key)))
              : result;
          return query;
        },
        lean: () => Promise.resolve(projected),
        then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          Promise.resolve(result).then(onFulfilled, onRejected),
      };
      return query;
    },
  },
  userRepository: {},
  friendshipRepository: {},
  creditTransactionRepository: {},
  Organization: {},
  withTransaction: (fn: () => unknown) => fn(),
  // Leaves the change callback for the duration of fn, as the real helper leaves its transaction.
  outsideTransaction: async (fn: () => Promise<unknown>) => {
    const inChange = txnState.changeRunning;
    txnState.changeRunning = false;
    try {
      return await fn();
    } finally {
      txnState.changeRunning = inChange;
    }
  },
  TelemetryAuditLogModel: { create: vi.fn().mockResolvedValue(undefined) },
  // The real grant cap (server/admin/creditGrants/tierCap.ts) runs over these.
  adminAuditLogRepository: { sumCreditsGrantedTo: (...a: unknown[]) => grantCap.received(...a) },
  adminGateReservationRepository: {
    reserve: async (recipientId: string, kind: string, amount: number) => {
      grantCap.reservedInChange.push(txnState.changeRunning);
      const id = String(grantCap.rows.size + 1);
      grantCap.rows.set(id, { recipientId, kind, amount });
      return id;
    },
    sumReserved: async (recipientId: string, kind: string) =>
      [...grantCap.rows.values()]
        .filter(row => row.recipientId === recipientId && row.kind === kind)
        .reduce((total, row) => total + row.amount, 0),
    release: async (id: string) => void grantCap.rows.delete(id),
  },
}));
vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  userRepository: (await import('@bike4mind/database')).userRepository,
}));

// parseAdminActionReason and isSameUserId stay real so the 400s are the route's own.
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: (...a: unknown[]) => mockRecord(...a),
  requestAuditWriter: (req: unknown) => (input: unknown) => mockRecord(req, input),
  denySelfAdminAction: (...a: unknown[]) => mockDeny(...a),
}));

// The gate's own behaviour is covered in server/auth/stepUp.test.ts; here only where it applies.
const mockRescope = vi.hoisted(() => vi.fn(async (_ids: string[], _logger?: unknown) => undefined));
vi.mock('@server/websocket/rescopeUserSubscriptions', () => ({ rescopeUserSubscriptions: mockRescope }));
vi.mock('@server/auth/stepUp', () => ({ requireStepUp: mockRequireStepUp }));
vi.mock('@server/admin/approvals/service', () => ({
  requestApproval: mockRequestApproval,
  getApprovalPolicy: vi.fn(),
}));
// The setting gate and the mail are covered in server/users/suspensionNoticeEmail.test.ts; here only the call.
vi.mock('@server/users/suspensionNoticeEmail', () => ({ emailSuspensionNoticeIfEnabled: mockEmailSuspensionNotice }));
vi.mock('@bike4mind/server-utils/billing/linkedAccounts', () => ({ propagateAccountRisk: mockPropagateAccountRisk }));
// Grading rules are covered in server/admin/shadowDetectionStatusVerdicts.test.ts; here only the call.
vi.mock('@server/admin/shadowDetectionStatusVerdicts', () => ({
  gradeDetectionsForStatusChange: mockGradeDetections,
}));
// The audit-entry builder stays real so the test pins what the admin log records.
vi.mock('@bike4mind/server-utils/billing/cancelAccountSubscriptions', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/billing/cancelAccountSubscriptions')>()),
  cancelAccountSubscriptions: mockCancelAccountSubscriptions,
}));

import { adminSettingsRepository } from '@bike4mind/database';
import { triggerTelemetryDeletion } from '@server/utils/telemetryDeletion';
import handler from '../update';

const run = ({
  user,
  userId = 'u1',
  body = {},
  apiKeyInfo,
}: {
  user?: unknown;
  userId?: string;
  body?: Record<string, unknown>;
  apiKeyInfo?: unknown;
} = {}) => {
  const { req, res } = createMocks({ method: 'PUT', query: { id: userId }, body });
  if (user) (req as Record<string, unknown>).user = user;
  if (apiKeyInfo) (req as Record<string, unknown>).apiKeyInfo = apiKeyInfo;
  (req as Record<string, unknown>).logger = { updateMetadata: vi.fn() };
  return { res, promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res) };
};

const ADMIN = { id: 'admin1', isAdmin: true };
// Fake id.
const APPROVER_ID = 'a00000000000000000000001';

beforeEach(() => {
  // Default: a plain truthy user doc, standing in for whatever findById was called
  // for (the audit target read, the post-update refetch, or both). Individual tests
  // override this with mockReturnValue when the returned shape matters.
  mockUserFindById.mockReset().mockReturnValue({ id: 'u1', name: 'Existing Name' });
  mockAdminUpdateUser.mockReset().mockResolvedValue({ user: undefined, creditAdjustment: undefined });
  mockRecord.mockReset().mockResolvedValue(null);
  mockRequestApproval.mockReset();
  mockDeny.mockReset().mockImplementation(async () => {
    throw new ForbiddenError('Admins cannot perform this action on their own account.');
  });
  mockUpdateUser.mockReset().mockResolvedValue(undefined);
  mockSetThrottleTier.mockReset().mockResolvedValue({ changed: true, before: 'none', after: 'shadow' });
  mockSessionEnded.mockReset().mockResolvedValue(undefined);
  mockGradeDetections.mockReset().mockResolvedValue([]);
  txnState.changeRunning = false;
  txnState.snapshotReadInsideChange = undefined;
  mockRequireStepUp.mockReset().mockResolvedValue(undefined);
  mockRescope.mockClear();
  mockPropagateAccountRisk.mockReset().mockResolvedValue({ locked: [], review: [] });
  mockCancelAccountSubscriptions.mockReset().mockResolvedValue({ canceled: [], failed: [] });
  grantCap.received.mockReset().mockResolvedValue(0);
  grantCap.rows.clear();
  grantCap.reservedInChange = [];
});

describe('PUT /api/users/:id/update - admin grant cap', () => {
  const REASON = 'Enterprise pilot onboarding grant';
  // This route is for full admins only, who hold credits:approve_self_grant, so they grant others up to 500,000.
  const APPROVER = { id: APPROVER_ID, isAdmin: true };
  // An impersonated session is held to the 100,000 limit; approval above it.
  const STANDARD_ADMIN = { ...ADMIN, impersonatedBy: 'admin2' };
  const recipient = (currentCredits = 0) => ({ id: 'other-user', name: 'Other', isAdmin: false, currentCredits });
  const grant = (user: unknown, body: Record<string, unknown>) =>
    run({ user, userId: 'other-user', body: { creditReason: REASON, ...body } });
  const deniedEntries = () => mockRecord.mock.calls.filter(([, input]) => input.action === 'user.credits.denied');
  const PENDING = { approvalId: 'approval1', status: 'pending', expiresAt: new Date(0) };
  type Deps = { confirmCreditGrant?: (credits: number) => Promise<void> };

  it('runs a grant up to 100,000 at once, holding it against the recipient until the write settles', async () => {
    mockUserFindById.mockReturnValue(recipient());
    let heldDuringWrite: unknown[] = [];
    mockAdminUpdateUser.mockImplementation(async () => {
      heldDuringWrite = [...grantCap.rows.values()];
      return { user: recipient(100_000), creditAdjustment: undefined };
    });

    const { res, promise } = grant(STANDARD_ADMIN, { creditDelta: 100_000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(heldDuringWrite).toEqual([{ recipientId: 'other-user', kind: 'recipientCredits', amount: 100_000 }]);
    expect(grantCap.rows.size).toBe(0);
    expect(deniedEntries()).toHaveLength(0);
  });

  it('refuses a grant past 100,000 without the typed phrase, stating what runs now and writing nothing', async () => {
    mockUserFindById.mockReturnValue(recipient());
    grantCap.received.mockResolvedValue(30_000);

    await expect(grant(STANDARD_ADMIN, { creditDelta: 80_000 }).promise).rejects.toMatchObject({
      statusCode: 403,
      message:
        "This user has received 30,000 admin-granted credits in the last 24 hours. Above 100,000 the whole grant needs another admin's approval: type the confirmation and give a reason to submit it, or grant up to 70,000 now.",
      additionalInfo: { code: 'admin_grant_limit', reason: 'confirmation_required', remainingCredits: 70_000 },
    });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    expect(mockRequestApproval).not.toHaveBeenCalled();
    // Asking for the phrase is the dialog's round trip, not a refused grant.
    expect(deniedEntries()).toHaveLength(0);
    expect(grantCap.rows.size).toBe(0);
  });

  it('turns the whole grant past 100,000 into one approval request for an impersonated session', async () => {
    mockUserFindById.mockReturnValue(recipient());
    mockRequestApproval.mockResolvedValue(PENDING);

    const { res, promise } = grant(STANDARD_ADMIN, { creditDelta: 150_000, confirmLargeGrant: true });
    await promise;

    expect(res._getStatusCode()).toBe(202);
    expect(mockRequestApproval).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.credits.grant',
        params: { userId: 'other-user', creditDelta: 150_000, creditReason: REASON },
        reason: REASON,
        requiredPermission: 'credits:approve_self_grant',
        requiresFullAdmin: false,
      })
    );
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    expect(grantCap.rows.size).toBe(0);
  });

  it('refuses a grant that needs approval sent with other changes', async () => {
    mockUserFindById.mockReturnValue(recipient());
    await expect(
      grant(STANDARD_ADMIN, { name: 'Renamed', creditDelta: 150_000, confirmLargeGrant: true }).promise
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'A credit grant that needs approval must be sent on its own. Also sent: name',
    });
    expect(mockRequestApproval).not.toHaveBeenCalled();
  });

  it('counts an absolute currentCredits as new minus old balance', async () => {
    mockUserFindById.mockReturnValue(recipient(100_000));

    await expect(grant(STANDARD_ADMIN, { currentCredits: 200_001 }).promise).rejects.toMatchObject({ statusCode: 403 });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();

    const allowed = grant(STANDARD_ADMIN, { currentCredits: 200_000 });
    await allowed.promise;
    expect(allowed.res._getStatusCode()).toBe(200);
  });

  it.each([['yes'], [1], [null]])('rejects a confirmLargeGrant of %j before any read or write', async value => {
    mockUserFindById.mockReturnValue(recipient());
    await expect(grant(APPROVER, { creditDelta: 300_000, confirmLargeGrant: value }).promise).rejects.toMatchObject({
      statusCode: 400,
      message: 'confirmLargeGrant must be true or false.',
    });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    expect(grantCap.rows.size).toBe(0);
  });

  describe('a Super Admin', () => {
    it('grants another user up to 500,000 at once with the phrase and a reason', async () => {
      mockUserFindById.mockReturnValue(recipient());
      const { res, promise } = grant(APPROVER, { creditDelta: 300_000, confirmLargeGrant: true });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(mockAdminUpdateUser).toHaveBeenCalled();
    });

    it('is refused past 100,000 without the phrase, or with it but no reason', async () => {
      mockUserFindById.mockReturnValue(recipient());
      await expect(grant(APPROVER, { creditDelta: 300_000 }).promise).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('needs the typed confirmation and a reason'),
      });
      await expect(
        run({ user: APPROVER, userId: 'other-user', body: { creditDelta: 300_000, confirmLargeGrant: true } }).promise
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });

    it('is never let past 500,000 in 24 hours', async () => {
      mockUserFindById.mockReturnValue(recipient());
      grantCap.received.mockResolvedValue(300_000);

      await expect(grant(APPROVER, { creditDelta: 200_001, confirmLargeGrant: true }).promise).rejects.toMatchObject({
        statusCode: 403,
        message:
          'This user has received 300,000 admin-granted credits in the last 24 hours. No grant can take it above 500,000 in 24 hours, approved or not, so at most 200,000 more can be granted.',
      });
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });

    it('is held to 100,000 while impersonating', async () => {
      mockUserFindById.mockReturnValue(recipient());
      mockRequestApproval.mockResolvedValue(PENDING);
      const impersonated = { ...APPROVER, impersonatedBy: 'admin2' };

      const { res, promise } = grant(impersonated, { creditDelta: 300_000, confirmLargeGrant: true });
      await promise;

      expect(res._getStatusCode()).toBe(202);
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });
  });

  describe('a balance that moved before the write', () => {
    it('re-runs the cap on the grant the in-transaction balance makes, holding the larger figure', async () => {
      mockUserFindById.mockReturnValue(recipient(100_000));
      let heldDuringWrite: unknown[] = [];
      mockAdminUpdateUser.mockImplementation(async (_actor: unknown, _body: unknown, deps: Deps) => {
        // Spend took the balance from 100,000 to 60,000, so Set to 150,000 now grants 90,000.
        await deps.confirmCreditGrant?.(90_000);
        heldDuringWrite = [...grantCap.rows.values()];
        return { user: recipient(150_000), creditAdjustment: undefined };
      });

      const { res, promise } = grant(STANDARD_ADMIN, { currentCredits: 150_000 });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(heldDuringWrite).toEqual([{ recipientId: 'other-user', kind: 'recipientCredits', amount: 90_000 }]);
      expect(grantCap.rows.size).toBe(0);
    });

    it('refuses when that grant would need approval, which a write in progress cannot ask for', async () => {
      mockUserFindById.mockReturnValue(recipient(100_000));
      mockAdminUpdateUser.mockImplementation(async (_actor: unknown, _body: unknown, deps: Deps) => {
        await deps.confirmCreditGrant?.(130_000);
        return { user: recipient(150_000), creditAdjustment: undefined };
      });

      await expect(grant(STANDARD_ADMIN, { currentCredits: 150_000 }).promise).rejects.toMatchObject({
        statusCode: 403,
        additionalInfo: { reason: 'approval_unavailable' },
      });
      expect(grantCap.rows.size).toBe(0);
    });

    it('reserves the raised grant outside the write transaction, so concurrent grants see it at once', async () => {
      mockUserFindById.mockReturnValue(recipient(100_000));
      mockAdminUpdateUser.mockImplementation(async (_actor: unknown, _body: unknown, deps: Deps) => {
        await deps.confirmCreditGrant?.(90_000);
        return { user: recipient(150_000), creditAdjustment: undefined };
      });

      await grant(STANDARD_ADMIN, { currentCredits: 150_000 }).promise;

      // The first hold is taken before the change runs, the raised one during it.
      expect(grantCap.reservedInChange).toEqual([false, false]);
    });

    it('writes the refusal audit outside the write transaction, so its rollback keeps the entry', async () => {
      mockUserFindById.mockReturnValue(recipient(100_000));
      let deniedInChange: boolean | undefined;
      mockRecord.mockImplementation(async (_req: unknown, input: { action: string }) => {
        if (input.action === 'user.credits.denied') deniedInChange = txnState.changeRunning;
      });
      mockAdminUpdateUser.mockImplementation(async (_actor: unknown, _body: unknown, deps: Deps) => {
        await deps.confirmCreditGrant?.(130_000);
        return { user: recipient(150_000), creditAdjustment: undefined };
      });

      await expect(grant(STANDARD_ADMIN, { currentCredits: 150_000 }).promise).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(deniedInChange).toBe(false);
    });

    it('keeps the raised hold through a retried transaction, which confirms the same grant again', async () => {
      mockUserFindById.mockReturnValue(recipient(100_000));
      let heldOnRetry: unknown[] = [];
      mockAdminUpdateUser.mockImplementation(async (_actor: unknown, _body: unknown, deps: Deps) => {
        await deps.confirmCreditGrant?.(90_000);
        // A transient-error retry runs the callback again; the hold was never part of the rolled-back attempt.
        await deps.confirmCreditGrant?.(90_000);
        heldOnRetry = [...grantCap.rows.values()];
        return { user: recipient(150_000), creditAdjustment: undefined };
      });

      await grant(STANDARD_ADMIN, { currentCredits: 150_000 }).promise;

      expect(heldOnRetry).toEqual([{ recipientId: 'other-user', kind: 'recipientCredits', amount: 90_000 }]);
      expect(grantCap.reservedInChange).toHaveLength(2);
      expect(grantCap.rows.size).toBe(0);
    });
  });

  it('checks every reason before reserving, so a 400 leaves no hold on the recipient', async () => {
    mockUserFindById.mockReturnValue(recipient());

    await expect(grant(STANDARD_ADMIN, { creditDelta: 100_000, throttleTier: 'shadow' }).promise).rejects.toMatchObject(
      {
        statusCode: 400,
      }
    );
    expect(grantCap.reservedInChange).toEqual([]);
    expect(grantCap.rows.size).toBe(0);
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it.each([
    ['a negative creditDelta', { creditDelta: -900_000 }, 1_000_000],
    ['a currentCredits below the balance', { currentCredits: 0 }, 1_000_000],
  ])('never refuses a deduction: %s', async (_label, body, balance) => {
    mockUserFindById.mockReturnValue(recipient(balance));
    grantCap.received.mockResolvedValue(10_000_000);

    const { res, promise } = grant(STANDARD_ADMIN, body);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(grantCap.received).not.toHaveBeenCalled();
  });

  it('releases the hold when the write fails', async () => {
    mockUserFindById.mockReturnValue(recipient());
    mockAdminUpdateUser.mockRejectedValue(new Error('write failed'));

    await expect(grant(STANDARD_ADMIN, { creditDelta: 1000 }).promise).rejects.toThrow('write failed');
    expect(grantCap.rows.size).toBe(0);
  });

  describe('a grant to the admin own account', () => {
    const own = (user: { id: string }, body: Record<string, unknown>) =>
      run({ user, userId: user.id, body: { creditReason: REASON, ...body } });

    it('runs a self-grant of 100,000 at once, flagged and held against the admin until the write settles', async () => {
      mockUserFindById.mockReturnValue({ ...recipient(), id: ADMIN.id });
      let heldDuringWrite: unknown[] = [];
      mockAdminUpdateUser.mockImplementation(async () => {
        heldDuringWrite = [...grantCap.rows.values()];
        return { user: { ...recipient(100_000), id: ADMIN.id }, creditAdjustment: undefined };
      });

      const { res, promise } = own(ADMIN, { creditDelta: 100_000 });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(heldDuringWrite).toEqual([{ recipientId: ADMIN.id, kind: 'recipientCredits', amount: 100_000 }]);
      expect(grantCap.rows.size).toBe(0);
    });

    it('needs the phrase for a self-grant of 100,001, then queues it whole for another approver', async () => {
      mockUserFindById.mockReturnValue({ ...recipient(), id: ADMIN.id });
      mockRequestApproval.mockResolvedValue(PENDING);

      await expect(own(ADMIN, { creditDelta: 100_001 }).promise).rejects.toMatchObject({
        statusCode: 403,
        additionalInfo: { reason: 'confirmation_required' },
      });
      const { res, promise } = own(ADMIN, { creditDelta: 100_001, confirmLargeGrant: true });
      await promise;

      expect(res._getStatusCode()).toBe(202);
      expect(mockRequestApproval).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.credits.self_grant',
          params: { userId: ADMIN.id, creditDelta: 100_001, creditReason: REASON },
          requiredPermission: 'credits:approve_self_grant',
          requiresFullAdmin: false,
        })
      );
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
      expect(grantCap.rows.size).toBe(0);
    });

    it('queues an approver self-grant of 150,000, which their own limit does not cover', async () => {
      mockUserFindById.mockReturnValue({ ...recipient(), id: APPROVER_ID });
      mockRequestApproval.mockResolvedValue(PENDING);

      const { res, promise } = own(APPROVER, { creditDelta: 150_000, confirmLargeGrant: true });
      await promise;

      expect(res._getStatusCode()).toBe(202);
      expect(mockRequestApproval).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.credits.self_grant', requiredPermission: 'credits:approve_self_grant' })
      );
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });

    it('does not let credits:self_grant raise the limit: a self-grant of 150,000 goes for approval', async () => {
      const holder = { id: APPROVER_ID, isAdmin: true, adminPermissions: ['credits:self_grant'] };
      mockUserFindById.mockReturnValue({ ...recipient(), id: APPROVER_ID });
      mockRequestApproval.mockResolvedValue(PENDING);

      const { res, promise } = own(holder, { creditDelta: 150_000, confirmLargeGrant: true });
      await promise;

      expect(res._getStatusCode()).toBe(202);
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });
  });
});

describe('PUT /api/users/:id/update - changing your own password', () => {
  const SELF = { id: 'u1', isAdmin: false };
  const stepUpRequired = Object.assign(new ForbiddenError('Recent verification required'), {
    additionalInfo: { code: 'step_up_required' },
  });

  it('requires recent verification and does not write without it', async () => {
    mockRequireStepUp.mockRejectedValue(stepUpRequired);
    const { promise } = run({ user: SELF, userId: 'u1', body: { password: 'new-password' } });
    await expect(promise).rejects.toBe(stepUpRequired);
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  // applyBaseUserUpdates hashes '' as a real password, so the gate must not use a truthiness check.
  it('gates an empty-string password too', async () => {
    mockRequireStepUp.mockRejectedValue(stepUpRequired);
    const { promise } = run({ user: SELF, userId: 'u1', body: { password: '' } });
    await expect(promise).rejects.toBe(stepUpRequired);
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it('refuses an empty-string password from an API key outright', async () => {
    const { promise } = run({
      user: SELF,
      userId: 'u1',
      body: { password: '' },
      apiKeyInfo: { scopes: [ApiKeyScope.ADMIN] },
    });
    await expect(promise).rejects.toMatchObject({ statusCode: 403 });
    expect(mockRequireStepUp).not.toHaveBeenCalled();
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it('writes once recently verified', async () => {
    const { res, promise } = run({ user: SELF, userId: 'u1', body: { password: 'new-password' } });
    await promise;
    expect(mockRequireStepUp).toHaveBeenCalledTimes(1);
    expect(res._getStatusCode()).toBe(200);
    expect(mockUpdateUser).toHaveBeenCalledTimes(1);
  });

  it('gates an admin changing their own password too', async () => {
    mockRequireStepUp.mockRejectedValue(stepUpRequired);
    const { promise } = run({ user: ADMIN, userId: ADMIN.id, body: { password: 'new-password' } });
    await expect(promise).rejects.toBe(stepUpRequired);
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('refuses a password from an API key outright', async () => {
    const { promise } = run({
      user: SELF,
      userId: 'u1',
      body: { password: 'new-password' },
      apiKeyInfo: { scopes: [ApiKeyScope.ADMIN] },
    });
    await expect(promise).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockRequireStepUp).not.toHaveBeenCalled();
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it('treats an upper-case form of your own id as yourself', async () => {
    const ownId = '65a1b2c3d4e5f6a7b8c9d0e1';
    mockRequireStepUp.mockRejectedValue(stepUpRequired);
    const { promise } = run({
      user: { ...ADMIN, id: ownId },
      userId: ownId.toUpperCase(),
      body: { password: 'new-password' },
    });
    await expect(promise).rejects.toMatchObject({ statusCode: 403, additionalInfo: { code: 'step_up_required' } });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('gates an admin changing their own email, and writes once recently verified', async () => {
    mockRequireStepUp.mockRejectedValueOnce(stepUpRequired);
    const blocked = run({ user: ADMIN, userId: ADMIN.id, body: { email: 'new@example.com' } });
    await expect(blocked.promise).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { code: 'step_up_required' },
    });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();

    const allowed = run({ user: ADMIN, userId: ADMIN.id, body: { email: 'new@example.com' } });
    await allowed.promise;
    expect(allowed.res._getStatusCode()).toBe(200);
    expect(mockRequireStepUp).toHaveBeenCalledTimes(2);
    expect(mockAdminUpdateUser).toHaveBeenCalledTimes(1);
  });

  it('refuses an admin changing their own email with an API key', async () => {
    const { promise } = run({
      user: ADMIN,
      userId: ADMIN.id,
      body: { email: 'new@example.com' },
      apiKeyInfo: { scopes: [ApiKeyScope.ADMIN] },
    });
    await expect(promise).rejects.toMatchObject({ statusCode: 403 });
    expect(mockRequireStepUp).not.toHaveBeenCalled();
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('leaves updates without a password ungated', async () => {
    await run({ user: SELF, userId: 'u1', body: { name: 'New' } }).promise;
    await run({ user: SELF, userId: 'u1', body: { password: null } }).promise;
    expect(mockRequireStepUp).not.toHaveBeenCalled();
  });
});

describe("PUT /api/users/:id/update - an admin changing another user's credentials", () => {
  const stepUpRequired = Object.assign(new ForbiddenError('Recent verification required'), {
    additionalInfo: { code: 'step_up_required' },
  });
  const API_KEY = { keyId: 'k1', scopes: [ApiKeyScope.ADMIN] };
  const gatedBodies: Array<[string, Record<string, unknown>]> = [
    ['password', { password: 'reset-value' }],
    ['email', { email: 'other@example.com' }],
  ];

  it.each(gatedBodies)('requires recent verification for %s and does not write without it', async (_label, body) => {
    mockRequireStepUp.mockRejectedValue(stepUpRequired);
    const { promise } = run({ user: ADMIN, userId: 'other-user', body });
    await expect(promise).rejects.toMatchObject({ statusCode: 403, additionalInfo: { code: 'step_up_required' } });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it.each(gatedBodies)('writes %s once recently verified', async (_label, body) => {
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body });
    await promise;
    expect(mockRequireStepUp).toHaveBeenCalledTimes(1);
    expect(res._getStatusCode()).toBe(200);
    expect(mockAdminUpdateUser).toHaveBeenCalledTimes(1);
  });

  it.each(gatedBodies)('refuses %s from an API key before any write', async (_label, body) => {
    const { promise } = run({ user: ADMIN, userId: 'other-user', body, apiKeyInfo: API_KEY });
    await expect(promise).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/signed-in session/),
    });
    expect(mockRequireStepUp).not.toHaveBeenCalled();
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it.each([
    ['a ban', { isBanned: true, statusChangeReason: 'Repeated abuse reports' }],
    ['an unrelated field', { name: 'Renamed' }],
  ])('leaves %s ungated, including with an API key', async (_label, body) => {
    mockUserFindById.mockReturnValue({ id: 'other-user', isAdmin: true });
    await run({ user: ADMIN, userId: 'other-user', body }).promise;
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body, apiKeyInfo: API_KEY });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockRequireStepUp).not.toHaveBeenCalled();
    expect(mockAdminUpdateUser).toHaveBeenCalledTimes(2);
  });
});

describe('PUT /api/users/:id/update - the Super Admin role lives on its own route', () => {
  it.each([
    ['a grant', { isAdmin: true, roleChangeReason: 'Promoted to run support' }],
    ['a revoke', { isAdmin: false, roleChangeReason: 'Left the company' }],
    ['an unchanged flag resent with other fields', { isAdmin: true, name: 'Renamed' }],
    ['a stray role reason', { roleChangeReason: 'Left the company', name: 'Renamed' }],
  ])('answers 400 to %s and writes nothing', async (_label, body) => {
    mockUserFindById.mockReturnValue({ isAdmin: true });
    const { promise } = run({ user: ADMIN, userId: 'other-user', body });

    await expect(promise).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/\/role/) });
    expect(mockRequireStepUp).not.toHaveBeenCalled();
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('refuses an admin sending isAdmin for their own account the same way, with no denied entry', async () => {
    const { promise } = run({ user: ADMIN, userId: ADMIN.id, body: { isAdmin: false } });

    await expect(promise).rejects.toMatchObject({ statusCode: 400 });
    expect(mockDeny).not.toHaveBeenCalled();
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });
});

describe('PUT /api/users/:id/update - admin branch requires the admin scope', () => {
  // The route cannot declare `requiredScopes`: it is also every ordinary user's own
  // profile update. So the gate sits on the admin branch, which writes credits,
  // roles and email.
  it('403s an api-key caller without admin:* on the admin branch', async () => {
    const { promise } = run({
      user: ADMIN,
      userId: 'someone-else',
      body: { currentCredits: 999999 },
      apiKeyInfo: { keyId: 'k1', scopes: [ApiKeyScope.AI_CHAT] },
    });
    // Thrown, not written: baseApi is stubbed here, and its real errorHandler is what renders
    // the shared envelope (name, error, request_id) around this additionalInfo.
    const error = await promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(error).toMatchObject({ statusCode: 403, additionalInfo: { required_scopes: [ApiKeyScope.ADMIN] } });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('admits an api-key caller that holds admin:*', async () => {
    const { promise } = run({
      user: ADMIN,
      userId: 'someone-else',
      body: { currentCredits: 10, creditReason: 'Goodwill credit' },
      apiKeyInfo: { keyId: 'k1', scopes: [ApiKeyScope.ADMIN] },
    });
    await promise;

    expect(mockAdminUpdateUser).toHaveBeenCalled();
  });

  it('leaves JWT admins alone - no apiKeyInfo means no scope gate', async () => {
    const { promise } = run({
      user: ADMIN,
      userId: 'someone-else',
      body: { currentCredits: 10, creditReason: 'Goodwill credit' },
    });
    await promise;

    expect(mockAdminUpdateUser).toHaveBeenCalled();
  });
});

describe('PUT /api/users/:id/update - setting a balance to zero', () => {
  it('forwards currentCredits: 0 with its reason when the target holds credits', async () => {
    mockUserFindById.mockReturnValue({ id: 'u1', currentCredits: 100 });
    const { promise } = run({
      user: ADMIN,
      userId: 'u1',
      body: { currentCredits: 0, creditReason: 'Zeroed after abuse review' },
    });
    await promise;

    expect(mockAdminUpdateUser).toHaveBeenCalledWith(
      ADMIN.id,
      expect.objectContaining({ currentCredits: 0, creditReason: 'Zeroed after abuse review' }),
      expect.anything()
    );
  });

  it('drops currentCredits: 0 when the balance is already zero, so no reason is demanded', async () => {
    mockUserFindById.mockReturnValue({ id: 'u1', currentCredits: 0 });
    const { promise } = run({ user: ADMIN, userId: 'u1', body: { currentCredits: 0 } });
    await promise;

    const params = mockAdminUpdateUser.mock.calls[0][1] as Record<string, unknown>;
    expect(params.currentCredits).toBeUndefined();
  });

  it('rejects a zero balance change without a reason', async () => {
    mockUserFindById.mockReturnValue({ id: 'u1', currentCredits: 100 });
    const { promise } = run({ user: ADMIN, userId: 'u1', body: { currentCredits: 0 } });

    await expect(promise).rejects.toMatchObject({ statusCode: 400 });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });
});

describe('PUT /api/users/:id/update - admin unknown-field discard', () => {
  it('reports unknown fields instead of silently dropping them', async () => {
    const { res, promise } = run({
      user: ADMIN,
      userId: 'other-user',
      body: { name: 'Renamed', adminNote: 'comped', nickname: 'Bob' },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const json = res._getJSONData();
    expect(json.ignoredFields).toEqual(expect.arrayContaining(['adminNote', 'nickname']));
    expect(json.ignoredFields).toHaveLength(2);

    const [, calledBody] = mockAdminUpdateUser.mock.calls[0];
    expect(calledBody).toEqual({ id: 'other-user', name: 'Renamed' });
  });

  it('rejects a credit change whose reason was misnamed adminNote, instead of dropping it', async () => {
    // `adminNote` is a misnaming of the intended field, `creditReason`.
    // It parses away, so the reason check now turns it into a 400.
    const { promise } = run({ user: ADMIN, userId: 'other-user', body: { currentCredits: 500, adminNote: 'comped' } });

    await expect(promise).rejects.toMatchObject({ statusCode: 400 });
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('omits ignoredFields entirely when every submitted key is allowed', async () => {
    const { res, promise } = run({
      user: ADMIN,
      userId: 'other-user',
      body: { currentCredits: 500, creditReason: 'comped' },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().ignoredFields).toBeUndefined();
  });

  it('does not count the route-param id as an ignored field when the body also carries one', async () => {
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: { id: 'spoofed', name: 'New Name' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().ignoredFields).toBeUndefined();
    // The route param still wins over the body's id.
    const [, calledBody] = mockAdminUpdateUser.mock.calls[0];
    expect(calledBody).toEqual({ id: 'other-user', name: 'New Name' });
  });

  it('returns a null body, not a bare { ignoredFields } object, when the user row is gone by the refetch', async () => {
    mockUserFindById.mockReturnValueOnce({ id: 'other-user', name: 'Existing Name' }).mockReturnValue(null);
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: { name: 'New Name', adminNote: 'x' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toBeNull();
  });
});

describe('PUT /api/users/:id/update - self-service admin-only field discard', () => {
  const SELF = { id: 'u1', isAdmin: false };

  it('reports discarded admin-only fields instead of silently dropping them', async () => {
    const { res, promise } = run({
      user: SELF,
      userId: SELF.id,
      body: { name: 'New Name', creditDelta: 500, tags: ['vip'], isAdmin: true },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const json = res._getJSONData();
    expect(json.ignoredFields).toEqual(expect.arrayContaining(['creditDelta', 'tags', 'isAdmin']));
    expect(json.ignoredFields).toHaveLength(3);

    // The privileged fields never reach the service layer.
    expect(mockUpdateUser).toHaveBeenCalledWith(
      SELF.id,
      expect.not.objectContaining({ creditDelta: 500, tags: ['vip'], isAdmin: true }),
      expect.anything()
    );
    const [, calledBody] = mockUpdateUser.mock.calls[0];
    expect(calledBody).toEqual({ name: 'New Name' });
  });

  it('omits ignoredFields entirely when every submitted key is allowed', async () => {
    const { res, promise } = run({ user: SELF, userId: SELF.id, body: { name: 'New Name' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const json = res._getJSONData();
    expect(json.ignoredFields).toBeUndefined();
    expect(mockUpdateUser).toHaveBeenCalledWith(SELF.id, { name: 'New Name' }, expect.anything());
  });

  it('hands the self-service update the admin settings that decide a reserved username', async () => {
    const { promise } = run({ user: SELF, userId: SELF.id, body: { name: 'New Name' } });
    await promise;

    expect(mockUpdateUser).toHaveBeenCalledWith(
      SELF.id,
      { name: 'New Name' },
      { db: expect.objectContaining({ adminSettings: adminSettingsRepository }) }
    );
  });

  it('reports an empty-body update with no admin-only fields sent as having none ignored', async () => {
    const { res, promise } = run({ user: SELF, userId: SELF.id, body: {} });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().ignoredFields).toBeUndefined();
  });

  it('returns a null body, not a bare { ignoredFields } object, when the user row is gone by the refetch', async () => {
    mockUserFindById.mockReturnValue(null);
    const { res, promise } = run({
      user: SELF,
      userId: SELF.id,
      body: { name: 'New Name', isAdmin: true },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toBeNull();
  });
});

describe('PUT /api/users/:id/update - real allowlist binds the ignoredFields guarantee', () => {
  it('does not list creditDelta, tags, or isAdmin in the real self-service allowlist', async () => {
    // Bypasses the module-level @bike4mind/services mock (which stands in a
    // two-key schema for the handler tests above) to load the actual schema
    // that ships in production. If any of these three fields were ever added
    // to it, this assertion would fail before the protection in issue #2838
    // silently disappeared.
    const { userService } = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
    const allowedKeys = new Set(Object.keys(userService.updateUserSchema.shape));

    expect(allowedKeys.has('creditDelta')).toBe(false);
    expect(allowedKeys.has('tags')).toBe(false);
    expect(allowedKeys.has('isAdmin')).toBe(false);

    // Reproduces update.ts's own ignoredFields computation against the real
    // allowlist, so this test breaks the same way the handler would if one of
    // these fields were ever added to updateUserSchema.
    const submitted = { name: 'New Name', creditDelta: 500, tags: ['vip'], isAdmin: true };
    const ignoredFields = Object.keys(submitted).filter(key => !allowedKeys.has(key));
    expect(ignoredFields).toEqual(expect.arrayContaining(['creditDelta', 'tags', 'isAdmin']));
    expect(ignoredFields).toHaveLength(3);
  });

  it('strips unknown keys from the real admin allowlist, so the handler has something to report', async () => {
    const { userService } = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
    const allowedKeys = new Set(Object.keys(userService.adminUpdateUserSchema.shape));

    // The credit-adjustment reason is `creditReason`; `adminNote` is the name that
    // was mistakenly sent once and dropped. If the schema ever gained a passthrough
    // or a catch-all, this would stop holding and the handler would report nothing.
    expect(allowedKeys.has('creditReason')).toBe(true);
    expect(allowedKeys.has('adminNote')).toBe(false);

    const parsed = userService.adminUpdateUserSchema.parse({ id: 'u1', currentCredits: 500, adminNote: 'comped' });
    expect(parsed).not.toHaveProperty('adminNote');
  });
});

describe('PUT /api/users/:id/update - ends sessions on credential and account-state changes', () => {
  const SELF = { id: 'u1', isAdmin: false };
  const BEFORE = { id: 'target', email: 'old@example.com', isBanned: false, disputePending: false };

  /** The pre-update snapshot (findById) and the user as adminUpdateUser wrote it. */
  function adminEdit(before: object, written: object) {
    mockUserFindById.mockReturnValue(before);
    mockAdminUpdateUser.mockResolvedValue({ user: written, creditAdjustment: undefined });
  }

  it("rescopes the target's live subscriptions when an admin moves them to another organization", async () => {
    adminEdit({ ...BEFORE, organizationId: 'org-a' }, { ...BEFORE, organizationId: 'org-b' });
    await run({ user: ADMIN, userId: 'target', body: { organizationId: 'org-b' } }).promise;
    expect(mockRescope).toHaveBeenCalledExactlyOnceWith(['target'], expect.anything());
  });

  it('does not rescope when the organization is unchanged', async () => {
    adminEdit({ ...BEFORE, organizationId: 'org-a' }, { ...BEFORE, organizationId: 'org-a', name: 'New' });
    await run({ user: ADMIN, userId: 'target', body: { name: 'New' } }).promise;
    expect(mockRescope).not.toHaveBeenCalled();
  });

  it('signs the user out everywhere after a self-service password change', async () => {
    const { promise } = run({ user: SELF, userId: 'u1', body: { password: 'n3w-Passw0rd!' } });
    await promise;

    expect(mockSessionEnded).toHaveBeenCalledTimes(1);
    expect(mockSessionEnded).toHaveBeenCalledWith({ userId: 'u1', reason: 'password_changed' });
  });

  it('signs the user out everywhere when the self-service password is an empty string', async () => {
    // The service writes `""` like any other password (it only skips undefined/null), so the
    // session-end gate must match that rule rather than the string's truthiness.
    const { promise } = run({ user: SELF, userId: 'u1', body: { password: '' } });
    await promise;

    expect(mockRequireStepUp).toHaveBeenCalledTimes(1);
    expect(mockSessionEnded).toHaveBeenCalledTimes(1);
    expect(mockSessionEnded).toHaveBeenCalledWith({ userId: 'u1', reason: 'password_changed' });
  });

  it('leaves sessions alone for a self-service update that sets no password', async () => {
    const { promise } = run({ user: SELF, userId: 'u1', body: { name: 'New Name', password: null } });
    await promise;

    expect(mockUpdateUser).toHaveBeenCalledTimes(1);
    expect(mockSessionEnded).not.toHaveBeenCalled();
  });

  it.each([
    ['sets their password', { password: 'n3w-Passw0rd!' }, BEFORE, 'password_changed'],
    ['sets an empty-string password', { password: '' }, BEFORE, 'password_changed'],
    ['changes their email', { email: 'new@example.com' }, { ...BEFORE, email: 'new@example.com' }, 'email_changed'],
    [
      'bans them',
      { isBanned: true, statusChangeReason: 'Repeated abuse reports' },
      { ...BEFORE, isBanned: true },
      'account_blocked',
    ],
    [
      'suspends them',
      { moderationStatus: 'suspended' },
      { ...BEFORE, moderation: { status: 'suspended' } },
      'account_blocked',
    ],
  ])('signs the target out everywhere when an admin %s', async (_label, body, written, reason) => {
    adminEdit(BEFORE, written);
    const { promise } = run({ user: ADMIN, userId: 'target', body });
    await promise;

    expect(mockSessionEnded).toHaveBeenCalledTimes(1);
    expect(mockSessionEnded).toHaveBeenCalledWith({ userId: 'target', reason, actorUserId: ADMIN.id });
  });

  it('reads the session-end snapshot inside the write, not before it', async () => {
    // The reason has to see the state the write saw; a read before the write can be stale by the
    // time it commits (and stays stale across a transaction retry).
    adminEdit(BEFORE, { ...BEFORE, isBanned: true });
    const { promise } = run({
      user: ADMIN,
      userId: 'target',
      body: { isBanned: true, statusChangeReason: 'Repeated abuse reports' },
    });
    await promise;

    expect(txnState.snapshotReadInsideChange).toBe(true);
  });

  it('offers the suspension notice email only when an account becomes suspended', async () => {
    adminEdit(BEFORE, { ...BEFORE, isBanned: true, suspensionReasonCategory: 'multiple_accounts' });
    await run({
      user: ADMIN,
      userId: 'target',
      body: { isBanned: true, suspensionReasonCategory: 'multiple_accounts', statusChangeReason: 'Abuse' },
    }).promise;
    expect(mockEmailSuspensionNotice).toHaveBeenCalledWith('target', 'multiple_accounts', expect.anything());

    mockEmailSuspensionNotice.mockClear();
    adminEdit(BEFORE, { ...BEFORE, email: 'new@example.com' });
    await run({ user: ADMIN, userId: 'target', body: { email: 'new@example.com' } }).promise;
    expect(mockEmailSuspensionNotice).not.toHaveBeenCalled();
  });

  it('acts on accounts linked to one an admin bans, and not on other edits', async () => {
    adminEdit(BEFORE, { ...BEFORE, isBanned: true });
    await run({
      user: ADMIN,
      userId: 'target',
      body: { isBanned: true, statusChangeReason: 'Repeated abuse reports' },
    }).promise;

    expect(mockPropagateAccountRisk).toHaveBeenCalledTimes(1);
    expect(mockPropagateAccountRisk).toHaveBeenCalledWith(
      expect.objectContaining({ sourceUserId: 'target', key: expect.stringMatching(/^admin-block:target:/) }),
      expect.anything()
    );

    mockPropagateAccountRisk.mockClear();
    adminEdit(BEFORE, { ...BEFORE, email: 'new@example.com' });
    await run({ user: ADMIN, userId: 'target', body: { email: 'new@example.com' } }).promise;
    expect(mockPropagateAccountRisk).not.toHaveBeenCalled();
  });

  it('defers linked-account propagation for a ban that is part of a bulk action, and still bans', async () => {
    adminEdit(BEFORE, { ...BEFORE, isBanned: true });
    const { res, promise } = run({
      user: ADMIN,
      userId: 'target',
      body: { isBanned: true, statusChangeReason: 'Abuse / automated signups', deferLinkPropagation: true },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockPropagateAccountRisk).not.toHaveBeenCalled();
    expect(res._getJSONData().ignoredFields).toBeUndefined();
  });

  it('propagates an admin API-key suspension inline even when deferral is requested', async () => {
    adminEdit(BEFORE, { ...BEFORE, isBanned: true });
    const { res, promise } = run({
      user: ADMIN,
      userId: 'target',
      body: { isBanned: true, statusChangeReason: 'Abuse / automated signups', deferLinkPropagation: true },
      apiKeyInfo: { keyId: 'k1', scopes: [ApiKeyScope.ADMIN] },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockPropagateAccountRisk).toHaveBeenCalledTimes(1);
    expect(mockPropagateAccountRisk).toHaveBeenCalledWith(
      expect.objectContaining({ sourceUserId: 'target' }),
      expect.anything()
    );
  });

  it('cancels the Stripe subscriptions of an account an admin bans, and audits what Stripe did', async () => {
    adminEdit(BEFORE, { ...BEFORE, isBanned: true });
    mockCancelAccountSubscriptions.mockResolvedValue({
      canceled: ['sub_a'],
      failed: [{ customerId: 'cus_org', subscriptionId: 'sub_b', reason: 'stripe down' }],
    });
    const { res, promise } = run({
      user: ADMIN,
      userId: 'target',
      body: { isBanned: true, statusChangeReason: 'Repeated abuse reports' },
    });
    await promise;

    expect(mockCancelAccountSubscriptions).toHaveBeenCalledTimes(1);
    expect(mockCancelAccountSubscriptions).toHaveBeenCalledWith(
      { userId: 'target', reason: 'suspended', deadline: expect.any(Number) },
      expect.anything()
    );
    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.subscriptions.canceled',
        reason: 'Repeated abuse reports',
        details: {
          canceledSubscriptions: ['sub_a'],
          failedSubscriptions: [{ customerId: 'cus_org', subscriptionId: 'sub_b', reason: 'stripe down' }],
        },
      })
    );
    // The ban itself still succeeds, and the admin is told what Stripe did.
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().subscriptionCancellation).toEqual({
      canceled: ['sub_a'],
      failed: [{ customerId: 'cus_org', subscriptionId: 'sub_b', reason: 'stripe down' }],
    });
  });

  it('omits subscriptionCancellation when the cancel found nothing, and when no cancel ran', async () => {
    adminEdit(BEFORE, { ...BEFORE, isBanned: true });
    const banned = run({
      user: ADMIN,
      userId: 'target',
      body: { isBanned: true, statusChangeReason: 'Repeated abuse reports' },
    });
    await banned.promise;
    expect(mockCancelAccountSubscriptions).toHaveBeenCalledTimes(1);
    expect(banned.res._getJSONData().subscriptionCancellation).toBeUndefined();

    mockCancelAccountSubscriptions.mockClear();
    adminEdit(BEFORE, { ...BEFORE });
    const edited = run({ user: ADMIN, userId: 'target', body: { name: 'x' } });
    await edited.promise;
    expect(mockCancelAccountSubscriptions).not.toHaveBeenCalled();
    expect(edited.res._getJSONData().subscriptionCancellation).toBeUndefined();
  });

  it('cancels on a moderation suspension, but not on a dispute flag alone', async () => {
    adminEdit(BEFORE, { ...BEFORE, moderation: { status: 'suspended' } });
    await run({ user: ADMIN, userId: 'target', body: { name: 'x' } }).promise;
    expect(mockCancelAccountSubscriptions).toHaveBeenCalledTimes(1);

    mockCancelAccountSubscriptions.mockClear();
    mockPropagateAccountRisk.mockClear();
    adminEdit(BEFORE, { ...BEFORE, disputePending: true });
    await run({ user: ADMIN, userId: 'target', body: { name: 'x' } }).promise;
    // The hold still reaches linked accounts; only the irreversible cancel is withheld.
    expect(mockPropagateAccountRisk).toHaveBeenCalledTimes(1);
    expect(mockCancelAccountSubscriptions).not.toHaveBeenCalled();
  });

  it('audits and reports the cancel of a moderation-only suspension sent without a status reason', async () => {
    adminEdit(BEFORE, { ...BEFORE, moderation: { status: 'suspended' } });
    mockCancelAccountSubscriptions.mockResolvedValue({ canceled: ['sub_a'], failed: [] });
    const { res, promise } = run({ user: ADMIN, userId: 'target', body: { moderationStatus: 'suspended' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().subscriptionCancellation).toEqual({ canceled: ['sub_a'], failed: [] });
    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.subscriptions.canceled', reason: undefined })
    );
  });

  it('cancels no subscriptions for an edit that does not block the account', async () => {
    adminEdit(BEFORE, { ...BEFORE, name: 'x' });
    const { res, promise } = run({ user: ADMIN, userId: 'target', body: { name: 'x' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockCancelAccountSubscriptions).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.subscriptions.canceled' })
    );
  });

  it('ends sessions once, under the account-block reason, when one admin edit does several', async () => {
    adminEdit(BEFORE, { ...BEFORE, email: 'new@example.com', isBanned: true });
    const { promise } = run({
      user: ADMIN,
      userId: 'target',
      body: {
        password: 'n3w-Passw0rd!',
        email: 'new@example.com',
        isBanned: true,
        statusChangeReason: 'Repeated abuse reports',
      },
    });
    await promise;

    expect(mockSessionEnded).toHaveBeenCalledTimes(1);
    expect(mockSessionEnded.mock.calls[0][0].reason).toBe('account_blocked');
  });

  it('records no separate actor when an admin changes their own password', async () => {
    adminEdit({ ...BEFORE, id: ADMIN.id }, { ...BEFORE, id: ADMIN.id });
    const { promise } = run({ user: ADMIN, userId: ADMIN.id, body: { password: 'n3w-Passw0rd!' } });
    await promise;

    expect(mockSessionEnded).toHaveBeenCalledWith({ userId: ADMIN.id, reason: 'password_changed' });
  });

  it.each([
    ['a name-only edit', BEFORE, BEFORE],
    ['re-saving the same email', BEFORE, BEFORE],
    ['saving a banned user', { ...BEFORE, isBanned: true }, { ...BEFORE, isBanned: true }],
    [
      'saving a user already under a dispute hold',
      { ...BEFORE, disputePending: true },
      { ...BEFORE, disputePending: true },
    ],
    [
      'saving an already suspended user',
      { ...BEFORE, moderation: { status: 'suspended' } },
      { ...BEFORE, moderation: { status: 'suspended' } },
    ],
  ])('leaves sessions alone for %s', async (_label, before, written) => {
    adminEdit(before, written);
    const { promise } = run({ user: ADMIN, userId: 'target', body: { name: 'x', email: 'old@example.com' } });
    await promise;

    expect(mockSessionEnded).not.toHaveBeenCalled();
  });

  it.each([
    ['self-service', SELF, 'u1'],
    ['admin', ADMIN, 'target'],
  ])('fails the %s request when the session end fails', async (_label, user, userId) => {
    adminEdit(BEFORE, BEFORE);
    mockSessionEnded.mockRejectedValue(new Error('db down'));
    const { promise } = run({ user, userId, body: { password: 'n3w-Passw0rd!' } });

    await expect(promise).rejects.toThrow('db down');
  });
});

describe('PUT /api/users/:id/update - respond() boundary', () => {
  const profile = {
    id: 'u1',
    name: 'Existing Name',
    securityQuestions: [{ question: 'Pet name?', answer: 'Fluffy' }],
    userNotes: [{ note: 'admin note', timestamp: '2026-01-01', userName: 'admin' }],
    signupMeta: { ip: '203.0.113.7', asn: 16509, isDatacenter: true },
    signupGrantAssessment: {
      band: 'review',
      credits: 0,
      score: 3,
      reasons: ['datacenter'],
      missing: [],
      policyVersion: 'test',
      status: 'evaluated',
    },
    notInSchema: 'x',
  };

  it('admin branch keeps ignoredFields, securityQuestions, userNotes and signupMeta and strips an undeclared key', async () => {
    mockUserFindById.mockReturnValue(profile);
    const { res, promise } = run({ user: ADMIN, userId: 'u1', body: { name: 'New Name', adminNote: 'x' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const json = res._getJSONData();
    expect(json.ignoredFields).toEqual(['adminNote']);
    expect(json.securityQuestions).toEqual([{ question: 'Pet name?', answer: '' }]);
    expect(json.userNotes).toEqual(profile.userNotes);
    expect(json.signupMeta).toEqual(profile.signupMeta);
    expect(json.signupGrantAssessment).toEqual(profile.signupGrantAssessment);
    expect(json).not.toHaveProperty('notInSchema');
  });

  it('self branch keeps ignoredFields and securityQuestions, drops userNotes, and strips an undeclared key', async () => {
    mockUserFindById.mockReturnValue(profile);
    const { res, promise } = run({
      user: { id: 'u1', isAdmin: false },
      userId: 'u1',
      body: { name: 'N', tags: ['x'] },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const json = res._getJSONData();
    expect(json.ignoredFields).toEqual(['tags']);
    expect(json.securityQuestions).toEqual([{ question: 'Pet name?', answer: '' }]);
    expect(json).not.toHaveProperty('userNotes');
    expect(json).not.toHaveProperty('signupMeta');
    expect(json).not.toHaveProperty('signupGrantAssessment');
    expect(json).not.toHaveProperty('notInSchema');
  });
});

describe('PUT /api/users/:id/update - admin audit trail', () => {
  const CREDIT_REASON = 'Goodwill after the outage';
  const target = (overrides: Record<string, unknown> = {}) => ({
    id: 'other-user',
    name: 'Other',
    isAdmin: false,
    currentCredits: 100,
    ...overrides,
  });

  describe('credit changes', () => {
    const adjustment = (credits: number, previousBalance = 100) => ({
      credits,
      previousBalance,
      resultingBalance: previousBalance + credits,
      note: CREDIT_REASON,
      creditTransactionId: 'ctx-1',
    });

    it.each([
      ['creditDelta', { creditDelta: 50 }, 50],
      ['an absolute currentCredits', { currentCredits: 150 }, 50],
      ['a negative creditDelta', { creditDelta: -30 }, -30],
    ])('records user.credits.adjusted for %s with the signed applied delta', async (_label, change, credits) => {
      mockUserFindById.mockReturnValue(target());
      mockAdminUpdateUser.mockResolvedValue({ user: target(), creditAdjustment: adjustment(credits) });
      const { res, promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { ...change, creditReason: CREDIT_REASON },
      });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().appliedCreditDelta).toBe(credits);
      expect(mockAdminUpdateUser.mock.calls[0][1]).toMatchObject({ creditReason: CREDIT_REASON });
      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(mockRecord).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.credits.adjusted',
          target: expect.objectContaining({ kind: 'user', id: 'other-user' }),
          reason: CREDIT_REASON,
          details: { credits, selfGrant: false },
          changes: [{ field: 'currentCredits', before: 100, after: 100 + credits }],
          related: { creditTransactionId: 'ctx-1' },
        })
      );
    });

    it('returns the clamped committed delta, not the requested deduction', async () => {
      mockUserFindById.mockReturnValue(target({ currentCredits: 40 }));
      mockAdminUpdateUser.mockResolvedValue({
        user: target({ currentCredits: 0 }),
        creditAdjustment: adjustment(-40, 40),
      });
      const { res, promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { creditDelta: -100, creditReason: CREDIT_REASON },
      });
      await promise;

      expect(res._getJSONData().appliedCreditDelta).toBe(-40);
      expect(mockRecord.mock.calls[0][1].details.credits).toBe(-40);
    });

    it.each([0.5, '0.5', -0.5])('rejects fractional creditDelta %j at the route boundary', async creditDelta => {
      mockUserFindById.mockReturnValue(target());
      await expect(
        run({ user: ADMIN, userId: 'other-user', body: { creditDelta, creditReason: CREDIT_REASON } }).promise
      ).rejects.toThrow();
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('omits the applied delta for a non-credit response', async () => {
      mockUserFindById.mockReturnValue(target());
      const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: { name: 'Renamed' } });
      await promise;
      expect(res._getJSONData()).not.toHaveProperty('appliedCreditDelta');
    });

    it('omits related when the adjustment carries no ledger transaction id', async () => {
      mockUserFindById.mockReturnValue(target());
      mockAdminUpdateUser.mockResolvedValue({
        user: target(),
        creditAdjustment: { ...adjustment(50), creditTransactionId: undefined },
      });
      await run({
        user: ADMIN,
        userId: 'other-user',
        body: { creditDelta: 50, creditReason: CREDIT_REASON },
      }).promise;

      expect(mockRecord.mock.calls[0][1].related).toBeUndefined();
    });

    it('records nothing when the service applied no adjustment', async () => {
      mockUserFindById.mockReturnValue(target());
      await run({
        user: ADMIN,
        userId: 'other-user',
        body: { creditDelta: 10, creditReason: CREDIT_REASON },
      }).promise;

      expect(mockRecord).not.toHaveBeenCalled();
    });

    it.each([
      ['creditDelta', { creditDelta: 50 }],
      ['currentCredits', { currentCredits: 150 }],
    ])('answers 400 and writes nothing when %s has no creditReason', async (_label, change) => {
      mockUserFindById.mockReturnValue(target());
      const { promise } = run({ user: ADMIN, userId: 'other-user', body: change });

      await expect(promise).rejects.toMatchObject({ statusCode: 400 });
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });

    it('answers 400 for a creditReason under five characters', async () => {
      mockUserFindById.mockReturnValue(target());
      const { promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { creditDelta: 50, creditReason: 'abc' },
      });

      await expect(promise).rejects.toMatchObject({ statusCode: 400 });
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });

    it('needs no reason when currentCredits equals the current balance or creditDelta is 0', async () => {
      mockUserFindById.mockReturnValue(target({ currentCredits: 100 }));
      const same = run({ user: ADMIN, userId: 'other-user', body: { currentCredits: 100 } });
      await same.promise;
      const zero = run({ user: ADMIN, userId: 'other-user', body: { creditDelta: 0 } });
      await zero.promise;

      expect(same.res._getStatusCode()).toBe(200);
      expect(zero.res._getStatusCode()).toBe(200);
      expect(mockAdminUpdateUser).toHaveBeenCalledTimes(2);
      expect(mockAdminUpdateUser.mock.calls[0][1].currentCredits).toBeUndefined();
      expect(mockAdminUpdateUser.mock.calls[1][1].currentCredits).toBeUndefined();
    });

    it.each([
      ['creditDelta', { creditDelta: 50 }],
      ['a raised currentCredits', { currentCredits: 150 }],
    ])('applies a self credit grant sent as %s at once for a full admin, flagged', async (_label, credits) => {
      mockUserFindById.mockReturnValue(target({ id: ADMIN.id, currentCredits: 100 }));
      mockAdminUpdateUser.mockResolvedValue({ user: target({ id: ADMIN.id }), creditAdjustment: adjustment(50) });
      const { res, promise } = run({
        user: { ...ADMIN, impersonatedBy: 'B' },
        userId: ADMIN.id,
        body: { ...credits, creditReason: CREDIT_REASON },
      });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(mockRecord).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.credits.adjusted', details: { credits: 50, selfGrant: true } })
      );
    });

    it('applies a credit grant to the account an impersonating admin impersonates from at once, flagged', async () => {
      mockUserFindById.mockReturnValue(target({ id: 'A' }));
      mockAdminUpdateUser.mockResolvedValue({ user: target({ id: 'A' }), creditAdjustment: adjustment(50) });
      const { res, promise } = run({
        user: { id: 'B', isAdmin: true, impersonatedBy: 'A' },
        userId: 'A',
        body: { creditDelta: 50, creditReason: CREDIT_REASON },
      });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(mockRecord).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.credits.adjusted', details: { credits: 50, selfGrant: true } })
      );
    });

    it('refuses a self-grant that needs approval sent with other changes, writing nothing', async () => {
      mockUserFindById.mockReturnValue(target({ id: ADMIN.id }));
      const body = { name: 'Renamed', creditDelta: 150_000, confirmLargeGrant: true, creditReason: CREDIT_REASON };
      await expect(run({ user: ADMIN, userId: ADMIN.id, body }).promise).rejects.toMatchObject({
        statusCode: 400,
        message:
          "A credit grant to your own account waits for another admin's approval, so send it on its own. Also sent: name",
      });
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });

    it('applies a self credit grant at once for a Super Admin, who holds credits:self_grant, still flagged', async () => {
      const exempt = ADMIN;
      mockUserFindById.mockReturnValue(target({ id: ADMIN.id }));
      mockAdminUpdateUser.mockResolvedValue({ user: target({ id: ADMIN.id }), creditAdjustment: adjustment(50) });
      const { res, promise } = run({
        user: exempt,
        userId: ADMIN.id,
        body: { creditDelta: 50, creditReason: CREDIT_REASON },
      });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(mockRecord).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.credits.adjusted', details: { credits: 50, selfGrant: true } })
      );
    });

    it('applies a self credit deduction at once, flagged', async () => {
      mockUserFindById.mockReturnValue(target({ id: ADMIN.id }));
      mockAdminUpdateUser.mockResolvedValue({ user: target({ id: ADMIN.id }), creditAdjustment: adjustment(-30) });
      const { res, promise } = run({
        user: ADMIN,
        userId: ADMIN.id,
        body: { creditDelta: -30, creditReason: CREDIT_REASON },
      });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(mockRecord).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.credits.adjusted', details: { credits: -30, selfGrant: true } })
      );
    });

    it('still lets an admin edit their own profile without a credit change', async () => {
      mockUserFindById.mockReturnValue(target({ id: ADMIN.id }));
      const { res, promise } = run({ user: ADMIN, userId: ADMIN.id, body: { name: 'Renamed' } });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockDeny).not.toHaveBeenCalled();
    });
  });

  describe('status changes', () => {
    const STATUS_REASON = 'Repeated abuse reports';
    const flip = (flag: 'isBanned' | 'isModerated', before: boolean, after: boolean) => {
      mockUserFindById.mockReturnValue(target({ [flag]: before }));
      mockAdminUpdateUser.mockResolvedValue({ user: target({ [flag]: after }), creditAdjustment: undefined });
    };

    it.each([
      ['suspends', 'isBanned', false, true, 'user.suspended'],
      ['reinstates', 'isBanned', true, false, 'user.reinstated'],
      ['restricts', 'isModerated', false, true, 'user.restricted'],
      ['lifts the restriction on', 'isModerated', true, false, 'user.restriction_lifted'],
    ] as const)('%s with the reason and a change row', async (_label, field, before, after, action) => {
      flip(field, before, after);
      const { res, promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { [field]: after, statusChangeReason: `  ${STATUS_REASON}  ` },
      });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(mockRecord).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action,
          target: expect.objectContaining({ kind: 'user', id: 'other-user' }),
          reason: STATUS_REASON,
          changes: [{ field, before, after }],
        })
      );
    });

    it.each([
      ['suspension', false, true],
      ['reinstatement', true, false],
    ])('hands the committed %s to the shadow detection grading', async (_label, before, after) => {
      mockUserFindById.mockReturnValue(target({ isBanned: before }));
      mockAdminUpdateUser.mockResolvedValue({ user: target({ isBanned: after }), creditAdjustment: undefined });
      const { promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { isBanned: after, statusChangeReason: STATUS_REASON },
      });
      await promise;

      expect(mockGradeDetections).toHaveBeenCalledExactlyOnceWith(
        {
          userId: 'other-user',
          adminId: ADMIN.id,
          wasSuspended: before,
          isSuspended: after,
          reason: STATUS_REASON,
          undo: false,
        },
        expect.objectContaining({ writeAudit: expect.any(Function) })
      );
    });

    it("hands the suspension's reason category to the shadow detection grading", async () => {
      mockUserFindById.mockReturnValue(target({ isBanned: false }));
      mockAdminUpdateUser.mockResolvedValue({
        user: target({ isBanned: true, suspensionReasonCategory: 'multiple_accounts' }),
        creditAdjustment: undefined,
      });
      const { promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { isBanned: true, statusChangeReason: STATUS_REASON, suspensionReasonCategory: 'multiple_accounts' },
      });
      await promise;

      expect(mockGradeDetections).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ isSuspended: true, category: 'multiple_accounts' }),
        expect.anything()
      );
    });

    it('marks a reinstatement flagged as an undo so grading removes the suspension grades', async () => {
      mockUserFindById.mockReturnValue(target({ isBanned: true }));
      mockAdminUpdateUser.mockResolvedValue({ user: target({ isBanned: false }), creditAdjustment: undefined });
      const { res, promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { isBanned: false, statusChangeReason: STATUS_REASON, undoSuspension: true },
      });
      await promise;

      expect(res._getJSONData().ignoredFields).toBeUndefined();
      expect(mockGradeDetections).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ wasSuspended: true, isSuspended: false, undo: true }),
        expect.anything()
      );
    });

    it('adds the signup risk review the ban settled to the suspend entry', async () => {
      mockUserFindById.mockReturnValue(target({ isBanned: false }));
      mockAdminUpdateUser.mockResolvedValue({
        user: target({ isBanned: true }),
        creditAdjustment: undefined,
        bannedRiskReviewFrom: 'pending',
      });
      const { promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { isBanned: true, statusChangeReason: STATUS_REASON },
      });
      await promise;

      expect(mockRecord).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.suspended',
          changes: [
            { field: 'isBanned', before: false, after: true },
            { field: 'riskScore.reviewState', before: 'pending', after: 'banned' },
          ],
        })
      );
    });

    it.each([
      ['isBanned', { isBanned: true }],
      ['isModerated', { isModerated: true }],
    ])('answers 400 and writes nothing when %s flips without a statusChangeReason', async (_label, body) => {
      mockUserFindById.mockReturnValue(target());
      const { promise } = run({ user: ADMIN, userId: 'other-user', body });

      await expect(promise).rejects.toMatchObject({ statusCode: 400 });
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('answers 400 for a statusChangeReason under five characters', async () => {
      mockUserFindById.mockReturnValue(target());
      const { promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { isBanned: true, statusChangeReason: 'abc' },
      });

      await expect(promise).rejects.toMatchObject({ statusCode: 400 });
      expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    });

    // A concurrent reinstate lands between the pre-read and the transaction, so the pre-read sees no
    // change while this write still flips the flag.
    const staleSuspend = () => {
      mockUserFindById.mockReturnValueOnce(target({ isBanned: true })).mockReturnValue(target({ isBanned: false }));
      mockAdminUpdateUser.mockResolvedValue({ user: target({ isBanned: true }), creditAdjustment: undefined });
    };

    it('rejects a flip the stale pre-read missed when no reason was sent, so it rolls back', async () => {
      staleSuspend();
      const { promise } = run({ user: ADMIN, userId: 'other-user', body: { isBanned: true } });

      await expect(promise).rejects.toMatchObject({ statusCode: 400 });
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('audits a flip the stale pre-read missed when a reason was sent', async () => {
      staleSuspend();
      const { res, promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { isBanned: true, statusChangeReason: STATUS_REASON },
      });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockRecord).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.suspended',
          reason: STATUS_REASON,
          changes: [{ field: 'isBanned', before: false, after: true }],
        })
      );
    });

    it('needs no reason and writes no status entry when a flag is sent with its stored value', async () => {
      mockUserFindById.mockReturnValue(target({ isBanned: true, isModerated: false }));
      mockAdminUpdateUser.mockResolvedValue({
        user: target({ isBanned: true, isModerated: false }),
        creditAdjustment: undefined,
      });
      const { res, promise } = run({
        user: ADMIN,
        userId: 'other-user',
        body: { name: 'Renamed', isBanned: true, isModerated: false },
      });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(mockAdminUpdateUser).toHaveBeenCalledTimes(1);
      expect(mockRecord).not.toHaveBeenCalled();
    });
  });

  it('needs no reason and writes no audit entry for a plain profile edit', async () => {
    mockUserFindById.mockReturnValue(target());
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: { tags: ['opti'] } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockAdminUpdateUser).toHaveBeenCalledTimes(1);
    expect(mockRecord).not.toHaveBeenCalled();
    expect(mockDeny).not.toHaveBeenCalled();
  });
});

describe('PUT /api/users/:id/update - user.profile.updated audit', () => {
  // The stored doc the mocked reads see; the mocked writers mutate it like a real commit would.
  const stored: Record<string, unknown> = {};
  const profileCalls = () => mockRecord.mock.calls.filter(([, entry]) => entry.action === 'user.profile.updated');

  beforeEach(() => {
    Object.assign(stored, { id: 'other-user', name: 'Old Name', tags: ['a'], isAdmin: false });
    mockUserFindById.mockImplementation(() => ({ ...stored }));
    mockAdminUpdateUser.mockImplementation(async (_actor: unknown, body: Record<string, unknown>) => {
      Object.assign(stored, body);
      return { user: { ...stored }, creditAdjustment: undefined };
    });
    mockUpdateUser.mockImplementation(async (_id: string, body: Record<string, unknown>) => {
      Object.assign(stored, body);
    });
  });

  it("records the before and after of an admin editing another user's name", async () => {
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: { name: 'New Name' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(profileCalls()).toHaveLength(1);
    expect(profileCalls()[0][1]).toMatchObject({
      action: 'user.profile.updated',
      target: { kind: 'user', id: 'other-user' },
      changes: [{ field: 'name', before: 'Old Name', after: 'New Name' }],
    });
  });

  it('records nothing when the sent values equal the stored ones', async () => {
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: { name: 'Old Name' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(profileCalls()).toHaveLength(0);
  });

  it('records nothing for an admin editing their own profile', async () => {
    Object.assign(stored, { id: ADMIN.id, name: 'Admin Old' });
    const { res, promise } = run({ user: ADMIN, userId: ADMIN.id, body: { name: 'Admin New' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockAdminUpdateUser).toHaveBeenCalledTimes(1);
    expect(profileCalls()).toHaveLength(0);
  });

  it('records an impersonated self-service edit', async () => {
    Object.assign(stored, { id: 'u1' });
    const { res, promise } = run({
      user: { id: 'u1', isAdmin: false, impersonatedBy: 'admin9' },
      userId: 'u1',
      body: { name: 'Impersonated Edit' },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockUpdateUser).toHaveBeenCalledTimes(1);
    expect(profileCalls()).toHaveLength(1);
    expect(profileCalls()[0][1]).toMatchObject({
      action: 'user.profile.updated',
      target: { kind: 'user', id: 'u1' },
      changes: [{ field: 'name', before: 'Old Name', after: 'Impersonated Edit' }],
    });
  });

  it('records nothing for a plain self-service edit with no impersonation', async () => {
    Object.assign(stored, { id: 'u1' });
    const { res, promise } = run({ user: { id: 'u1', isAdmin: false }, userId: 'u1', body: { name: 'Mine' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(profileCalls()).toHaveLength(0);
  });

  it('redacts a changed password and never reads it', async () => {
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: { password: 'new-secret-pw' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(profileCalls()[0][1].changes).toEqual([{ field: 'password', before: '[REDACTED]', after: '[REDACTED]' }]);
    expect(JSON.stringify(mockRecord.mock.calls.map(([, entry]) => entry))).not.toContain('new-secret-pw');
  });

  it('still responds 200 when the best-effort audit write resolves null', async () => {
    mockRecord.mockResolvedValue(null);
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: { name: 'New Name' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(profileCalls()).toHaveLength(1);
  });
});

describe('PUT /api/users/:id/update - moderation status decisions', () => {
  const MODERATOR = { id: 'mod1', isAdmin: false, adminPermissions: ['users:moderate'] };
  const REASON = 'Appeal accepted';
  const target = (status?: string) => ({
    id: 'other-user',
    name: 'Other',
    isAdmin: false,
    adminPermissions: [],
    ...(status ? { moderation: { status } } : {}),
  });
  const decide = (before: string, after: string) => {
    mockUserFindById.mockReturnValue(target(before));
    mockAdminUpdateUser.mockResolvedValue({ user: target(after), creditAdjustment: undefined });
  };

  it.each([
    ['confirms the suspension', 'suspend_pending', 'suspended'],
    ['returns the user to active', 'suspend_pending', 'active'],
    ['keeps the user throttled', 'suspend_pending', 'throttled'],
  ] as const)('%s through the admin update and records the change', async (_label, before, after) => {
    decide(before, after);
    const { res, promise } = run({
      user: MODERATOR,
      userId: 'other-user',
      body: { moderationStatus: after, statusChangeReason: REASON },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockAdminUpdateUser).toHaveBeenCalledWith(
      MODERATOR.id,
      expect.objectContaining({ moderationStatus: after }),
      expect.anything()
    );
    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.moderation_status.changed',
        target: expect.objectContaining({ kind: 'user', id: 'other-user' }),
        reason: REASON,
        changes: [{ field: 'moderation.status', before, after }],
      })
    );
  });

  it('reads a user with no moderation record as active', async () => {
    decide('', 'suspended');
    await run({
      user: ADMIN,
      userId: 'other-user',
      body: { moderationStatus: 'suspended', statusChangeReason: REASON },
    }).promise;

    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ changes: [{ field: 'moderation.status', before: 'active', after: 'suspended' }] })
    );
  });

  it('records a decision that keeps the status, with the throttle expiry it re-armed', async () => {
    const until = new Date('2026-11-19T00:00:00.000Z');
    mockUserFindById.mockReturnValue({
      ...target('throttled'),
      moderation: { status: 'throttled', throttledUntil: new Date('2026-11-18T06:00:00.000Z') },
    });
    mockAdminUpdateUser.mockResolvedValue({
      user: { ...target('throttled'), moderation: { status: 'throttled', throttledUntil: until } },
      creditAdjustment: undefined,
    });
    await run({
      user: ADMIN,
      userId: 'other-user',
      body: { moderationStatus: 'throttled', statusChangeReason: REASON },
    }).promise;

    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.moderation_status.changed',
        reason: REASON,
        changes: [
          { field: 'moderation.status', before: 'throttled', after: 'throttled' },
          {
            field: 'moderation.throttledUntil',
            before: '2026-11-18T06:00:00.000Z',
            after: until.toISOString(),
          },
        ],
      })
    );
  });

  it('refuses a delegate without users:moderate', async () => {
    decide('suspend_pending', 'suspended');
    const { res, promise } = run({
      user: { id: 'reader', isAdmin: false, adminPermissions: ['support:read'] },
      userId: 'other-user',
      body: { moderationStatus: 'suspended', statusChangeReason: REASON },
    });
    await promise.catch(() => undefined);

    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    expect(res._getStatusCode()).not.toBe(200);
  });
});

describe('PUT /api/users/:id/update - restricted tier', () => {
  const REASON = 'Signed up in bulk';
  const body = (overrides: Record<string, unknown> = {}) => ({
    throttleTier: 'shadow',
    throttleReason: REASON,
    ...overrides,
  });

  it('sets the tier through the service and records one throttle audit, no profile audit', async () => {
    const { res, promise } = run({ user: ADMIN, userId: 'other-user', body: body() });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockSetThrottleTier).toHaveBeenCalledWith(
      'other-user',
      'shadow',
      { reason: REASON, source: 'admin', changedBy: 'admin1' },
      expect.anything()
    );
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.throttle_tier.changed',
        target: expect.objectContaining({ kind: 'user', id: 'other-user' }),
        changes: [{ field: 'throttle.tier', before: 'none', after: 'shadow' }],
        summary: expect.stringContaining(REASON),
      })
    );
    expect(mockRecord.mock.calls[0][1].summary).toContain('admin');
    expect(mockRecord.mock.calls.some(([, input]) => input.action === 'user.profile.updated')).toBe(false);
  });

  it('records the clear with before shadow and after none', async () => {
    mockSetThrottleTier.mockResolvedValue({ changed: true, before: 'shadow', after: 'none' });
    await run({ user: ADMIN, userId: 'other-user', body: body({ throttleTier: 'none' }) }).promise;

    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.throttle_tier.changed',
        changes: [{ field: 'throttle.tier', before: 'shadow', after: 'none' }],
      })
    );
  });

  it('writes no audit when the tier is unchanged', async () => {
    mockSetThrottleTier.mockResolvedValue({ changed: false, before: 'shadow', after: 'shadow' });
    await run({ user: ADMIN, userId: 'other-user', body: body() }).promise;

    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('records inside the commitWithSessionEnd transaction', async () => {
    let changeRunningAtRecord: boolean | undefined;
    mockRecord.mockImplementation(async () => {
      changeRunningAtRecord = txnState.changeRunning;
      return null;
    });
    await run({ user: ADMIN, userId: 'other-user', body: body() }).promise;

    expect(changeRunningAtRecord).toBe(true);
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
  ])('answers 400 and writes nothing when the reason is %s', async (_label, throttleReason) => {
    const { promise } = run({ user: ADMIN, userId: 'other-user', body: body({ throttleReason }) });

    await expect(promise).rejects.toMatchObject({ statusCode: 400 });
    expect(mockSetThrottleTier).not.toHaveBeenCalled();
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('does not apply the tier from a non-admin self update', async () => {
    const { res, promise } = run({ user: { id: 'u1', isAdmin: false }, userId: 'u1', body: body() });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().ignoredFields).toContain('throttleTier');
    expect(mockSetThrottleTier).not.toHaveBeenCalled();
  });
});

describe('PUT /api/users/:id/update - users:moderate delegate', () => {
  const MODERATOR = { id: 'mod1', isAdmin: false, adminPermissions: ['users:moderate'] };
  const target = (overrides: Record<string, unknown> = {}) => ({
    id: 'other-user',
    name: 'Other',
    isAdmin: false,
    adminPermissions: [],
    ...overrides,
  });
  const forbidden = async (promise: Promise<void>) => {
    const error = await promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ForbiddenError);
    return error as ForbiddenError;
  };

  it.each([
    ['suspends', { isBanned: true, statusChangeReason: 'Abuse' }],
    ['restricts', { isModerated: true, statusChangeReason: 'Abuse' }],
    ['moves to the limited tier', { throttleTier: 'shadow', throttleReason: 'Abuse' }],
  ])('%s another account through the admin branch', async (_label, body) => {
    mockUserFindById.mockReturnValue(target());
    const { res, promise } = run({ user: MODERATOR, userId: 'other-user', body });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockAdminUpdateUser).toHaveBeenCalledWith(MODERATOR.id, expect.objectContaining(body), expect.anything());
  });

  it.each([
    [
      'credits',
      { isBanned: true, statusChangeReason: 'Abuse', currentCredits: 0, creditReason: 'Abuse' },
      'currentCredits',
    ],
    ['the email', { email: 'new@example.com' }, 'email'],
    ['tags', { tags: ['vip'] }, 'tags'],
  ])('refuses %s, which stay full-admin', async (_label, body, field) => {
    mockUserFindById.mockReturnValue(target());
    const error = await forbidden(run({ user: MODERATOR, userId: 'other-user', body }).promise);

    expect(error.message).toContain(field);
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it.each([
    ['a full admin', { isAdmin: true }],
    ['a delegated admin', { adminPermissions: ['support:read'] }],
  ])('cannot suspend %s', async (_label, overrides) => {
    mockUserFindById.mockReturnValue(target(overrides));
    const error = await forbidden(
      run({ user: MODERATOR, userId: 'other-user', body: { isBanned: true, statusChangeReason: 'Abuse' } }).promise
    );

    expect(error.message).toBe('Only full administrators can suspend or restrict users with admin access');
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('lets a full admin suspend a delegated admin', async () => {
    mockUserFindById.mockReturnValue(target({ adminPermissions: ['support:read'] }));
    const { res, promise } = run({
      user: ADMIN,
      userId: 'other-user',
      body: { isBanned: true, statusChangeReason: 'Abuse' },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockAdminUpdateUser).toHaveBeenCalled();
  });

  it('rejects a role change through the dedicated-role-route guard', async () => {
    await expect(run({ user: MODERATOR, userId: 'other-user', body: { isAdmin: true } }).promise).rejects.toMatchObject(
      { statusCode: 400 }
    );
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('refuses a moderator using a narrow API key before reading or writing the target', async () => {
    await expect(
      run({
        user: MODERATOR,
        userId: 'other-user',
        body: { isBanned: true, statusChangeReason: 'Abuse' },
        apiKeyInfo: { scopes: [ApiKeyScope.AI_CHAT] },
      }).promise
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mockUserFindById).not.toHaveBeenCalled();
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing moderation target before any write', async () => {
    mockUserFindById.mockReturnValue(null);
    const { res, promise } = run({
      user: MODERATOR,
      userId: 'missing',
      body: { isBanned: true, statusChangeReason: 'Abuse' },
    });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('refuses a delegate without users:moderate as it does any non-admin', async () => {
    const { res, promise } = run({
      user: { id: 'd1', isAdmin: false, adminPermissions: ['support:read'] },
      userId: 'other-user',
      body: { isBanned: true, statusChangeReason: 'Abuse' },
    });
    await promise;

    expect(res._getStatusCode()).toBe(403);
    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
  });

  it('sends a delegate editing their own profile through self-service', async () => {
    const { promise } = run({ user: MODERATOR, userId: MODERATOR.id, body: { name: 'New Name' } });
    await promise;

    expect(mockAdminUpdateUser).not.toHaveBeenCalled();
    expect(mockUpdateUser).toHaveBeenCalled();
  });
});

describe('PUT /api/users/:id/update - telemetry opt-out deletion', () => {
  const SELF = { id: 'u1', isAdmin: false };
  const mockDeletion = vi.mocked(triggerTelemetryDeletion);
  const storedLevel = (level: string) =>
    mockUserFindById.mockReturnValue({
      id: 'u1',
      name: 'Existing Name',
      preferences: { contextTelemetryLevel: level },
    });
  const optOut = (extra: Record<string, unknown> = {}, user: { id: string; isAdmin: boolean } = SELF) =>
    run({ user, userId: user.id, body: { preferences: { contextTelemetryLevel: 'none' }, ...extra } });

  beforeEach(() => {
    mockDeletion.mockReset().mockResolvedValue({ verified: true, deletedCount: 4, remainingCount: 0 });
    storedLevel('basic');
  });

  it('reports a verified deletion when the level moves to none', async () => {
    const { res, promise } = optOut();
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockDeletion).toHaveBeenCalledTimes(1);
    expect(mockDeletion).toHaveBeenCalledWith('u1', expect.anything());
    expect(res._getJSONData().telemetryDeletion).toEqual({ verified: true, remainingCount: 0 });
  });

  it('saves the level as none first, then reports a deletion that left documents behind', async () => {
    mockDeletion.mockResolvedValue({ verified: false, deletedCount: 1, remainingCount: 2 });

    const { res, promise } = optOut();
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().telemetryDeletion).toEqual({ verified: false, remainingCount: 2 });
    expect(mockUpdateUser).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ preferences: expect.objectContaining({ contextTelemetryLevel: 'none' }) }),
      expect.anything()
    );
    expect(mockUpdateUser.mock.invocationCallOrder[0]).toBeLessThan(mockDeletion.mock.invocationCallOrder[0]);
  });

  it('reports a deletion that could not be re-checked, with no remaining count', async () => {
    mockDeletion.mockResolvedValue({ verified: false, deletedCount: 0 });

    const { res, promise } = optOut();
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().telemetryDeletion).toEqual({ verified: false });
    expect(mockUpdateUser).toHaveBeenCalledTimes(1);
  });

  it('does not run the deletion for an ordinary save while the level is already none', async () => {
    storedLevel('none');

    const { res, promise } = optOut({ name: 'New Name' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockDeletion).not.toHaveBeenCalled();
    expect(res._getJSONData()).not.toHaveProperty('telemetryDeletion');
  });

  it('re-runs the deletion on request while the level is already none', async () => {
    storedLevel('none');
    mockDeletion.mockResolvedValue({ verified: false, deletedCount: 0, remainingCount: 1 });

    const { res, promise } = optOut({ rerunTelemetryDeletion: true });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockDeletion).toHaveBeenCalledTimes(1);
    const json = res._getJSONData();
    expect(json.telemetryDeletion).toEqual({ verified: false, remainingCount: 1 });
    // The flag is a request flag: not reported as discarded, not handed to the service.
    expect(json.ignoredFields).toBeUndefined();
    expect(mockUpdateUser.mock.calls[0][1]).not.toHaveProperty('rerunTelemetryDeletion');
  });

  it('ignores the re-run flag unless the submitted level is none', async () => {
    const { res, promise } = run({
      user: SELF,
      userId: SELF.id,
      body: { preferences: { contextTelemetryLevel: 'enhanced' }, rerunTelemetryDeletion: true },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockDeletion).not.toHaveBeenCalled();
    expect(res._getJSONData()).not.toHaveProperty('telemetryDeletion');
  });

  it('ignores a re-run flag that is not literally true', async () => {
    storedLevel('none');

    const { promise } = optOut({ rerunTelemetryDeletion: 'true' });
    await promise;

    expect(mockDeletion).not.toHaveBeenCalled();
  });

  it('reports the outcome on the admin branch too, for an admin opting out themselves', async () => {
    mockUserFindById.mockReturnValue({
      id: ADMIN.id,
      name: 'Admin',
      isAdmin: true,
      preferences: { contextTelemetryLevel: 'none' },
    });
    mockDeletion.mockResolvedValue({ verified: false, deletedCount: 0, remainingCount: 3 });

    const { res, promise } = optOut({ rerunTelemetryDeletion: true }, ADMIN);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockDeletion).toHaveBeenCalledWith(ADMIN.id, expect.anything());
    const json = res._getJSONData();
    expect(json.telemetryDeletion).toEqual({ verified: false, remainingCount: 3 });
    expect(json.ignoredFields).toBeUndefined();
  });

  it('runs the deletion for the target account, not the admin, when an admin opts another user out', async () => {
    const { res, promise } = run({
      user: ADMIN,
      userId: 'u1',
      body: { preferences: { contextTelemetryLevel: 'none' } },
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockDeletion).toHaveBeenCalledTimes(1);
    expect(mockDeletion).toHaveBeenCalledWith('u1', expect.anything());
    expect(res._getJSONData().telemetryDeletion).toEqual({ verified: true, remainingCount: 0 });
  });

  it.each([false, true])('uses the canonical account target for an uppercase alias (admin=%s)', async admin => {
    const targetId = 'abcdef0123456789abcdef01';
    mockUserFindById.mockReturnValue({ id: targetId, name: 'Target', preferences: { contextTelemetryLevel: 'basic' } });
    const { res, promise } = run({
      user: admin ? ADMIN : { id: targetId, isAdmin: false },
      userId: targetId.toUpperCase(),
      body: { preferences: { contextTelemetryLevel: 'none' } },
    });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockDeletion).toHaveBeenCalledWith(targetId, expect.anything());
  });
});
