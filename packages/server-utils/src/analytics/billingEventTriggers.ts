import type Stripe from 'stripe';
import { minorUnitsPerMajor } from '../integrations/stripe/currency';
import { SubscriptionOwnerType, type ISubscription, type SubscriptionMetadata } from '../lib/subscriptions/types';
import {
  invoiceSoldByProductId,
  planDetails,
  rowTimestamps,
  subscriptionPeriodEnd,
  wholeDaysBetween,
} from './billingEventDetails';
import type { BillingEventInput, PurchaseCreditUser, PurchaseEventInput } from './signupEvents';

// What each Stripe-driven billing event says, from the Stripe object that triggered it and the
// user it is about. The live trigger sites (the Stripe webhook and the invoice worker) and the
// replay script (packages/scripts replayOverwatchBillingEvents.ts) both build through these, so a
// replayed event carries the eventId and fields the live one did. Lookups stay with the callers.

/**
 * The user a subscription invoice's purchase is credited to: the metadata user of a user-owned
 * subscription, or of a legacy one with no owner type. The raw metadata is checked too, since the
 * compatibility parse can erase an invalid Organization ownerType.
 */
export function subscriptionPurchaseUserId(
  metadata: Pick<SubscriptionMetadata, 'userId' | 'ownerType'>,
  subscription: Pick<Stripe.Subscription, 'metadata'>
): string | undefined {
  if (!metadata.userId) return undefined;
  const userOwned = metadata.ownerType === SubscriptionOwnerType.User || !subscription.metadata.ownerType;
  return userOwned ? metadata.userId : undefined;
}

/** The purchase a paid subscription invoice reports (invoice.payment_succeeded, via the worker). */
export function subscriptionInvoicePurchase(opts: {
  invoice: Pick<Stripe.Invoice, 'id' | 'amount_paid' | 'currency' | 'billing_reason' | 'lines'>;
  payer: PurchaseCreditUser | null | undefined;
  visitId?: string;
}): PurchaseEventInput {
  const { invoice } = opts;
  return {
    user: opts.payer,
    paymentId: invoice.id,
    kind: 'subscription',
    amountMinor: invoice.amount_paid,
    currency: invoice.currency,
    billingReason: invoice.billing_reason,
    visitId: opts.visitId,
    periodEnd: subscriptionPeriodEnd(invoice),
    soldByProductId: invoiceSoldByProductId(invoice),
  };
}

/** The purchase a paid credit-pack payment intent reports (payment_intent.succeeded). */
export function creditPackPurchase(opts: {
  intent: Pick<Stripe.PaymentIntent, 'id' | 'amount' | 'amount_received' | 'currency'>;
  buyer: PurchaseCreditUser | null | undefined;
  visitId?: string;
}): PurchaseEventInput {
  const { intent } = opts;
  return {
    user: opts.buyer,
    paymentId: intent.id,
    kind: 'credits',
    amountMinor: intent.amount_received ?? intent.amount,
    currency: intent.currency,
    visitId: opts.visitId,
  };
}

/**
 * A failed subscription invoice attempt (invoice.payment_failed). Each attempt is its own event, so
 * the attempt number is in the occurrence. Undefined for an invoice with nothing due.
 */
export function subscriptionPaymentFailed(opts: {
  invoice: Pick<Stripe.Invoice, 'id' | 'amount_due' | 'currency' | 'attempt_count' | 'billing_reason'>;
  user: PurchaseCreditUser | null | undefined;
}): BillingEventInput | undefined {
  const { invoice } = opts;
  if (!(invoice.amount_due > 0) || !invoice.currency) return undefined;
  return {
    user: opts.user,
    event: 'payment_failed',
    occurrence: `${invoice.id}:${invoice.attempt_count ?? 0}`,
    metadata: {
      kind: 'subscription',
      value: invoice.amount_due / minorUnitsPerMajor(invoice.currency),
      currency: invoice.currency.toUpperCase(),
      attempt: invoice.attempt_count ?? 0,
      ...(invoice.billing_reason && { billingReason: invoice.billing_reason }),
    },
  };
}

/**
 * Whether a failed payment intent is a credit pack of this stage with something to report: the
 * filters payment_intent.succeeded applies, so subscription intents (invoice.payment_failed reports
 * those) and other stages' intents stay out.
 */
export function isReportableCreditPaymentFailure(
  intent: Pick<Stripe.PaymentIntent, 'metadata' | 'amount' | 'currency'>,
  stage: string
): boolean {
  return (
    intent.metadata?.environment === stage &&
    Number(intent.metadata?.credits) >= 1 &&
    intent.amount > 0 &&
    !!intent.currency
  );
}

/**
 * A failed credit-pack payment (payment_intent.payment_failed), keyed on the Stripe event, which a
 * redelivery repeats. The caller checks isReportableCreditPaymentFailure first.
 */
export function creditPaymentFailed(opts: {
  stripeEventId: string;
  intent: Pick<Stripe.PaymentIntent, 'amount' | 'currency'>;
  buyer: PurchaseCreditUser | null | undefined;
}): BillingEventInput {
  const { intent } = opts;
  return {
    user: opts.buyer,
    event: 'payment_failed',
    occurrence: opts.stripeEventId,
    metadata: {
      kind: 'credits',
      value: intent.amount / minorUnitsPerMajor(intent.currency),
      currency: intent.currency.toUpperCase(),
    },
  };
}

/**
 * The end of a subscription (customer.subscription.deleted), keyed on the subscription, which ends
 * once. How long it ran is Stripe's start_date to ended_at, not canceled_at: on a period-end cancel,
 * canceled_at is when the cancel was requested. The row's createdAt and `deliveredAt` stand in for a
 * payload missing either.
 */
export function subscriptionEnded(opts: {
  subscription: Pick<Stripe.Subscription, 'id' | 'start_date' | 'ended_at' | 'cancellation_details'>;
  row: ISubscription;
  user: PurchaseCreditUser | null | undefined;
  deliveredAt: Date;
}): BillingEventInput {
  const { subscription, row } = opts;
  const startedAt = subscription.start_date ? new Date(subscription.start_date * 1000) : rowTimestamps(row).createdAt;
  const endedAt = subscription.ended_at ? new Date(subscription.ended_at * 1000) : opts.deliveredAt;
  const daysSubscribed = wholeDaysBetween(startedAt, endedAt);
  return {
    user: opts.user,
    event: 'subscription_ended',
    occurrence: subscription.id,
    metadata: {
      reason: subscription.cancellation_details?.reason ?? 'unknown',
      ...planDetails(row.priceId),
      ...(daysSubscribed !== undefined && { daysSubscribed }),
    },
  };
}
