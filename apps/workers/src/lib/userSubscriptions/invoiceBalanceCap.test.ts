import { describe, expect, it } from 'vitest';
import type Stripe from 'stripe';
import { subscriptionInvoiceBalanceCap } from './invoiceBalanceCap';

const invoice = (overrides: Partial<Stripe.Invoice>) =>
  ({
    total: 2000,
    total_discount_amounts: [],
    billing_reason: 'subscription_cycle',
    ...overrides,
  }) as Pick<Stripe.Invoice, 'total' | 'total_discount_amounts' | 'billing_reason'>;

const fullDiscount = [{ amount: 2000, discount: 'di_1' }] as Stripe.Invoice['total_discount_amounts'];

describe('subscriptionInvoiceBalanceCap', () => {
  it('exempts an invoice the customer paid, including a partly discounted one', () => {
    expect(subscriptionInvoiceBalanceCap(invoice({}))).toBe('exempt');
    expect(
      subscriptionInvoiceBalanceCap(
        invoice({ total: 1000, total_discount_amounts: [{ amount: 1000, discount: 'di_1' }] as typeof fullDiscount })
      )
    ).toBe('exempt');
  });

  it.each(['subscription_create', 'subscription_cycle', 'subscription_update'] as const)(
    'enforces the cap on a %s invoice a 100%%-off coupon took to zero',
    billing_reason => {
      expect(
        subscriptionInvoiceBalanceCap(invoice({ total: 0, total_discount_amounts: fullDiscount, billing_reason }))
      ).toBe('enforce');
    }
  );

  it('enforces the cap on a $0 opening invoice with no discount', () => {
    expect(subscriptionInvoiceBalanceCap(invoice({ total: 0, billing_reason: 'subscription_create' }))).toBe('enforce');
  });

  it('exempts a $0 or negative proration with no discount: the customer prepaid it', () => {
    expect(subscriptionInvoiceBalanceCap(invoice({ total: 0, billing_reason: 'subscription_update' }))).toBe('exempt');
    expect(
      subscriptionInvoiceBalanceCap(
        invoice({ total: -500, total_discount_amounts: null, billing_reason: 'subscription_update' })
      )
    ).toBe('exempt');
  });
});
