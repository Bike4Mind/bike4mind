import type { CheapLaneTurn, FreeTierDailyAllowance, IUserDocument } from '@bike4mind/common';
import {
  shouldExcludeCheapLaneSpend,
  decideCheapLane,
  readCheapLaneSettings,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  freeTierDailyCreditHeaderValues,
  TooManyRequestsError,
} from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import type { ILogger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import { persistedIsAdmin } from '../auth/apiKeyAdminScope';
import { recordUserLimitEvent } from './userLimitEvents';
import { emitCheapLaneMetric } from './cheapLaneMetric';

interface IUserRepository {
  findById(id: string): Promise<IUserDocument | null>;
}

type DailySpendRepository = {
  findDailySpendByUser(userId: string, since: Date, options?: { cheapLane?: 'only' | 'exclude' }): Promise<number>;
  systemCostUsdByUserSince(userId: string, since: Date): Promise<number>;
};

type CapCheckInput =
  // Caller already holds the resolved user (e.g. request middleware) - no extra DB read.
  | { user: IUserDocument; userId?: never; userRepository?: never }
  // Caller only has a user ID - the lookup is deferred until after the enforceCredits gate.
  | { userId: string; userRepository: IUserRepository; user?: never };

/** 24 hours in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start of the UTC day the daily caps count from; the admin credit summary reports the same window. */
export function utcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** True for the 429 `checkFreeTierDailySpendCap` throws, so a caller can answer it instead of failing the turn. */
export function isFreeTierDailyCapError(error: unknown): error is TooManyRequestsError {
  return (
    error instanceof TooManyRequestsError && error.additionalInfo?.errorCode === DAILY_FREE_LIMIT_REACHED_ERROR_CODE
  );
}

/**
 * Whether the free-tier daily caps can refuse this user's personally billed turns: not an admin
 * and on the free rate tier, i.e. without paid standing (`packages/server-utils/src/entitlements/paidStanding.ts`). The
 * admin credit summary uses it so its cap chip matches this gate.
 */
export async function isFreeTierCapUser(
  user: IUserDocument,
  req?: ActiveSubscriptionsRequest,
  options?: { strict?: boolean }
): Promise<boolean> {
  // This is a billing exemption for the owner, independent of the key's permission scopes.
  if (persistedIsAdmin(user)) return false;
  // Dynamic: userRateTier pulls in the Subscription model at module init, which crashes route tests
  // that mock @bike4mind/database but never reach the cap check.
  const { resolveUserRateTier } = await import('../utils/userRateTier');
  // Without `throttle`: a restricted user keeps the cap of their subscription tier.
  const tier = await resolveUserRateTier(
    {
      id: user.id,
      isAdmin: user.isAdmin,
      tags: user.tags,
      lastCreditsPurchasedAt: user.lastCreditsPurchasedAt,
    },
    req,
    options
  );
  return tier === 'free';
}

/**
 * Throw a 429 `daily_free_limit_reached` if the user is on the free tier and
 * has already spent their daily credit allowance or their daily system cost
 * allowance (provider USD of system-sourced work, which often bills 0 credits).
 * No-op when enforceCredits is off, the user is on a paid/bypass tier, or no cap is configured.
 * Returns today's credit allowance when the credit cap applies, for the caller to expose as headers;
 * the 429 carries the same headers with nothing remaining.
 *
 * Call this AFTER `assertAiAccessAllowed` and BEFORE the credit hold, so a
 * capped user never produces a dangling hold that the sweep has to clean up.
 *
 * With `cheapLane` (from admitCheapLaneTurn, packages/server-utils/src/billing/cheapLane.ts) a cheap-lane turn
 * skips the credit cap and is held only to Cheap Lane - Daily Credit Ceiling when that is set; a turn on any
 * other model leaves cheap-lane spend out of its count, as does a caller that passes no turn while the lane is active
 * (a feature with its own hold, a paid tool in a lane turn). The system-cost cap applies either way.
 */
export async function checkFreeTierDailySpendCap({
  usageEventRepository,
  logger,
  req,
  billingOrganizationId,
  ...input
}: CapCheckInput & {
  usageEventRepository: DailySpendRepository;
  logger: ILogger;
  /** Request memo for the tier lookup, so it reuses the request's subscription reads. */
  req?: ActiveSubscriptionsRequest;
  /** When set, the turn bills an org rather than the user personally; the personal cap does not apply. */
  billingOrganizationId?: string | null;
  /** The turn's model against the cheap lane; absent counts the turn as before the lane existed. */
  cheapLane?: CheapLaneTurn;
  /**
   * Credits about to be charged (a paid tool call in a lane turn). With it, the credit cap refuses when spend plus
   * this would pass the cap, instead of only once spend has reached it.
   */
  pendingCredits?: number;
}): Promise<FreeTierDailyAllowance | undefined> {
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });

    const enforceCredits = getSettingsValue('enforceCredits', settings) === true;
    if (!enforceCredits) return undefined;

    // Org-billed turns are settled against the org's shared pool, not the user's personal credits.
    if (billingOrganizationId) return undefined;

    const steadyCap = getSettingsValue('freeTierDailySpendCapCredits', settings) ?? 0;
    const systemCapUsd = getSettingsValue('freeTierDailySystemCostCapUsd', settings) ?? 0;
    const laneSettings = readCheapLaneSettings(key => getSettingsValue(key, settings));
    const lane = decideCheapLane(laneSettings, input.cheapLane);
    const laneCap = lane === 'lane' ? laneSettings.dailySpendCapCredits : 0;
    if (steadyCap <= 0 && systemCapUsd <= 0 && laneCap <= 0) return undefined;

    // Reuse a resolved user; ID-only callers defer their lookup until enforcement is enabled.
    const user = 'user' in input && input.user ? input.user : await input.userRepository.findById(input.userId);
    if (!user) return undefined;
    // A degraded org-seat lookup cannot establish that the caller is free. Let the error
    // reach the fail-open handler instead of denying a paid seat's personal turn.
    if (!(await isFreeTierCapUser(user, req, { strict: true }))) return undefined;

    const now = new Date();
    const startOfDay = utcMidnight(now);
    const resetAt = new Date(startOfDay.getTime() + DAY_MS);
    let allowance: FreeTierDailyAllowance | undefined;
    const capReached = (message: string, detail: Record<string, unknown>) => {
      logger.info('[freeTierDailyCapGate] daily cap reached', { userId: user.id, ...detail });
      return new TooManyRequestsError(message, {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
        // Seconds until the next UTC midnight; becomes the Retry-After header.
        retryAfter: Math.ceil((resetAt.getTime() - now.getTime()) / 1000),
        // Either cap ends the day, so nothing is left even when the system-cost cap is the one that refused.
        ...(allowance
          ? { rateLimitHeaders: freeTierDailyCreditHeaderValues({ ...allowance, remainingCredits: 0 }) }
          : {}),
      });
    };

    if (lane === 'lane') {
      if (laneCap > 0) {
        const laneSpend = await usageEventRepository.findDailySpendByUser(user.id, startOfDay, {
          cheapLane: 'only',
        });
        allowance = { limitCredits: laneCap, remainingCredits: Math.max(0, Math.ceil(laneCap - laneSpend)), resetAt };
        if (laneSpend >= laneCap) {
          await recordUserLimitEvent({
            userId: user.id,
            kind: 'free_tier_daily_cap',
            details: { cheapLane: true, capCredits: laneCap, spentCredits: Math.ceil(laneSpend) },
          });
          void emitCheapLaneMetric('refused', 'dailyCredits');
          throw capReached('Daily limit for the low-cost models reached. Try again tomorrow.', {
            cheapLane: true,
            spentToday: laneSpend,
            dailyCap: laneCap,
          });
        }
      }
    } else if (steadyCap > 0) {
      // A legacy user without createdAt predates the ramp, so it gets the steady-state cap.
      const accountAgeMs = user.createdAt ? now.getTime() - new Date(user.createdAt).getTime() : Infinity;
      let cap: number;
      if (accountAgeMs < DAY_MS) {
        cap = getSettingsValue('freeTierDay1SpendCapCredits', settings) ?? steadyCap;
        if (cap <= 0) cap = steadyCap;
      } else if (accountAgeMs < 7 * DAY_MS) {
        cap = getSettingsValue('freeTierDays2To7SpendCapCredits', settings) ?? steadyCap;
        if (cap <= 0) cap = steadyCap;
      } else {
        cap = steadyCap;
      }

      const todaySpend = shouldExcludeCheapLaneSpend(lane, input.cheapLane, laneSettings)
        ? await usageEventRepository.findDailySpendByUser(user.id, startOfDay, { cheapLane: 'exclude' })
        : await usageEventRepository.findDailySpendByUser(user.id, startOfDay);
      allowance = { limitCredits: cap, remainingCredits: Math.max(0, Math.ceil(cap - todaySpend)), resetAt };
      const pending = input.pendingCredits ?? 0;
      if (pending > 0 ? todaySpend + pending > cap : todaySpend >= cap) {
        await recordUserLimitEvent({
          userId: user.id,
          kind: 'free_tier_daily_cap',
          details: { capCredits: cap, spentCredits: Math.ceil(todaySpend) },
        });
        throw capReached('Daily free-tier credit limit reached. Try again tomorrow.', {
          spentToday: todaySpend,
          dailyCap: cap,
        });
      }
    }

    if (systemCapUsd > 0) {
      const systemCostUsd = await usageEventRepository.systemCostUsdByUserSince(user.id, startOfDay);
      if (systemCostUsd >= systemCapUsd) {
        await recordUserLimitEvent({
          userId: user.id,
          kind: 'free_tier_daily_cap',
          details: { capUsd: systemCapUsd, spentUsd: Number(systemCostUsd.toFixed(4)) },
        });
        throw capReached('Daily free-tier usage limit reached. Try again tomorrow.', {
          systemCostUsdToday: systemCostUsd,
          dailySystemCostCapUsd: systemCapUsd,
        });
      }
    }
    return allowance;
  } catch (err) {
    if (err instanceof TooManyRequestsError) throw err;
    // Fail open: a transient DB or settings read failure must not block the user.
    logger.warn('[freeTierDailyCapGate] cap check failed; allowing request', { error: err });
    return undefined;
  }
}
