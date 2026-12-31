// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

// baseApi: unwrap the chain so handler.post(fn) just returns fn, and .use() is a no-op.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({
    use: function () {
      return this;
    },
    post: (fn: unknown) => fn,
  }),
}));

// requireStripeWebhook is applied via .use() (dropped by the baseApi mock); stub the
// factory so importing the handler doesn't touch real webhook config.
vi.mock('@server/middlewares/requireStripeWebhook', () => ({
  requireStripeWebhook: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

// Deliberately NOT mocking the error classes: the real BadRequestError carries statusCode
// 400, which lets the rejection test assert the status the client would actually receive
// rather than only the message. The previous bare `class BadRequestError extends Error` had
// no statusCode at all, so that assertion was impossible.
import { BadRequestError, HttpStatus } from '@bike4mind/common';

const mockGetSettingsValue = vi.fn();
const mockUserUpdate = vi.fn();
const mockRecordCheckoutStart = vi.fn();
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { getSettingsValue: (...args: unknown[]) => mockGetSettingsValue(...args) },
  userRepository: { update: (...args: unknown[]) => mockUserUpdate(...args) },
  paymentAttemptRepository: { recordCheckoutStart: (...args: unknown[]) => mockRecordCheckoutStart(...args) },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: { getSettingsValue: (...args: unknown[]) => mockGetSettingsValue(...args) },
}));

const mockFindUserSubByPrice = vi.fn();
vi.mock('@bike4mind/server-utils/models/Subscription', () => ({
  subscriptionRepository: { findUserSubscriptionByPriceId: (...args: unknown[]) => mockFindUserSubByPrice(...args) },
}));

// Two plans: one gated behind an availability flag, one always-purchasable.
vi.mock('@bike4mind/server-utils/lib/userSubscriptions/constants', () => {
  const plans = [
    {
      priceId: 'price_gated',
      availabilityFlag: 'EnableGatedProduct',
      interval: 'monthly',
      name: 'Gated',
      credits: 1,
      features: [],
      description: '',
    },
    { priceId: 'price_open', interval: 'monthly', name: 'Open', credits: 1, features: [], description: '' },
  ];
  return { findSubscriptionPlan: (priceId: string) => plans.find(plan => plan.priceId === priceId) };
});

// Use the REAL appendSuccessParams so the success_url this route builds is
// actually asserted below - mocking it away is what let the individual path ship
// with an unmarked success redirect in the first place. The origin check is stubbed
// because it reads APP_URL from the environment, but driven per-test rather than pinned
// to `true`: a hard-coded verdict asserts nothing about the rejection path.
const mockIsAllowedCallbackOrigin = vi.fn();
vi.mock('@server/integrations/stripe/callbackUrl', async importOriginal => {
  const actual = await importOriginal<typeof import('@server/integrations/stripe/callbackUrl')>();
  return { ...actual, isAllowedCallbackOrigin: (...args: unknown[]) => mockIsAllowedCallbackOrigin(...args) };
});
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'test' } }));

const mockSessionsCreate = vi.fn();
const mockPricesRetrieve = vi.fn();
const mockCustomersRetrieve = vi.fn();
const mockCustomersUpdate = vi.fn();
const mockCreateCustomer = vi.fn();
const mockSubscriptionsList = vi.fn();
const mockCheckoutSessionsList = vi.fn();
const mockCheckoutSessionsExpire = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({
  createCustomer: (...args: unknown[]) => mockCreateCustomer(...args),
  CustomerType: { User: 'User' },
  stripe: {
    customers: {
      retrieve: (...args: unknown[]) => mockCustomersRetrieve(...args),
      update: (...args: unknown[]) => mockCustomersUpdate(...args),
    },
    prices: { retrieve: (...args: unknown[]) => mockPricesRetrieve(...args) },
    subscriptions: { list: (...args: unknown[]) => mockSubscriptionsList(...args) },
    checkout: {
      sessions: {
        create: (...args: unknown[]) => mockSessionsCreate(...args),
        list: (...args: unknown[]) => mockCheckoutSessionsList(...args),
        expire: (...args: unknown[]) => mockCheckoutSessionsExpire(...args),
      },
    },
  },
}));

const mockFirstPurchaseCardOptions = vi.fn();
vi.mock('@server/integrations/stripe/threeDSecure', () => ({
  firstPurchaseCardOptions: (...args: unknown[]) => mockFirstPurchaseCardOptions(...args),
}));
// The gate's own rules are covered in server/billing/checkoutGate.test.ts; here only that the route calls it.
const { mockAssertCheckoutAllowed } = vi.hoisted(() => ({ mockAssertCheckoutAllowed: vi.fn() }));
vi.mock('@server/billing/checkoutGate', () => ({ assertCheckoutAllowed: mockAssertCheckoutAllowed }));
vi.mock('@server/auth/networkMeta', () => ({ readNetworkMeta: () => ({ ip: '203.0.113.7' }) }));

import Stripe from 'stripe';
import handler from '../subscribe';

type HandlerFn = (req: unknown, res: unknown) => Promise<unknown>;

const CALLBACK_URL = 'https://app.example.com/cb';

beforeEach(() => {
  mockFirstPurchaseCardOptions.mockResolvedValue({});
  mockSubscriptionsList.mockResolvedValue({ data: [] });
  mockCheckoutSessionsList.mockResolvedValue({ data: [] });
  mockCheckoutSessionsExpire.mockResolvedValue({});
});

function makeReq(priceId: string, callbackUrl = CALLBACK_URL, userOverrides: Record<string, unknown> = {}) {
  const { req, res } = createMocks({ method: 'POST' });
  (req as Record<string, unknown>).body = { priceId, callbackUrl };
  (req as Record<string, unknown>).user = {
    id: 'user_1',
    email: 'buyer@example.com',
    name: 'Buyer',
    stripeCustomerId: 'cus_existing',
    ...userOverrides,
  };
  (req as Record<string, unknown>).logger = { warn: vi.fn() };
  return { req, res };
}

describe('POST /api/subscriptions/subscribe — launch/availability gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null); // not already subscribed
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing' });
    mockPricesRetrieve.mockResolvedValue({ id: 'price_gated', active: true });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe/session' });
  });

  it('blocks checkout with a 400 when the plan availability flag is OFF (before any Stripe call)', async () => {
    mockGetSettingsValue.mockResolvedValue(false);
    const { req, res } = makeReq('price_gated');

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('This plan is not available yet');

    expect(mockGetSettingsValue).toHaveBeenCalledWith('EnableGatedProduct');
    expect(mockSessionsCreate).not.toHaveBeenCalled(); // gate runs before the Stripe side effect
  });

  it('allows checkout when the availability flag is ON (gate passes → session created)', async () => {
    mockGetSettingsValue.mockResolvedValue(true);
    const { req, res } = makeReq('price_gated');

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res._getData()).toEqual({ sessionUrl: 'https://checkout.stripe/session', checkoutSessionId: 'cs_test_1' });
  });

  it('refuses before any Stripe call when the payment-risk gate refuses', async () => {
    mockGetSettingsValue.mockResolvedValue(true);
    mockAssertCheckoutAllowed.mockRejectedValueOnce(new Error('refused'));
    const { req, res } = makeReq('price_gated');

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('refused');

    expect(mockAssertCheckoutAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user_1' }),
      { ip: '203.0.113.7' },
      expect.anything(),
      'subscription'
    );
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('marks the individual success_url so a completed purchase is distinguishable from a cancel', async () => {
    // The bug this route had: success_url was the bare callbackUrl, so a paying
    // subscriber returned indistinguishably from someone who cancelled - no toast,
    // no cache invalidation, and nothing to report a conversion from. The
    // {CHECKOUT_SESSION_ID} template must stay literal for Stripe to substitute it.
    mockGetSettingsValue.mockResolvedValue(true);
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    const args = mockSessionsCreate.mock.calls[0][0] as { success_url: string; cancel_url: string };
    expect(args.success_url).toBe(
      'https://app.example.com/cb?subscription_success=true&checkout_session_id={CHECKOUT_SESSION_ID}'
    );
    expect(args.success_url).not.toContain('%7B');
    // cancel_url stays bare - a cancel must not look like a success.
    expect(args.cancel_url).toBe('https://app.example.com/cb');
    expect(res.statusCode).toBe(200);
  });

  it('pins the session to USD with Adaptive Pricing off, whatever the visitor location', async () => {
    mockGetSettingsValue.mockResolvedValue(true);
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate.mock.calls[0][0]).toMatchObject({
      currency: 'usd',
      adaptive_pricing: { enabled: false },
    });
    expect(res.statusCode).toBe(200);
  });

  it('fails closed when the flag setting resolves to a non-boolean-true value (=== true read)', async () => {
    // e.g. a plan mistakenly pointed at a numeric setting: 5 is truthy but not `true`.
    mockGetSettingsValue.mockResolvedValue(5 as unknown as boolean);
    const { req, res } = makeReq('price_gated');

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('This plan is not available yet');
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('does not gate a plan with no availabilityFlag (setting never read, checkout proceeds)', async () => {
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockGetSettingsValue).not.toHaveBeenCalledWith('EnableGatedProduct');
    expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /api/subscriptions/subscribe - configured plan validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null);
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing' });
    mockPricesRetrieve.mockResolvedValue({ id: 'price_other', active: true });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe/session' });
  });

  it('rejects a price id that is not a configured plan with a 400, before any lookup or Stripe call', async () => {
    // Stripe would happily retrieve this price, so the configured-plan check is the only guard.
    const { req, res } = makeReq('price_other');

    await expect((handler as HandlerFn)(req, res)).rejects.toMatchObject({
      constructor: BadRequestError,
      statusCode: HttpStatus.BadRequest,
      message: 'Unknown plan',
    });

    expect(mockGetSettingsValue).not.toHaveBeenCalled();
    expect(mockFindUserSubByPrice).not.toHaveBeenCalled();
    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockPricesRetrieve).not.toHaveBeenCalled();
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('accepts a configured plan id', async () => {
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /api/subscriptions/subscribe - callbackUrl origin guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockGetSettingsValue.mockResolvedValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null);
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing' });
    mockPricesRetrieve.mockResolvedValue({ id: 'price_open', active: true });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe/session' });
  });

  it('rejects a callbackUrl on a disallowed origin with a 400', async () => {
    // The guard is the only thing between a caller-supplied callbackUrl and an open redirect
    // off Stripe's hosted checkout page, where the redirect wears Stripe's brand.
    mockIsAllowedCallbackOrigin.mockReturnValue(false);
    const { req, res } = makeReq('price_open', 'https://attacker.example.net/phish');

    // Asserted in ONE throw: message and status together, so the handler runs once. Invoking
    // it twice would double every mock's call log for the assertions below.
    // `constructor:` rather than `toBeInstanceOf` is deliberate - it pins the exact class,
    // where toBeInstanceOf would also accept a SUBCLASS of BadRequestError carrying a
    // different status. Do not "simplify" it.
    await expect((handler as HandlerFn)(req, res)).rejects.toMatchObject({
      constructor: BadRequestError,
      statusCode: HttpStatus.BadRequest,
      message: 'callbackUrl must point to the deployed application origin',
    });

    expect(mockIsAllowedCallbackOrigin).toHaveBeenCalledWith('https://attacker.example.net/phish');
  });

  it('runs the guard before the availability gate, any lookup, or any Stripe side effect', async () => {
    // Ordering matters beyond tidiness: the guard sits above an admin-settings read and a
    // subscription lookup, so a rejected callbackUrl must cost neither.
    mockIsAllowedCallbackOrigin.mockReturnValue(false);
    const { req, res } = makeReq('price_gated', 'https://attacker.example.net/phish');

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow();

    expect(mockGetSettingsValue).not.toHaveBeenCalled();
    expect(mockFindUserSubByPrice).not.toHaveBeenCalled();
    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockPricesRetrieve).not.toHaveBeenCalled();
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('passes an allowed-origin callbackUrl through to the checkout session', async () => {
    // Pins the guard as the ONLY reason the two tests above stop early: same fixtures, allowed
    // origin, and execution reaches Stripe. Without this, `not.toHaveBeenCalled()` could pass
    // for the wrong reason.
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockIsAllowedCallbackOrigin).toHaveBeenCalledWith(CALLBACK_URL);
    expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /api/subscriptions/subscribe - Stripe customer writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null);
    mockPricesRetrieve.mockResolvedValue({ id: 'price_open', active: true });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe/session' });
    mockCreateCustomer.mockResolvedValue({ id: 'cus_new' });
  });

  it('writes only the new stripeCustomerId when the user has no customer', async () => {
    const { req, res } = makeReq('price_open', CALLBACK_URL, { stripeCustomerId: null });

    await (handler as HandlerFn)(req, res);

    expect(mockCustomersRetrieve).not.toHaveBeenCalled();
    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledWith({ id: 'user_1', stripeCustomerId: 'cus_new' });
    expect(res.statusCode).toBe(200);
  });

  it('writes only the recreated stripeCustomerId when the stored customer is missing from Stripe', async () => {
    mockCustomersRetrieve.mockRejectedValue(
      Stripe.errors.StripeError.generate({ type: 'invalid_request_error', code: 'resource_missing', message: 'gone' })
    );
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockCustomersRetrieve).toHaveBeenCalledWith('cus_existing');
    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledWith({ id: 'user_1', stripeCustomerId: 'cus_new' });
    expect(res.statusCode).toBe(200);
  });

  it('rethrows a Stripe retrieve error other than resource_missing', async () => {
    mockCustomersRetrieve.mockRejectedValue(
      Stripe.errors.StripeError.generate({ type: 'api_error', code: 'rate_limit', message: 'stripe unavailable' })
    );
    const { req, res } = makeReq('price_open');

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('stripe unavailable');

    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockUserUpdate).not.toHaveBeenCalled();
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('recreates the customer when Stripe returns the stored one as deleted', async () => {
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing', deleted: true });
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockCreateCustomer).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledWith({ id: 'user_1', stripeCustomerId: 'cus_new' });
    expect(mockCustomersUpdate).not.toHaveBeenCalled();
    expect(mockSessionsCreate).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_new' }));
    expect(res.statusCode).toBe(200);
  });

  describe('signup network on the customer, for Radar rules on renewal charges', () => {
    const signupMeta = {
      ip: '203.0.113.7',
      userAgent: 'agent',
      asn: 16509,
      asnOrg: 'hosting',
      country: 'DE',
      isDatacenter: true,
      capturedAt: new Date('2026-10-01T00:00:00Z'),
    };
    const signupFields = { signup_asn: '16509', signup_is_datacenter: 'true', signup_country: 'DE' };

    it('creates the customer with the signup fields', async () => {
      const { req, res } = makeReq('price_open', CALLBACK_URL, { stripeCustomerId: null, signupMeta });

      await (handler as HandlerFn)(req, res);

      expect(mockCreateCustomer).toHaveBeenCalledWith(expect.objectContaining({ metadata: signupFields }));
      expect(JSON.stringify(mockCreateCustomer.mock.calls[0][0])).not.toContain('203.0.113.7');
      expect(mockCustomersUpdate).not.toHaveBeenCalled();
    });

    it('backfills an existing customer that lacks the fields', async () => {
      mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing', metadata: { type: 'User' } });
      const { req, res } = makeReq('price_open', CALLBACK_URL, { signupMeta });

      await (handler as HandlerFn)(req, res);

      expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_existing', { metadata: signupFields });
      expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
    });

    it('leaves an existing customer alone once it carries the fields', async () => {
      mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing', metadata: { type: 'User', ...signupFields } });
      const { req, res } = makeReq('price_open', CALLBACK_URL, { signupMeta });

      await (handler as HandlerFn)(req, res);

      expect(mockCustomersUpdate).not.toHaveBeenCalled();
    });

    it('makes no customer write for an account with no signup capture', async () => {
      mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing', metadata: { type: 'User' } });
      const { req, res } = makeReq('price_open');

      await (handler as HandlerFn)(req, res);

      expect(mockCustomersUpdate).not.toHaveBeenCalled();
    });
  });
});

describe('POST /api/subscriptions/subscribe - acquisition touches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null);
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing' });
    mockPricesRetrieve.mockResolvedValue({ id: 'price_open', active: true });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe/session' });
  });

  it('carries the first and last campaign touch into the subscription metadata', async () => {
    const { req, res } = makeReq('price_open');
    const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));
    req.body.attributionConsent = true;
    req.headers.cookie = `b4m_app_first_touch=${enc({ source: 'widgets', medium: 'teaser' })}; b4m_last_touch=${enc({ source: 'email' })}`;

    await (handler as HandlerFn)(req, res);

    expect(res.statusCode).toBe(200);
    expect(mockSessionsCreate.mock.calls[0][0].subscription_data.metadata).toEqual({
      userId: 'user_1',
      stage: expect.any(String),
      ownerType: 'User',
      acq_first_source: 'widgets',
      acq_first_medium: 'teaser',
      acq_last_source: 'email',
    });
  });

  it.each([false, undefined])(
    'ignores every attribution cookie without explicit consent (%s)',
    async attributionConsent => {
      const { req, res } = makeReq('price_open');
      req.body.attributionConsent = attributionConsent;
      const value = encodeURIComponent(JSON.stringify({ source: 'widgets' }));
      req.headers.cookie = ['b4m-first-touch', 'b4m_app_first_touch', 'b4m_last_touch', 'b4m_utm']
        .map(name => `${name}=${value}`)
        .join('; ');

      await (handler as HandlerFn)(req, res);

      expect(res.statusCode).toBe(200);
      expect(mockSessionsCreate.mock.calls[0][0].subscription_data.metadata).toEqual({
        userId: 'user_1',
        stage: 'test',
        ownerType: 'User',
      });
    }
  );

  it('uses the marketing first touch when consent is granted', async () => {
    const { req, res } = makeReq('price_open');
    req.body.attributionConsent = true;
    req.headers.cookie = `b4m-first-touch=${encodeURIComponent(JSON.stringify({ source: 'widgets' }))}`;
    await (handler as HandlerFn)(req, res);
    expect(mockSessionsCreate.mock.calls[0][0].subscription_data.metadata.acq_first_source).toBe('widgets');
  });

  it.each(['true', 'false', 1, null])('rejects a non-boolean consent value (%s)', async attributionConsent => {
    const { req, res } = makeReq('price_open');
    req.body.attributionConsent = attributionConsent;
    await expect((handler as HandlerFn)(req, res)).rejects.toThrow();
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('adds nothing when the browser carries no touch', async () => {
    const { req, res } = makeReq('price_open');
    await (handler as HandlerFn)(req, res);
    expect(Object.keys(mockSessionsCreate.mock.calls[0][0].subscription_data.metadata).sort()).toEqual([
      'ownerType',
      'stage',
      'userId',
    ]);
  });

  it('falls back to the touches stored on the buyer at signup when the browser carries none', async () => {
    const { req, res } = makeReq('price_open', CALLBACK_URL, {
      acquisition: {
        firstTouch: { source: 'reddit', campaign: 'launch' },
        signupMethod: 'otc',
        capturedAt: new Date(),
      },
    });
    req.body.attributionConsent = true;
    await (handler as HandlerFn)(req, res);
    expect(mockSessionsCreate.mock.calls[0][0].subscription_data.metadata).toMatchObject({
      acq_first_source: 'reddit',
      acq_first_campaign: 'launch',
    });
  });

  it('never uses the stored touches without consent', async () => {
    const { req, res } = makeReq('price_open', CALLBACK_URL, {
      acquisition: { firstTouch: { source: 'reddit' }, signupMethod: 'otc', capturedAt: new Date() },
    });
    await (handler as HandlerFn)(req, res);
    expect(mockSessionsCreate.mock.calls[0][0].subscription_data.metadata.acq_first_source).toBeUndefined();
  });

  it('records which surface started the checkout', async () => {
    const { req, res } = makeReq('price_open');
    req.body.surface = 'out_of_credits_notice';
    await (handler as HandlerFn)(req, res);
    expect(mockSessionsCreate.mock.calls[0][0].subscription_data.metadata.checkout_surface).toBe(
      'out_of_credits_notice'
    );
  });

  it('rejects a malformed surface id', async () => {
    const { req, res } = makeReq('price_open');
    req.body.surface = 'Not A Surface!';
    await expect((handler as HandlerFn)(req, res)).rejects.toThrow();
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });
});

describe('POST /api/subscriptions/subscribe - 3-D Secure on first purchase', () => {
  const accountCreatedAt = new Date('2026-10-01T00:00:00Z');
  const challengeOptions = { payment_method_options: { card: { request_three_d_secure: 'challenge' } } };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFirstPurchaseCardOptions.mockResolvedValue({});
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null);
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing' });
    mockPricesRetrieve.mockResolvedValue({ id: 'price_open', active: true });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe/session' });
  });

  it('adds the challenge options to the checkout session and asks the helper about this account', async () => {
    mockFirstPurchaseCardOptions.mockResolvedValue(challengeOptions);
    const { req, res } = makeReq('price_open', CALLBACK_URL, { createdAt: accountCreatedAt });

    await (handler as HandlerFn)(req, res);

    expect(mockFirstPurchaseCardOptions.mock.calls[0][0]).toEqual({
      stripeCustomerId: 'cus_existing',
      accountCreatedAt,
    });
    expect(mockSessionsCreate).toHaveBeenCalledWith(expect.objectContaining(challengeOptions));
  });

  it('leaves payment_method_options off when the helper returns nothing', async () => {
    const { req, res } = makeReq('price_open', CALLBACK_URL, { createdAt: accountCreatedAt });

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate.mock.calls[0][0]).not.toHaveProperty('payment_method_options');
  });
});

describe('POST /api/subscriptions/subscribe - the visit checkout was opened in', () => {
  const visitId = 'a'.repeat(32);

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null);
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing' });
    mockPricesRetrieve.mockResolvedValue({ id: 'price_open', active: true });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe/session' });
    mockRecordCheckoutStart.mockResolvedValue(undefined);
  });

  it('keeps it under the Checkout session id in core, and never sends it to Stripe', async () => {
    const { req, res } = makeReq('price_open');
    req.headers.cookie = `b4m_vid=${visitId}`;

    await (handler as HandlerFn)(req, res);

    expect(res.statusCode).toBe(200);
    expect(mockRecordCheckoutStart).toHaveBeenCalledExactlyOnceWith({
      checkoutSessionId: 'cs_1',
      userId: 'user_1',
      visitId,
    });
    expect(JSON.stringify(mockSessionsCreate.mock.calls)).not.toContain(visitId);
  });

  it.each([undefined, 'b4m_vid=forged-visit'])(
    'records nothing without a visit this server minted (%s)',
    async cookie => {
      const { req, res } = makeReq('price_open');
      if (cookie) req.headers.cookie = cookie;

      await (handler as HandlerFn)(req, res);

      expect(res.statusCode).toBe(200);
      expect(mockRecordCheckoutStart).not.toHaveBeenCalled();
    }
  );

  it('still returns the checkout when the record cannot be written', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockRecordCheckoutStart.mockRejectedValue(new Error('db down'));
    const { req, res } = makeReq('price_open');
    req.headers.cookie = `b4m_vid=${visitId}`;

    await (handler as HandlerFn)(req, res);

    expect(res.statusCode).toBe(200);
    expect(res._getData()).toEqual({ sessionUrl: 'https://checkout.stripe/session', checkoutSessionId: 'cs_1' });
    warnSpy.mockRestore();
  });
});

describe('POST /api/subscriptions/subscribe - checkout terms consent', () => {
  const settings = (termsConsent: boolean) =>
    mockGetSettingsValue.mockImplementation(async (key: string) =>
      key === 'requireCheckoutTermsConsent' ? termsConsent : true
    );

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null);
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing' });
    mockPricesRetrieve.mockResolvedValue({ id: 'price_open', active: true });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe/session' });
  });

  it('requires terms on the session and names the buyer while the setting is on', async () => {
    settings(true);
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate.mock.calls[0][0]).toMatchObject({
      consent_collection: { terms_of_service: 'required' },
      client_reference_id: 'user_1',
    });
  });

  it('leaves consent collection off while the setting is off', async () => {
    settings(false);
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    const args = mockSessionsCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(args).not.toHaveProperty('consent_collection');
    expect(args).not.toHaveProperty('client_reference_id');
  });
});

const stripeSubscription = (status: string, priceId: string, productId: string) => ({
  id: 'sub_1',
  status,
  items: { data: [{ price: { id: priceId, product: productId } }] },
});
const openCheckoutSession = (id: string, priceId: string, productId: string) => ({
  id,
  line_items: { data: [{ price: { id: priceId, product: productId } }] },
});

describe('POST /api/subscriptions/subscribe - Stripe duplicate guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockGetSettingsValue.mockResolvedValue(true);
    mockFindUserSubByPrice.mockResolvedValue(null); // the Mongo row is missing, as in the incident
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing' });
    mockPricesRetrieve.mockResolvedValue({ id: 'price_open', product: 'prod_open' });
    mockSessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe/session' });
    mockSubscriptionsList.mockResolvedValue({ data: [] });
    mockCheckoutSessionsList.mockResolvedValue({ data: [] });
    mockCheckoutSessionsExpire.mockResolvedValue({});
  });

  it('refuses a live subscription on the same price with a 400 and opens no session', async () => {
    mockSubscriptionsList.mockResolvedValue({ data: [stripeSubscription('active', 'price_open', 'prod_open')] });
    const { req, res } = makeReq('price_open');

    const result = (handler as HandlerFn)(req, res);

    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toMatchObject({ statusCode: HttpStatus.BadRequest });
    expect(mockSubscriptionsList).toHaveBeenCalledWith({ customer: 'cus_existing', limit: 100 });
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('refuses a live subscription on the same product under a different price', async () => {
    mockSubscriptionsList.mockResolvedValue({ data: [stripeSubscription('trialing', 'price_annual', 'prod_open')] });
    const { req, res } = makeReq('price_open');

    await expect((handler as HandlerFn)(req, res)).rejects.toBeInstanceOf(BadRequestError);
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('allows a live subscription on a different product', async () => {
    mockSubscriptionsList.mockResolvedValue({ data: [stripeSubscription('active', 'price_gated', 'prod_gated')] });
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });

  it.each(['canceled', 'incomplete_expired'])('allows checkout over a %s subscription', async status => {
    mockSubscriptionsList.mockResolvedValue({ data: [stripeSubscription(status, 'price_open', 'prod_open')] });
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
  });

  it.each(['canceled', 'incomplete_expired', 'incomplete'] as const)(
    'allows buying again over a %s subscription to the same plan',
    async status => {
      mockSubscriptionsList.mockResolvedValue({ data: [stripeSubscription(status, 'price_open', 'prod_open')] });
      const { req, res } = makeReq('price_open');

      await (handler as HandlerFn)(req, res);

      expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
    }
  );

  it('tells a past_due subscriber to fix payment instead of buying again', async () => {
    mockSubscriptionsList.mockResolvedValue({ data: [stripeSubscription('past_due', 'price_open', 'prod_open')] });
    const { req, res } = makeReq('price_open');

    const result = (handler as HandlerFn)(req, res);

    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow('payment problem');
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('fails the request, without a session, when Stripe cannot list subscriptions', async () => {
    mockSubscriptionsList.mockRejectedValue(new Error('stripe unavailable'));
    const { req, res } = makeReq('price_open');

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('stripe unavailable');
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('expires an open session for the same product before creating the new one, and leaves other products alone', async () => {
    mockCheckoutSessionsList.mockResolvedValue({
      data: [
        openCheckoutSession('cs_same', 'price_open', 'prod_open'),
        openCheckoutSession('cs_other', 'price_gated', 'prod_gated'),
      ],
    });
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockCheckoutSessionsList).toHaveBeenCalledWith({
      customer: 'cus_existing',
      status: 'open',
      limit: 100,
      expand: ['data.line_items'],
    });
    expect(mockCheckoutSessionsExpire).toHaveBeenCalledTimes(1);
    expect(mockCheckoutSessionsExpire).toHaveBeenCalledWith('cs_same');
    expect(mockCheckoutSessionsExpire.mock.invocationCallOrder[0]).toBeLessThan(
      mockSessionsCreate.mock.invocationCallOrder[0]
    );
  });

  it('fails the request, without a session, when open sessions cannot be listed', async () => {
    mockCheckoutSessionsList.mockRejectedValue(new Error('stripe unavailable'));
    const { req, res } = makeReq('price_open');

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('stripe unavailable');
    expect(mockSessionsCreate).not.toHaveBeenCalled();
  });

  it('gives the new session a lifetime just over the 30 minute Stripe minimum', async () => {
    const before = Math.floor(Date.now() / 1000);
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    const { expires_at: expiresAt } = mockSessionsCreate.mock.calls[0][0] as { expires_at: number };
    expect(expiresAt).toBeGreaterThanOrEqual(before + 30 * 60);
    expect(expiresAt).toBeLessThanOrEqual(before + 31 * 60 + 5);
  });

  it('does not send an idempotency key', async () => {
    const { req, res } = makeReq('price_open');

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate.mock.calls[0]).toHaveLength(1);
  });
});
