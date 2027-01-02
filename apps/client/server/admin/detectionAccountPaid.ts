import type { ShadowDetectionAccountPaid } from '@bike4mind/common';
import { billingEventRepository, paymentAttemptRepository, userRepository } from '@bike4mind/database';
import { hasPurchasedCredits } from '@bike4mind/server-utils/entitlements/paidStanding';
import { SubscriptionOwnerType } from '@bike4mind/server-utils/lib/subscriptions/types';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';

export type DetectionAccountPaidDeps = {
  /** Keyed by account; an id with no user record is absent. */
  creditPurchaseStampsByIds: (userIds: string[]) => Promise<Map<string, Date | null>>;
  billedSubscriberIds: (userIds: string[]) => Promise<Set<string>>;
  /**
   * The accounts with a payment that Radar rated elevated or higher, drew an early fraud warning, was refunded
   * or was disputed (unless the dispute was won).
   */
  flaggedPayerIds: (userIds: string[]) => Promise<Set<string>>;
};

export const liveDetectionAccountPaidDeps: DetectionAccountPaidDeps = {
  creditPurchaseStampsByIds: ids => userRepository.findCreditPurchaseStamps(ids),
  billedSubscriberIds: ids => subscriptionRepository.findOwnersWithBilledSubscription(SubscriptionOwnerType.User, ids),
  flaggedPayerIds: async ids => {
    const [risky, followedUp] = await Promise.all([
      paymentAttemptRepository.findUsersWithRiskyPayment(ids),
      billingEventRepository.findUsersWithFlaggedPayment(ids),
    ]);
    return new Set([...risky, ...followedUp]);
  },
};

/**
 * Whether each account a detection names ever paid: a credit purchase not since reversed, or a subscription
 * Stripe billed to it, lapsed ones included. An admin-granted plan and a seat on an organization's plan are
 * not payments by the account. An account with no user record is left out, since nothing says it did not pay.
 * Batched reads however many accounts. A failed flag read leaves `paymentFlagged` null and is reported.
 */
export async function findDetectionAccountPaid(
  userIds: readonly string[],
  onFlagReadError: (error: unknown) => void,
  deps: DetectionAccountPaidDeps = liveDetectionAccountPaidDeps
): Promise<ShadowDetectionAccountPaid[]> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return [];
  const [stamps, subscribers] = await Promise.all([deps.creditPurchaseStampsByIds(ids), deps.billedSubscriberIds(ids)]);
  const known = ids.filter(userId => subscribers.has(userId) || stamps.has(userId));
  const payers = new Set(
    known.filter(
      userId => subscribers.has(userId) || hasPurchasedCredits({ lastCreditsPurchasedAt: stamps.get(userId) })
    )
  );
  const flagged =
    payers.size === 0
      ? new Set<string>()
      : await deps.flaggedPayerIds([...payers]).catch((error: unknown) => {
          onFlagReadError(error);
          return null;
        });
  return known.map(userId => {
    const hasPaid = payers.has(userId);
    return { userId, hasPaid, paymentFlagged: hasPaid && flagged ? flagged.has(userId) : null };
  });
}
