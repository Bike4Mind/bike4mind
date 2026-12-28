import { CREDITS_PER_USD_COST, isShadowTier, type ICacheRepository } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { getSettingsValue } from '@bike4mind/utils';
import { isYoungAccount } from './llmUsageSettledAccount';

/** Daily model cost, in credits, that may go uncharged: per user, and over all users. */
export type UnchargedTurnAllowances = {
  paid: number;
  free: number;
  /** Any plan, less than a week old or of unknown age. */
  newAccount: number;
  /** The same limit summed over all accounts of a kind. New accounts have their own, so they cannot use up the other. */
  sharedEstablished: number;
  sharedNewAccounts: number;
};

export function unchargedTurnAllowances(settings: Record<string, string>): UnchargedTurnAllowances {
  return {
    paid: Number(getSettingsValue('unchargedTurnPaidDailyCredits', settings)),
    free: Number(getSettingsValue('unchargedTurnFreeDailyCredits', settings)),
    newAccount: Number(getSettingsValue('unchargedTurnNewAccountDailyCredits', settings)),
    sharedEstablished: Number(getSettingsValue('unchargedTurnEstablishedSharedDailyCredits', settings)),
    sharedNewAccounts: Number(getSettingsValue('unchargedTurnNewAccountsSharedDailyCredits', settings)),
  };
}

/**
 * Each waiver uses at least 1/10 of the allowance: the output of a stopped call is often an
 * estimate, and its recorded cost can be below the real one.
 */
const MAX_WAIVERS_PER_DAY = 10;
/** The same for the shared limits, but flat, so cheap turns do not use them up for everyone. */
const MIN_SHARED_CLAIM_CREDITS = 50;
const WINDOW_MS = 24 * 60 * 60 * 1000;
/** Tries at a partial claim, each lost only to a concurrent claim that took the room first. */
const MAX_CLAIM_ATTEMPTS = 3;

type WaiverUser = NonNullable<Parameters<typeof isShadowTier>[0]> & { id: string; createdAt?: Date | null };
type WaiverCache = Pick<ICacheRepository, 'tryAddWithinLimitFixedWindow' | 'releaseFromFixedWindow'>;

/** Claims `amount` from the key's daily window, or whatever is left of it. */
async function claimUpTo(
  cache: WaiverCache,
  key: string,
  amount: number,
  limit: number
): Promise<{ claimed: number; expiresAt?: Date }> {
  let claim = Math.min(amount, limit);
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS && claim > 0; attempt++) {
    const { success, count, expiresAt } = await cache.tryAddWithinLimitFixedWindow(key, claim, limit, WINDOW_MS);
    if (success) return { claimed: claim, expiresAt };
    claim = Math.min(claim, limit - count);
  }
  return { claimed: 0 };
}

/**
 * The share, 0 to 1, of the cost of a chat turn that delivered nothing or ended in an error that goes
 * uncharged. Both draw on the same daily limits, claimed atomically; what does not fit is charged.
 * Never throws: a failed claim charges the turn.
 */
export async function claimEmptyTurnWaiver(
  {
    user,
    hasPaidPlan,
    costUsd,
    allowances,
    now = new Date(),
  }: {
    user: WaiverUser;
    hasPaidPlan: boolean;
    costUsd: number;
    allowances: UnchargedTurnAllowances;
    now?: Date;
  },
  { cache, logger }: { cache: WaiverCache; logger: Pick<Logger, 'warn'> }
): Promise<number> {
  if (isShadowTier(user) || !Number.isFinite(costUsd)) return 0;
  const established = !!user.createdAt && !isYoungAccount(user.createdAt, now);
  const establishedAllowance = hasPaidPlan ? allowances.paid : allowances.free;
  const allowance = established ? establishedAllowance : allowances.newAccount;
  if (!(allowance > 0)) return 0;
  const shared = established
    ? { kind: 'established', limit: allowances.sharedEstablished }
    : { kind: 'new', limit: allowances.sharedNewAccounts };
  // Trimmed before the ceil so float noise cannot add a credit.
  const costCredits = Math.ceil(Number((costUsd * CREDITS_PER_USD_COST).toFixed(6)));
  const claim = Math.max(costCredits, allowance / MAX_WAIVERS_PER_DAY);
  try {
    const userKey = `empty-turn-waiver:${user.id}`;
    const fromUser = await claimUpTo(cache, userKey, claim, allowance);
    if (fromUser.claimed <= 0) return 0;
    const covered = Math.min(costCredits, fromUser.claimed);
    const sharedClaim = Math.max(covered, MIN_SHARED_CLAIM_CREDITS);
    const fromShared = await claimUpTo(cache, `empty-turn-waiver-shared:${shared.kind}`, sharedClaim, shared.limit);
    const grantedShare = fromShared.claimed / sharedClaim;
    if (grantedShare < 1) {
      logger.warn('[EMPTY_TURN_SHARED_LIMIT] Shared daily limit for uncharged turns reached', shared);
      await cache.releaseFromFixedWindow(userKey, fromUser.claimed * (1 - grantedShare), fromUser.expiresAt);
    }
    return covered >= costCredits ? grantedShare : (covered / costCredits) * grantedShare;
  } catch (error) {
    logger.warn('Could not claim the empty-turn allowance; charging the turn', { userId: user.id, error });
    return 0;
  }
}
