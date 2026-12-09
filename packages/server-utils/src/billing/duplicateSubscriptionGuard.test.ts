import { describe, it, expect, vi, beforeEach } from 'vitest';
import Stripe from 'stripe';
import { BadRequestError } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  subscriptionsList: vi.fn(),
  sessionsList: vi.fn(),
  sessionsExpire: vi.fn(),
}));

vi.mock('../integrations/stripe/stripe', () => ({
  stripe: {
    subscriptions: { list: mocks.subscriptionsList },
    checkout: { sessions: { list: mocks.sessionsList, expire: mocks.sessionsExpire } },
  },
}));

import {
  assertNoLiveSubscriptionForPlan,
  checkoutSessionExpiresAt,
  expireOpenCheckoutSessionsForPlan,
  findLiveCustomerSubscriptions,
  productIdOfPrice,
} from './duplicateSubscriptionGuard';

const PLAN = { priceId: 'price_a', productId: 'prod_a' };

const subscription = (id: string, status: string, priceId: string, productId: string) => ({
  id,
  status,
  items: { data: [{ price: { id: priceId, product: productId } }] },
});
const openSession = (id: string, priceId: string, productId: string) => ({
  id,
  line_items: { data: [{ price: { id: priceId, product: productId } }] },
});

const logger = { warn: vi.fn() };

describe('findLiveCustomerSubscriptions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps billable statuses and drops terminal and incomplete ones', async () => {
    mocks.subscriptionsList.mockResolvedValue({
      data: ['active', 'trialing', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired'].map(status =>
        subscription(`sub_${status}`, status, 'price_a', 'prod_a')
      ),
    });

    const live = await findLiveCustomerSubscriptions('cus_1');

    expect(live.map(item => item.id)).toEqual(['sub_active', 'sub_trialing', 'sub_past_due', 'sub_unpaid']);
    expect(mocks.subscriptionsList).toHaveBeenCalledWith({ customer: 'cus_1', limit: 100 });
  });

  it('propagates a Stripe failure', async () => {
    mocks.subscriptionsList.mockRejectedValue(new Error('stripe down'));
    await expect(findLiveCustomerSubscriptions('cus_1')).rejects.toThrow('stripe down');
  });
});

describe('assertNoLiveSubscriptionForPlan', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses a live subscription on the same price', async () => {
    mocks.subscriptionsList.mockResolvedValue({ data: [subscription('sub_1', 'active', 'price_a', 'prod_a')] });
    const result = assertNoLiveSubscriptionForPlan('cus_1', PLAN);
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow('already exists');
  });

  it('refuses a live subscription on the same product with a different price', async () => {
    mocks.subscriptionsList.mockResolvedValue({ data: [subscription('sub_1', 'trialing', 'price_other', 'prod_a')] });
    await expect(assertNoLiveSubscriptionForPlan('cus_1', PLAN)).rejects.toBeInstanceOf(BadRequestError);
  });

  it('allows a live subscription on a different product', async () => {
    mocks.subscriptionsList.mockResolvedValue({ data: [subscription('sub_1', 'active', 'price_b', 'prod_b')] });
    await expect(assertNoLiveSubscriptionForPlan('cus_1', PLAN)).resolves.toBeUndefined();
  });

  it.each(['canceled', 'incomplete_expired', 'incomplete'])('allows a %s subscription', async status => {
    mocks.subscriptionsList.mockResolvedValue({ data: [subscription('sub_1', status, 'price_a', 'prod_a')] });
    await expect(assertNoLiveSubscriptionForPlan('cus_1', PLAN)).resolves.toBeUndefined();
  });

  it.each(['past_due', 'unpaid'])('points a %s subscription at payment', async status => {
    mocks.subscriptionsList.mockResolvedValue({ data: [subscription('sub_1', status, 'price_a', 'prod_a')] });
    await expect(assertNoLiveSubscriptionForPlan('cus_1', PLAN)).rejects.toThrow('payment problem');
  });

  it('matches on price alone when the product is unknown', async () => {
    mocks.subscriptionsList.mockResolvedValue({ data: [subscription('sub_1', 'active', 'price_b', 'prod_b')] });
    await expect(
      assertNoLiveSubscriptionForPlan('cus_1', { priceId: 'price_a', productId: undefined })
    ).resolves.toBeUndefined();
  });

  it('propagates a Stripe failure instead of allowing the purchase', async () => {
    mocks.subscriptionsList.mockRejectedValue(new Error('stripe down'));
    await expect(assertNoLiveSubscriptionForPlan('cus_1', PLAN)).rejects.toThrow('stripe down');
  });
});

describe('expireOpenCheckoutSessionsForPlan', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessionsExpire.mockResolvedValue({});
  });

  it('expires open sessions for the same price or product only', async () => {
    mocks.sessionsList.mockResolvedValue({
      data: [
        openSession('cs_same_price', 'price_a', 'prod_a'),
        openSession('cs_same_product', 'price_other', 'prod_a'),
        openSession('cs_other', 'price_b', 'prod_b'),
      ],
    });

    await expireOpenCheckoutSessionsForPlan('cus_1', PLAN, logger);

    expect(mocks.sessionsList).toHaveBeenCalledWith({
      customer: 'cus_1',
      status: 'open',
      limit: 100,
      expand: ['data.line_items'],
    });
    expect(mocks.sessionsExpire.mock.calls.map(call => call[0])).toEqual(['cs_same_price', 'cs_same_product']);
  });

  it('logs and continues when a session closed between the listing and the expire', async () => {
    mocks.sessionsList.mockResolvedValue({
      data: [openSession('cs_1', 'price_a', 'prod_a'), openSession('cs_2', 'price_a', 'prod_a')],
    });
    mocks.sessionsExpire.mockRejectedValueOnce(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'not open',
        statusCode: 400,
      })
    );

    await expireOpenCheckoutSessionsForPlan('cus_1', PLAN, logger);

    expect(mocks.sessionsExpire).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('rethrows any other expire failure', async () => {
    mocks.sessionsList.mockResolvedValue({ data: [openSession('cs_1', 'price_a', 'prod_a')] });
    mocks.sessionsExpire.mockRejectedValue(new Error('network'));
    await expect(expireOpenCheckoutSessionsForPlan('cus_1', PLAN, logger)).rejects.toThrow('network');
  });

  it('fails when the listing fails', async () => {
    mocks.sessionsList.mockRejectedValue(new Error('stripe down'));
    await expect(expireOpenCheckoutSessionsForPlan('cus_1', PLAN, logger)).rejects.toThrow('stripe down');
    expect(mocks.sessionsExpire).not.toHaveBeenCalled();
  });
});

describe('checkoutSessionExpiresAt', () => {
  it('is 31 minutes ahead in epoch seconds, clearing Stripe\'s 30-minute floor', () => {
    expect(checkoutSessionExpiresAt(new Date('2026-01-01T00:00:00.000Z'))).toBe(
      Math.floor(new Date('2026-01-01T00:31:00.000Z').getTime() / 1000)
    );
  });
});

describe('productIdOfPrice', () => {
  it('reads both an id and an expanded product', () => {
    expect(productIdOfPrice({ product: 'prod_a' } as Stripe.Price)).toBe('prod_a');
    expect(productIdOfPrice({ product: { id: 'prod_b' } } as Stripe.Price)).toBe('prod_b');
  });
});
