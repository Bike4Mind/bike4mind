import type { ShadowDetectionAccountPaid } from '@bike4mind/common';
import { hasPurchasedCredits } from '@bike4mind/server-utils/entitlements/paidStanding';

export type DetectionAccountPaidDeps = {
  /** Keyed by account; an id with no user record is absent. */
  creditPurchaseStampsByIds: (userIds: string[]) => Promise<Map<string, Date | null>>;
  billedSubscriberIds: (userIds: string[]) => Promise<Set<string>>;
};

/**
 * Whether each account the Detections page lists ever paid: a credit purchase not since reversed, or a
 * subscription Stripe billed to it, lapsed ones included. An admin-granted plan and a seat on an
 * organization's plan are not payments by the account. Two batched reads however many accounts. An account
 * with no user record is left out, since nothing says it did not pay.
 */
export async function findDetectionAccountPaid(
  userIds: readonly string[],
  deps: DetectionAccountPaidDeps
): Promise<ShadowDetectionAccountPaid[]> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return [];
  const [stamps, subscribers] = await Promise.all([deps.creditPurchaseStampsByIds(ids), deps.billedSubscriberIds(ids)]);
  return ids.flatMap(userId => {
    if (subscribers.has(userId)) return [{ userId, hasPaid: true }];
    if (!stamps.has(userId)) return [];
    return [{ userId, hasPaid: hasPurchasedCredits({ lastCreditsPurchasedAt: stamps.get(userId) }) }];
  });
}
