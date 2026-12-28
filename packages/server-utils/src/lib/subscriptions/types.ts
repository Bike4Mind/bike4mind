import { IMongoDocument } from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { StripeSubscriptionMetadataSchema } from './schema';
import Stripe from 'stripe';
import { z } from 'zod';
import type { AcquisitionTouch, AcquisitionTouches } from './acquisition';

export enum SubscriptionOwnerType {
  User = 'User',
  Organization = 'Organization',
}

export enum SubscriptionSource {
  Stripe = 'stripe',
  AdminGrant = 'admin_grant',
}

/**
 * Statuses Stripe will not move a subscription out of. A row in one of these is
 * finished: there is nothing left to cancel and Stripe rejects further updates.
 *
 * Scoped to the rows a route may act on: its complement is what
 * `findCancelableUserSubscriptionByPriceId` and `findChangeableUserSubscription`
 * filter on, so a delinquent user can still stop their own dunning or move plan.
 * Do NOT widen "does this user have a plan" checks to that complement -
 * entitlement, rate-tier and the change affordance are deliberately
 * `status === 'active'`-only, and `server/entitlements/index.ts` records why.
 */
export const TERMINAL_SUBSCRIPTION_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
  'canceled',
  'incomplete_expired',
]);

/**
 * Statuses under which a subscription grants its plan's storage allowance. Trialing counts: Stripe
 * has not charged yet, but the plan's access is already live.
 */
export const PLAN_STORAGE_GRANTING_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set(['active', 'trialing']);

/**
 * Statuses a subscription can only reach after it started, so Stripe has billed it unless it was still on
 * trial. `incomplete` and `incomplete_expired` never had a first payment.
 */
export const BILLED_SUBSCRIPTION_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
  'active',
  'past_due',
  'unpaid',
  'paused',
  'canceled',
]);

export const isCancellableSubscriptionStatus = (status: Stripe.Subscription.Status): boolean =>
  !TERMINAL_SUBSCRIPTION_STATUSES.has(status);

/**
 * A row Stripe may still be charging for. Deleting it in Mongo alone stops our credit grants but
 * not the invoices, so the admin remove route refuses it and the admin UI disables the action.
 */
export const isLiveStripeBilledSubscription = (sub: {
  source?: SubscriptionSource;
  subscriptionId?: string;
  status: Stripe.Subscription.Status;
}): boolean =>
  resolveSubscriptionSource(sub) === SubscriptionSource.Stripe && isCancellableSubscriptionStatus(sub.status);

export const LIVE_STRIPE_SUBSCRIPTION_REMOVE_MESSAGE =
  'This subscription is still billed through Stripe. Cancel it first; removing the record alone keeps charging the customer.';

/**
 * The minimum a client-side row must expose for the display pickers below.
 * `source` is optional because rows written before that field existed read back without it.
 */
type DisplayableSubscription = {
  status: Stripe.Subscription.Status;
  source?: SubscriptionSource;
  subscriptionId?: string;
};

/**
 * The subscription to show a user as their current plan: their active one, else the
 * first cancellable row. `/api/subscriptions/own` returns an unsorted `find`, so
 * without the active-first rule a stale delinquent row left behind by a re-subscribe
 * can be displayed as the current plan.
 *
 * Mirrors the precedence in `findCancelableUserSubscriptionByPriceId`
 * (`packages/server-utils/src/models/Subscription.ts`), and `findChangeableUserSubscription`
 * delegates to it - the three must agree on which row is "the" plan.
 * That includes the Stripe-managed-first rule: an admin grant is not what Stripe is
 * billing or dunning, and a grant can sit beside the real delinquent Stripe row at
 * the same price (`grant-subscription.ts` only refuses a comp when an *active* row
 * exists), so preferring the grant would paint a dunned plan as healthy.
 * Entitlement and rate-tier checks must not use this - see the docblock above.
 */
export function pickDisplayedSubscription<T extends DisplayableSubscription>(
  subscriptions: readonly T[]
): T | undefined {
  // Cancellable first, then Stripe-managed, then active-first - the same three
  // filters `findCancelableUserSubscriptionByPriceId` applies to its candidates.
  const cancellable = subscriptions.filter(sub => isCancellableSubscriptionStatus(sub.status));
  const stripeManaged = cancellable.filter(sub => resolveSubscriptionSource(sub) === SubscriptionSource.Stripe);
  const pool = stripeManaged.length ? stripeManaged : cancellable;

  return pool.find(sub => sub.status === 'active') ?? pool[0];
}

/**
 * The row to act on for one price: `pickDisplayedSubscription`'s rule, narrowed to a
 * single price. Callers select a specific plan's row out of the whole list, so a
 * stale delinquent row at that price must not outrank the live one - the same
 * ambiguity `pickDisplayedSubscription` resolves for the list as a whole.
 */
export function pickSubscriptionByPrice<T extends DisplayableSubscription & { priceId: string }>(
  subscriptions: readonly T[],
  priceId: string
): T | undefined {
  return pickDisplayedSubscription(subscriptions.filter(sub => sub.priceId === priceId));
}

/**
 * Statuses where Stripe's billing is stuck: the current period is unpaid and
 * retries (and dunning email) keep running. Cancelling at period end would only
 * buy the customer more email for access they have not paid for, so these are
 * cancelled outright - and they are what the UI warns about.
 */
export const DELINQUENT_SUBSCRIPTION_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
  'past_due',
  'unpaid',
  'incomplete',
]);

export const isDelinquentSubscriptionStatus = (status: Stripe.Subscription.Status): boolean =>
  DELINQUENT_SUBSCRIPTION_STATUSES.has(status);

/** One campaign touch: the utm_* fields of a landing. `source` is always present. */
export type SubscriptionAcquisitionTouch = AcquisitionTouch;

/** Where a subscription's customer came from, recorded at checkout. */
export type SubscriptionAcquisition = AcquisitionTouches;

export interface ISubscription {
  ownerType: SubscriptionOwnerType;
  /** The document ID of the owner of the subscription */
  ownerId: string;

  /**
   * Stripe Subscription ID. Absent when source === 'admin_grant' and the org
   * has not yet been converted to a paid Stripe subscription.
   */
  subscriptionId?: string;
  /** Stripe Subscription Product Price ID */
  priceId: string;
  status: Stripe.Subscription.Status;
  /**
   * How this subscription came to exist. 'stripe' = paid (Stripe-managed),
   * 'admin_grant' = free org created by a super-admin. The discriminator is
   * read by the admin UI (badge), billing portal (gate), and conversion flow.
   */
  source: SubscriptionSource;
  /** Admin user who issued the grant (only set when source === 'admin_grant'). */
  grantedBy?: string;
  /** Free-text reason the grant was issued (audit). */
  grantedReason?: string;
  /**
   * The first and last campaign touch before checkout, when the browser carried any. Absent on
   * rows created before checkout recorded it, and on admin grants.
   */
  acquisition?: SubscriptionAcquisition;
  /**
   * This field is used to store the date when the subscription was canceled.
   */
  canceledAt: null | Date;
  /**
   * The start date of the current subscription period.
   */
  periodStartsAt: Date;
  /**
   * The end date of the current subscription period.
   */
  periodEndsAt: Date;
  /**
   * The quantity of the subscription. This can be used for subscriptions such as
   * the team plan, where we charge per seat.
   */
  quantity: number;
  /**
   * Custom credits per billing cycle. If set, overrides the default credits calculation.
   */
  customCreditsPerCycle?: number;
  /**
   * The Stripe invoices the owner has been emailed a failed-renewal notice for, newest last and
   * capped. Stripe fires `invoice.payment_failed` on every retry, so this is the once-per-invoice
   * claim; a list rather than the last id, so two failing invoices cannot re-arm each other.
   */
  paymentFailureNotifiedInvoiceIds?: string[];
  /** When the owner was emailed that dunning cancelled the subscription; the once-only claim. */
  nonPaymentCancelNotifiedAt?: Date;
  /**
   * Once-only claims for the confirm-payment and unpaid notices, newest last and capped.
   * Confirm-payment is `payment_action_required:<invoiceId>`, so a later invoice still sends;
   * unpaid is `unpaid:<subscriptionId>`, released when the subscription recovers.
   */
  billingNoticeKeys?: string[];
  /**
   * Mirror of the Stripe subscription, written through `stripeMirrorFields` (./stripeMirror.ts)
   * by every path that syncs from a Stripe subscription object. Absent on admin grants and on
   * rows not yet synced or backfilled. `currency` is the billed currency and `unitAmount` is per
   * unit in its minor units, before discounts; null when the price has no flat unit amount (tiered
   * or decimal pricing) or none known in that currency.
   */
  unitAmount?: number | null;
  currency?: string;
  interval?: Stripe.Price.Recurring.Interval | null;
  /** Billed every `intervalCount` intervals (3 with `month` is quarterly). */
  intervalCount?: number | null;
  cancelAtPeriodEnd?: boolean;
  /**
   * When a scheduled cancel takes effect. Set for a period-end cancel and for one on a custom
   * date (which leaves `cancelAtPeriodEnd` false), so this is the "will end" signal.
   */
  cancelAt?: Date | null;
  /** Actual Stripe termination time, distinct from the cancellation request. */
  endedAt?: Date | null;
  trialEndsAt?: Date | null;
  stripeCustomerId?: string;
  /**
   * When the mirror was last written from a Stripe read, not when Stripe's state was current:
   * a redelivered deleted event carries an older payload.
   */
  lastSyncedAt?: Date;
}

/**
 * Resolve `source` defensively for rows that may pre-date the source-field
 * migration. Mongoose schema defaults only fire on insert, not on read of
 * pre-existing documents, so a Subscription written before the schema change
 * comes back with `source === undefined`. Treat unknown legacy rows as Stripe-
 * managed (the historical default) UNLESS the row carries the synthetic
 * `admin_granted_*` subscriptionId pattern from the legacy grant endpoint.
 *
 * Lives here rather than in a service because the repository needs it too, and
 * the repository must not import a service that imports the repository.
 */
export function resolveSubscriptionSource(sub: {
  source?: SubscriptionSource;
  subscriptionId?: string;
}): SubscriptionSource {
  if (sub.source) return sub.source;
  if (sub.subscriptionId?.startsWith('admin_granted_')) return SubscriptionSource.AdminGrant;
  return SubscriptionSource.Stripe;
}

export type SubscriptionMetadata =
  | z.infer<typeof StripeSubscriptionMetadataSchema>
  | {
      // TODO: Remove this once we merge UserSubscription to Subscription
      ownerType: undefined;
      userId: string;
      stage: string;
      organizationId: string;
    };

export interface ISubscriptionRepository extends BaseRepository<ISubscription & IMongoDocument> {
  findByStripeSubscriptionId(subscriptionId: string): Promise<ISubscription | null>;

  findWithOwnerDetails(
    query: string,
    page: number,
    limit: number
  ): Promise<{
    subscriptions: ISubscription[];
    pagination: {
      total: number;
      page: number;
      limit: number;
      totalPages: number;
    };
  }>;

  findActiveSubscriptionsByOwner(ownerType: SubscriptionOwnerType, ownerId: string): Promise<ISubscription[]>;

  findActiveSubscriptionsByOwners(
    ownerType: SubscriptionOwnerType,
    ownerIds: readonly string[]
  ): Promise<ISubscription[]>;

  findOwnersWithBilledSubscription(ownerType: SubscriptionOwnerType, ownerIds: readonly string[]): Promise<Set<string>>;

  hasLapsedSubscriptionsByOwners(ownerType: SubscriptionOwnerType, ownerIds: readonly string[]): Promise<boolean>;

  /**
   * Every non-terminal subscription an owner has - deliberately a deny-list, because a
   * `past_due` owner still has a row to act on (fix the card, or cancel), and a status
   * Stripe adds later should surface rather than vanish.
   *
   * NOT a "does this owner have a plan" check - that stays
   * `findActiveSubscriptionsByOwner`; entitlements and rate tiers are active-only by
   * design (see TERMINAL_SUBSCRIPTION_STATUSES above). Unordered: callers pick with
   * `pickDisplayedSubscription`.
   */
  findNonTerminalSubscriptionsByOwner(ownerType: SubscriptionOwnerType, ownerId: string): Promise<ISubscription[]>;

  /**
   * Find a subscription by price ID and owner.
   * Used to check if a user is subscribed to a plan before they subscribe.
   */
  findByPriceIdAndOwner(
    priceId: string,
    ownerType: SubscriptionOwnerType,
    ownerId: string,
    status: ISubscription['status']
  ): Promise<ISubscription | null>;

  /**
   * Find the user subscription to cancel for `priceId` - anything except the two
   * terminal states. Unlike findActiveUserSubscriptions this includes
   * past_due/unpaid/incomplete rows, so a delinquent user can still stop dunning.
   * A Stripe-managed row wins over an admin grant, then active over stale.
   */
  findCancelableUserSubscriptionByPriceId(priceId: string, userId: string): Promise<ISubscription | null>;

  /**
   * Find the user subscription a plan change should act on: the displayed plan
   * (`pickDisplayedSubscription`), out of the non-terminal rows. Unlike
   * findActiveUserSubscriptions this surfaces a trialing/past_due/paused row,
   * which Stripe still accepts a price change on.
   */
  findChangeableUserSubscription(userId: string): Promise<ISubscription | null>;

  updateByStripeSubscriptionId(subscriptionId: string, data: Partial<ISubscription>): Promise<ISubscription | null>;

  /**
   * Set a non-terminal row to `past_due`. Null when there is no row, or the row is already
   * terminal: Stripe does not order webhook deliveries, so a late `invoice.payment_failed` must
   * not revive a subscription that `customer.subscription.deleted` already closed.
   */
  markPastDue(subscriptionId: string): Promise<ISubscription | null>;

  /**
   * Atomically claim the right to email the owner about `invoiceId` failing. True for exactly
   * one caller per invoice, so Stripe's retries and redeliveries send nothing further.
   */
  claimPaymentFailureNotice(subscriptionId: string, invoiceId: string): Promise<boolean>;

  /** Undo a claim whose email never went out, so a redelivery of the event can send it. */
  releasePaymentFailureNotice(subscriptionId: string, invoiceId: string): Promise<void>;

  /** Same contract as claimPaymentFailureNotice, for the one cancelled-for-non-payment email. */
  claimNonPaymentCancelNotice(subscriptionId: string): Promise<boolean>;

  releaseNonPaymentCancelNotice(subscriptionId: string): Promise<void>;

  /** Same contract as claimPaymentFailureNotice, for a notice identified by `key` (see `billingNoticeKeys`). */
  claimBillingNotice(subscriptionId: string, key: string): Promise<boolean>;

  releaseBillingNotice(subscriptionId: string, key: string): Promise<void>;
}
