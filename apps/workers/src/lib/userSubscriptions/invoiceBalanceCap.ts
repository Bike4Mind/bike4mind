import type { CreditBalanceCapMode } from '@bike4mind/common';
import type Stripe from 'stripe';

/**
 * Whether a subscription invoice's credits were paid for (b4m-core/common/src/creditBalanceCap.ts).
 * A discount that takes the total to zero is a comp (a 100%-off coupon attached in the dashboard), and a
 * $0 opening invoice paid nothing either: both count toward the balance cap. A $0 proration or an invoice
 * settled from the customer's Stripe balance was paid with the customer's own money, so it stays exempt.
 */
export function subscriptionInvoiceBalanceCap(
  invoice: Pick<Stripe.Invoice, 'total' | 'total_discount_amounts' | 'billing_reason'>
): CreditBalanceCapMode {
  if (invoice.total > 0) return 'exempt';
  const discounted = (invoice.total_discount_amounts ?? []).some(({ amount }) => amount > 0);
  return discounted || invoice.billing_reason === 'subscription_create' ? 'enforce' : 'exempt';
}
