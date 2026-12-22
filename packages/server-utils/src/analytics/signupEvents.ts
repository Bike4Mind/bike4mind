import crypto from 'crypto';
import type { OverwatchAnalyticsEvent, OverwatchUtm } from '@bike4mind/common';
import type { AcquisitionTouch, AcquisitionTouches } from '../lib/subscriptions/acquisition';
import { minorUnitsPerMajor } from '../integrations/stripe/currency';
import {
  buildProductEvent,
  emitProductEvent,
  HOST_PRODUCT_ID,
  ingestKeyFor,
  type ProductEventOptions,
} from './emitActiveEvent';
import { pseudonymizeUserId } from './pseudonymize';
import { laneMetadata, type LaneAccount } from './lane';
import { Logger } from '@bike4mind/observability';

// Kept apart from acquisition.ts, which is pure: this is the one piece that sends, so importing
// the touch helpers (checkout, the subscription write path) does not pull in the emitter and its
// config. It sends the conversions another product can be credited with: `signup`, when an account
// is created, and the billing and account events that follow it (see BillingEvent): `purchase`
// when that account pays, a failed payment, a subscription ending or changing, the account being
// deleted. The credited product is picked from a self-reported `utm.source` and the event says so
// (see ATTRIBUTION). Billing events also go, unmarked, to the host itself, since it observed them
// directly, and to the product a paid plan is sold for, since the price names it.
// docs-site/docs/security/telemetry-data-classification.md describes these streams and must stay in
// sync with what this module sends.

/**
 * A UUID that is the same every time for the same parts, so a retried request sends the same
 * eventId and the receiver keeps one event. Formatted as a version-4-shaped UUID, which is what
 * the ingest schema accepts. Lives here, with its only caller, rather than in the pure cookie
 * readers next door, which have no need of crypto.
 */
export function stableEventId(...parts: string[]): string {
  const h = crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * How much these events are worth trusting, carried on every one of them. The product an event is
 * credited to comes from `utm.source` in a first-party cookie, which is to say from the browser:
 * nothing here, and nothing at the ingest end, checks it against where the visitor actually came
 * from. Anyone can put `?utm_source=<some product>` on a link they share, and a real signup that
 * follows credits that product. So this is what the visitor claimed, not what we observed,
 * and it is the first place in the emitter where a client-supplied string picks WHOSE record gets
 * written - every other emit sends to a productId its caller fixed.
 *
 * Marked rather than trusted silently, so a consumer reading another product's signup counts
 * can tell what kind of number it is and filter if it needs to. Verifying the claim would take a
 * signal the server observed for itself (a referrer correlated at landing, signed so it cannot be
 * forged); until one exists, this label is the honest description of the data.
 */
const ATTRIBUTION = 'self-reported';

type SourceTouch = { touch: 'first' | 'last' | 'both' | 'oauth'; utm: OverwatchUtm };

/**
 * The campaign touches plus `oauthTouch`: the product of the OAuth client the account was created
 * to sign in to, which the server that issued the code recorded (oauthSignupCredit.ts in
 * apps/client). The user record's `acquisition` has this shape.
 */
export type CreditTouches = AcquisitionTouches & { oauthTouch?: AcquisitionTouch };

/**
 * The products a conversion is credited to: each distinct touch source that names an Overwatch
 * product this deployment holds a key for, with which touch it was. A source that is only a
 * campaign channel (an email, a social network) has no key and is no product. The host product is
 * never one: it counts its own signups from `signup_completed` (funnel.ts), and receives billing
 * events through emitBillingEvent's own host copy, so crediting it here would double both.
 *
 * A product that a campaign touch also names keeps that touch's label: `oauth` marks a product
 * credited by its OAuth client alone.
 */
function sourceProducts(touches: CreditTouches | undefined): Map<string, SourceTouch> {
  const byProduct = new Map<string, SourceTouch>();
  const note = (touch: 'first' | 'last', utm: OverwatchUtm | undefined) => {
    const productId = utm?.source;
    if (!utm || !productId || productId === HOST_PRODUCT_ID || !ingestKeyFor(productId)) return;
    const seen = byProduct.get(productId);
    byProduct.set(productId, seen ? { ...seen, touch: 'both' } : { touch, utm });
  };
  note('first', touches?.firstTouch);
  note('last', touches?.lastTouch);
  const oauth = touches?.oauthTouch;
  if (oauth?.source && oauth.source !== HOST_PRODUCT_ID && !byProduct.has(oauth.source) && ingestKeyFor(oauth.source)) {
    byProduct.set(oauth.source, { touch: 'oauth', utm: oauth });
  }
  return byProduct;
}

/**
 * Tell each product a new user came through that they signed up: the middle stage of that
 * product's funnel, between its visits and its subscribers. Sends to each source product (see
 * sourceProducts), marked with its touch and with `attribution: 'self-reported'` - see ATTRIBUTION
 * for why that matters before these counts are trusted.
 *
 * Called once, where an account is created with the new user's own request in hand (their cookies
 * carry the touches), and once more by oauthSignupCredit.ts (apps/client) for a new account's first
 * authorization code to a client with an Overwatch product. Both key the eventId the same way, so
 * a product both name is credited once. An internal account's credit carries `internal: true`
 * (lane.ts), so the credited product can keep the team's own signups out of its counts; callers
 * skip synthetic accounts before this. The user's pseudonym makes the eventId, since an account
 * signs up once, so a retry sends the same id and the receiver keeps one event. Awaited by the
 * caller but never throws (emitProductEvent fails open and times out on its own), and resolves at
 * once when no touch names a product, which is most signups.
 *
 * Resolves to the products it ATTEMPTED, not the ones that succeeded: each emit swallows its own
 * rejection, so a product whose post failed is still in this list. Do not treat the return value
 * as delivery - nothing here observes the outcome.
 */
export async function emitSignupForSourceProducts(opts: {
  userId: string;
  touches: CreditTouches | undefined;
  /** How the account was created (`otc`, `google`, `github`, ...), for splitting the stage. */
  method: string;
  /** The new account's flags, as recorded at signup: the mark the credit carries. */
  account?: LaneAccount;
}): Promise<string[]> {
  const byProduct = sourceProducts(opts.touches);
  // The eventId is sent verbatim to the credited product, so it is keyed on the salted pseudonym
  // that product already receives as userId, never the raw id: an unsalted hash of an ObjectId
  // (timestamp + 5 random bytes) is brute-forceable back to the host's user id.
  const pseudonym = pseudonymizeUserId(opts.userId);
  await Promise.all(
    [...byProduct.entries()].map(([productId, { touch, utm }]) =>
      emitProductEvent({
        productId,
        event: 'signup',
        eventId: stableEventId('signup', productId, pseudonym),
        userId: opts.userId,
        utm,
        metadata: { touch, attribution: ATTRIBUTION, method: opts.method, ...laneMetadata(opts.account) },
      }).catch(() => {})
    )
  );
  return [...byProduct.keys()];
}

/**
 * The event name for a paid purchase. Not `subscribe`: Overwatch counts `subscribe` as a signup
 * (its signup stage matches `signup` and `subscribe`), so every renewal would show up as a new
 * signup. `purchase` is GA4's name for collected money and what the client-side pixel sends.
 */
export const PURCHASE_EVENT = 'purchase';

export type PurchaseKind = 'subscription' | 'credits';

/** The user as stored: the touches recorded at signup and the flags its mark is read from. */
export type PurchaseCreditUser = {
  id: string;
  isSynthetic?: boolean | null;
  isInternal?: boolean | null;
  isAdmin?: boolean | null;
  acquisition?: CreditTouches | null;
};

/**
 * The billing and account events: what happens to an account after it exists, each sent by
 * emitBillingEvent. Overwatch's docs/events-integration.md lists them with their metadata, so a
 * product repo sending its own uses the same words.
 */
export type BillingEvent =
  | typeof PURCHASE_EVENT
  | 'payment_failed'
  | 'subscription_ended'
  | 'plan_changed'
  | 'subscription_cancel_scheduled'
  | 'subscription_cancel_reverted'
  | 'account_deleted';

/**
 * Send one billing or account event about `user` to the host and to each product the user arrived
 * through.
 *
 * Three kinds of copy, from one call, so they cannot drift apart:
 *   - the host's, under `bike4mind`, with no attribution marker: the host observed the payment
 *     or the cancellation itself, so nothing about it is self-reported. Its campaign is the stored
 *     first touch, the same one `signup_completed` carries (funnel.ts), so the two stay joinable;
 *   - one per source product (see sourceProducts), with its touch and `attribution:
 *     'self-reported'`, exactly as the signup is credited, so a product's billing events line up
 *     with the signups credited to it;
 *   - one for `soldByProductId`, the product the paid plan is sold for, when there is one. The
 *     server read it from the price, so it carries no touch and no attribution marker, and it
 *     replaces that product's self-reported copy rather than adding to it.
 * Each copy goes only to a product this deployment holds a key for, the host included.
 *
 * Every copy carries `userAction: false`. These arrive from a Stripe webhook, a worker or an
 * admin's request, never from the user's own, and Overwatch's consumer would otherwise count the
 * named user as active that day: a lapsed subscriber would appear in DAU once a billing cycle, and
 * a renewal for someone never seen before would make them a new user on the day their card was
 * charged. Whatever the user did in the product that day is already counted by `active`.
 *
 * The touches come from the user record (`user.acquisition`, written with consent at signup), not
 * from cookies or from checkout metadata: a webhook has no browser, a credit-pack payment intent
 * carries no attribution metadata at all, and reading the signup touches keeps every event on the
 * same product its signup was credited to. A user with no stored acquisition (they declined
 * consent, or signed up before touches were stored) credits no source product, but the host still
 * hears of it, with no campaign. A later consent withdrawal does not stop the crediting: the
 * webhook has no browser to ask, and the server keeps no per-user consent state.
 *
 * `occurrence` is what makes this event unique - a Stripe id, with an attempt number or a
 * timestamp where one id recurs - and the eventId is keyed on it, the event name and the product,
 * so a redelivered webhook sends the same id and the receiver keeps one event. It is hashed but
 * sent verbatim, so it must never be a raw user id; use the pseudonym (see emitSignupForSourceProducts).
 * Synthetic users are skipped. An internal account's copies carry `internal: true` (lane.ts), so a
 * payment by the team's own account can be kept out of customer revenue and payer counts.
 *
 * `visitId` goes on the host's copy alone, as its session id, like a signup's visit on
 * `signup_completed`: only the host's stream holds the `visit` event it joins.
 *
 * Awaited by its callers but never throws and never rejects: a webhook must not fail, or be
 * retried, over analytics. Resolves to the products it ATTEMPTED, like the signup emit.
 */
export async function emitBillingEvent(opts: BillingEventInput): Promise<string[]> {
  try {
    const copies = billingEventCopies(opts);
    await Promise.all(
      copies.map(copy =>
        emitProductEvent(copy).catch(() => {
          Logger.warn('[b4m-analytics] billing event emit failed', { productId: copy.productId, event: copy.event });
        })
      )
    );
    return copies.map(c => c.productId);
  } catch {
    Logger.warn('[b4m-analytics] billing event failed', { event: opts.event });
    return [];
  }
}

/** One billing or account event about a user, as emitBillingEvent takes it. */
export type BillingEventInput = {
  user: PurchaseCreditUser | null | undefined;
  event: BillingEvent;
  occurrence: string;
  metadata: Record<string, string | number | boolean>;
  visitId?: string;
  /** The product the paid plan is sold for (see emitBillingEvent). */
  soldByProductId?: string;
};

/**
 * The emits emitBillingEvent sends for `opts`, one per copy (see emitBillingEvent for who gets
 * one). Empty for no user, a synthetic user or no occurrence. May throw; emitBillingEvent is the
 * never-throws boundary.
 */
export function billingEventCopies(opts: BillingEventInput): ProductEventOptions[] {
  const { user, event, occurrence, visitId, soldByProductId } = opts;
  if (!user?.id || user.isSynthetic || !occurrence) return [];
  const userId = user.id;
  // The credit marks, userAction and the lane marks are this emitter's to set. Dropped from the
  // caller's metadata, not just overridden: the host copy adds no credit marks, so a caller's
  // `attribution` or `touch` would otherwise reach it and dress an observed event as credited,
  // and a caller's `internal` would mark a customer's payment as the team's.
  const {
    attribution: _attribution,
    touch: _touch,
    userAction: _userAction,
    internal: _internal,
    lane: _lane,
    ...callerMetadata
  } = opts.metadata;
  const acquisition = user.acquisition ?? undefined;
  const hostUtm = acquisition?.firstTouch;
  const sources = sourceProducts(acquisition);
  const soldBy =
    soldByProductId && soldByProductId !== HOST_PRODUCT_ID && ingestKeyFor(soldByProductId)
      ? { productId: soldByProductId, utm: sources.get(soldByProductId)?.utm }
      : undefined;
  if (soldBy) sources.delete(soldBy.productId);
  const copies: Array<{
    productId: string;
    utm?: OverwatchUtm;
    sessionId?: string;
    credit?: { touch: string; attribution: string };
  }> = [
    ...(ingestKeyFor(HOST_PRODUCT_ID)
      ? [{ productId: HOST_PRODUCT_ID, ...(hostUtm && { utm: hostUtm }), ...(visitId && { sessionId: visitId }) }]
      : []),
    ...(soldBy ? [soldBy] : []),
    ...[...sources.entries()].map(([productId, { touch, utm }]) => ({
      productId,
      utm,
      credit: { touch, attribution: ATTRIBUTION },
    })),
  ];
  return copies.map(({ productId, utm, sessionId, credit }) => ({
    productId,
    event,
    eventId: stableEventId(event, productId, occurrence),
    reportFailure: true,
    userId,
    ...(sessionId && { sessionId }),
    ...(utm && { utm }),
    metadata: { ...callerMetadata, ...credit, userAction: false, ...laneMetadata(user) },
  }));
}

/**
 * The events emitBillingEvent would post for `opts` had it run at `at`: the same copies, ids and
 * fields, for a replay of ones that never arrived (packages/scripts replayOverwatchBillingEvents.ts).
 */
export function buildBillingEvents(opts: BillingEventInput, at: Date): OverwatchAnalyticsEvent[] {
  return billingEventCopies(opts)
    .map(copy => buildProductEvent(copy, at))
    .filter((event): event is OverwatchAnalyticsEvent => event !== undefined);
}

/**
 * Tell the host, and each product a paying user came through, that they paid: a `purchase`
 * through emitBillingEvent. Overwatch's funnel has no purchase stage yet (its stages are visits,
 * signups and snapshot-based new subscribers), so these land as raw events, which is what a
 * revenue view will read.
 *
 * Organization invoices are excluded by the caller: their checkout user's signup is not the
 * organization's acquisition, and no one user paid them. Only money actually collected counts: a
 * zero amount (a trial, a fully discounted or balance-paid invoice) sends nothing, and refunds are
 * never sent. The occurrence is the Stripe id of the payment (invoice or payment intent).
 *
 * `value` is in the currency's major unit (29.99, not 2999), the GA4 convention the client pixel
 * also follows. The divisor follows the currency (minorUnitsPerMajor): a yen amount is already
 * whole yen, so dividing every currency by 100 would under-report it 100x.
 *
 * `visitId` (see billingEventDetails.ts) is sent only for a credit pack or the invoice that opened
 * a subscription; a renewal or seat change happened in no visit, so it names none.
 *
 * `periodEnd` is the end of the period a subscription payment paid for, sent as `metadata.periodEnd`
 * in ISO 8601 UTC. Sent for a subscription only (a credit pack buys no period), and left out when
 * the caller has none or passes an invalid date.
 */
export async function emitPurchaseEvents(opts: PurchaseEventInput): Promise<string[]> {
  const input = purchaseBillingEvent(opts);
  return input ? emitBillingEvent(input) : [];
}

/** A collected payment, as emitPurchaseEvents takes it. */
export type PurchaseEventInput = {
  user: PurchaseCreditUser | null | undefined;
  /** The Stripe invoice id or payment intent id the money was collected on. */
  paymentId: string;
  kind: PurchaseKind;
  /** The amount collected, in the currency's minor unit (cents for USD, yen for JPY). */
  amountMinor: number | null | undefined;
  currency: string | null | undefined;
  /** Stripe's billing_reason for an invoice: `subscription_create`, `subscription_cycle`, ... */
  billingReason?: string | null;
  /** The visit the payment was started in, when one was recorded. */
  visitId?: string;
  /** When the period this subscription payment bought ends. Ignored for a credit pack. */
  periodEnd?: Date | null;
  /** The product the paid plan is sold for (see emitBillingEvent). */
  soldByProductId?: string;
};

/** The billing event emitPurchaseEvents sends for `opts`, or undefined when it sends none. */
export function purchaseBillingEvent(opts: PurchaseEventInput): BillingEventInput | undefined {
  const { user, paymentId, kind, amountMinor, currency, billingReason, periodEnd } = opts;
  if (!paymentId || !currency) return undefined;
  if (typeof amountMinor !== 'number' || !Number.isFinite(amountMinor) || amountMinor <= 0) return undefined;
  const startedInVisit = kind === 'credits' || billingReason === 'subscription_create';
  // An invalid Date would make toISOString throw, and this must never throw.
  const coveredUntil =
    kind === 'subscription' && periodEnd instanceof Date && Number.isFinite(periodEnd.getTime())
      ? periodEnd.toISOString()
      : undefined;
  return {
    user,
    event: PURCHASE_EVENT,
    occurrence: paymentId,
    metadata: {
      kind,
      value: amountMinor / minorUnitsPerMajor(currency),
      currency: currency.toUpperCase(),
      ...(billingReason && { billingReason }),
      ...(coveredUntil && { periodEnd: coveredUntil }),
    },
    ...(startedInVisit && opts.visitId && { visitId: opts.visitId }),
    ...(opts.soldByProductId && { soldByProductId: opts.soldByProductId }),
  };
}
