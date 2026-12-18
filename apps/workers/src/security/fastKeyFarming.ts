import {
  cacheRepository,
  type RecordShadowDetectionInput,
  shadowDetectionRepository,
  UsageEvent,
  User,
  UserApiKey,
  UserAuthAuditLogModel,
} from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { getActiveSubscriptionsForUser } from '@bike4mind/server-utils/entitlements/activeSubscriptions';
import { PERSONAL_KEY_FILTER } from '@workers/cron/usagePatternSignals';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Accounts are checked once old enough to have shown non-API use, and until this old. */
export const FAST_KEY_FARMING_MIN_AGE_MS = HOUR_MS;
export const FAST_KEY_FARMING_MAX_AGE_MS = 48 * HOUR_MS;
const DEDUPE_PREFIX = 'shadow-detection:fast-key-farming';
const DEDUPE_TTL_MS = 31 * 24 * HOUR_MS;

export interface FastKeyFarmingDeps {
  /** Users whose first personal API key was created at or after `since`. */
  loadCandidates: (since: Date) => Promise<string[]>;
  /** The account's facts, or null when it no longer exists or is outside the age window. */
  loadFacts: (userId: string, now: Date) => Promise<userService.FastKeyFarmingFacts | null>;
  /** Records the detection unless one was already recorded for the account; true when recorded. */
  recordOnce: (input: RecordShadowDetectionInput, userId: string) => Promise<boolean>;
}

export interface FastKeyFarmingSweepResult {
  status: 'success' | 'stopped';
  checked: number;
  recorded: number;
  failed: number;
}

/** The shadow detection for a triggered evaluation. wouldAction 'none': it proposes no response. */
export function buildFastKeyFarmingDetection(
  userId: string,
  facts: userService.FastKeyFarmingFacts,
  result: userService.FastKeyFarmingResult,
  detectedAt: Date
): RecordShadowDetectionInput {
  const thresholds = userService.FAST_KEY_FARMING_THRESHOLDS;
  return {
    detector: 'fastKeyFarming',
    policyVersion: userService.FAST_KEY_FARMING_POLICY_VERSION,
    wouldAction: 'none',
    summary: result.explanation,
    userIds: [userId],
    network: null,
    signals: [
      {
        key: 'minutesToMfa',
        label: 'Minutes from signup to 2FA',
        observed: result.minutesToMfa,
        threshold: thresholds.mfaWithinMinutes,
      },
      {
        key: 'minutesToFirstKey',
        label: 'Minutes from signup to first API key',
        observed: result.minutesToKey,
        threshold: thresholds.keyWithinMinutes,
      },
      {
        key: 'nonApiUsageEvents',
        label: 'Usage events outside the API',
        observed: facts.nonApiUsageEvents,
        threshold: 0,
      },
    ],
    windowMinutes: Math.max(thresholds.mfaWithinMinutes, thresholds.keyWithinMinutes),
    group: null,
    payment: null,
    detectedAt,
  };
}

/**
 * Shadow-only: evaluates recent self-serve free accounts that minted an API key and records a
 * fastKeyFarming detection for each that matches. It never changes an account.
 */
export async function sweepFastKeyFarming({
  now,
  deps,
  shouldStop = () => false,
  onError,
}: {
  now: Date;
  deps: FastKeyFarmingDeps;
  shouldStop?: () => boolean;
  onError: (userId: string, error: unknown) => void;
}): Promise<FastKeyFarmingSweepResult> {
  const result: FastKeyFarmingSweepResult = { status: 'success', checked: 0, recorded: 0, failed: 0 };
  const candidates = await deps.loadCandidates(new Date(now.getTime() - FAST_KEY_FARMING_MAX_AGE_MS));
  for (const userId of candidates) {
    if (shouldStop()) return { ...result, status: 'stopped' };
    try {
      const facts = await deps.loadFacts(userId, now);
      if (!facts) continue;
      result.checked += 1;
      const evaluation = userService.evaluateFastKeyFarming(facts);
      if (!evaluation.triggered) continue;
      if (await deps.recordOnce(buildFastKeyFarmingDetection(userId, facts, evaluation, now), userId)) {
        result.recorded += 1;
      }
    } catch (error) {
      result.failed += 1;
      onError(userId, error);
    }
  }
  return result;
}

export function liveFastKeyFarmingDeps(): FastKeyFarmingDeps {
  return {
    loadCandidates: async since =>
      (await UserApiKey.distinct('userId', { createdAt: { $gte: since }, ...PERSONAL_KEY_FILTER })).map(String),
    loadFacts: async (userId, now) => {
      const user = await User.findById(userId, { createdAt: 1, organizationId: 1 }).lean<{
        createdAt?: Date;
        organizationId?: unknown;
      }>();
      if (!user?.createdAt) return null;
      const age = now.getTime() - user.createdAt.getTime();
      if (age < FAST_KEY_FARMING_MIN_AGE_MS || age > FAST_KEY_FARMING_MAX_AGE_MS) return null;
      const signedUpAt = user.createdAt;
      const [mfa, firstKey, nonApiUsageEvents, plans] = await Promise.all([
        UserAuthAuditLogModel.findOne({ userId, event: 'mfa_enrolled' }, { createdAt: 1 })
          .sort({ createdAt: 1 })
          .lean<{ createdAt: Date }>(),
        UserApiKey.findOne({ userId, ...PERSONAL_KEY_FILTER }, { createdAt: 1 })
          .sort({ createdAt: 1 })
          .lean<{ createdAt: Date }>(),
        // Only key-authenticated events carry apiKeyId, so its absence marks usage outside the API.
        UsageEvent.countDocuments({ userId, createdAt: { $gte: signedUpAt }, apiKeyId: null }),
        getActiveSubscriptionsForUser(userId),
      ]);
      return {
        signedUpAt,
        selfServeFree: !user.organizationId && plans.length === 0,
        mfaEnrolledAt: mfa?.createdAt ?? null,
        firstApiKeyAt: firstKey?.createdAt ?? null,
        nonApiUsageEvents,
      };
    },
    recordOnce: async (input, userId) => {
      const key = `${DEDUPE_PREFIX}:${userId}`;
      if (!(await cacheRepository.claimDedup(key, { userId }, DEDUPE_TTL_MS)).claimed) return false;
      try {
        await shadowDetectionRepository.record(input);
        return true;
      } catch (error) {
        await cacheRepository.deleteByKey(key);
        throw error;
      }
    },
  };
}
