import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_ACTION_COUNT_CAP, ADMIN_ACTION_COUNT_KEYS } from '../app/components/admin/adminActionCounts';

const m = vi.hoisted(() => ({
  countWaiting: vi.fn(),
  countUnreviewed: vi.fn(),
  countPendingReview: vi.fn(),
  countHeld: vi.fn(),
  countPendingHolds: vi.fn(),
  countPendingRiskReviews: vi.fn(),
  countModerationReviewQueue: vi.fn(),
  countDecidable: vi.fn(),
  countReported: vi.fn(),
  countAdminResolvable: vi.fn(),
  countOpenReviews: vi.fn(),
  countPendingSuggestions: vi.fn(),
  countFailed: vi.fn(),
  countNewFeedback: vi.fn(),
  countGaveUpVectorRepairs: vi.fn(),
  getQueueAttributes: vi.fn(),
  getDlqRegistry: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  loadUnreviewedCaseBriefs: vi.fn(),
  findConfirmedStillActive: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  subscriberRepository: { countWaiting: m.countWaiting },
  adminAuditLogRepository: { countUnreviewed: m.countUnreviewed },
  imageModerationIncidentRepository: { countPendingReview: m.countPendingReview },
  signupGrantReleaseRepository: { countHeld: m.countHeld },
  signupDomainHoldListRepository: { countPending: m.countPendingHolds },
  userRepository: {
    countPendingRiskReviews: m.countPendingRiskReviews,
    countModerationReviewQueue: m.countModerationReviewQueue,
  },
  adminApprovalRepository: { countDecidable: m.countDecidable },
  publishedArtifactRepository: { countReported: m.countReported },
  paymentReviewRepository: { countOpen: m.countOpenReviews },
  stripeDisputeRepository: { countAdminResolvable: m.countAdminResolvable },
  modelDiscoveryStateRepository: { countPendingSuggestions: m.countPendingSuggestions },
  sreErrorTrackingRepository: { countFailed: m.countFailed },
  countNewFeedback: m.countNewFeedback,
  fabFileRepository: { countGaveUpVectorRepairs: m.countGaveUpVectorRepairs },
  oldestNewFeedbackAt: vi.fn(),
  shadowDetectionRepository: { findConfirmedStillActive: m.findConfirmedStillActive },
}));
vi.mock('@bike4mind/observability', () => ({ Logger: { error: m.loggerError, warn: m.loggerWarn } }));
vi.mock('../utils/dlqRegistry', () => ({
  getDlqRegistry: m.getDlqRegistry,
  getDlqUrl: (label: string) => `https://sqs.test/${label}`,
}));
vi.mock('../utils/sqs', () => ({ getQueueAttributes: m.getQueueAttributes }));
vi.mock('../security/detectionCaseBrief/loadCaseBriefs', () => ({ loadCaseBriefs: vi.fn() }));
vi.mock('../security/detectionCaseBrief/unreviewedCaseBriefs', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadUnreviewedCaseBriefs: m.loadUnreviewedCaseBriefs,
}));

import {
  ADMIN_ACTION_COUNTERS,
  computeAdminActionCounts,
  computeAdminActionOldest,
  resetDeadLetterCountCacheForTests,
  resetLikelyAbuseCountCacheForTests,
} from './actionCounts';

const NOW = new Date('2026-11-09T12:00:00.000Z');
const fullAdmin = { id: 'admin', isAdmin: true };

beforeEach(() => {
  vi.clearAllMocks();
  resetDeadLetterCountCacheForTests();
  resetLikelyAbuseCountCacheForTests();
  m.findConfirmedStillActive.mockResolvedValue({ userIds: [], cases: [], kept: [] });
  for (const fn of [
    m.countWaiting,
    m.countPendingReview,
    m.countHeld,
    m.countPendingHolds,
    m.countPendingRiskReviews,
    m.countModerationReviewQueue,
    m.countDecidable,
    m.countReported,
    m.countAdminResolvable,
    m.countOpenReviews,
    m.countPendingSuggestions,
    m.countFailed,
    m.countNewFeedback,
    m.countGaveUpVectorRepairs,
  ]) {
    fn.mockResolvedValue(1);
  }
  m.countUnreviewed.mockResolvedValue(1);
  m.getDlqRegistry.mockReturnValue([{ label: 'a' }, { label: 'b' }, { label: 'c' }]);
  m.getQueueAttributes.mockResolvedValue({ approximateMessageCount: 1, approximateNotVisibleCount: 5 });
  m.loadUnreviewedCaseBriefs.mockResolvedValue({ cases: [], accounts: new Map(), truncated: false });
});

describe('computeAdminActionCounts access gating', () => {
  it('keeps supported oldest dates, isolates failures and explains unsupported queues', async () => {
    const original = ADMIN_ACTION_COUNTERS.feedback.oldestAt;
    ADMIN_ACTION_COUNTERS.feedback.oldestAt = async () => NOW;
    try {
      const oldest = await computeAdminActionOldest(fullAdmin);
      expect(oldest.feedback.at).toBe(NOW.toISOString());
      expect(oldest.moderationReview.reason).toMatch(/failed/);
      expect(oldest.deadLetters.reason).toMatch(/SQS/);
      const denied = await computeAdminActionOldest({ id: 'member' });
      expect(denied).toEqual({});
    } finally {
      ADMIN_ACTION_COUNTERS.feedback.oldestAt = original;
    }
  });
  it('gives a full admin every key', async () => {
    const counts = await computeAdminActionCounts(fullAdmin, 'admin', NOW);

    expect(Object.keys(counts).sort()).toEqual([...ADMIN_ACTION_COUNT_KEYS].sort());
  });

  it('gives a support:read delegate the queues they may read', async () => {
    const counts = await computeAdminActionCounts(
      { id: 'd', isAdmin: false, adminPermissions: ['support:read'] },
      'd',
      NOW
    );

    expect(Object.keys(counts).sort()).toEqual([
      'approvals',
      'deadLetters',
      'publishedPages',
      'signupDomainHolds',
      'signupRiskReview',
      'unreviewedAudit',
    ]);
  });

  it('gives a settings:manage and users:moderate delegate exactly those queues', async () => {
    const counts = await computeAdminActionCounts(
      { id: 'd', isAdmin: false, adminPermissions: ['settings:manage', 'users:moderate', 'credits:adjust'] },
      'd',
      NOW
    );

    expect(Object.keys(counts).sort()).toEqual(
      [
        'fileRepair',
        'heldSignupGrants',
        'likelyAbuseDetections',
        'modelLifecycle',
        'paymentReviews',
        'publishedPages',
        'signupDomainHolds',
        'signupRiskReview',
        'sreAgent',
        'stripeDisputes',
        'textModerationReview',
        'waitingSubscribers',
      ].sort()
    );
  });

  it('gives a non-admin nothing and runs no counter', async () => {
    const counts = await computeAdminActionCounts({ id: 'u', isAdmin: false, adminPermissions: [] }, 'u', NOW);

    expect(counts).toEqual({});
    expect(m.countWaiting).not.toHaveBeenCalled();
    expect(m.getQueueAttributes).not.toHaveBeenCalled();
  });
});

describe('computeAdminActionCounts failures and caps', () => {
  it('reports a rejected counter as null and logs it, while the others resolve', async () => {
    m.countFailed.mockRejectedValue(new Error('mongo down'));

    const counts = await computeAdminActionCounts(fullAdmin, 'admin', NOW);

    expect(counts.sreAgent).toBeNull();
    expect(counts.feedback).toBe(1);
    expect(m.loggerError).toHaveBeenCalledWith(
      '[Admin] Action count failed',
      expect.objectContaining({ key: 'sreAgent', error: 'mongo down' })
    );
  });

  it('logs a Mongo time-limit failure at warn with the key and duration, not at error', async () => {
    m.countFailed.mockRejectedValue(
      Object.assign(new Error('operation exceeded time limit'), { code: 50, codeName: 'MaxTimeMSExpired' })
    );

    const counts = await computeAdminActionCounts(fullAdmin, 'admin', NOW);

    expect(counts.sreAgent).toBeNull();
    expect(m.loggerWarn).toHaveBeenCalledWith(
      '[Admin] Action count timed out',
      expect.objectContaining({ key: 'sreAgent', durationMs: expect.any(Number) })
    );
    expect(m.loggerError).not.toHaveBeenCalled();
  });

  it('logs a build that outlives its own budget at warn, not at error', async () => {
    resetLikelyAbuseCountCacheForTests();
    vi.useFakeTimers();
    try {
      m.loadUnreviewedCaseBriefs.mockReturnValue(new Promise(() => {}));

      const pending = computeAdminActionCounts(fullAdmin, 'admin', NOW);
      await vi.advanceTimersByTimeAsync(8_000);
      await pending;

      expect(m.loggerWarn).toHaveBeenCalledWith(
        '[Admin] Action count timed out',
        expect.objectContaining({ key: 'likelyAbuseDetections', durationMs: 8_000 })
      );
      expect(m.loggerError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes the cap to every capped query', async () => {
    await computeAdminActionCounts(fullAdmin, 'admin', NOW);

    const limit = { limit: ADMIN_ACTION_COUNT_CAP };
    expect(m.countWaiting).toHaveBeenCalledWith(limit);
    expect(m.countPendingReview).toHaveBeenCalledWith(limit);
    expect(m.countHeld).toHaveBeenCalledWith(undefined, limit);
    expect(m.countPendingHolds).toHaveBeenCalledWith(limit);
    expect(m.countPendingRiskReviews).toHaveBeenCalledWith(limit);
    expect(m.countModerationReviewQueue).toHaveBeenCalledWith(limit);
    expect(m.countReported).toHaveBeenCalledWith(limit);
    expect(m.countAdminResolvable).toHaveBeenCalledWith(limit);
    expect(m.countOpenReviews).toHaveBeenCalledWith(limit);
    expect(m.countPendingSuggestions).toHaveBeenCalledWith(limit);
    expect(m.countFailed).toHaveBeenCalledWith(limit);
    expect(m.countNewFeedback).toHaveBeenCalledWith(limit);
    expect(m.countGaveUpVectorRepairs).toHaveBeenCalledWith(new Date('2026-11-09T06:00:00.000Z'), limit);
  });

  it('uses the capped unreviewed audit count', async () => {
    m.countUnreviewed.mockResolvedValue(ADMIN_ACTION_COUNT_CAP);

    const counts = await computeAdminActionCounts(fullAdmin, 'admin', NOW);

    expect(counts.unreviewedAudit).toBe(ADMIN_ACTION_COUNT_CAP);
    expect(m.countUnreviewed).toHaveBeenCalledWith({ viewerUserId: 'admin' }, { limit: ADMIN_ACTION_COUNT_CAP });
  });
});

describe('approvals count', () => {
  it('asks for rows decidable under the delegate permissions, excluding the viewer and impersonator', async () => {
    await computeAdminActionCounts(
      { id: 'target', isAdmin: false, adminPermissions: ['support:read', 'credits:adjust'] },
      'real-admin',
      NOW
    );

    expect(m.countDecidable).toHaveBeenCalledWith({
      now: NOW,
      viewerIds: ['target', 'real-admin'],
      permissions: ['support:read', 'credits:adjust'],
      fullAdmin: false,
      limit: ADMIN_ACTION_COUNT_CAP,
    });
  });

  it('lets a full admin decide every permission and full-admin-only rows', async () => {
    await computeAdminActionCounts(fullAdmin, 'admin', NOW);

    expect(m.countDecidable.mock.calls[0]?.[0]).toMatchObject({ viewerIds: ['admin'], fullAdmin: true });
    expect(m.countDecidable.mock.calls[0]?.[0].permissions).toContain('users:delete');
  });
});

describe('dead letters count', () => {
  const settingsManager = { id: 's', isAdmin: false, adminPermissions: ['support:read', 'settings:manage'] };

  it('sums visible messages, skipping a queue that failed or reported -1', async () => {
    m.getQueueAttributes
      .mockResolvedValueOnce({ approximateMessageCount: 3, approximateNotVisibleCount: 9 })
      .mockRejectedValueOnce(new Error('no queue'))
      .mockResolvedValueOnce({ approximateMessageCount: -1, approximateNotVisibleCount: 0 });

    const counts = await computeAdminActionCounts(settingsManager, 's', NOW);

    expect(counts.deadLetters).toBe(3);
  });

  it('counts for a support:read viewer, who can open the tab', async () => {
    m.getQueueAttributes.mockResolvedValue({ approximateMessageCount: 2, approximateNotVisibleCount: 0 });

    const counts = await computeAdminActionCounts(
      { id: 'r', isAdmin: false, adminPermissions: ['support:read'] },
      'r',
      NOW
    );

    expect(counts.deadLetters).toBeGreaterThan(0);
  });

  it('is null when no queue answers', async () => {
    m.getQueueAttributes.mockRejectedValue(new Error('SQS unreachable'));

    const counts = await computeAdminActionCounts(settingsManager, 's', NOW);

    expect(counts.deadLetters).toBeNull();
  });

  it('caches the total for a minute and caps it', async () => {
    m.getQueueAttributes.mockResolvedValue({ approximateMessageCount: 80, approximateNotVisibleCount: 0 });

    const first = await computeAdminActionCounts(settingsManager, 's', NOW);
    const withinMinute = await computeAdminActionCounts(settingsManager, 's', new Date(NOW.getTime() + 59_000));
    expect(first.deadLetters).toBe(ADMIN_ACTION_COUNT_CAP);
    expect(withinMinute.deadLetters).toBe(ADMIN_ACTION_COUNT_CAP);
    expect(m.getQueueAttributes).toHaveBeenCalledTimes(3);

    await computeAdminActionCounts(settingsManager, 's', new Date(NOW.getTime() + 60_000));
    expect(m.getQueueAttributes).toHaveBeenCalledTimes(6);
  });
});

describe('likelyAbuseDetections count', () => {
  const moderator = { id: 'r', isAdmin: false, adminPermissions: ['users:moderate'] };
  const brief = (conclusion: string, reasons: { key: string }[] = []) => ({ brief: { conclusion, reasons } });
  const briefs = (cases: unknown[], evidenceReadFailed = false) => ({
    cases,
    accounts: new Map(),
    truncated: false,
    evidenceReadFailed,
  });

  it('counts only ungraded detections whose brief concludes likely_abuse', async () => {
    m.loadUnreviewedCaseBriefs.mockResolvedValue(
      briefs([brief('likely_abuse'), brief('needs_review'), brief('likely_abuse'), brief('likely_legitimate')])
    );

    const counts = await computeAdminActionCounts(moderator, 'r', NOW);

    expect(counts.likelyAbuseDetections).toBe(2);
    expect(m.loadUnreviewedCaseBriefs).toHaveBeenCalledWith(expect.not.objectContaining({ since: expect.anything() }));
  });

  it('leaves out a detection that is only part of a larger case', async () => {
    m.loadUnreviewedCaseBriefs.mockResolvedValue(
      briefs([brief('likely_abuse'), brief('likely_abuse', [{ key: 'part_of_larger_case' }])])
    );

    expect((await computeAdminActionCounts(moderator, 'r', NOW)).likelyAbuseDetections).toBe(1);
  });

  it('adds the accounts still active in confirmed cases, each once', async () => {
    m.loadUnreviewedCaseBriefs.mockResolvedValue(briefs([brief('likely_abuse')]));
    m.findConfirmedStillActive.mockResolvedValue({ userIds: ['u1', 'u2', 'u3'], cases: [], kept: [] });

    expect((await computeAdminActionCounts(moderator, 'r', NOW)).likelyAbuseDetections).toBe(4);
  });

  it('is unknown, not partial, when the still-active accounts cannot be read', async () => {
    m.loadUnreviewedCaseBriefs.mockResolvedValue(briefs([brief('likely_abuse')]));
    m.findConfirmedStillActive.mockRejectedValue(new Error('db down'));

    expect((await computeAdminActionCounts(moderator, 'r', NOW)).likelyAbuseDetections).toBeNull();
  });

  it('builds the briefs at most once a minute per instance and caps the count', async () => {
    m.loadUnreviewedCaseBriefs.mockResolvedValue(
      briefs(Array.from({ length: ADMIN_ACTION_COUNT_CAP + 5 }, () => brief('likely_abuse')))
    );

    const first = await computeAdminActionCounts(moderator, 'r', NOW);
    const withinMinute = await computeAdminActionCounts(moderator, 'r', new Date(NOW.getTime() + 59_000));
    expect(first.likelyAbuseDetections).toBe(ADMIN_ACTION_COUNT_CAP);
    expect(withinMinute.likelyAbuseDetections).toBe(ADMIN_ACTION_COUNT_CAP);
    expect(m.loadUnreviewedCaseBriefs).toHaveBeenCalledTimes(1);

    await computeAdminActionCounts(moderator, 'r', new Date(NOW.getTime() + 60_000));
    expect(m.loadUnreviewedCaseBriefs).toHaveBeenCalledTimes(2);
  });

  it('shares one build between concurrent polls on a cold cache', async () => {
    m.loadUnreviewedCaseBriefs.mockResolvedValue(briefs([brief('likely_abuse'), brief('needs_review')]));

    const [first, second] = await Promise.all([
      computeAdminActionCounts(moderator, 'r', NOW),
      computeAdminActionCounts(moderator, 'r', NOW),
    ]);

    expect(m.loadUnreviewedCaseBriefs).toHaveBeenCalledTimes(1);
    expect(first.likelyAbuseDetections).toBe(1);
    expect(second.likelyAbuseDetections).toBe(1);
  });

  it('is unknown, not zero, when the device baseline could not be read', async () => {
    m.loadUnreviewedCaseBriefs.mockResolvedValue(briefs([brief('needs_review')], true));

    const counts = await computeAdminActionCounts(moderator, 'r', NOW);

    expect(counts.likelyAbuseDetections).toBeNull();
  });

  it('is null when the briefs cannot be built, and holds that for a minute before retrying', async () => {
    m.loadUnreviewedCaseBriefs.mockRejectedValueOnce(new Error('db down')).mockResolvedValue(briefs([]));

    const failed = await computeAdminActionCounts(moderator, 'r', NOW);
    const withinMinute = await computeAdminActionCounts(moderator, 'r', new Date(NOW.getTime() + 1_000));
    const afterMinute = await computeAdminActionCounts(moderator, 'r', new Date(NOW.getTime() + 60_000));

    expect(failed.likelyAbuseDetections).toBeNull();
    expect(withinMinute.likelyAbuseDetections).toBeNull();
    expect(m.loadUnreviewedCaseBriefs).toHaveBeenCalledTimes(2);
    expect(afterMinute.likelyAbuseDetections).toBe(0);
  });

  it('gives up on a build slower than its budget instead of holding up the other badges', async () => {
    vi.useFakeTimers();
    try {
      m.loadUnreviewedCaseBriefs.mockReturnValue(new Promise(() => {}));

      const pending = computeAdminActionCounts(moderator, 'r', NOW);
      await vi.advanceTimersByTimeAsync(8_000);

      expect((await pending).likelyAbuseDetections).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is hidden from a delegate who cannot grade detections', async () => {
    const counts = await computeAdminActionCounts(
      { id: 'd', isAdmin: false, adminPermissions: ['support:read'] },
      'd',
      NOW
    );

    expect(counts).not.toHaveProperty('likelyAbuseDetections');
    expect(m.loadUnreviewedCaseBriefs).not.toHaveBeenCalled();
  });
});
