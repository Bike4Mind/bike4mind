import { CREDITS_PER_USD_COST } from '@bike4mind/common';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import type { ILogger } from '@bike4mind/observability';
import type { CheapLaneBudget, PlatformBudgetHold } from '@bike4mind/services/llm';

/**
 * The platform's daily budget for cheap-lane turns of accounts that are out of credits. Every turn holds its
 * cost against two UTC-day windows first, the account's and the platform's, and settles to the actual cost after.
 * These turns charge no credits, so the lane ceiling that counts charged credits (freeTierDailyCapGate.ts) cannot
 * see them; the account window here applies the same amount instead.
 */

const HOUR_MS = 60 * 60 * 1000;
// A refused claim's duplicate-key error would otherwise abort the caller's transaction.
const OUTSIDE_TXN = { outsideTransaction: true } as const;

const toMicroUsd = (usd: number) => Math.ceil(usd * 1_000_000);

type Grant = { key: string; amount: number; expiresAt: Date };
type Window = { key: string; limit: number; message: string };

// A failed release leaves spend over-counted, which can only refuse turns early.
const release = (grants: Grant[]) =>
  Promise.allSettled(
    grants
      .filter(grant => grant.amount > 0)
      .map(grant => cacheRepository.releaseFromFixedWindow(grant.key, grant.amount, grant.expiresAt, OUTSIDE_TXN))
  );

export function createCheapLaneBudget({
  userId,
  platformDailyUsd,
  accountDailyCredits,
  logger,
  now = () => new Date(),
}: {
  userId: string;
  platformDailyUsd: number;
  accountDailyCredits: number;
  logger: ILogger;
  now?: () => Date;
}): CheapLaneBudget {
  const claim = async (maxCostUsd: number): Promise<{ grants: Grant[]; hold: number } | { refusedBy: Window }> => {
    const at = now();
    const day = at.toISOString().slice(0, 10);
    // An hour past midnight, so the window outlives the day its key names.
    const ttlMs = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1) - at.getTime() + HOUR_MS;
    const hold = Math.max(1, toMicroUsd(maxCostUsd));
    const windows: Window[] = [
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
    ];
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
        logger.info('[CHEAP_LANE] Out-of-credits turn refused by a daily budget', {
          userId,
          window: claimed.refusedBy.key,
        });
        return { refused: true, refusal: { message: claimed.refusedBy.message, code: 'insufficient_credits' } };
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
