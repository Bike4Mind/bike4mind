import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Stripe from 'stripe';

// The real builders run against a fixed configuration; Stripe, Mongo and SQS are all injected.
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: {
    B4M_ANALYTICS_ENABLED: 'true',
    OVERWATCH_INGEST_URL: 'https://overwatch.invalid/api/overwatch/v1/events',
    OVERWATCH_INGEST_KEY: 'host-key',
    OVERWATCH_PRODUCT_INGEST_KEYS: '{"widgets":"widgets-key"}',
    OVERWATCH_PSEUDONYM_SALT: 'test-salt',
    STAGE: 'production',
  },
}));
vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({ stripe: {} }));
vi.mock('@bike4mind/server-utils/lib/userSubscriptions/utils', () => ({
  getEntitlingPlanByPriceId: (priceId: string) =>
    priceId === 'price_pro' ? { name: 'Professional', interval: 'monthly', tier: 1 } : undefined,
}));

import { OverwatchAnalyticsEventSchema } from '@bike4mind/common';
import { stableEventId, type PurchaseCreditUser } from '@bike4mind/server-utils/analytics/signupEvents';
import { SubscriptionOwnerType } from '@bike4mind/server-utils/lib/subscriptions/types';
import {
  formatReplayReport,
  parseReplayWindow,
  replayOverwatchBillingEvents,
  productIngestKeyIds,
  type ReplayDeps,
  type ReplayableEvent,
  type SubscriptionRow,
} from './replayOverwatchBillingEvents';

const WINDOW = parseReplayWindow('2030-03-10T06:00:00Z', '2030-03-10T12:00:00Z');
const NOW = new Date('2030-03-12T00:00:00Z');
const T1 = Date.parse('2030-03-10T07:00:00Z') / 1000;
const T2 = Date.parse('2030-03-10T09:30:00Z') / 1000;
const MINUTE = 60;

const payer: PurchaseCreditUser = {
  id: 'user_1',
  acquisition: { lastTouch: { source: 'widgets' } },
};
const row = {
  ownerType: SubscriptionOwnerType.User,
  ownerId: 'user_1',
  priceId: 'price_pro',
  status: 'past_due',
  canceledAt: null,
  createdAt: new Date('2030-01-01T00:00:00Z'),
} as unknown as SubscriptionRow;

const stripeEvent = (id: string, type: string, created: number, object: unknown, extra: object = {}) =>
  ({ id, type, created, data: { object, ...extra } }) as unknown as Stripe.Event;

const invoicePaid = stripeEvent('evt_paid', 'invoice.payment_succeeded', T1, {
  id: 'in_paid',
  amount_paid: 2999,
  currency: 'usd',
  billing_reason: 'subscription_cycle',
  parent: { subscription_details: { subscription: 'sub_1' } },
  lines: { data: [] },
});
const creditPaid = stripeEvent('evt_pack', 'payment_intent.succeeded', T2, {
  object: 'payment_intent',
  id: 'pi_pack',
  amount: 1000,
  amount_received: 1000,
  currency: 'usd',
  customer: 'cus_1',
  metadata: { credits: '500', environment: 'production', userId: 'user_1' },
});
const invoiceFailed = stripeEvent('evt_fail', 'invoice.payment_failed', T1, {
  id: 'in_fail',
  amount_due: 2999,
  currency: 'usd',
  attempt_count: 1,
  billing_reason: 'subscription_cycle',
  parent: { subscription_details: { subscription: 'sub_1' } },
});
const planUpdate = stripeEvent(
  'evt_upd',
  'customer.subscription.updated',
  T2,
  { id: 'sub_1', items: { data: [{ price: { id: 'price_pro' } }] } },
  { previous_attributes: { items: { data: [{ price: { id: 'price_old' } }] } } }
);

function deps(events: Stripe.Event[], seen: string[] = [], subscriptionRow: SubscriptionRow = row) {
  const send = vi.fn(async (batch: ReplayableEvent[]) => batch.map(e => ({ eventId: e.eventId, ok: true })));
  const value: ReplayDeps = {
    stage: 'production',
    listStripeEvents: async function* () {
      yield* events;
    },
    retrieveSubscription: vi.fn(async () => ({
      id: 'sub_1',
      metadata: { userId: 'user_1', stage: 'production', ownerType: 'User' },
    })),
    findUserById: vi.fn(async () => payer),
    creditBuyer: vi.fn(async () => payer),
    findSubscriptionRow: vi.fn(async () => subscriptionRow),
    subscriptionUser: vi.fn(async () => payer),
    subscriptionCheckoutVisitId: vi.fn(async () => undefined),
    creditPurchaseVisitId: vi.fn(async () => undefined),
    creditGranted: vi.fn(async () => true),
    isSeen: vi.fn(async (eventIds: string[]) => new Set(eventIds.filter(id => seen.includes(id)))),
    send,
  };
  return { deps: value, send };
}

beforeEach(() => vi.clearAllMocks());

describe('parseReplayWindow', () => {
  it('refuses a window over 24h, a reversed one and a non-ISO time', () => {
    expect(() => parseReplayWindow('2030-03-10T00:00:00Z', '2030-03-11T00:00:01Z')).toThrow(/24h/);
    expect(() => parseReplayWindow('2030-03-10T12:00:00Z', '2030-03-10T06:00:00Z')).toThrow(/after/);
    expect(() => parseReplayWindow('yesterday', '2030-03-10T06:00:00Z')).toThrow(/ISO/);
    expect(() => parseReplayWindow(undefined, '2030-03-10T06:00:00Z')).toThrow(/--from/);
    // Without a zone, Date reads local time and the window silently shifts by the shell's offset.
    expect(() => parseReplayWindow('2030-03-10T06:00:00', '2030-03-10T12:00:00Z')).toThrow(/Z or/);
    expect(() => parseReplayWindow('2030-03-10T06:00:00Z', '2030-03-10T12:00:00')).toThrow(/Z or/);
    expect(parseReplayWindow('2030-03-10T15:00:00+09:00', '2030-03-10T12:00:00Z').from.toISOString()).toBe(
      '2030-03-10T06:00:00.000Z'
    );
  });

  it('accepts exactly 24h', () => {
    expect(parseReplayWindow('2030-03-10T00:00:00Z', '2030-03-11T00:00:00Z').to.toISOString()).toBe(
      '2030-03-11T00:00:00.000Z'
    );
  });
});

describe('replayOverwatchBillingEvents', () => {
  it('rebuilds each event with the id the live trigger keys it on, at the Stripe event time', async () => {
    const { deps: d } = deps([invoicePaid, creditPaid, invoiceFailed]);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });

    expect(report.missing.map(m => [m.eventId, m.event, m.productId, m.timestamp])).toEqual([
      [stableEventId('purchase', 'bike4mind', 'in_paid'), 'purchase', 'bike4mind', new Date(T1 * 1000).toISOString()],
      [stableEventId('purchase', 'widgets', 'in_paid'), 'purchase', 'widgets', new Date(T1 * 1000).toISOString()],
      [stableEventId('purchase', 'bike4mind', 'pi_pack'), 'purchase', 'bike4mind', new Date(T2 * 1000).toISOString()],
      [stableEventId('purchase', 'widgets', 'pi_pack'), 'purchase', 'widgets', new Date(T2 * 1000).toISOString()],
      [
        stableEventId('payment_failed', 'bike4mind', 'in_fail:1'),
        'payment_failed',
        'bike4mind',
        new Date(T1 * 1000).toISOString(),
      ],
      [
        stableEventId('payment_failed', 'widgets', 'in_fail:1'),
        'payment_failed',
        'widgets',
        new Date(T1 * 1000).toISOString(),
      ],
    ]);
    expect(d.findUserById).toHaveBeenCalledWith('user_1');
    expect(d.creditBuyer).toHaveBeenCalledWith('cus_1', 'user_1');
  });

  it('excludes an event Overwatch has already seen', async () => {
    const seenId = stableEventId('purchase', 'bike4mind', 'in_paid');
    const { deps: d } = deps([invoicePaid], [seenId]);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });

    expect(report.missing.map(m => m.eventId)).toEqual([stableEventId('purchase', 'widgets', 'in_paid')]);
    expect(report.rows['purchase (subscription)']).toMatchObject({ rebuilt: 2, alreadySeen: 1, missing: 1 });
  });

  it('sends nothing on a dry run', async () => {
    const { deps: d, send } = deps([invoicePaid, creditPaid]);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });
    expect(send).not.toHaveBeenCalled();
    expect(report.sent).toBe(0);
  });

  it('on execute sends only the missing events, schema-valid, with their original timestamps', async () => {
    const seenId = stableEventId('purchase', 'bike4mind', 'pi_pack');
    const { deps: d, send } = deps([invoicePaid, creditPaid], [seenId]);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: true,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });

    expect(send).toHaveBeenCalledOnce();
    const batch = send.mock.calls[0][0];
    expect(batch.map(e => e.eventId)).toEqual([
      stableEventId('purchase', 'bike4mind', 'in_paid'),
      stableEventId('purchase', 'widgets', 'in_paid'),
      stableEventId('purchase', 'widgets', 'pi_pack'),
    ]);
    expect(batch.map(e => e.timestamp)).toEqual([
      new Date(T1 * 1000).toISOString(),
      new Date(T1 * 1000).toISOString(),
      new Date(T2 * 1000).toISOString(),
    ]);
    for (const event of batch) expect(OverwatchAnalyticsEventSchema.safeParse(event).success).toBe(true);
    expect(report.sent).toBe(3);
    expect(report.sendFailures).toEqual([]);
  });

  it('is a no-op on a rerun once every event has been seen', async () => {
    const all = [stableEventId('purchase', 'bike4mind', 'in_paid'), stableEventId('purchase', 'widgets', 'in_paid')];
    const { deps: d, send } = deps([invoicePaid], all);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: true,
      runId: 'run_2',
      deps: d,
      now: NOW,
    });
    expect(send).not.toHaveBeenCalled();
    expect(report.missing).toEqual([]);
  });

  it('reports a plan or cancel change as skipped with a reason, never guessing its id', async () => {
    const { deps: d, send } = deps([planUpdate]);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: true,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });

    expect(report.skipped).toEqual([
      expect.objectContaining({ type: 'plan_changed / subscription_cancel_*', stripeEventId: 'evt_upd' }),
    ]);
    expect(report.skipped[0].reason).toMatch(/updatedAt/);
    expect(report.rows['plan_changed / subscription_cancel_*']).toMatchObject({ rebuilt: 0, skipped: 1 });
    expect(report.missing).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a window older than the seen ledger's TTL can vouch for", async () => {
    const { deps: d, send } = deps([invoicePaid]);
    await expect(
      replayOverwatchBillingEvents({
        window: WINDOW,
        execute: true,
        runId: 'run_1',
        deps: d,
        now: new Date('2030-03-17T00:00:00Z'),
      })
    ).rejects.toThrow(/7 days/);
    expect(send).not.toHaveBeenCalled();
  });

  it('counts a Stripe event the live code would not have reported as not emitted', async () => {
    const orgSub = deps([invoicePaid]);
    vi.mocked(orgSub.deps.retrieveSubscription).mockResolvedValue({
      id: 'sub_1',
      metadata: { userId: 'user_1', stage: 'production', ownerType: 'Organization', organizationId: 'org_1' },
    });
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: orgSub.deps,
      now: NOW,
    });
    expect(report.rows['purchase (subscription)']).toMatchObject({ rebuilt: 0, notEmitted: 1 });
  });
});

describe('purchase without its live write', () => {
  it.each([
    ['purchase (credits)', creditPaid],
    ['purchase (subscription)', invoicePaid],
  ] as const)('reports %s as uncertain, and sends nothing, when the write is missing', async (type, event) => {
    const { deps: d, send } = deps([event]);
    vi.mocked(d.creditGranted).mockResolvedValue(false);
    vi.mocked(d.findSubscriptionRow).mockResolvedValue(null);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: true,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });
    expect(report.rows[type]).toMatchObject({ rebuilt: 0, uncertain: 1, notEmitted: 0 });
    expect(report.uncertain).toEqual([expect.objectContaining({ type, stripeEventId: event.id })]);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('subscription payment_failed liveness', () => {
  const run = async (subscriptionRow: SubscriptionRow) => {
    const { deps: d } = deps([invoiceFailed], [], subscriptionRow);
    return replayOverwatchBillingEvents({ window: WINDOW, execute: false, runId: 'run_1', deps: d, now: NOW });
  };
  const failedRow = 'payment_failed (subscription)';
  const at = new Date(T1 * 1000);
  const later = new Date(at.getTime() + 60 * MINUTE * 1000);
  const earlier = new Date(at.getTime() - 60 * MINUTE * 1000);

  // The row is created when the first invoice is paid, so a first invoice that failed and was
  // paid later has an active row now that live never found.
  it('counts it as not emitted when the row was created after the failure', async () => {
    const report = await run({ ...row, createdAt: later });
    expect(report.rows[failedRow]).toMatchObject({ rebuilt: 0, missing: 0, notEmitted: 1 });
  });

  it('counts it as not emitted when the row has no creation time', async () => {
    const report = await run({ ...row, createdAt: undefined });
    expect(report.rows[failedRow]).toMatchObject({ rebuilt: 0, missing: 0, notEmitted: 1 });
  });

  it('rebuilds it when the row has ended since the failure', async () => {
    const report = await run({ ...row, status: 'canceled', canceledAt: earlier, endedAt: later } as SubscriptionRow);
    expect(report.rows[failedRow]).toMatchObject({ rebuilt: 2, missing: 2 });
  });

  it('counts it as not emitted when the row had ended before the failure', async () => {
    const report = await run({ ...row, status: 'canceled', canceledAt: earlier, endedAt: earlier } as SubscriptionRow);
    expect(report.rows[failedRow]).toMatchObject({ rebuilt: 0, notEmitted: 1 });
  });

  // Stripe creates the final dunning failure and the cancellation moments apart, and webhook
  // delivery order (not ended_at) decided whether live found the row open.
  it('reports it as uncertain when the row ended within moments of the failure', async () => {
    for (const offsetMs of [-30_000, 0, 1000, 30_000]) {
      const endedAt = new Date(at.getTime() + offsetMs);
      const report = await run({ ...row, status: 'canceled', canceledAt: earlier, endedAt } as SubscriptionRow);
      expect(report.rows[failedRow]).toMatchObject({ rebuilt: 0, uncertain: 1, notEmitted: 0 });
    }
  });

  it('rebuilds it when the cancel was requested after the failure', async () => {
    const report = await run({ ...row, status: 'canceled', canceledAt: later, endedAt: null } as SubscriptionRow);
    expect(report.rows[failedRow]).toMatchObject({ rebuilt: 2, missing: 2 });
  });

  // canceledAt is when a period-end cancel was requested, so the row may still have been open.
  it('reports it as uncertain, and sends nothing, when only a cancel request before it is known', async () => {
    const { deps: d, send } = deps([invoiceFailed], [], {
      ...row,
      status: 'canceled',
      canceledAt: earlier,
      endedAt: null,
    } as SubscriptionRow);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: true,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });
    expect(report.rows[failedRow]).toMatchObject({ rebuilt: 0, uncertain: 1, notEmitted: 0 });
    expect(report.uncertain).toEqual([expect.objectContaining({ type: failedRow, stripeEventId: 'evt_fail' })]);
    expect(send).not.toHaveBeenCalled();
    expect(formatReplayReport(report).join('\n')).toMatch(/Uncertain \(1\)[\s\S]*evt_fail/);
  });
});

describe('pre-window pad', () => {
  const at = (offsetMinutes: number) => Math.floor(WINDOW.from.getTime() / 1000) + offsetMinutes * MINUTE;
  const paidAt = (id: string, created: number) =>
    stripeEvent(`evt_${id}`, 'payment_intent.succeeded', created, {
      object: 'payment_intent',
      id,
      amount: 1000,
      amount_received: 1000,
      currency: 'usd',
      customer: 'cus_1',
      metadata: { credits: '500', environment: 'production', userId: 'user_1' },
    });
  const occurrences = (report: Awaited<ReturnType<typeof replayOverwatchBillingEvents>>) =>
    report.missing.filter(m => m.productId === 'bike4mind').map(m => m.eventId);

  it('includes Stripe events up to 15 minutes before --from by default', async () => {
    const { deps: d } = deps([paidAt('pi_10', at(-10)), paidAt('pi_20', at(-20))]);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });
    expect(occurrences(report)).toEqual([stableEventId('purchase', 'bike4mind', 'pi_10')]);
  });

  it('takes a configurable pad, and lists Stripe events from the padded start', async () => {
    const { deps: d } = deps([paidAt('pi_10', at(-10)), paidAt('pi_20', at(-20))]);
    const list = vi.spyOn(d, 'listStripeEvents');
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: d,
      now: NOW,
      padMinutes: 30,
    });
    expect(occurrences(report)).toHaveLength(2);
    expect(list.mock.calls[0][0].from.toISOString()).toBe('2030-03-10T05:30:00.000Z');

    const none = deps([paidAt('pi_10', at(-10))]);
    const unpadded = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: none.deps,
      now: NOW,
      padMinutes: 0,
    });
    expect(unpadded.missing).toEqual([]);
  });
});

describe('productIngestKeyIds', () => {
  const usable = (keys: Record<string, string>) => (productId: string) => keys[productId];

  it('returns the products whose keys this shell can use', () => {
    expect(productIngestKeyIds('{"widgets":"k1","gadgets":"k2"}', usable({ widgets: 'k1', gadgets: 'k2' }))).toEqual([
      'widgets',
      'gadgets',
    ]);
  });

  it('reads the unset placeholder as no products', () => {
    expect(productIngestKeyIds('not-configured', usable({}))).toEqual([]);
  });

  it('fails fast when the secret is unreadable, malformed, or has a key the emitter would drop', () => {
    expect(() => productIngestKeyIds(undefined, usable({}))).toThrow(/not readable/);
    expect(() => productIngestKeyIds('{not json', usable({}))).toThrow(/JSON object/);
    expect(() => productIngestKeyIds('["widgets"]', usable({}))).toThrow(/JSON object/);
    expect(() => productIngestKeyIds('{"widgets":"k1","gadgets":7}', usable({ widgets: 'k1' }))).toThrow(/gadgets/);
    expect(() => productIngestKeyIds('{"widgets":"k1"}', usable({}))).toThrow(/widgets/);
  });

  it('fails fast when a product the operator names has no key here', () => {
    expect(() => productIngestKeyIds('{"widgets":"k1"}', usable({ widgets: 'k1' }), ['widgets', 'gadgets'])).toThrow(
      /gadgets/
    );
  });
});

describe('formatReplayReport', () => {
  it('prints counts and missing ids, and never an email, customer id or amount', async () => {
    const { deps: d } = deps([invoicePaid, creditPaid, planUpdate]);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });
    const text = formatReplayReport(report).join('\n');

    expect(text).toContain('run_1');
    expect(text).toContain(stableEventId('purchase', 'bike4mind', 'in_paid'));
    expect(text).toContain('account_deleted');
    expect(text).not.toMatch(/cus_1|@|29\.99|amount|value/);
    expect(text).not.toMatch(/WARNING/);
  });

  it('warns only when an expected count is given and differs', async () => {
    const { deps: d } = deps([invoicePaid, creditPaid]);
    const report = await replayOverwatchBillingEvents({
      window: WINDOW,
      execute: false,
      runId: 'run_1',
      deps: d,
      now: NOW,
    });
    expect(formatReplayReport(report, 4).join('\n')).not.toMatch(/WARNING/);
    expect(formatReplayReport(report, 3).join('\n')).toMatch(/WARNING: 4 missing billing events, expected 3/);
  });
});

describe('schema check before sending', () => {
  it('lists events failing the ingest schema in the dry run, and refuses them on execute', async () => {
    const spy = vi.spyOn(OverwatchAnalyticsEventSchema, 'safeParse').mockReturnValue({
      success: false,
    } as ReturnType<typeof OverwatchAnalyticsEventSchema.safeParse>);
    try {
      const { deps: d, send } = deps([invoiceFailed], [], row);
      const dry = await replayOverwatchBillingEvents({
        window: WINDOW,
        execute: false,
        runId: 'run_1',
        deps: d,
        now: NOW,
      });
      expect(dry.invalid.length).toBeGreaterThan(0);
      expect(dry.invalid).toEqual(dry.missing.map(m => m.eventId));
      expect(formatReplayReport(dry).join('\n')).toMatch(/fail the ingest schema/);
      await expect(
        replayOverwatchBillingEvents({ window: WINDOW, execute: true, runId: 'run_1', deps: d, now: NOW })
      ).rejects.toThrow(/Refusing to send/);
      expect(send).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
