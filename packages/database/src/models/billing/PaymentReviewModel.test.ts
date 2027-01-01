import { beforeEach, describe, expect, it } from 'vitest';
import { setupMongoTest } from '../../__test__/utils';
import { PaymentReviewModel, paymentReviewRepository, type PaymentReviewFacts } from './PaymentReviewModel';

// Stripe fixture values only.
const facts = (overrides: Partial<PaymentReviewFacts> = {}): PaymentReviewFacts => ({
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
  openedAt: new Date('2026-10-01T00:00:00Z'),
  livemode: false,
  ...overrides,
});
const CLOSE = { closedAt: new Date('2026-10-01T05:00:00Z'), closedReason: 'approved' };
const stored = () => PaymentReviewModel.find().lean();

describe('PaymentReviewModel', () => {
  setupMongoTest();

  beforeEach(async () => {
    await PaymentReviewModel.createIndexes();
  });

  it('stores a review once however often, and however concurrently, its open is delivered', async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => paymentReviewRepository.recordOpened(facts())));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await paymentReviewRepository.recordOpened(facts({ amount: 1 }))).toBe(false);
    expect(await stored()).toMatchObject([{ stripeReviewId: 'prv_test_1', amount: 10000, closedAt: null }]);
  });

  it('keeps a review closed when its close arrives before its open', async () => {
    expect(await paymentReviewRepository.recordClosed(facts(), CLOSE)).toBe(true);
    expect(await paymentReviewRepository.recordOpened(facts())).toBe(false);
    expect(await stored()).toMatchObject([CLOSE]);
    expect(await paymentReviewRepository.countOpen()).toBe(0);
  });

  it('keeps the first close when the close is redelivered', async () => {
    await paymentReviewRepository.recordOpened(facts());
    expect(await paymentReviewRepository.recordClosed(facts(), CLOSE)).toBe(true);
    const later = { closedAt: new Date('2026-10-02T00:00:00Z'), closedReason: 'refunded' };
    expect(await paymentReviewRepository.recordClosed(facts(), later)).toBe(false);
    expect(await paymentReviewRepository.closeStored('prv_test_1', later)).toBe(false);
    expect(await stored()).toMatchObject([CLOSE]);
  });

  it('claims each overdue open review for a reminder exactly once', async () => {
    const openedBefore = new Date('2026-10-02T00:00:00Z');
    const remindedAt = new Date('2026-10-03T00:00:00Z');
    await paymentReviewRepository.recordOpened(facts());
    await paymentReviewRepository.recordOpened(facts({ stripeReviewId: 'prv_recent', openedAt: openedBefore }));
    await paymentReviewRepository.recordClosed(facts({ stripeReviewId: 'prv_closed' }), CLOSE);

    const claims = await Promise.all(
      [1, 2, 3].map(() => paymentReviewRepository.claimReminders({ openedBefore, remindedAt }))
    );
    expect(claims.reduce((sum, claimed) => sum + claimed, 0)).toBe(1);

    await paymentReviewRepository.releaseReminders(remindedAt);
    expect(await paymentReviewRepository.claimReminders({ openedBefore, remindedAt })).toBe(1);
  });

  it('lists oldest first, keeping the longest-waiting open reviews and the newest closed ones', async () => {
    for (const day of [3, 1, 2]) {
      const openedAt = new Date(`2026-10-0${day}T00:00:00Z`);
      await paymentReviewRepository.recordOpened(facts({ stripeReviewId: `prv_open_${day}`, openedAt }));
      await paymentReviewRepository.recordClosed(facts({ stripeReviewId: `prv_closed_${day}`, openedAt }), CLOSE);
    }
    const ids = async (query: Parameters<typeof paymentReviewRepository.list>[0]) => {
      const { data, truncated } = await paymentReviewRepository.list(query);
      return [data.map(item => item.stripeReviewId), truncated];
    };
    expect(await ids({ state: 'open', limit: 2 })).toEqual([['prv_open_1', 'prv_open_2'], true]);
    expect(await ids({ state: 'closed', limit: 2 })).toEqual([['prv_closed_2', 'prv_closed_3'], true]);
    const [all, truncated] = await ids({ limit: 6 });
    expect(all).toHaveLength(6);
    expect(truncated).toBe(false);
    expect(await paymentReviewRepository.countOpen({ limit: 2 })).toBe(2);
    expect((await paymentReviewRepository.listOpenStripeIds()).sort()).toEqual([
      'prv_open_1',
      'prv_open_2',
      'prv_open_3',
    ]);
    expect(await paymentReviewRepository.findStoredStripeIds(['prv_closed_1', 'prv_new'])).toEqual(
      new Set(['prv_closed_1'])
    );
  });
});
