import { StandardUnit } from '@aws-sdk/client-cloudwatch';
import { billingMismatchRepository, type BillingMismatchFinding } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { findSubscriptionPlan } from '@bike4mind/server-utils/lib/userSubscriptions/constants';
import { emitMetric } from '@bike4mind/server-utils/utils/cloudwatch';
import { stripe } from '@bike4mind/server-utils/integrations/stripe/stripe';
import { isStageSubscription } from '@workers/cron/subscriptionReconciliation/compareSubscription';
import { Resource } from 'sst';
import type Stripe from 'stripe';

/**
 * Makes a charged Stripe subscription that the webhook cannot match one-to-one with a row loud and
 * recorded: an ERROR log (paged to Slack by infra/logMonitor.ts), a Lumina5/Billing metric (alarmed in
 * infra/alarms.ts) and an open BillingMismatch finding for the admin Subscriptions view. It never cancels
 * or refunds: money movement stays an admin decision, as in the reconciliation cron.
 */

const BILLING_NAMESPACE = 'Lumina5/Billing';

export const BillingBackstopMetric = {
  DuplicateLiveSubscription: 'DuplicateLiveSubscription',
  RenewalWithoutRow: 'RenewalWithoutRow',
} as const;

type BillingBackstopMetricName = (typeof BillingBackstopMetric)[keyof typeof BillingBackstopMetric];

type StripeSubscriptionLike = {
  id: string;
  status: string;
  metadata?: Record<string, string> | null;
};

/** Must stay the shape apps/workers/src/cron/subscriptionReconciliation.ts writes, so a run refreshes it rather than contradicting it. */
export const orphanStripeFinding = (subscription: StripeSubscriptionLike): BillingMismatchFinding => ({
  stripeSubscriptionId: subscription.id,
  kind: 'orphan_stripe',
  subscriptionRowId: null,
  ownerType: subscription.metadata?.ownerType ?? null,
  ownerId: subscription.metadata?.organizationId || subscription.metadata?.userId || null,
  fields: [],
  stripeStatus: subscription.status,
});

/** `duplicateOf` is the live subscription this one repeats: the older one, which is the one to keep by default. */
export const duplicateLiveFinding = (args: {
  subscription: StripeSubscriptionLike;
  customerId: string;
  ownerType: string | null;
  ownerId: string | null;
  subscriptionRowId: string | null;
  duplicateOf: string;
}): BillingMismatchFinding => ({
  stripeSubscriptionId: args.subscription.id,
  kind: 'duplicate_live',
  subscriptionRowId: args.subscriptionRowId,
  ownerType: args.ownerType,
  ownerId: args.ownerId,
  stripeCustomerId: args.customerId,
  fields: [{ field: 'duplicateOf', mongo: null, stripe: args.duplicateOf }],
  stripeStatus: args.subscription.status,
});

/**
 * The webhook only sees rows, which store the price but not the Stripe product. Plans with a tier are rungs
 * of the one ladder /api/subscriptions/change moves a subscription along in place, so any two of them are a
 * duplicate; a tier-less plan is its own product and only collides with its own price.
 */
const planFamilyOf = (priceId: string): string => (findSubscriptionPlan(priceId)?.tier ? 'tiered' : `price:${priceId}`);

export const isSamePlanFamily = (priceId: string | null | undefined, otherPriceId: string | null | undefined) =>
  Boolean(priceId) && Boolean(otherPriceId) && planFamilyOf(priceId as string) === planFamilyOf(otherPriceId as string);

// Billed or about to be: the statuses an orphan or a duplicate is flagged in. Shared with the reconciliation cron.
export const LIVE_STRIPE_STATUSES = new Set(['active', 'trialing', 'past_due']);

type DuplicateCandidate = Pick<Stripe.Subscription, 'id' | 'created' | 'items'>;

/**
 * Keys two live subscriptions on one customer must share to be duplicates: a Stripe product, or the tier ladder.
 * The webhook and the reconciliation cron both group by these, so neither resolves what the other flagged.
 */
export const duplicateKeysOf = (subscription: Pick<Stripe.Subscription, 'items'>): Set<string> => {
  const keys = new Set<string>();
  for (const item of subscription.items.data) {
    const product = typeof item.price.product === 'string' ? item.price.product : item.price.product?.id;
    if (product) keys.add(`product:${product}`);
    // A price belongs to one product, so only the tier ladder, which can span products, needs its own key.
    if (findSubscriptionPlan(item.price.id)?.tier) keys.add('family:tiered');
  }
  return keys;
};

/** Creation order, ties broken by id: the older of a pair is kept, every newer one is the duplicate. */
export const compareByAge = (a: DuplicateCandidate, b: DuplicateCandidate) =>
  a.created - b.created || a.id.localeCompare(b.id);

export type StripeDuplicateCheck = { kind: 'checked'; duplicateOf: string | null } | { kind: 'unavailable' };

/**
 * The oldest live subscription on `customerId`, older than this one, in its stage and plan family. Read from Stripe
 * rather than from rows: the duplicate that matters most is the one whose own row was never written. Only an older
 * one counts, as in the cron: a first payment redelivered late for the older of a pair does not flag the keeper.
 * `unavailable` when Stripe cannot be read (logged; the nightly reconciliation still catches it): only then may a
 * caller fall back to its own rows, which carry no creation time and so cannot apply the age rule.
 */
export async function findLiveStripeDuplicate(
  subscription: Stripe.Subscription,
  customerId: string,
  logger: Logger
): Promise<StripeDuplicateCheck> {
  try {
    const listed = await stripe.subscriptions.list({ customer: customerId, limit: 100 });
    if (listed.has_more) {
      logger.warn(`[BillingBackstop] Customer ${customerId} has over 100 subscriptions; checked the first 100`);
    }
    const stage = Resource.App.stage;
    const keys = duplicateKeysOf(subscription);
    const [oldest] = listed.data
      .filter(
        other =>
          compareByAge(other, subscription) < 0 &&
          LIVE_STRIPE_STATUSES.has(other.status) &&
          isStageSubscription(other, stage) &&
          [...duplicateKeysOf(other)].some(key => keys.has(key))
      )
      .sort(compareByAge);
    return { kind: 'checked', duplicateOf: oldest?.id ?? null };
  } catch (error) {
    logger.warn(`[BillingBackstop] Could not list Stripe subscriptions for ${customerId} to check for a duplicate`, {
      error,
    });
    return { kind: 'unavailable' };
  }
}

export const emitBillingMetric = (name: BillingBackstopMetricName, value = 1) =>
  emitMetric(BILLING_NAMESPACE, name, value, { Stage: Resource.App.stage }, StandardUnit.Count);

// Best effort: the ERROR log has already paged, and a throw here would retry an event whose credits are committed.
const saveFinding = async (finding: BillingMismatchFinding, logger: Logger) => {
  try {
    await billingMismatchRepository.upsertOpen(finding, new Date());
  } catch (error) {
    logger.error(`[BillingBackstop] Could not record the ${finding.kind} finding for ${finding.stripeSubscriptionId}`, {
      error,
    });
  }
};

export async function reportDuplicateLiveSubscription(finding: BillingMismatchFinding, logger: Logger) {
  const duplicateOf = finding.fields.find(f => f.field === 'duplicateOf')?.stripe ?? 'unknown';
  logger.error(
    `[BillingBackstop] Second live Stripe subscription ${finding.stripeSubscriptionId} for ${finding.ownerType} ` +
      `${finding.ownerId} duplicates ${duplicateOf}. Neither was canceled or refunded; review it in Admin > Subscriptions.`,
    { finding }
  );
  await emitBillingMetric(BillingBackstopMetric.DuplicateLiveSubscription);
  await saveFinding(finding, logger);
}

/** The paid renewal still grants (renewals resolve the owner by customer id); this only makes the missing row visible. */
export async function reportRenewalWithoutRow(
  subscription: StripeSubscriptionLike,
  invoiceId: string | undefined,
  logger: Logger
) {
  logger.error(
    `[BillingBackstop] Paid invoice ${invoiceId ?? 'unknown'} renews Stripe subscription ${subscription.id}, ` +
      'which has no Subscription row. Credits were granted; the subscription is invisible to admin until a row exists.'
  );
  await emitBillingMetric(BillingBackstopMetric.RenewalWithoutRow);
  await saveFinding(orphanStripeFinding(subscription), logger);
}
