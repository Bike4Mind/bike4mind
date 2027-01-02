import { beforeEach, describe, expect, it, vi } from 'vitest';

type StoredReview = { closedAt: Date | null; closedReason: string | null; openedAt: Date; remindedAt: Date | null };

const m = vi.hoisted(() => ({
  configured: true,
  list: vi.fn(),
  retrieve: vi.fn(),
  resolve: vi.fn(),
  slack: vi.fn(),
  store: new Map<string, StoredReview>(),
}));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://test' } }));
vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({
  isStripeConfigured: () => m.configured,
  stripe: { reviews: { list: m.list, retrieve: m.retrieve } },
}));
vi.mock('@bike4mind/server-utils/integrations/slack/slack', () => ({ postMessageToSlackWithOutcome: m.slack }));
vi.mock('@bike4mind/server-utils/billing/paymentReviews', () => ({ resolvePaymentReviewFacts: m.resolve }));
// A small in-memory store: the real queries are covered by PaymentReviewModel.test.ts.
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  paymentReviewRepository: {
    findStoredStripeIds: async (ids: string[]) => new Set(ids.filter(id => m.store.has(id))),
    listOpenStripeIds: async () => [...m.store].filter(([, review]) => !review.closedAt).map(([id]) => id),
    recordOpened: async (facts: { stripeReviewId: string; openedAt: Date }) => {
      if (m.store.has(facts.stripeReviewId)) return false;
      m.store.set(facts.stripeReviewId, {
        openedAt: facts.openedAt,
        closedAt: null,
        closedReason: null,
        remindedAt: null,
      });
      return true;
    },
    closeStored: async (id: string, close: { closedAt: Date; closedReason: string | null }) => {
      Object.assign(m.store.get(id)!, close);
      return true;
    },
    claimReminders: async ({ openedBefore, remindedAt }: { openedBefore: Date; remindedAt: Date }) => {
      const due = [...m.store.values()].filter(r => !r.closedAt && !r.remindedAt && r.openedAt < openedBefore);
      due.forEach(review => (review.remindedAt = remindedAt));
      return due.length;
    },
    releaseReminders: async (remindedAt: Date) => {
      for (const review of m.store.values()) if (review.remindedAt === remindedAt) review.remindedAt = null;
    },
  },
}));

import { formatReminder, runPaymentReviewSync } from './paymentReviewSync';

const NOW = new Date('2026-10-10T12:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() } as never as Parameters<typeof runPaymentReviewSync>[0];
const run = () => runPaymentReviewSync(logger, NOW);
const stripeReview = (id: string) => ({ id, open: true, charge: {} });
const store = (id: string, openedAt = hoursAgo(1)) =>
  m.store.set(id, { openedAt, closedAt: null, closedReason: null, remindedAt: null });

beforeEach(() => {
  vi.clearAllMocks();
  m.configured = true;
  m.store.clear();
  m.list.mockReset().mockResolvedValue({ data: [], has_more: false });
  m.retrieve.mockReset();
  m.resolve.mockReset().mockImplementation(async ({ id }) => ({ stripeReviewId: id, openedAt: hoursAgo(1) }));
  m.slack.mockReset().mockResolvedValue('sent');
});

describe('runPaymentReviewSync', () => {
  it("adds the open reviews it is missing and skips the ones that are not this stage's", async () => {
    store('prv_known');
    m.list
      .mockResolvedValueOnce({ data: [stripeReview('prv_known'), stripeReview('prv_new')], has_more: true })
      .mockResolvedValueOnce({ data: [stripeReview('prv_foreign')], has_more: false });
    m.resolve.mockImplementation(async ({ id }) =>
      id === 'prv_foreign' ? null : { stripeReviewId: id, openedAt: hoursAgo(1) }
    );

    expect(await run()).toEqual({ skipped: false, added: 1, closed: 0, reminded: 0, truncated: false });
    expect([...m.store.keys()]).toEqual(['prv_known', 'prv_new']);
    expect(m.list).toHaveBeenLastCalledWith(expect.objectContaining({ starting_after: 'prv_new' }));
  });

  it('closes a stored review only when Stripe itself reports it closed', async () => {
    store('prv_done');
    store('prv_still_open');
    m.retrieve.mockImplementation(async id => ({
      id,
      open: id !== 'prv_done',
      closed_reason: id === 'prv_done' ? 'refunded_as_fraud' : null,
    }));

    expect(await run()).toMatchObject({ closed: 1 });
    expect(m.store.get('prv_done')).toMatchObject({ closedAt: NOW, closedReason: 'refunded_as_fraud' });
    expect(m.store.get('prv_still_open')?.closedAt).toBeNull();
  });

  it.each([
    ['the first page', () => m.list.mockRejectedValue(new Error('stripe down'))],
    [
      'a later page',
      () =>
        m.list
          .mockResolvedValueOnce({ data: [stripeReview('prv_new')], has_more: true })
          .mockRejectedValueOnce(new Error('stripe down')),
    ],
    [
      'one retrieve',
      () => m.retrieve.mockResolvedValueOnce({ id: 'prv_a', open: false }).mockRejectedValue(new Error('stripe down')),
    ],
    [
      'a charge',
      () => {
        m.list.mockResolvedValue({ data: [stripeReview('prv_new')], has_more: false });
        m.retrieve.mockImplementation(async id => ({ id, open: false }));
        m.resolve.mockRejectedValue(new Error('stripe down'));
      },
    ],
  ])('changes nothing and fails the run when reading %s fails', async (_read, fail) => {
    store('prv_a', hoursAgo(30));
    store('prv_b', hoursAgo(30));
    fail();

    await expect(run()).rejects.toThrow('stripe down');
    expect([...m.store.keys()]).toEqual(['prv_a', 'prv_b']);
    expect([...m.store.values()].every(review => !review.closedAt && !review.remindedAt)).toBe(true);
    expect(m.slack).not.toHaveBeenCalled();
  });

  it('leaves a review Stripe does not know open and carries on with the rest', async () => {
    store('prv_unknown');
    store('prv_done');
    m.retrieve.mockImplementation(async id => {
      if (id === 'prv_unknown') throw Object.assign(new Error('No such review'), { code: 'resource_missing' });
      return { id, open: false, closed_reason: 'approved' };
    });

    expect(await run()).toMatchObject({ closed: 1 });
    expect(m.store.get('prv_unknown')?.closedAt).toBeNull();
  });

  it('closes nothing when the listing is cut off at the page cap', async () => {
    store('prv_unlisted');
    let page = 0;
    m.list.mockImplementation(async () => ({ data: [stripeReview(`prv_${page++}`)], has_more: true }));

    expect(await run()).toMatchObject({ added: 20, closed: 0, truncated: true });
    expect(m.retrieve).not.toHaveBeenCalled();
  });

  it('reminds once about the reviews open for over a day', async () => {
    store('prv_old', hoursAgo(25));
    store('prv_older', hoursAgo(50));
    store('prv_recent', hoursAgo(23));
    m.retrieve.mockImplementation(async id => ({ id, open: true }));

    expect(await run()).toMatchObject({ reminded: 2 });
    expect(await run()).toMatchObject({ reminded: 0 });
    expect(m.slack).toHaveBeenCalledTimes(1);
    expect(m.slack).toHaveBeenCalledWith(
      expect.stringContaining('2 Stripe payment reviews have been open for more than a day')
    );
  });

  it('does not remind about a review the same run closes', async () => {
    store('prv_old', hoursAgo(25));
    m.retrieve.mockResolvedValue({ id: 'prv_old', open: false, closed_reason: 'approved' });
    expect(await run()).toMatchObject({ closed: 1, reminded: 0 });
    expect(m.slack).not.toHaveBeenCalled();
  });

  it('keeps the reminder for later when Slack is unconfigured, and does not repeat one that may have been sent', async () => {
    store('prv_old', hoursAgo(25));
    m.retrieve.mockImplementation(async id => ({ id, open: true }));
    m.slack.mockResolvedValueOnce('unconfigured').mockResolvedValueOnce('failed');
    await run();
    expect(m.store.get('prv_old')?.remindedAt).toBeNull();
    await run();
    await run();
    expect(m.slack).toHaveBeenCalledTimes(2);
  });

  it('does nothing without Stripe', async () => {
    m.configured = false;
    expect(await run()).toMatchObject({ skipped: true });
    expect(m.list).not.toHaveBeenCalled();
  });
});

describe('formatReminder', () => {
  it('links to the page, and reads correctly for one review or without an app URL', () => {
    expect(formatReminder(3, 'https://app.example.test')).toBe(
      '3 Stripe payment reviews have been open for more than a day: <https://app.example.test/admin?tab=payment-reviews|Open Payment reviews>'
    );
    expect(formatReminder(1, null)).toBe(
      '1 Stripe payment review has been open for more than a day. Approve or refund in Stripe.'
    );
  });
});
