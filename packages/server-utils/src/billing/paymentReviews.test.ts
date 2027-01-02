import type Stripe from 'stripe';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  userByCustomer: vi.fn(),
  orgByCustomer: vi.fn(),
  userById: vi.fn(),
  recordOpened: vi.fn(),
  recordClosed: vi.fn(),
  retrieveCharge: vi.fn(),
}));
vi.mock('@bike4mind/database', () => ({
  userRepository: { findByStripeCustomerId: m.userByCustomer, findById: m.userById },
  organizationRepository: { findByStripeCustomerId: m.orgByCustomer },
  paymentReviewRepository: { recordOpened: m.recordOpened, recordClosed: m.recordClosed },
}));
vi.mock('../integrations/stripe/stripe', () => ({ stripe: { charges: { retrieve: m.retrieveCharge } } }));
vi.mock('../utils/config', () => ({ Config: { STAGE: 'this-stage' } }));

import { recordPaymentReviewEvent, resolvePaymentReviewFacts } from './paymentReviews';

// Stripe fixture values only.
const charge = (overrides: object = {}) =>
  ({
    id: 'ch_test_1',
    amount: 10000,
    currency: 'usd',
    customer: 'cus_test_1',
    payment_intent: 'pi_test_1',
    metadata: {},
    outcome: { risk_level: 'elevated', risk_score: 68 },
    ...overrides,
  }) as unknown as Stripe.Charge;
const review = (overrides: object = {}) =>
  ({
    id: 'prv_test_1',
    charge: 'ch_test_1',
    payment_intent: 'pi_test_1',
    opened_reason: 'rule',
    closed_reason: null,
    created: 1_790_000_000,
    livemode: false,
    open: true,
    ...overrides,
  }) as unknown as Stripe.Review;
const event = (type: 'review.opened' | 'review.closed', object: Stripe.Review) =>
  ({ type, created: 1_790_003_600, data: { object } }) as unknown as Stripe.ReviewOpenedEvent;
const logger = { info: vi.fn(), error: vi.fn() } as never as Parameters<typeof recordPaymentReviewEvent>[2] & {
  error: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.clearAllMocks();
  m.userByCustomer.mockResolvedValue(null);
  m.orgByCustomer.mockResolvedValue(null);
  m.userById.mockResolvedValue(null);
  m.retrieveCharge.mockResolvedValue(charge());
});

describe('resolvePaymentReviewFacts', () => {
  it('ignores a review stamped with another stage, even when a local user holds the customer', async () => {
    m.userByCustomer.mockResolvedValue({ id: 'u1' });
    expect(await resolvePaymentReviewFacts(review(), charge({ metadata: { stage: 'other' } }))).toBeNull();
    expect(await resolvePaymentReviewFacts(review(), charge({ metadata: { environment: 'other' } }))).toBeNull();
  });

  it('ignores an unstamped review whose customer is not held here', async () => {
    expect(await resolvePaymentReviewFacts(review(), charge())).toBeNull();
  });

  it('keeps an unstamped review when a local user or organization holds the customer', async () => {
    m.orgByCustomer.mockResolvedValue({ id: 'o1' });
    expect(await resolvePaymentReviewFacts(review(), charge())).toMatchObject({
      subject: 'organization',
      subjectId: 'o1',
    });
    m.userByCustomer.mockResolvedValue({ id: 'u1' });
    expect(await resolvePaymentReviewFacts(review(), charge())).toEqual({
      stripeReviewId: 'prv_test_1',
      chargeId: 'ch_test_1',
      paymentIntentId: 'pi_test_1',
      amount: 10000,
      currency: 'usd',
      riskLevel: 'elevated',
      riskScore: 68,
      openedReason: 'rule',
      subject: 'user',
      subjectId: 'u1',
      openedAt: new Date(1_790_000_000_000),
      livemode: false,
    });
  });

  it('keeps a review stamped with this stage as unmatched when no customer is found', async () => {
    const stamped = charge({ customer: null, metadata: { stage: 'this-stage', userId: 'u9' }, outcome: null });
    expect(await resolvePaymentReviewFacts(review(), stamped)).toMatchObject({
      subject: 'unmatched',
      subjectId: null,
      riskLevel: null,
      riskScore: null,
    });
    m.userById.mockResolvedValue({ id: 'u9' });
    expect(await resolvePaymentReviewFacts(review(), stamped)).toMatchObject({ subject: 'user', subjectId: 'u9' });
  });

  it('retrieves the charge when it only has an id, and throws when that read fails', async () => {
    m.userByCustomer.mockResolvedValue({ id: 'u1' });
    await resolvePaymentReviewFacts(review());
    expect(m.retrieveCharge).toHaveBeenCalledWith('ch_test_1');
    m.retrieveCharge.mockRejectedValue(new Error('stripe down'));
    await expect(resolvePaymentReviewFacts(review())).rejects.toThrow('stripe down');
  });
});

describe('recordPaymentReviewEvent', () => {
  it('records an open and a close, dating the close by the event', async () => {
    m.userByCustomer.mockResolvedValue({ id: 'u1' });
    await recordPaymentReviewEvent(event('review.opened', review()), charge(), logger);
    expect(m.recordOpened).toHaveBeenCalledWith(expect.objectContaining({ stripeReviewId: 'prv_test_1' }));
    await recordPaymentReviewEvent(event('review.closed', review({ closed_reason: 'refunded' })), null, logger);
    expect(m.recordClosed).toHaveBeenCalledWith(expect.objectContaining({ stripeReviewId: 'prv_test_1' }), {
      closedAt: new Date(1_790_003_600_000),
      closedReason: 'refunded',
    });
  });

  it("writes nothing for a review that is not this stage's", async () => {
    await recordPaymentReviewEvent(event('review.closed', review()), charge(), logger);
    expect(m.recordOpened).not.toHaveBeenCalled();
    expect(m.recordClosed).not.toHaveBeenCalled();
  });

  it('logs a failure instead of throwing, so the webhook is not redelivered', async () => {
    m.userByCustomer.mockRejectedValue(new Error('mongo down'));
    await expect(recordPaymentReviewEvent(event('review.opened', review()), charge(), logger)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: 'mongo down' }));
  });
});
