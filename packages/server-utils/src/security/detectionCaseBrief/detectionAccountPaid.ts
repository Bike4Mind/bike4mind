import type { ShadowDetectionAccountPaid } from '@bike4mind/common';
import { billingEventRepository, paymentAttemptRepository, userRepository } from '@bike4mind/database';
import { hasPurchasedCredits } from '../../entitlements/paidStanding';
import { SubscriptionOwnerType } from '../../lib/subscriptions/types';
import { subscriptionRepository } from '../../models/Subscription';

export type DetectionAccountPaidDeps = {
  /** Keyed by account; an id with no user record is absent. */
  creditPurchaseStampsByIds: (userIds: string[]) => Promise<Map<string, Date | null>>;
  billedSubscriberIds: (userIds: string[]) => Promise<Set<string>>;
  /** The accounts with a payment Radar rated elevated or higher, or that drew an early fraud warning. */
  flaggedPayerIds: (userIds: string[]) => Promise<Set<string>>;
};

export const liveDetectionAccountPaidDeps: DetectionAccountPaidDeps = {
  creditPurchaseStampsByIds: ids => userRepository.findCreditPurchaseStamps(ids),
  billedSubscriberIds: ids => subscriptionRepository.findOwnersWithBilledSubscription(SubscriptionOwnerType.User, ids),
  flaggedPayerIds: async ids => {
    const [risky, warned] = await Promise.all([
      paymentAttemptRepository.findUsersWithRiskyPayment(ids),
      billingEventRepository.findUsersWithFraudWarning(ids),
    ]);
    return new Set([...risky, ...warned]);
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
