import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SignupRiskAutoApprovalSchema, type IUserDocument } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  autoApprove: vi.fn(),
  pendingIds: vi.fn(),
  markChecked: vi.fn(),
  reopenAuto: vi.fn(),
  attempts: vi.fn(),
  radarBlocked: vi.fn(),
  accountsForCard: vi.fn(),
  openDetections: vi.fn(),
  record: vi.fn(),
  unlock: vi.fn(),
  settings: vi.fn(),
  inTransaction: false,
}));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: h.settings,
}));
vi.mock('@bike4mind/database', () => ({
  userRepository: {
    findById: h.findById,
    autoApproveRiskReview: h.autoApprove,
    findPendingRiskReviewIds: h.pendingIds,
    markRiskReviewAutoChecked: h.markChecked,
    reopenRiskAutoApproval: h.reopenAuto,
  },
  paymentAttemptRepository: {
    findSettledByUser: h.attempts,
    countRadarBlocked: h.radarBlocked,
    countAccountsForCard: h.accountsForCard,
  },
  shadowDetectionRepository: { countOpenForUser: h.openDetections },
  adminAuditLogRepository: {},
  adminSettingsRepository: {},
  creditLotRepository: {},
  creditTransactionRepository: {},
  withTransaction: async (fn: () => Promise<unknown>) => {
    h.inTransaction = true;
    try {
      return await fn();
    } finally {
      h.inTransaction = false;
    }
  },
}));
vi.mock('../auth/signupProtection', () => ({ signupProtection: {} }));
vi.mock('../utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('../utils/adminAudit')>()),
  loadCreditGrantPolicy: async () => ({}),
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    adminAuditService: { ...actual.adminAuditService, recordAdminAction: h.record },
    userService: { ...actual.userService, unlockSignupGrant: h.unlock },
  };
});

import {
  autoApproveRiskReview,
  autoApproveRiskReviewAfterPayment,
  heldGrantUnlocksAfterPayment,
  reopenSettledPaymentApproval,
  sweepRiskReviewAutoApprovals,
} from './riskReviewAutoApproval';

const USER_ID = '1'.repeat(24);
const NOW = new Date('2026-11-03T12:00:00Z');
const DAY_MS = 24 * 60 * 60_000;
const RULES = SignupRiskAutoApprovalSchema.parse({});
const QUIET_ONLY = SignupRiskAutoApprovalSchema.parse({
  settledPayment: { enabled: false },
  quietAccount: { enabled: true },
});
const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

const pendingUser = (overrides: Record<string, unknown> = {}) => ({
  id: USER_ID,
  email: 'payer@example.org',
  createdAt: new Date(NOW.getTime() - 30 * DAY_MS),
  riskScore: {
    score: 55,
    signals: [],
    computedAt: new Date(NOW.getTime() - 20 * DAY_MS),
    reviewState: 'pending',
  },
  ...overrides,
});

const HELD_GRANT = {
  signupGrantAssessment: { band: 'review', status: 'evaluated' },
  signupGrant: { stage: 'signup', creditsReleased: 0, signupCredits: 100 },
};

const payment = (overrides: Record<string, unknown> = {}) => ({
  paymentIntentId: 'pi_1',
  userId: USER_ID,
  kind: 'credits',
  outcome: 'succeeded',
  riskLevel: 'normal',
  radarBlocked: false,
  cardFingerprints: ['fp_1'],
  createdAt: new Date(NOW.getTime() - 60_000),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.findById.mockResolvedValue(pendingUser());
  h.autoApprove.mockResolvedValue(true);
  h.reopenAuto.mockResolvedValue(true);
  h.attempts.mockResolvedValue([payment()]);
  h.radarBlocked.mockResolvedValue({ account: 0, network: null });
  h.accountsForCard.mockResolvedValue(1);
  h.openDetections.mockResolvedValue(0);
  h.record.mockImplementation(async () => expect(h.inTransaction).toBe(true));
  h.settings.mockResolvedValue({});
});

describe('autoApproveRiskReview: settled payment', () => {
  it('approves on a Radar-normal payment by a card only this account used, with a strict audit entry', async () => {
    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(result).toEqual({ outcome: 'approved', policy: 'settled_payment' });
    expect(h.accountsForCard).toHaveBeenCalledWith('fp_1');
    expect(h.autoApprove).toHaveBeenCalledWith(USER_ID, { policy: 'settled_payment', decidedAt: NOW });
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.signup_risk.auto_approved',
        actor: expect.objectContaining({ kind: 'system', name: 'signup-risk-auto-approval', wasAdmin: false }),
        target: { kind: 'user', id: USER_ID, displayName: 'payer@example.org' },
        context: { source: 'worker', route: 'stripe/webhook' },
        changes: [{ field: 'riskScore.reviewState', before: 'pending', after: 'approved' }],
      }),
      expect.anything()
    );
  });

  it.each([
    ['no settled payment', []],
    ['a payment with no card fingerprint', [payment({ cardFingerprints: [] })]],
  ])('does not approve on %s', async (_label, attempts) => {
    h.attempts.mockResolvedValue(attempts);

    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(result).toEqual({ outcome: 'skipped', reason: 'no_evidence' });
    expect(h.autoApprove).not.toHaveBeenCalled();
  });

  it('does not approve when any of the account payments was blocked by Radar', async () => {
    h.radarBlocked.mockResolvedValue({ account: 1, network: null });

    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(result.outcome).toBe('skipped');
  });

  it.each([
    ['used by another account', 2],
    ['of unknown sharing (truncated count)', null],
  ])('does not approve on a card %s', async (_label, count) => {
    h.accountsForCard.mockResolvedValue(count);

    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(result.outcome).toBe('skipped');
  });

  it('reads only Radar-normal settled payments that have stood for minPaymentAgeHours', async () => {
    const rules = SignupRiskAutoApprovalSchema.parse({ settledPayment: { minPaymentAgeHours: 24 } });

    await autoApproveRiskReview(USER_ID, { rules, trigger: 'stripe/webhook', now: NOW });

    expect(h.attempts).toHaveBeenCalledExactlyOnceWith(USER_ID, {
      riskLevel: 'normal',
      succeededBefore: new Date(NOW.getTime() - DAY_MS),
      limit: 50,
    });
  });

  it.each([
    ['banned', { isBanned: true }],
    ['disputed', { disputePending: true }],
    ['suspended', { moderation: { status: 'suspended' } }],
    ['forfeited after a refund or fraud warning', { signupGrant: { unlockForfeited: { cause: 'refund', at: NOW } } }],
    ['refunded, disputed or fraud-warned with no signup grant', { paymentRiskEventAt: NOW }],
  ])('never approves a %s account', async (_label, overrides) => {
    h.findById.mockResolvedValue(pendingUser(overrides));

    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(result).toEqual({ outcome: 'skipped', reason: 'blocked' });
    expect(h.attempts).not.toHaveBeenCalled();
  });

  it.each(['none', 'approved', 'banned'])('leaves a %s review alone', async reviewState => {
    h.findById.mockResolvedValue(pendingUser({ riskScore: { ...pendingUser().riskScore, reviewState } }));

    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(result).toEqual({ outcome: 'skipped', reason: 'not_pending' });
    expect(h.autoApprove).not.toHaveBeenCalled();
  });

  it('leaves an account an admin reopened to admins, even with a qualifying payment', async () => {
    h.findById.mockResolvedValue(pendingUser({ riskReviewReopenedAt: NOW }));

    const result = await autoApproveRiskReview(USER_ID, {
      rules: RULES,
      trigger: 'cron/signupGrantHeldRelease',
      now: NOW,
    });

    expect(result).toEqual({ outcome: 'skipped', reason: 'reopened' });
    expect(h.autoApprove).not.toHaveBeenCalled();
  });

  // Paying the held tranche runs against a real database in heldGrantPaymentRelease.e2e.test.ts (apps/client).
  it('does not approve while another hold still withholds the tranche a settled payment would release', async () => {
    h.findById.mockResolvedValue(pendingUser(HELD_GRANT));

    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(h.unlock).toHaveBeenCalledExactlyOnceWith(USER_ID, 'settled_payment', expect.anything());
    expect(result).toEqual({ outcome: 'skipped', reason: 'grant_held' });
    expect(h.autoApprove).not.toHaveBeenCalled();
  });

  it('writes no audit entry when a concurrent decision already moved the review', async () => {
    h.autoApprove.mockResolvedValue(false);

    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(result).toEqual({ outcome: 'skipped', reason: 'not_pending' });
    expect(h.record).not.toHaveBeenCalled();
  });

  it('propagates an audit failure so the approval rolls back', async () => {
    h.record.mockRejectedValue(new Error('audit down'));

    await expect(autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW })).rejects.toThrow(
      'audit down'
    );
  });
});

describe('autoApproveRiskReview: quiet account', () => {
  it('is off by default', async () => {
    h.attempts.mockResolvedValue([]);

    const result = await autoApproveRiskReview(USER_ID, { rules: RULES, trigger: 'stripe/webhook', now: NOW });

    expect(result.outcome).toBe('skipped');
    expect(h.openDetections).not.toHaveBeenCalled();
  });

  it('approves an old, borderline, unrescored account with no open detection when enabled', async () => {
    const result = await autoApproveRiskReview(USER_ID, {
      rules: QUIET_ONLY,
      trigger: 'cron/signupGrantHeldRelease',
      now: NOW,
    });

    expect(result).toEqual({ outcome: 'approved', policy: 'quiet_account' });
    expect(h.openDetections).toHaveBeenCalledWith(USER_ID);
  });

  it.each([
    ['too young', { createdAt: new Date(NOW.getTime() - 3 * DAY_MS) }],
    ['scoring above maxScore', { riskScore: { ...pendingUser().riskScore, score: 80 } }],
    ['rescored recently', { riskScore: { ...pendingUser().riskScore, computedAt: new Date(NOW.getTime() - DAY_MS) } }],
  ])('does not approve an account %s', async (_label, overrides) => {
    h.findById.mockResolvedValue(pendingUser(overrides));

    const result = await autoApproveRiskReview(USER_ID, {
      rules: QUIET_ONLY,
      trigger: 'cron/signupGrantHeldRelease',
      now: NOW,
    });

    expect(result.outcome).toBe('skipped');
  });

  it('never releases a held signup tranche', async () => {
    h.findById.mockResolvedValue(pendingUser(HELD_GRANT));

    const result = await autoApproveRiskReview(USER_ID, {
      rules: QUIET_ONLY,
      trigger: 'cron/signupGrantHeldRelease',
      now: NOW,
    });

    expect(result).toEqual({ outcome: 'skipped', reason: 'grant_held' });
    expect(h.unlock).not.toHaveBeenCalled();
    expect(h.autoApprove).not.toHaveBeenCalled();
  });

  it('does not approve an account named in an open shadow detection', async () => {
    h.openDetections.mockResolvedValue(1);

    const result = await autoApproveRiskReview(USER_ID, {
      rules: QUIET_ONLY,
      trigger: 'cron/signupGrantHeldRelease',
      now: NOW,
    });

    expect(result.outcome).toBe('skipped');
  });
});

describe('autoApproveRiskReviewAfterPayment', () => {
  it('does nothing for an account that is not pending', async () => {
    h.findById.mockResolvedValue(pendingUser({ riskScore: { ...pendingUser().riskScore, reviewState: 'none' } }));

    await autoApproveRiskReviewAfterPayment(USER_ID, logger as never);

    expect(h.settings).not.toHaveBeenCalled();
    expect(h.autoApprove).not.toHaveBeenCalled();
  });

  it('respects the settledPayment switch', async () => {
    h.settings.mockResolvedValue({ signupRiskAutoApproval: { settledPayment: { enabled: false } } });

    await autoApproveRiskReviewAfterPayment(USER_ID, logger as never);

    expect(h.autoApprove).not.toHaveBeenCalled();
  });

  it('never throws, so a failure cannot fail the webhook delivery', async () => {
    // The payment trigger runs on the wall clock, so the payment must predate it.
    h.attempts.mockResolvedValue([payment({ createdAt: new Date(Date.now() - 60_000) })]);
    h.autoApprove.mockRejectedValue(new Error('db down'));

    await expect(autoApproveRiskReviewAfterPayment(USER_ID, logger as never)).resolves.toBeUndefined();
    expect(h.autoApprove).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('sweepRiskReviewAutoApprovals', () => {
  it('walks the least recently evaluated reviews in pages, stamps each page, and counts approvals and failures', async () => {
    const other = '2'.repeat(24);
    h.pendingIds.mockResolvedValueOnce([USER_ID, other]).mockResolvedValueOnce([]);
    h.findById.mockImplementation(async (id: string) => pendingUser({ id }));
    h.autoApprove.mockImplementation(async (id: string) => {
      if (id === other) throw new Error('write conflict');
      return true;
    });

    const result = await sweepRiskReviewAutoApprovals(logger, { maxUsers: 10, pageSize: 2, now: NOW });

    expect(result).toEqual({ scanned: 2, approved: 1, grantsReleased: 0, failed: 1 });
    expect(h.pendingIds.mock.calls).toEqual([
      [{ checkedBefore: NOW, limit: 2, heldGrants: true }],
      [{ checkedBefore: NOW, limit: 2, heldGrants: true }],
    ]);
    expect(h.markChecked).toHaveBeenCalledExactlyOnceWith([USER_ID, other], NOW);
  });

  it('stops at maxUsers', async () => {
    h.pendingIds.mockImplementation(async ({ limit }: { limit: number }) =>
      Array.from({ length: limit }, (_, i) => String(i).padStart(24, '0'))
    );
    h.findById.mockImplementation(async (id: string) => pendingUser({ id }));
    h.attempts.mockResolvedValue([]);

    const result = await sweepRiskReviewAutoApprovals(logger, { maxUsers: 5, pageSize: 2, now: NOW });

    expect(result).toEqual({ scanned: 5, approved: 0, grantsReleased: 0, failed: 0 });
    expect(h.pendingIds.mock.calls.map(([options]) => options.limit)).toEqual([2, 2, 1]);
  });

  it('turns both rules off when the stored setting no longer parses', async () => {
    h.settings.mockResolvedValue({ signupRiskAutoApproval: { settledPayment: { enabled: 'yes' } } });

    const result = await sweepRiskReviewAutoApprovals(logger, { maxUsers: 10, now: NOW });

    expect(result).toEqual({ scanned: 0, approved: 0, grantsReleased: 0, failed: 0 });
    expect(h.pendingIds).not.toHaveBeenCalled();
  });

  it('applies the defaults when nothing is stored', async () => {
    h.pendingIds.mockResolvedValueOnce([USER_ID]).mockResolvedValueOnce([]);
    h.attempts.mockResolvedValue([payment({ createdAt: new Date(NOW.getTime() - 60_000) })]);

    const result = await sweepRiskReviewAutoApprovals(logger, { maxUsers: 10, now: NOW });

    expect(result).toEqual({ scanned: 1, approved: 1, grantsReleased: 0, failed: 0 });
  });

  it('reads nothing when both rules are off', async () => {
    h.settings.mockResolvedValue({ signupRiskAutoApproval: { settledPayment: { enabled: false } } });

    const result = await sweepRiskReviewAutoApprovals(logger, { maxUsers: 10, now: NOW });

    expect(result).toEqual({ scanned: 0, approved: 0, grantsReleased: 0, failed: 0 });
    expect(h.pendingIds).not.toHaveBeenCalled();
  });
});

describe('heldGrantUnlocksAfterPayment', () => {
  const unlocks = (overrides: Record<string, unknown>, rules = RULES) =>
    heldGrantUnlocksAfterPayment(pendingUser(overrides) as unknown as IUserDocument, rules);

  it('holds for a held tranche while the settled-payment rule is on', () => {
    expect(unlocks(HELD_GRANT)).toBe(true);
    expect(unlocks(HELD_GRANT, QUIET_ONLY)).toBe(false);
    expect(unlocks({})).toBe(false);
  });

  it.each([
    ['suspended', { moderation: { status: 'suspended' } }],
    ['refunded', { signupGrant: { ...HELD_GRANT.signupGrant, unlockForfeited: { cause: 'refund', at: NOW } } }],
    ['blocked from grants', { signupGrant: { ...HELD_GRANT.signupGrant, blocked: { at: NOW } } }],
    ['reopened by an admin', { riskReviewReopenedAt: NOW }],
  ])('does not hold for an account %s', (_label, overrides) => {
    expect(unlocks({ ...HELD_GRANT, ...overrides })).toBe(false);
  });
});

describe('reopenSettledPaymentApproval', () => {
  const approvedUser = (policy: string) =>
    pendingUser({
      riskScore: { ...pendingUser().riskScore, reviewState: 'approved' },
      riskReviewAutoApproval: { policy, decidedAt: NOW },
    });

  it('reopens a settled-payment approval with a strict system audit entry', async () => {
    h.findById.mockResolvedValue(approvedUser('settled_payment'));

    await expect(reopenSettledPaymentApproval(USER_ID, 'refund', NOW)).resolves.toBe(true);

    expect(h.reopenAuto).toHaveBeenCalledWith(USER_ID, 'settled_payment');
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.signup_risk.reopened',
        actor: expect.objectContaining({ kind: 'system', name: 'signup-risk-auto-approval' }),
        changes: [{ field: 'riskScore.reviewState', before: 'approved', after: 'pending' }],
        details: { policy: 'settled_payment', cause: 'refund' },
      }),
      expect.anything()
    );
  });

  it.each([
    ['a quiet-account approval', approvedUser('quiet_account')],
    ['an admin approval', pendingUser({ riskScore: { ...pendingUser().riskScore, reviewState: 'approved' } })],
    ['a pending review', pendingUser()],
  ])('leaves %s alone', async (_label, user) => {
    h.findById.mockResolvedValue(user);

    await expect(reopenSettledPaymentApproval(USER_ID, 'dispute', NOW)).resolves.toBe(false);
    expect(h.reopenAuto).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it('writes no audit entry when the approval already moved', async () => {
    h.findById.mockResolvedValue(approvedUser('settled_payment'));
    h.reopenAuto.mockResolvedValue(false);

    await expect(reopenSettledPaymentApproval(USER_ID, 'fraud_warning', NOW)).resolves.toBe(false);
    expect(h.record).not.toHaveBeenCalled();
  });

  it('propagates an audit failure so the webhook is retried', async () => {
    h.findById.mockResolvedValue(approvedUser('settled_payment'));
    h.record.mockRejectedValue(new Error('audit down'));

    await expect(reopenSettledPaymentApproval(USER_ID, 'refund', NOW)).rejects.toThrow('audit down');
  });
});
