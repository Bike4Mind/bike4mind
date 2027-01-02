import type Stripe from 'stripe';
import {
  organizationRepository,
  paymentReviewRepository,
  userRepository,
  type PaymentReviewFacts,
} from '@bike4mind/database';
import type { PaymentReviewSubject } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { stripe } from '../integrations/stripe/stripe';
import { Config } from '../utils/config';

type Subject = { subject: PaymentReviewSubject; subjectId: string | null };

const idOf = (ref: string | { id: string } | null | undefined): string | null =>
  typeof ref === 'string' ? ref : (ref?.id ?? null);

/** Stripe timestamps are in seconds. */
const dateOf = (seconds: number): Date => new Date(seconds * 1000);

/**
 * Whose payment this is, or null when it is not this stage's. One Stripe account serves many stages,
 * so this keeps the billing event store's rule (apps/client/server/billing/billingEventStore.ts): a
 * payment stamped with another stage is never ours, and an unstamped one only when a local user or
 * organization holds its Stripe customer. Stripe copies the payment intent's metadata to the charge.
 */
async function resolveSubject(charge: Stripe.Charge): Promise<Subject | null> {
  const stampedStage = charge.metadata?.stage || charge.metadata?.environment || null;
  if (stampedStage && stampedStage !== Config.STAGE) return null;

  const customerId = idOf(charge.customer);
  if (customerId) {
    const user = await userRepository.findByStripeCustomerId(customerId);
    if (user) return { subject: 'user', subjectId: user.id };
    const organization = await organizationRepository.findByStripeCustomerId(customerId);
    if (organization) return { subject: 'organization', subjectId: organization.id };
  }
  if (!stampedStage) return null;

  const purchaser = charge.metadata?.userId ? await userRepository.findById(charge.metadata.userId) : null;
  return purchaser ? { subject: 'user', subjectId: purchaser.id } : { subject: 'unmatched', subjectId: null };
}

/**
 * The record for a Stripe review, or null when the review is not this stage's to track. Pass `charge`
 * when the caller already retrieved it. Throws when Stripe or the database cannot be read.
 */
export async function resolvePaymentReviewFacts(
  review: Stripe.Review,
  knownCharge: Stripe.Charge | null = null
): Promise<PaymentReviewFacts | null> {
  const chargeRef = knownCharge ?? review.charge;
  // Radar reviews a charge; without one there is no amount, customer or stage to go by.
  if (!chargeRef) return null;
  const charge = typeof chargeRef === 'string' ? await stripe.charges.retrieve(chargeRef) : chargeRef;
  const subject = await resolveSubject(charge);
  if (!subject) return null;
  return {
    stripeReviewId: review.id,
    chargeId: charge.id,
    paymentIntentId: idOf(review.payment_intent) ?? idOf(charge.payment_intent),
    amount: charge.amount,
    currency: charge.currency,
    riskLevel: charge.outcome?.risk_level ?? null,
    riskScore: charge.outcome?.risk_score ?? null,
    openedReason: review.opened_reason,
    ...subject,
    openedAt: dateOf(review.created),
    livemode: review.livemode,
  };
}

/**
 * Stores what a review webhook reported. `charge` is the event's charge when it was already retrieved.
 * Never throws: a failed delivery would be retried whole and repeat its Slack alert, and the hourly
 * sync (apps/workers/src/cron/paymentReviewSync.ts) repairs whatever is missed here.
 */
export async function recordPaymentReviewEvent(
  event: Stripe.ReviewOpenedEvent | Stripe.ReviewClosedEvent,
  charge: Stripe.Charge | null,
  logger: Logger
): Promise<void> {
  const review = event.data.object;
  try {
    const facts = await resolvePaymentReviewFacts(review, charge);
    if (!facts) {
      logger.info('[PaymentReviews] Ignored a review that is not for this stage', {
        reviewId: review.id,
        event: event.type,
      });
      return;
    }
    if (event.type === 'review.opened') {
      await paymentReviewRepository.recordOpened(facts);
      return;
    }
    await paymentReviewRepository.recordClosed(facts, {
      closedAt: dateOf(event.created),
      closedReason: review.closed_reason,
    });
  } catch (error) {
    logger.error('[PaymentReviews] Could not record a review event; the hourly sync will', {
      reviewId: review.id,
      event: event.type,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
