// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Stripe from 'stripe';

// The real emitter builds the events; only its configuration and the stores behind
// billingEventDetails.ts are stubbed, so every id below is the one a live emit would send.
vi.mock('../utils/config', () => ({
  Config: {
    B4M_ANALYTICS_ENABLED: 'true',
    OVERWATCH_INGEST_URL: 'https://overwatch.invalid/api/overwatch/v1/events',
    OVERWATCH_INGEST_KEY: 'host-key',
    OVERWATCH_PRODUCT_INGEST_KEYS: '{"widgets":"widgets-key"}',
    OVERWATCH_PSEUDONYM_SALT: 'test-salt',
    STAGE: 'test',
  },
}));
const { mockPlan } = vi.hoisted(() => ({ mockPlan: vi.fn() }));
vi.mock('@bike4mind/database', () => ({ userRepository: {}, paymentAttemptRepository: {} }));
vi.mock('../integrations/stripe/stripe', () => ({ stripe: {} }));
vi.mock('../lib/userSubscriptions/utils', () => ({ getEntitlingPlanByPriceId: mockPlan }));

import { OverwatchAnalyticsEventSchema } from '@bike4mind/common';
import { SubscriptionOwnerType, type ISubscription } from '../lib/subscriptions/types';
import { pseudonymize } from './pseudonymize';
import { buildBillingEvents, purchaseBillingEvent, stableEventId, type PurchaseCreditUser } from './signupEvents';
import {
  creditPackPurchase,
  creditPaymentFailed,
  isReportableCreditPaymentFailure,
  subscriptionEnded,
  subscriptionInvoicePurchase,
  subscriptionPaymentFailed,
  subscriptionPurchaseUserId,
} from './billingEventTriggers';

const AT = new Date('2030-03-10T08:00:00.000Z');
const user: PurchaseCreditUser = {
  id: 'user_1',
  isInternal: true,
  acquisition: { firstTouch: { source: 'newsletter' }, lastTouch: { source: 'widgets', medium: 'teaser' } },
};
const pseudonym = pseudonymize('user_1', 'test-salt');

const ids = (events: Array<{ eventId: string }>) => events.map(e => e.eventId);

beforeEach(() => {
  mockPlan.mockReset();
  mockPlan.mockImplementation((priceId: string) =>
    priceId === 'price_pro'
      ? { name: 'Professional', interval: 'monthly', tier: 1 }
      : priceId === 'price_side'
        ? { name: 'K2 Plus', interval: 'monthly', overwatchProductId: 'widgets' }
        : undefined
  );
});

describe('subscriptionInvoicePurchase', () => {
  const invoice = {
    id: 'in_1',
    amount_paid: 2999,
    currency: 'usd',
    billing_reason: 'subscription_create',
    lines: {
      data: [
        {
          parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } },
          period: { start: 1_764_000_000, end: 1_766_592_000 },
        },
      ],
    },
  } as unknown as Stripe.Invoice;

  it('builds the purchase the worker emits: keyed on the invoice, to the host and the credited product', () => {
    const input = purchaseBillingEvent(subscriptionInvoicePurchase({ invoice, payer: user, visitId: 'visit_1' }));
    const events = input ? buildBillingEvents(input, AT) : [];

    expect(ids(events)).toEqual([
      stableEventId('purchase', 'bike4mind', 'in_1'),
      stableEventId('purchase', 'widgets', 'in_1'),
    ]);
    expect(events[0]).toEqual({
      eventId: stableEventId('purchase', 'bike4mind', 'in_1'),
      schemaVersion: 1,
      productId: 'bike4mind',
      timestamp: AT.toISOString(),
      userId: pseudonym,
      sessionId: 'visit_1',
      event: 'purchase',
      utm: { source: 'newsletter' },
      metadata: {
        kind: 'subscription',
        value: 29.99,
        currency: 'USD',
        billingReason: 'subscription_create',
        periodEnd: new Date(1_766_592_000 * 1000).toISOString(),
        userAction: false,
        internal: true,
      },
    });
    expect(events[1]).toMatchObject({
      productId: 'widgets',
      utm: { source: 'widgets', medium: 'teaser' },
      metadata: { touch: 'last', attribution: 'self-reported' },
    });
    for (const event of events) expect(OverwatchAnalyticsEventSchema.safeParse(event).success).toBe(true);
  });

  const pricedAt = (price: string | { id: string }) =>
    ({
      ...invoice,
      lines: { data: invoice.lines.data.map(line => ({ ...line, pricing: { price_details: { price } } })) },
    }) as unknown as Stripe.Invoice;

  it('names the product a plan is sold for from the invoice price, and marks its copy as observed', () => {
    const input = purchaseBillingEvent(subscriptionInvoicePurchase({ invoice: pricedAt('price_side'), payer: user }));
    const events = input ? buildBillingEvents(input, AT) : [];

    expect(events.map(e => e.productId)).toEqual(['bike4mind', 'widgets']);
    expect(events[1].metadata).not.toHaveProperty('attribution');
    expect(events[1].metadata).not.toHaveProperty('touch');
    expect(OverwatchAnalyticsEventSchema.safeParse(events[1]).success).toBe(true);
  });

  it('reads the price when Stripe sends the whole object instead of its id', () => {
    const priced = pricedAt({ id: 'price_side' });
    expect(subscriptionInvoicePurchase({ invoice: priced, payer: user }).soldByProductId).toBe('widgets');
  });

  it('names no such product for the host plan, an unknown price, or an invoice with no lines', () => {
    for (const each of [pricedAt('price_pro'), pricedAt('price_other'), { ...invoice, lines: undefined }]) {
      expect(
        subscriptionInvoicePurchase({ invoice: each as unknown as Stripe.Invoice, payer: user }).soldByProductId
      ).toBeUndefined();
    }
  });

  it('ignores the price on a line that is not for a subscription', () => {
    const priced = pricedAt('price_side');
    const oneOff = {
      ...priced,
      lines: { data: priced.lines.data.map(line => ({ ...line, parent: { type: 'invoice_item_details' } })) },
    } as unknown as Stripe.Invoice;
    expect(subscriptionInvoicePurchase({ invoice: oneOff, payer: user }).soldByProductId).toBeUndefined();
  });

  it('names no visit for a renewal, and nothing for a $0 invoice', () => {
    const renewal = purchaseBillingEvent(
      subscriptionInvoicePurchase({
        invoice: { ...invoice, billing_reason: 'subscription_cycle' } as Stripe.Invoice,
        payer: user,
        visitId: 'visit_1',
      })
    );
    expect(renewal?.visitId).toBeUndefined();
    expect(
      purchaseBillingEvent(
        subscriptionInvoicePurchase({ invoice: { ...invoice, amount_paid: 0 } as Stripe.Invoice, payer: user })
      )
    ).toBeUndefined();
  });
});

describe('subscriptionPurchaseUserId', () => {
  const subscription = (metadata: Record<string, string>) => ({ metadata }) as Pick<Stripe.Subscription, 'metadata'>;

  it("credits a user-owned subscription's user, and a legacy one with no raw ownerType", () => {
    expect(
      subscriptionPurchaseUserId(
        { userId: 'user_1', ownerType: SubscriptionOwnerType.User },
        subscription({ ownerType: 'User' })
      )
    ).toBe('user_1');
    expect(subscriptionPurchaseUserId({ userId: 'user_1', ownerType: undefined }, subscription({}))).toBe('user_1');
  });

  it('credits no one for an organization subscription or one with no user', () => {
    expect(
      subscriptionPurchaseUserId(
        { userId: 'user_1', ownerType: SubscriptionOwnerType.Organization },
        subscription({ ownerType: 'Organization' })
      )
    ).toBeUndefined();
    expect(
      subscriptionPurchaseUserId({ userId: '', ownerType: SubscriptionOwnerType.User }, subscription({}))
    ).toBeUndefined();
  });
});

describe('creditPackPurchase', () => {
  it('keys the purchase on the payment intent and prefers the amount received', () => {
    const intent = { id: 'pi_1', amount: 1000, amount_received: 900, currency: 'usd' } as Stripe.PaymentIntent;
    const input = purchaseBillingEvent(creditPackPurchase({ intent, buyer: user, visitId: 'visit_2' }));
    const events = input ? buildBillingEvents(input, AT) : [];
    expect(ids(events)).toEqual([
      stableEventId('purchase', 'bike4mind', 'pi_1'),
      stableEventId('purchase', 'widgets', 'pi_1'),
    ]);
    expect(events[0]).toMatchObject({ sessionId: 'visit_2', metadata: { kind: 'credits', value: 9 } });
  });
});

describe('subscriptionPaymentFailed', () => {
  const invoice = {
    id: 'in_2',
    amount_due: 2999,
    currency: 'usd',
    attempt_count: 2,
    billing_reason: 'subscription_cycle',
  } as Stripe.Invoice;

  it('keys each attempt on the invoice and the attempt number, as the webhook does', () => {
    expect(subscriptionPaymentFailed({ invoice, user })).toEqual({
      user,
      event: 'payment_failed',
      occurrence: 'in_2:2',
      metadata: {
        kind: 'subscription',
        value: 29.99,
        currency: 'USD',
        attempt: 2,
        billingReason: 'subscription_cycle',
      },
    });
    const input = subscriptionPaymentFailed({ invoice, user });
    expect(ids(input ? buildBillingEvents(input, AT) : [])).toContain(
      stableEventId('payment_failed', 'bike4mind', 'in_2:2')
    );
  });

  it('builds nothing for an invoice with nothing due', () => {
    expect(
      subscriptionPaymentFailed({ invoice: { ...invoice, amount_due: 0 } as Stripe.Invoice, user })
    ).toBeUndefined();
  });
});

describe('creditPaymentFailed', () => {
  const intent = {
    id: 'pi_3',
    amount: 1500,
    currency: 'jpy',
    metadata: { environment: 'test', credits: '100' },
  } as unknown as Stripe.PaymentIntent;

  it('keys the failure on the Stripe event, which a redelivery repeats', () => {
    expect(creditPaymentFailed({ stripeEventId: 'evt_9', intent, buyer: user })).toEqual({
      user,
      event: 'payment_failed',
      occurrence: 'evt_9',
      metadata: { kind: 'credits', value: 1500, currency: 'JPY' },
    });
  });

  it('reports only a credit-pack intent of this stage with an amount', () => {
    expect(isReportableCreditPaymentFailure(intent, 'test')).toBe(true);
    expect(isReportableCreditPaymentFailure(intent, 'production')).toBe(false);
    expect(isReportableCreditPaymentFailure({ ...intent, metadata: {} } as Stripe.PaymentIntent, 'test')).toBe(false);
    expect(isReportableCreditPaymentFailure({ ...intent, amount: 0 } as Stripe.PaymentIntent, 'test')).toBe(false);
  });
});

describe('subscriptionEnded', () => {
  const row = {
    ownerType: SubscriptionOwnerType.User,
    ownerId: 'user_1',
    priceId: 'price_pro',
    createdAt: new Date('2030-01-01T00:00:00Z'),
  } as unknown as ISubscription;
  const subscription = {
    id: 'sub_1',
    start_date: Date.parse('2026-10-01T00:00:00Z') / 1000,
    ended_at: Date.parse('2026-10-31T00:00:00Z') / 1000,
    cancellation_details: { reason: 'cancellation_requested' },
  } as unknown as Stripe.Subscription;

  it('keys the end on the subscription with its reason, plan and how long it ran', () => {
    expect(subscriptionEnded({ subscription, row, user, deliveredAt: AT })).toEqual({
      user,
      event: 'subscription_ended',
      occurrence: 'sub_1',
      metadata: { reason: 'cancellation_requested', plan: 'Professional', interval: 'monthly', daysSubscribed: 30 },
    });
  });

  it('falls back to the row creation and the delivery time when Stripe names neither', () => {
    const bare = { ...subscription, start_date: undefined, ended_at: null, cancellation_details: null };
    expect(
      subscriptionEnded({ subscription: bare as unknown as Stripe.Subscription, row, user, deliveredAt: AT }).metadata
    ).toMatchObject({ reason: 'unknown', daysSubscribed: 68 });
  });
});
