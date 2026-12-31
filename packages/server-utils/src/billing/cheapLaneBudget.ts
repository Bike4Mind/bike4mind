import { CREDITS_PER_USD_COST } from '@bike4mind/common';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import type { ILogger } from '@bike4mind/observability';
import type { ChatPayerRefusal, CheapLaneBudget, PlatformBudgetHold } from '@bike4mind/services/llm';

/**
 * Daily budgets for turns the platform pays for: cheap-lane turns of accounts that are out of credits, and free tries
 * of the trial model (modelTrial.ts). Every turn holds its cost against UTC-day windows first and settles to the
 * actual cost after.
 */

const HOUR_MS = 60 * 60 * 1000;
// A refused claim's duplicate-key error would otherwise abort the caller's transaction.
const OUTSIDE_TXN = { outsideTransaction: true } as const;

const toMicroUsd = (usd: number) => Math.ceil(usd * 1_000_000);

type Grant = { key: string; amount: number; expiresAt: Date };
type Window = { key: string; limit: number; message: string; code?: ChatPayerRefusal['code'] };

// A failed release leaves spend over-counted, which can only refuse turns early.
const release = (grants: Grant[]) =>
  Promise.allSettled(
    grants
      .filter(grant => grant.amount > 0)
      .map(grant => cacheRepository.releaseFromFixedWindow(grant.key, grant.amount, grant.expiresAt, OUTSIDE_TXN))
  );

const utcDay = (at: Date) => at.toISOString().slice(0, 10);

/**
 * These turns charge no credits, so the lane ceiling that counts charged credits (freeTierDailyCapGate.ts) cannot see
 * them; the account window here applies the same amount instead.
 */
export function createCheapLaneBudget({
  userId,
  platformDailyUsd,
  accountDailyCredits,
  logger,
  now,
}: {
  userId: string;
  platformDailyUsd: number;
  accountDailyCredits: number;
  logger: ILogger;
  now?: () => Date;
}): CheapLaneBudget {
  return createDailyBudget({
    userId,
    logger,
    now,
    refusedLog: '[CHEAP_LANE] Out-of-credits turn refused by a daily budget',
    windowsFor: day => [
      {
        key: `cheapLane:outOfCredits:${day}:account:${userId}`,
        limit: toMicroUsd(accountDailyCredits / CREDITS_PER_USD_COST),
        message:
          'You are out of credits and have reached the daily limit for the low-cost models. Add credits to keep going, or try again tomorrow.',
      },
      {
        key: `cheapLane:outOfCredits:${day}:platform`,
        limit: toMicroUsd(platformDailyUsd),
        message: 'You are out of credits. Add credits to keep going, or try again tomorrow.',
      },
    ],
  });
}

const modelTrialKey = (day: string) => `modelTrial:${day}:platform`;

/** One window across all accounts; the tries per account are counted by modelTrialUseRepository. */
export function createModelTrialBudget({
  userId,
  dailyUsd,
  logger,
  now,
}: {
  userId: string;
  dailyUsd: number;
  logger: ILogger;
  now?: () => Date;
}): CheapLaneBudget {
  return createDailyBudget({
    userId,
    logger,
    now,
    refusedLog: '[MODEL_TRIAL] Try refused by the daily budget',
    windowsFor: day => [
      {
        key: modelTrialKey(day),
        limit: toMicroUsd(dailyUsd),
        message: "Today's free tries have all been used. This one was not counted; try again tomorrow.",
        // Not insufficient_credits, which would tell the user to top up a balance this turn never touched.
        code: 'spend_cap_exceeded',
      },
    ],
  });
}

/** Whether today's trial budget can still hold `minimumUsd`. Advisory: the hold a turn takes is what enforces it. */
export async function modelTrialBudgetHasRoom(dailyUsd: number, at = new Date(), minimumUsd = 0): Promise<boolean> {
  const window = await cacheRepository.findByKey(modelTrialKey(utcDay(at)));
  const spent = (window?.result as { count?: unknown } | undefined)?.count;
  const hold = Math.max(1, toMicroUsd(minimumUsd));
  return (typeof spent === 'number' ? spent : 0) + hold <= toMicroUsd(dailyUsd);
}

function createDailyBudget({
  userId,
  logger,
  now = () => new Date(),
  refusedLog,
  windowsFor,
}: {
  userId: string;
  logger: ILogger;
  now?: () => Date;
  refusedLog: string;
  /** Claimed in order; `day` is the UTC date the keys must name. */
  windowsFor: (day: string) => Window[];
}): CheapLaneBudget {
  const claim = async (maxCostUsd: number): Promise<{ grants: Grant[]; hold: number } | { refusedBy: Window }> => {
    const at = now();
    // An hour past midnight, so the window outlives the day its key names.
    const ttlMs = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1) - at.getTime() + HOUR_MS;
    const hold = Math.max(1, toMicroUsd(maxCostUsd));
    const windows = windowsFor(utcDay(at));
    const grants: Grant[] = [];
    try {
      for (const window of windows) {
        const claimed = await cacheRepository.tryAddWithinLimitFixedWindow(
          window.key,
          hold,
          window.limit,
          ttlMs,
          OUTSIDE_TXN
        );
        if (!claimed.success) {
          await release(grants);
          return { refusedBy: window };
        }
        grants.push({ key: window.key, amount: hold, expiresAt: claimed.expiresAt });
      }
    } catch (error) {
      await release(grants);
      throw error;
    }
    return { grants, hold };
  };

  return {
    reserve: async ({ preferredUsd, minimumUsd }) => {
      let holdUsd = preferredUsd;
      let claimed = await claim(preferredUsd);
      if ('refusedBy' in claimed && minimumUsd < preferredUsd) {
        holdUsd = minimumUsd;
        claimed = await claim(minimumUsd);
      }
      if ('refusedBy' in claimed) {
        logger.info(refusedLog, {
          userId,
          window: claimed.refusedBy.key,
        });
        const { message, code = 'insufficient_credits' } = claimed.refusedBy;
        return { refused: true, refusal: { message, code } };
      }
      return holdFor(claimed.grants, claimed.hold, holdUsd);
    },
  };
}

function holdFor(grants: Grant[], hold: number, holdUsd: number): PlatformBudgetHold {
  let closed = false;
  const close = () => {
    if (closed) return false;
    closed = true;
    return true;
  };
  return {
    refused: false,
    holdUsd,
    settle: async ({ costUsd }) => {
      // A non-finite cost is unknown, so the full hold stays charged.
      if (!close() || !Number.isFinite(costUsd)) return;
      const charged = Math.min(hold, Math.max(0, toMicroUsd(costUsd)));
      await release(grants.map(grant => ({ ...grant, amount: hold - charged })));
    },
    release: async () => {
      if (close()) await release(grants);
    },
    abandon: async () => {
      close();
    },
  };
}
