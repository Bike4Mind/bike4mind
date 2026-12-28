import { CREDITS_PER_USD_COST, isShadowTier, type ICacheRepository } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { isYoungAccount } from './llmUsageSettledAccount';

/**
 * A chat turn that delivered nothing is not charged, up to this much model cost per user per day.
 * Past it, turns are charged as usual. Sized so one turn with a very large prompt fits the free
 * allowance, and an evening of them the paid one.
 */
export const EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS = 12_000;
export const EMPTY_TURN_WAIVER_FREE_DAILY_CREDITS = 2_000;

/** Any plan, less than a week old or of unknown age. */
export const EMPTY_TURN_WAIVER_NEW_ACCOUNT_DAILY_CREDITS = 500;

/**
 * Each waiver uses at least 1/10 of the allowance: a stopped call reports no output, so its
 * recorded cost can be far below the real one.
 */
const MAX_WAIVERS_PER_DAY = 10;
const WINDOW_MS = 24 * 60 * 60 * 1000;

type WaiverUser = NonNullable<Parameters<typeof isShadowTier>[0]> & { id: string; createdAt?: Date | null };

/** True when the turn may go uncharged; the allowance is claimed atomically. Never throws: a failed claim charges the turn. */
export async function claimEmptyTurnWaiver(
  {
    user,
    hasPaidPlan,
    costUsd,
    now = new Date(),
  }: { user: WaiverUser; hasPaidPlan: boolean; costUsd: number; now?: Date },
  { cache, logger }: { cache: Pick<ICacheRepository, 'tryAddWithinLimitFixedWindow'>; logger: Pick<Logger, 'warn'> }
): Promise<boolean> {
  if (isShadowTier(user) || !Number.isFinite(costUsd)) return false;
  const established = !!user.createdAt && !isYoungAccount(user.createdAt, now);
  const establishedAllowance = hasPaidPlan
    ? EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS
    : EMPTY_TURN_WAIVER_FREE_DAILY_CREDITS;
  const allowance = established ? establishedAllowance : EMPTY_TURN_WAIVER_NEW_ACCOUNT_DAILY_CREDITS;
  // Trimmed before the ceil so float noise cannot add a credit.
  const costCredits = Math.ceil(Number((costUsd * CREDITS_PER_USD_COST).toFixed(6)));
  try {
    const { success } = await cache.tryAddWithinLimitFixedWindow(
      `empty-turn-waiver:${user.id}`,
      Math.max(costCredits, allowance / MAX_WAIVERS_PER_DAY),
      allowance,
      WINDOW_MS
    );
    return success;
  } catch (error) {
    logger.warn('Could not claim the empty-turn allowance; charging the turn', { userId: user.id, error });
    return false;
  }
}
