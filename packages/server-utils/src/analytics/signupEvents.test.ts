// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Logger } from '@bike4mind/observability';

const { mockEmit, mockKeyFor } = vi.hoisted(() => ({ mockEmit: vi.fn(), mockKeyFor: vi.fn() }));
vi.mock('./emitActiveEvent', () => ({
  HOST_PRODUCT_ID: 'bike4mind',
  emitProductEvent: mockEmit,
  ingestKeyFor: mockKeyFor,
}));
vi.mock('../utils/config', () => ({ Config: { OVERWATCH_PSEUDONYM_SALT: 'test-salt' } }));

import { pseudonymize } from './pseudonymize';
import {
  billingEventCopies,
  emitBillingEvent,
  emitPurchaseEvents,
  emitSignupForSourceProducts,
  stableEventId,
  type PurchaseCreditUser,
} from './signupEvents';

beforeEach(() => {
  vi.clearAllMocks();
  mockEmit.mockResolvedValue(undefined);
  mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'gadgets' ? 'key' : undefined));
});

describe('emitSignupForSourceProducts', () => {
  it('sends one signup per source product, keyed to the user so a retry sends the same id', async () => {
    const sent = await emitSignupForSourceProducts({
      userId: 'u1',
      method: 'otc',
      touches: { firstTouch: { source: 'widgets', medium: 'teaser' }, lastTouch: { source: 'widgets' } },
    });
    expect(sent).toEqual(['widgets']);
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith({
      productId: 'widgets',
      event: 'signup',
      eventId: stableEventId('signup', 'widgets', pseudonymize('u1', 'test-salt')),
      userId: 'u1',
      utm: { source: 'widgets', medium: 'teaser' },
      metadata: { touch: 'both', attribution: 'self-reported', method: 'otc' },
    });
  });

  // The eventId reaches the credited product verbatim. An unsalted hash of the raw id would let it
  // recover the host's user id (an ObjectId is a timestamp plus 5 random bytes), so the id must
  // be built from the salted pseudonym it already receives as userId.
  it('never builds the eventId from the raw user id', async () => {
    await emitSignupForSourceProducts({ userId: 'u1', method: 'otc', touches: { lastTouch: { source: 'widgets' } } });
    expect(mockEmit.mock.calls[0][0].eventId).not.toBe(stableEventId('signup', 'widgets', 'u1'));
  });

  it.each([
    ['an internal account', { isInternal: true }, { internal: true }],
    ['an admin', { isAdmin: true }, { internal: true }],
    ['a customer', { isSynthetic: false, isInternal: false }, {}],
    ['no account flags', undefined, {}],
  ])('marks the credit of %s with its lane, and nothing for anyone else', async (_name, account, mark) => {
    await emitSignupForSourceProducts({
      userId: 'u1',
      method: 'otc',
      touches: { lastTouch: { source: 'widgets' } },
      account,
    });
    expect(mockEmit.mock.calls[0][0].metadata).toEqual({
      touch: 'last',
      attribution: 'self-reported',
      method: 'otc',
      ...mark,
    });
  });

  it('sends to each of two distinct source products, marked with its own touch', async () => {
    await emitSignupForSourceProducts({
      userId: 'u1',
      method: 'otc',
      touches: { firstTouch: { source: 'widgets', medium: 'teaser' }, lastTouch: { source: 'gadgets' } },
    });
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({ productId: 'widgets', utm: { source: 'widgets', medium: 'teaser' } })
    );
    expect(mockEmit.mock.calls.map(([call]) => [call.productId, call.metadata.touch])).toEqual([
      ['widgets', 'first'],
      ['gadgets', 'last'],
    ]);
  });

  it('sends nothing when there are no touches', async () => {
    await expect(emitSignupForSourceProducts({ userId: 'u1', method: 'otc', touches: undefined })).resolves.toEqual([]);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('marks every signup self-reported and never credits the host or a keyless source', async () => {
    await emitSignupForSourceProducts({
      userId: 'u1',
      method: 'google',
      touches: { firstTouch: { source: 'widgets' }, lastTouch: { source: 'gadgets' } },
    });
    expect(mockEmit).toHaveBeenCalledTimes(2);
    for (const [call] of mockEmit.mock.calls) {
      expect(call.metadata).toMatchObject({ attribution: 'self-reported', method: 'google' });
    }

    mockEmit.mockClear();
    await expect(
      emitSignupForSourceProducts({
        userId: 'u1',
        method: 'otc',
        touches: { firstTouch: { source: 'bike4mind' }, lastTouch: { source: 'newsletter' } },
      })
    ).resolves.toEqual([]);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('never throws when the emitter fails', async () => {
    mockEmit.mockRejectedValue(new Error('down'));
    await expect(
      emitSignupForSourceProducts({ userId: 'u1', method: 'otc', touches: { lastTouch: { source: 'widgets' } } })
    ).resolves.toEqual(['widgets']);
  });

  // The host guard is only reachable when the host HAS a key, which is the production case:
  // OVERWATCH_INGEST_KEY is what ingestKeyFor returns for bike4mind. With the default mock (keys
  // for widgets/gadgets only) the host falls out on the keyless check instead, so deleting
  // `productId === HOST_PRODUCT_ID` left every test in this file passing.
  it('still excludes the host when the host has an ingest key, and sends the others', async () => {
    mockKeyFor.mockImplementation((p: string) =>
      p === 'widgets' || p === 'gadgets' || p === 'bike4mind' ? 'key' : undefined
    );

    await expect(
      emitSignupForSourceProducts({
        userId: 'u1',
        method: 'google',
        touches: { firstTouch: { source: 'bike4mind' }, lastTouch: { source: 'widgets' } },
      })
    ).resolves.toEqual(['widgets']);

    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit.mock.calls[0][0]).toMatchObject({ productId: 'widgets' });
  });

  it('attempts every product even when one of them rejects', async () => {
    mockEmit.mockImplementation((opts: { productId: string }) =>
      opts.productId === 'widgets' ? Promise.reject(new Error('down')) : Promise.resolve(undefined)
    );

    // Both are attempted and the rejection is swallowed, so both appear in the result - which is
    // why the docblock calls these attempts rather than deliveries.
    await expect(
      emitSignupForSourceProducts({
        userId: 'u1',
        method: 'otc',
        touches: { firstTouch: { source: 'widgets' }, lastTouch: { source: 'gadgets' } },
      })
    ).resolves.toEqual(['widgets', 'gadgets']);
    expect(mockEmit).toHaveBeenCalledTimes(2);
  });
});

describe('emitPurchaseEvents', () => {
  const user = (acquisition?: PurchaseCreditUser['acquisition']): PurchaseCreditUser => ({ id: 'u1', acquisition });
  const invoice = (over: Partial<Parameters<typeof emitPurchaseEvents>[0]> = {}) => ({
    user: user({ firstTouch: { source: 'widgets', campaign: 'launch' } }),
    paymentId: 'in_1',
    kind: 'subscription' as const,
    amountMinor: 2999,
    currency: 'usd',
    billingReason: 'subscription_create',
    ...over,
  });

  it('credits the stored first touch with the amount in major units, keyed on the payment', async () => {
    await expect(emitPurchaseEvents(invoice())).resolves.toEqual(['widgets']);
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith({
      productId: 'widgets',
      event: 'purchase',
      eventId: stableEventId('purchase', 'widgets', 'in_1'),
      reportFailure: true,
      userId: 'u1',
      utm: { source: 'widgets', campaign: 'launch' },
      metadata: {
        touch: 'first',
        attribution: 'self-reported',
        kind: 'subscription',
        value: 29.99,
        currency: 'USD',
        billingReason: 'subscription_create',
        userAction: false,
      },
    });
  });

  it('credits the stored last touch, and marks a product named by both touches once as both', async () => {
    await emitPurchaseEvents(invoice({ user: user({ lastTouch: { source: 'gadgets' } }) }));
    expect(mockEmit.mock.calls.map(([c]) => [c.productId, c.metadata.touch])).toEqual([['gadgets', 'last']]);

    mockEmit.mockClear();
    await emitPurchaseEvents(
      invoice({ user: user({ firstTouch: { source: 'widgets' }, lastTouch: { source: 'widgets' } }) })
    );
    expect(mockEmit.mock.calls.map(([c]) => [c.productId, c.metadata.touch])).toEqual([['widgets', 'both']]);

    mockEmit.mockClear();
    await expect(
      emitPurchaseEvents(
        invoice({ user: user({ firstTouch: { source: 'widgets' }, lastTouch: { source: 'gadgets' } }) })
      )
    ).resolves.toEqual(['widgets', 'gadgets']);
  });

  describe('a plan sold for another product', () => {
    const sold = (acquisition?: PurchaseCreditUser['acquisition']) =>
      emitPurchaseEvents(invoice({ user: user(acquisition), soldByProductId: 'widgets' }));
    const calls = () => mockEmit.mock.calls.map(([c]) => c);

    beforeEach(() => {
      mockKeyFor.mockImplementation((p: string) =>
        p === 'widgets' || p === 'gadgets' || p === 'bike4mind' ? 'key' : undefined
      );
    });

    it('sends that product one unmarked copy beside the host copy, for a user who never came through it', async () => {
      await expect(sold()).resolves.toEqual(['bike4mind', 'widgets']);
      const [host, copy] = calls();
      expect(copy.eventId).toBe(stableEventId('purchase', 'widgets', 'in_1'));
      expect(copy.metadata).toEqual(host.metadata);
      expect(copy.metadata).not.toHaveProperty('attribution');
      expect(copy.metadata).not.toHaveProperty('touch');
      expect(copy).not.toHaveProperty('utm');
    });

    it('sends still one unmarked copy, with its campaign, for a user who signed up through it', async () => {
      await expect(sold({ firstTouch: { source: 'widgets', campaign: 'launch' } })).resolves.toEqual([
        'bike4mind',
        'widgets',
      ]);
      expect(calls()[1].utm).toEqual({ source: 'widgets', campaign: 'launch' });
      expect(calls()[1].metadata).not.toHaveProperty('attribution');
      expect(calls()[1].metadata).not.toHaveProperty('touch');
    });

    it('leaves the copy of another product the user came through as it was', async () => {
      await expect(sold({ lastTouch: { source: 'gadgets' } })).resolves.toEqual(['bike4mind', 'widgets', 'gadgets']);
      expect(calls()[2].metadata).toMatchObject({ touch: 'last', attribution: 'self-reported' });
    });

    it('sends no copy without a key, and never a second host copy', async () => {
      mockKeyFor.mockImplementation((p: string) => (p === 'bike4mind' ? 'key' : undefined));
      await expect(sold()).resolves.toEqual(['bike4mind']);
      await expect(emitPurchaseEvents(invoice({ user: user(), soldByProductId: 'bike4mind' }))).resolves.toEqual([
        'bike4mind',
      ]);
    });
  });

  it('credits a credit pack under its payment intent, without a billing reason', async () => {
    await emitPurchaseEvents(
      invoice({ paymentId: 'pi_9', kind: 'credits', amountMinor: 999, billingReason: undefined })
    );
    const [call] = mockEmit.mock.calls[0];
    expect(call.eventId).toBe(stableEventId('purchase', 'widgets', 'pi_9'));
    expect(call.metadata).toEqual({
      touch: 'first',
      attribution: 'self-reported',
      kind: 'credits',
      value: 9.99,
      currency: 'USD',
      userAction: false,
    });
  });

  it("reports the value in the currency's own major unit: yen have no minor unit", async () => {
    await emitPurchaseEvents(invoice({ amountMinor: 3000, currency: 'jpy' }));
    expect(mockEmit.mock.calls[0][0].metadata).toMatchObject({ value: 3000, currency: 'JPY' });
  });

  it('sends the same eventId for a redelivered payment and a different one for another payment', async () => {
    await emitPurchaseEvents(invoice());
    await emitPurchaseEvents(invoice());
    await emitPurchaseEvents(invoice({ paymentId: 'in_2' }));
    const ids = mockEmit.mock.calls.map(([c]) => c.eventId);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('never credits the host or a keyless source, and sends the host its own copy when it has a key', async () => {
    // A touch naming the host is not a credit to it, and a keyless source is no product. With a
    // key, the host still hears of the payment through its own copy: unmarked, since it observed
    // the payment itself, with the stored first touch as its campaign.
    mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
    await expect(
      emitPurchaseEvents(
        invoice({ user: user({ firstTouch: { source: 'bike4mind' }, lastTouch: { source: 'newsletter' } }) })
      )
    ).resolves.toEqual(['bike4mind']);
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith({
      productId: 'bike4mind',
      event: 'purchase',
      eventId: stableEventId('purchase', 'bike4mind', 'in_1'),
      reportFailure: true,
      userId: 'u1',
      utm: { source: 'bike4mind' },
      metadata: {
        kind: 'subscription',
        value: 29.99,
        currency: 'USD',
        billingReason: 'subscription_create',
        userAction: false,
      },
    });
  });

  it('sends the host and each source product its own copy, each under its own eventId', async () => {
    mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
    await expect(emitPurchaseEvents(invoice())).resolves.toEqual(['bike4mind', 'widgets']);
    const [host, credited] = mockEmit.mock.calls.map(([c]) => c);
    // Overwatch dedups on eventId across every product, so the two copies of one payment must not share one.
    expect(host.eventId).not.toBe(credited.eventId);
    expect(host.metadata).not.toHaveProperty('attribution');
    expect(credited.metadata).toMatchObject({ attribution: 'self-reported', touch: 'first', userAction: false });
  });

  describe('the visit the purchase was made in', () => {
    const visitId = 'a'.repeat(32);
    const hostAndWidgets = (p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined);
    const sessions = () => Object.fromEntries(mockEmit.mock.calls.map(([c]) => [c.productId, c.sessionId]));

    // As a signup's visit goes on the host's signup_completed and not on the credited `signup`:
    // only the host's stream holds the visit the id names.
    it.each([
      ['a credit pack', { paymentId: 'pi_9', kind: 'credits' as const, billingReason: undefined }],
      ['the invoice that opened a subscription', { billingReason: 'subscription_create' }],
    ])('names it on the host copy of %s, and only there', async (_label, over) => {
      mockKeyFor.mockImplementation(hostAndWidgets);
      await expect(emitPurchaseEvents(invoice({ ...over, visitId }))).resolves.toEqual(['bike4mind', 'widgets']);
      expect(sessions()).toEqual({ bike4mind: visitId, widgets: undefined });
    });

    it.each(['subscription_cycle', 'subscription_update', 'manual', null])(
      'names none on a %s invoice, which happened in no visit, whatever the caller passes',
      async billingReason => {
        mockKeyFor.mockImplementation(hostAndWidgets);
        await emitPurchaseEvents(invoice({ billingReason, visitId }));
        expect(sessions()).toEqual({ bike4mind: undefined, widgets: undefined });
      }
    );

    it('names none when no visit was recorded', async () => {
      mockKeyFor.mockImplementation(hostAndWidgets);
      await emitPurchaseEvents(invoice());
      expect(mockEmit.mock.calls.every(([c]) => !('sessionId' in c))).toBe(true);
    });
  });

  it('sends the host a copy with no campaign for a user with no stored acquisition', async () => {
    mockKeyFor.mockImplementation((p: string) => (p === 'bike4mind' ? 'key' : undefined));
    await expect(emitPurchaseEvents(invoice({ user: { id: 'u1' } }))).resolves.toEqual(['bike4mind']);
    expect(mockEmit.mock.calls[0][0]).not.toHaveProperty('utm');
  });

  it('sends nothing for a user with no stored acquisition, or no user at all', async () => {
    await expect(emitPurchaseEvents(invoice({ user: { id: 'u1' } }))).resolves.toEqual([]);
    await expect(emitPurchaseEvents(invoice({ user: { id: 'u1', acquisition: null } }))).resolves.toEqual([]);
    await expect(emitPurchaseEvents(invoice({ user: null }))).resolves.toEqual([]);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('skips a synthetic user', async () => {
    await expect(
      emitPurchaseEvents(
        invoice({ user: { id: 'u1', isSynthetic: true, acquisition: { firstTouch: { source: 'widgets' } } } })
      )
    ).resolves.toEqual([]);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it.each([0, -500, null, undefined, Number.NaN])('sends nothing when the amount collected is %s', async amount => {
    await expect(emitPurchaseEvents(invoice({ amountMinor: amount }))).resolves.toEqual([]);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  describe('the end of the period a subscription payment bought', () => {
    it('sends it as an ISO 8601 UTC string on a subscription purchase', async () => {
      await emitPurchaseEvents(invoice({ periodEnd: new Date(Date.UTC(2027, 10, 3, 10)) }));
      expect(mockEmit.mock.calls[0][0].metadata).toEqual({
        touch: 'first',
        attribution: 'self-reported',
        kind: 'subscription',
        value: 29.99,
        currency: 'USD',
        billingReason: 'subscription_create',
        periodEnd: '2027-11-03T10:00:00.000Z',
        userAction: false,
      });
    });

    it('sends it on the host copy too', async () => {
      mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
      await emitPurchaseEvents(invoice({ periodEnd: new Date('2026-12-03T10:00:00.000Z') }));
      expect(mockEmit.mock.calls.map(([c]) => [c.productId, c.metadata.periodEnd])).toEqual([
        ['bike4mind', '2026-12-03T10:00:00.000Z'],
        ['widgets', '2026-12-03T10:00:00.000Z'],
      ]);
    });

    it('sends none for a credit pack, which buys no period, whatever the caller passes', async () => {
      await emitPurchaseEvents(
        invoice({
          paymentId: 'pi_9',
          kind: 'credits',
          billingReason: undefined,
          periodEnd: new Date('2026-12-03T10:00:00.000Z'),
        })
      );
      expect(mockEmit).toHaveBeenCalledTimes(1);
      expect(mockEmit.mock.calls[0][0].metadata).not.toHaveProperty('periodEnd');
    });

    it.each([
      ['no period', undefined],
      ['a null period', null],
      ['an invalid date', new Date(Number.NaN)],
    ])('sends none, and still sends the purchase, for %s', async (_label, periodEnd) => {
      await expect(emitPurchaseEvents(invoice({ periodEnd }))).resolves.toEqual(['widgets']);
      expect(mockEmit.mock.calls[0][0].metadata).not.toHaveProperty('periodEnd');
    });
  });

  it('sends nothing without a payment id or a currency', async () => {
    await expect(emitPurchaseEvents(invoice({ paymentId: '' }))).resolves.toEqual([]);
    await expect(emitPurchaseEvents(invoice({ currency: null }))).resolves.toEqual([]);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('never throws when the emitter rejects or the key lookup throws', async () => {
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    mockEmit.mockRejectedValue(new Error('down'));
    await expect(emitPurchaseEvents(invoice())).resolves.toEqual(['widgets']);
    expect(warnSpy).toHaveBeenCalledWith('[b4m-analytics] billing event emit failed', {
      productId: 'widgets',
      event: 'purchase',
    });

    mockKeyFor.mockImplementation(() => {
      throw new Error('bad config');
    });
    await expect(emitPurchaseEvents(invoice())).resolves.toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith('[b4m-analytics] billing event failed', { event: 'purchase' });
    warnSpy.mockRestore();
  });
});

describe('emitBillingEvent', () => {
  const subscriber: PurchaseCreditUser = { id: 'u1', acquisition: { firstTouch: { source: 'widgets' } } };

  it('marks every copy as no action of the user, and keys it on the occurrence', async () => {
    mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
    await expect(
      emitBillingEvent({
        user: subscriber,
        event: 'subscription_ended',
        occurrence: 'sub_1',
        metadata: { reason: 'cancellation_requested', plan: 'Professional' },
      })
    ).resolves.toEqual(['bike4mind', 'widgets']);
    for (const [call] of mockEmit.mock.calls) {
      expect(call.event).toBe('subscription_ended');
      expect(call.eventId).toBe(stableEventId('subscription_ended', call.productId, 'sub_1'));
      expect(call.metadata).toMatchObject({
        reason: 'cancellation_requested',
        plan: 'Professional',
        userAction: false,
      });
    }
  });

  // A replay rebuilds lost copies from billingEventCopies, so the emit must send exactly those.
  it('emits exactly the copies billingEventCopies describes', async () => {
    mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
    const input = {
      user: { ...subscriber, isAdmin: true },
      event: 'payment_failed' as const,
      occurrence: 'in_1:2',
      metadata: { kind: 'subscription', value: 29.99, currency: 'USD', attempt: 2 },
      visitId: 'visit_1',
    };
    await emitBillingEvent(input);
    expect(mockEmit.mock.calls.map(([call]) => call)).toEqual(billingEventCopies(input));
    expect(billingEventCopies(input).map(c => c.eventId)).toEqual([
      stableEventId('payment_failed', 'bike4mind', 'in_1:2'),
      stableEventId('payment_failed', 'widgets', 'in_1:2'),
    ]);
  });

  it('keeps the marks it adds over whatever the caller put in metadata, on every copy', async () => {
    // The credit marks and userAction are the emitter's to set: a caller's metadata cannot pass
    // a credited copy off as observed, mark the host's observed copy as credited, or pass an
    // event off as the user's own action.
    mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
    await expect(
      emitBillingEvent({
        user: subscriber,
        event: 'payment_failed',
        occurrence: 'in_1:1',
        metadata: { kind: 'subscription', userAction: true, attribution: 'observed', touch: 'last' },
      })
    ).resolves.toEqual(['bike4mind', 'widgets']);

    const byProduct = Object.fromEntries(mockEmit.mock.calls.map(([c]) => [c.productId, c.metadata]));
    expect(byProduct).toEqual({
      bike4mind: { kind: 'subscription', userAction: false },
      widgets: { kind: 'subscription', touch: 'first', attribution: 'self-reported', userAction: false },
    });
  });

  it("marks every copy of an internal account's event internal, and a customer's not at all", async () => {
    mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
    await emitBillingEvent({
      user: { ...subscriber, isInternal: true },
      event: 'subscription_ended',
      occurrence: 'sub_1',
      metadata: { reason: 'cancellation_requested' },
    });
    await emitPurchaseEvents({
      user: { ...subscriber, isAdmin: true },
      paymentId: 'in_9',
      kind: 'credits',
      amountMinor: 500,
      currency: 'usd',
    });
    expect(mockEmit.mock.calls.map(([c]) => [c.event, c.productId, c.metadata.internal])).toEqual([
      ['subscription_ended', 'bike4mind', true],
      ['subscription_ended', 'widgets', true],
      ['purchase', 'bike4mind', true],
      ['purchase', 'widgets', true],
    ]);

    mockEmit.mockClear();
    await emitBillingEvent({
      user: subscriber,
      event: 'payment_failed',
      occurrence: 'in_1:1',
      metadata: { kind: 'subscription', internal: true, lane: 'synthetic' },
    });
    // A caller's marks are dropped like its credit marks: the user record decides.
    for (const [call] of mockEmit.mock.calls) {
      expect(call.metadata).not.toHaveProperty('internal');
      expect(call.metadata).not.toHaveProperty('lane');
    }
  });

  it("puts a caller's visit on the host copy alone", async () => {
    mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
    const visitId = 'a'.repeat(32);
    await emitBillingEvent({ user: subscriber, event: 'purchase', occurrence: 'pi_1', metadata: {}, visitId });
    const byProduct = Object.fromEntries(mockEmit.mock.calls.map(([c]) => [c.productId, c]));
    expect(byProduct.bike4mind.sessionId).toBe(visitId);
    expect(byProduct.widgets).not.toHaveProperty('sessionId');
  });

  it('sends nothing without an occurrence, for a synthetic user, or without a user', async () => {
    const event = 'account_deleted' as const;
    await expect(emitBillingEvent({ user: subscriber, event, occurrence: '', metadata: {} })).resolves.toEqual([]);
    await expect(
      emitBillingEvent({ user: { ...subscriber, isSynthetic: true }, event, occurrence: 'p', metadata: {} })
    ).resolves.toEqual([]);
    await expect(emitBillingEvent({ user: null, event, occurrence: 'p', metadata: {} })).resolves.toEqual([]);
    expect(mockEmit).not.toHaveBeenCalled();
  });
});

describe('stableEventId', () => {
  it('is a UUID-shaped id, the same for the same parts and different otherwise', () => {
    const a = stableEventId('signup', 'widgets', 'u1');
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stableEventId('signup', 'widgets', 'u1')).toBe(a);
    expect(stableEventId('signup', 'widgets', 'u2')).not.toBe(a);
  });
});

describe('the OAuth client touch', () => {
  const oauthTouch = { source: 'widgets', medium: 'oauth', content: 'client-1' };

  it('credits the signup to the client product, labelled oauth', async () => {
    await expect(
      emitSignupForSourceProducts({ userId: 'u1', method: 'otc', touches: { oauthTouch } })
    ).resolves.toEqual(['widgets']);
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        productId: 'widgets',
        event: 'signup',
        eventId: stableEventId('signup', 'widgets', pseudonymize('u1', 'test-salt')),
        utm: oauthTouch,
        metadata: { touch: 'oauth', attribution: 'self-reported', method: 'otc' },
      })
    );
  });

  it('credits the account payments to the client product, beside the host copy', async () => {
    mockKeyFor.mockImplementation((p: string) => (p === 'widgets' || p === 'bike4mind' ? 'key' : undefined));
    await emitPurchaseEvents({
      user: { id: 'u1', acquisition: { oauthTouch } },
      paymentId: 'in_1',
      kind: 'subscription',
      amountMinor: 3000,
      currency: 'usd',
      billingReason: 'subscription_create',
    });
    expect(mockEmit.mock.calls.map(([c]) => [c.productId, c.utm, c.metadata.touch])).toEqual([
      ['bike4mind', undefined, undefined],
      ['widgets', oauthTouch, 'oauth'],
    ]);
  });

  it('leaves a product a campaign touch also names on that touch, and credits it once', async () => {
    await emitSignupForSourceProducts({
      userId: 'u1',
      method: 'otc',
      touches: { firstTouch: { source: 'widgets', campaign: 'launch' }, oauthTouch },
    });
    expect(mockEmit.mock.calls.map(([c]) => [c.productId, c.utm, c.metadata.touch])).toEqual([
      ['widgets', { source: 'widgets', campaign: 'launch' }, 'first'],
    ]);
  });

  it('credits both products when the campaign and the client name different ones', async () => {
    await emitSignupForSourceProducts({
      userId: 'u1',
      method: 'otc',
      touches: { lastTouch: { source: 'gadgets' }, oauthTouch },
    });
    expect(mockEmit.mock.calls.map(([c]) => [c.productId, c.metadata.touch])).toEqual([
      ['gadgets', 'last'],
      ['widgets', 'oauth'],
    ]);
  });

  it('credits nothing for a client product with no ingest key, or for the host itself', async () => {
    for (const source of ['unkeyed', 'bike4mind']) {
      mockKeyFor.mockImplementation(() => 'key');
      if (source === 'unkeyed') mockKeyFor.mockImplementation((p: string) => (p === 'widgets' ? 'key' : undefined));
      await expect(
        emitSignupForSourceProducts({
          userId: 'u1',
          method: 'otc',
          touches: { oauthTouch: { source, medium: 'oauth' } },
        })
      ).resolves.toEqual([]);
    }
    expect(mockEmit).not.toHaveBeenCalled();
  });
});
