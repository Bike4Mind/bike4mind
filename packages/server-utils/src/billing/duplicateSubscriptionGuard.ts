import Stripe from 'stripe';
import type { Logger } from '@bike4mind/observability';
import { stripe } from '../integrations/stripe/stripe';
import { TERMINAL_SUBSCRIPTION_STATUSES, isDelinquentSubscriptionStatus } from '../lib/subscriptions/types';
import { BadRequestError } from '../utils/errors';

/**
 * Stripe rejects an `expires_at` under 30 minutes after it creates the session; the extra minute
 * absorbs request latency and clock skew so a checkout never fails on that floor.
 */
const CHECKOUT_SESSION_LIFETIME_SECONDS = 31 * 60;

/** The plan a checkout is about to sell: matching either id means the customer already holds it. */
export type RequestedPlan = { priceId: string; productId: string | undefined };

/** The product id of a retrieved price, whether Stripe returned it as an id or an expanded object. */
export function productIdOfPrice(price: Stripe.Price): string | undefined {
  const { product } = price;
  return typeof product === 'string' ? product : product?.id;
}

function itemMatchesPlan(item: Stripe.SubscriptionItem | Stripe.LineItem, plan: RequestedPlan): boolean {
  const price = item.price;
  if (!price) return false;
  if (price.id === plan.priceId) return true;
  return plan.productId !== undefined && productIdOfPrice(price) === plan.productId;
}

/**
 * The customer's subscriptions Stripe may still bill: everything but canceled and
 * incomplete_expired. `incomplete` is excluded too, since its first payment never succeeded and
 * Stripe expires it on its own. Stripe, not the local rows, is read: a row can be missing entirely.
 * Throws when the listing fails; callers must not fall through to opening a checkout.
 * One page of 100 mirrors cancelAccountSubscriptions: more live subscriptions is not a real case.
 */
export async function findLiveCustomerSubscriptions(customerId: string): Promise<Stripe.Subscription[]> {
  const page = await stripe.subscriptions.list({ customer: customerId, limit: 100 });
  return page.data.filter(
    subscription => !TERMINAL_SUBSCRIPTION_STATUSES.has(subscription.status) && subscription.status !== 'incomplete'
  );
}

/**
 * Refuses checkout when the Stripe customer already holds a live subscription to the requested
 * price or product. A live subscription on a different product is allowed. Delinquent ones get a
 * message pointing at payment, since buying again would not fix them.
 */
export async function assertNoLiveSubscriptionForPlan(customerId: string, plan: RequestedPlan): Promise<void> {
  const liveSubscriptions = await findLiveCustomerSubscriptions(customerId);
  const blocking = liveSubscriptions.filter(subscription =>
    subscription.items.data.some(item => itemMatchesPlan(item, plan))
  );
  if (blocking.length === 0) return;

  if (blocking.some(subscription => isDelinquentSubscriptionStatus(subscription.status))) {
    throw new BadRequestError(
      'You have a subscription to this plan with a payment problem. Fix or cancel it in the Billing Portal before subscribing again.'
    );
  }
  throw new BadRequestError('An active subscription to this plan already exists');
}

/** Stripe answers 400 when a session is no longer open (completed or expired meanwhile). */
const isSessionNoLongerOpen = (error: unknown): boolean =>
  error instanceof Stripe.errors.StripeInvalidRequestError && error.statusCode === 400;

/**
 * Expires the customer's open Checkout Sessions for the requested plan, so two tabs or a retried
 * click cannot each complete a purchase. A session that completed or expired between the listing
 * and the expire call is logged and skipped; any other failure, including the listing, throws.
 */
export async function expireOpenCheckoutSessionsForPlan(
  customerId: string,
  plan: RequestedPlan,
  logger: Pick<Logger, 'warn'>
): Promise<void> {
  const page = await stripe.checkout.sessions.list({
    customer: customerId,
    status: 'open',
    limit: 100,
    expand: ['data.line_items'],
  });
  const matching = page.data.filter(session => session.line_items?.data.some(item => itemMatchesPlan(item, plan)));

  for (const session of matching) {
    try {
      await stripe.checkout.sessions.expire(session.id);
    } catch (error) {
      if (!isSessionNoLongerOpen(error)) throw error;
      logger.warn('Open checkout session was already closed when expiring it', { checkoutSessionId: session.id });
    }
  }
}

/** `expires_at` for a new session, in epoch seconds: just over Stripe's 30-minute minimum. */
export function checkoutSessionExpiresAt(now: Date = new Date()): number {
  return Math.floor(now.getTime() / 1000) + CHECKOUT_SESSION_LIFETIME_SECONDS;
}
