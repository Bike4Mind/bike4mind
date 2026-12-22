import { pickDisplayedSubscription } from '../subscriptions/types';
import { findSubscriptionPlan, SUBSCRIPTION_PLANS_MAP, TEAM_PLAN } from './constants';
import { IUserSubscription, SubscriptionPlanDetail, SubscriptionPlanInterval, UserSubscriptionTier } from './types';

export function getIntervalLabel(interval: SubscriptionPlanInterval) {
  switch (interval) {
    case SubscriptionPlanInterval.Monthly:
      return 'Monthly';
    case SubscriptionPlanInterval.Yearly:
      return 'Yearly';
    default:
      return 'Unknown Interval';
  }
}

/**
 * Whether a tier change is an upgrade (newTier outranks oldTier).
 */
export function isUpgrade(oldTier: UserSubscriptionTier, newTier: UserSubscriptionTier) {
  return newTier > oldTier;
}

/**
 * Look up a subscription plan by its Stripe priceId.
 */
export function getSubscriptionPlanByPriceId(priceId: string) {
  return findSubscriptionPlan(priceId);
}

/**
 * The plan an active subscription row confers, for tier and plan resolution: an individual plan,
 * or the Team plan for an org-owned row. Not for checkout or plan changes, which must stay on
 * SUBSCRIPTION_PLANS.
 */
export function getEntitlingPlanByPriceId(priceId: string):
  | (Pick<
      SubscriptionPlanDetail,
      'priceId' | 'name' | 'interval' | 'tier' | 'overwatchProductId' | 'excludedFromPaidStanding'
    > & {
      credits?: number;
    })
  | undefined {
  if (!priceId) return undefined;
  if (Object.hasOwn(SUBSCRIPTION_PLANS_MAP, priceId)) return SUBSCRIPTION_PLANS_MAP[priceId];
  return priceId === TEAM_PLAN.priceId ? TEAM_PLAN : undefined;
}

/**
 * Whether `priceId` is a known plan with no tier: a separate product held alongside the B4M plan
 * ladder, which the change route refuses. An unknown price is not one.
 */
export function isStandalonePlanPriceId(priceId: string): boolean {
  const plan = findSubscriptionPlan(priceId);
  return !!plan && plan.tier === undefined;
}

/**
 * The row to show a user as their own plan: `pickDisplayedSubscription`'s rule, with a standalone plan
 * shown only when there is no other, so it never hides the B4M plan held beside it.
 */
export function pickDisplayedUserPlan(subscriptions: readonly IUserSubscription[]): IUserSubscription | undefined {
  return (
    pickDisplayedSubscription(subscriptions.filter(sub => !isStandalonePlanPriceId(sub.priceId))) ??
    pickDisplayedSubscription(subscriptions)
  );
}

/**
 * The highest ladder tier across active subscription rows, or undefined when none is on the ladder.
 * Plans with no `tier` (standalone single-product plans sold off the main ladder) confer none.
 */
export function getHighestLadderTier(
  activeSubscriptions: readonly { priceId: string }[]
): UserSubscriptionTier | undefined {
  let highestTier: UserSubscriptionTier | undefined;
  for (const subscription of activeSubscriptions) {
    const planTier = getEntitlingPlanByPriceId(subscription.priceId)?.tier;
    if (planTier !== undefined && (highestTier === undefined || planTier > highestTier)) {
      highestTier = planTier;
    }
  }
  return highestTier;
}

/**
 * Checks if subscription plans are of the same tier.
 */
export function isSameTier(oldTier: UserSubscriptionTier, newTier: UserSubscriptionTier) {
  return oldTier === newTier;
}
