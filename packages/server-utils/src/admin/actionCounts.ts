import {
  ADMIN_PERMISSIONS,
  FILE_REPAIR_RETRY,
  VECTOR_REPAIR_MIN_AGE_MS,
  hasAdminPermission,
  isFullAdmin,
  meetsAdminPermissionRequirement,
  MODERATION_PAGE_READ,
  type AdminPermissionId,
} from '@bike4mind/common';
import {
  adminApprovalRepository,
  adminAuditLogRepository,
  imageModerationIncidentRepository,
  modelDiscoveryStateRepository,
  publishedArtifactRepository,
  shadowDetectionRepository,
  signupDomainHoldListRepository,
  signupGrantReleaseRepository,
  sreErrorTrackingRepository,
  paymentReviewRepository,
  stripeDisputeRepository,
  subscriberRepository,
  userRepository,
  countNewFeedback,
  fabFileRepository,
  oldestNewFeedbackAt,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { getDlqRegistry, getDlqUrl } from '../utils/dlqRegistry';
import { getQueueAttributes } from '../utils/sqs';
import { isCaseToReview, loadUnreviewedCaseBriefs } from '../security/detectionCaseBrief/unreviewedCaseBriefs';
import {
  ADMIN_ACTION_COUNT_CAP,
  ADMIN_ACTION_COUNT_KEYS,
  type AdminActionCountAccess,
  type AdminActionCountKey,
  type AdminActionCounts,
} from '../app/components/admin/adminActionCounts';

export type AdminActionCountViewer = {
  id: string;
  isAdmin?: boolean | null;
  adminPermissions?: readonly string[] | null;
};

export type AdminActionCountContext = {
  viewer: AdminActionCountViewer;
  /** The real admin: under impersonation the impersonator, otherwise viewer.id. */
  viewerUserId: string;
  now: Date;
  /** Every counter stops at this, so a backlog never costs a full scan. */
  cap: number;
};

export type AdminActionCounter = {
  /** The access needed to read the queue. */
  access: AdminActionCountAccess;
  /** null: the count is unknown right now (the badge hides), without it being an error. */
  count: (context: AdminActionCountContext) => Promise<number | null>;
  oldestAt?: () => Promise<Date | null>;
};

const DEAD_LETTER_CACHE_MS = 60_000;

let deadLetterCache: { total: number; expiresAt: number } | null = null;

export const resetDeadLetterCountCacheForTests = (): void => {
  deadLetterCache = null;
};

/** Visible messages across every registered DLQ; a queue that fails is skipped, and all failing rejects. */
const sumDeadLetters = async (): Promise<number> => {
  const registry = getDlqRegistry();
  if (registry.length === 0) return 0;
  const results = await Promise.allSettled(
    registry.map(async entry => (await getQueueAttributes(getDlqUrl(entry.label))).approximateMessageCount)
  );
  const counts = results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));
  if (counts.length === 0) {
    const firstFailure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    throw firstFailure?.reason ?? new Error('No dead-letter queue answered');
  }
  return counts.reduce((sum, count) => sum + Math.max(count, 0), 0);
};

// The badge is polled, and the registry is dozens of queues: one SQS fan-out per minute per instance.
const countDeadLetters = async ({ now, cap }: AdminActionCountContext): Promise<number> => {
  if (!deadLetterCache || deadLetterCache.expiresAt <= now.getTime()) {
    deadLetterCache = { total: await sumDeadLetters(), expiresAt: now.getTime() + DEAD_LETTER_CACHE_MS };
  }
  return Math.min(deadLetterCache.total, cap);
};

const LIKELY_ABUSE_CACHE_MS = 60_000;
/** Bounds how long one cold build can hold up the whole action-counts response (ms). */
const LIKELY_ABUSE_BUILD_TIMEOUT_MS = 8_000;

/** `total: null` caches a failed or degraded build too, so a struggling DB is retried once a minute. */
let likelyAbuseCache: { total: number | null; expiresAt: number } | null = null;
let likelyAbuseBuild: Promise<number | null> | null = null;

export const resetLikelyAbuseCountCacheForTests = (): void => {
  likelyAbuseCache = null;
  likelyAbuseBuild = null;
};

async function buildLikelyAbuseTotal(): Promise<number | null> {
  const [{ cases, evidenceReadFailed }, stillActive] = await Promise.all([
    loadUnreviewedCaseBriefs({
      onEvidenceReadError: (read, error) =>
        Logger.warn('[Admin] Detection case evidence unreadable; likely-abuse count unknown', {
          read,
          errorName: error instanceof Error ? error.name : typeof error,
        }),
    }),
    shadowDetectionRepository.findConfirmedStillActive(),
  ]);
  // Without that evidence a brief can miss likely_abuse, so a low count here would be a false all-clear.
  return evidenceReadFailed ? null : cases.filter(isCaseToReview).length + stillActive.userIds.length;
}

class CountTimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${ms}ms`);
    this.name = 'CountTimeoutError';
  }
}

const MONGO_MAX_TIME_MS_EXPIRED_CODE = 50;

/** A slow count that ran out of budget, on our timer or on Mongo's maxTimeMS; the badge already degrades to null. */
const isTimeBudgetExceeded = (error: unknown): boolean => {
  if (error instanceof CountTimeoutError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const { code, codeName } = error as { code?: unknown; codeName?: unknown };
  return codeName === 'MaxTimeMSExpired' || code === MONGO_MAX_TIME_MS_EXPIRED_CODE;
};

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CountTimeoutError(ms)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Ungraded detections whose case brief concludes likely_abuse on its own evidence, plus the accounts still active in confirmed
 * abuse cases (the Detections page notice). A brief takes a handful of batched reads
 * over the whole Detections window, so one result per instance (or one failure) serves every admin's
 * poll for a minute, and a slow build gives up rather than delay every other badge.
 */
const countLikelyAbuseDetections = async ({ now, cap }: AdminActionCountContext): Promise<number | null> => {
  if (!likelyAbuseCache || likelyAbuseCache.expiresAt <= now.getTime()) {
    const expiresAt = now.getTime() + LIKELY_ABUSE_CACHE_MS;
    // Concurrent polls share one build; a timed-out build is dropped here and not restarted until expiry.
    const build = (likelyAbuseBuild ??= withTimeout(buildLikelyAbuseTotal(), LIKELY_ABUSE_BUILD_TIMEOUT_MS));
    try {
      const total = await build;
      likelyAbuseCache = { total, expiresAt };
    } catch (error) {
      likelyAbuseCache = { total: null, expiresAt };
      throw error;
    } finally {
      if (likelyAbuseBuild === build) likelyAbuseBuild = null;
    }
  }
  return likelyAbuseCache.total === null ? null : Math.min(likelyAbuseCache.total, cap);
};

/** The permissions a viewer could decide an approval under; see canDecideAs in approvals/service.ts. */
const decidablePermissions = (viewer: AdminActionCountViewer): AdminPermissionId[] =>
  ADMIN_PERMISSIONS.filter(permission => hasAdminPermission(viewer, permission));

export const ADMIN_ACTION_COUNTERS: Record<AdminActionCountKey, AdminActionCounter> = {
  waitingSubscribers: {
    access: 'credits:adjust',
    count: ({ cap }) => subscriberRepository.countWaiting({ limit: cap }),
  },
  unreviewedAudit: {
    access: 'support:read',
    count: ({ viewerUserId, cap }) => adminAuditLogRepository.countUnreviewed({ viewerUserId }, { limit: cap }),
  },
  moderationReview: {
    access: 'fullAdmin',
    count: ({ cap }) => imageModerationIncidentRepository.countPendingReview({ limit: cap }),
    oldestAt: () => imageModerationIncidentRepository.oldestPendingReviewAt(),
  },
  textModerationReview: {
    access: 'users:moderate',
    count: ({ cap }) => userRepository.countModerationReviewQueue({ limit: cap }),
  },
  heldSignupGrants: {
    access: 'credits:adjust',
    count: ({ cap }) => signupGrantReleaseRepository.countHeld(undefined, { limit: cap }),
  },
  signupDomainHolds: {
    access: MODERATION_PAGE_READ,
    count: ({ cap }) => signupDomainHoldListRepository.countPending({ limit: cap }),
    oldestAt: () => signupDomainHoldListRepository.oldestPendingAt(),
  },
  signupRiskReview: {
    access: MODERATION_PAGE_READ,
    count: ({ cap }) => userRepository.countPendingRiskReviews({ limit: cap }),
  },
  likelyAbuseDetections: {
    // Grading a detection takes users:moderate (pages/api/admin/shadow-detections/verdict.ts).
    access: 'users:moderate',
    count: countLikelyAbuseDetections,
  },
  approvals: {
    access: 'support:read',
    count: ({ viewer, viewerUserId, now, cap }) =>
      adminApprovalRepository.countDecidable({
        now,
        viewerIds: [...new Set([viewer.id, viewerUserId])],
        permissions: decidablePermissions(viewer),
        fullAdmin: isFullAdmin(viewer),
        limit: cap,
      }),
  },
  publishedPages: {
    access: MODERATION_PAGE_READ,
    count: ({ cap }) => publishedArtifactRepository.countReported({ limit: cap }),
  },
  stripeDisputes: {
    access: 'users:moderate',
    count: ({ cap }) => stripeDisputeRepository.countAdminResolvable({ limit: cap }),
  },
  paymentReviews: {
    access: 'users:moderate',
    count: ({ cap }) => paymentReviewRepository.countOpen({ limit: cap }),
  },
  modelLifecycle: {
    access: 'settings:manage',
    count: ({ cap }) => modelDiscoveryStateRepository.countPendingSuggestions({ limit: cap }),
  },
  sreAgent: {
    access: 'settings:manage',
    count: ({ cap }) => sreErrorTrackingRepository.countFailed({ limit: cap }),
  },
  feedback: {
    access: 'fullAdmin',
    count: ({ cap }) => countNewFeedback({ limit: cap }),
    oldestAt: oldestNewFeedbackAt,
  },
  deadLetters: {
    access: 'support:read',
    count: countDeadLetters,
  },
  fileRepair: {
    access: FILE_REPAIR_RETRY,
    count: ({ now, cap }) =>
      fabFileRepository.countGaveUpVectorRepairs(new Date(now.getTime() - VECTOR_REPAIR_MIN_AGE_MS), { limit: cap }),
  },
};

const canSee = (viewer: AdminActionCountViewer, access: AdminActionCountAccess): boolean =>
  access === 'fullAdmin' ? isFullAdmin(viewer) : meetsAdminPermissionRequirement(viewer, access);

export async function computeAdminActionOldest(viewer: AdminActionCountViewer) {
  const rows = await Promise.all(
    ADMIN_ACTION_COUNT_KEYS.filter(key => canSee(viewer, ADMIN_ACTION_COUNTERS[key].access)).map(async key => {
      const read = ADMIN_ACTION_COUNTERS[key].oldestAt;
      if (!read)
        return [
          key,
          {
            at: null,
            reason:
              key === 'deadLetters'
                ? 'SQS attributes do not expose oldest message time'
                : 'No shared indexed oldest-item reader',
          },
        ] as const;
      try {
        const at = await read();
        return [key, { at: at?.toISOString() ?? null, reason: at ? null : 'No dated pending item' }] as const;
      } catch {
        return [key, { at: null, reason: 'Oldest-item read failed or exceeded its time budget' }] as const;
      }
    })
  );
  return Object.fromEntries(rows);
}

/** Counts every queue the viewer may read, in parallel; a counter that throws is logged and reported as null. */
export async function computeAdminActionCounts(
  viewer: AdminActionCountViewer,
  viewerUserId: string,
  now: Date = new Date()
): Promise<AdminActionCounts> {
  const keys = ADMIN_ACTION_COUNT_KEYS.filter(key => canSee(viewer, ADMIN_ACTION_COUNTERS[key].access));
  const context: AdminActionCountContext = { viewer, viewerUserId, now, cap: ADMIN_ACTION_COUNT_CAP };
  const startedAt = Date.now();
  const results = await Promise.allSettled(keys.map(key => ADMIN_ACTION_COUNTERS[key].count(context)));
  const durationMs = Date.now() - startedAt;

  const counts: AdminActionCounts = {};
  results.forEach((result, index) => {
    const key = keys[index];
    if (result.status === 'fulfilled') {
      counts[key] = result.value;
      return;
    }
    const details = {
      key,
      error: result.reason instanceof Error ? result.reason.message : String(result.reason),
    };
    if (isTimeBudgetExceeded(result.reason)) {
      Logger.warn('[Admin] Action count timed out', { ...details, durationMs });
    } else {
      Logger.error('[Admin] Action count failed', details);
    }
    counts[key] = null;
  });
  return counts;
}
