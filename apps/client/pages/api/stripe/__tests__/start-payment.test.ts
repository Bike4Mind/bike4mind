// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { CreditPackageId, TransactionType } from '@client/lib/credits/types';
import { CreditPurchaseEvents, CURRENT_POLICY_VERSION, MIN_PRICE_PER_CREDIT_USD } from '@bike4mind/common';

type Middleware = (req: unknown, res: unknown, next: (error?: unknown) => void) => void;

// baseApi: unwrap the chain so handler.post(fn) runs the route's .use() middlewares, then fn; an error passed
// to next() rejects, as the real error handler would answer it. refuseBlockedAccount runs for real.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const middlewares: Middleware[] = [];
    return {
      use(middleware: Middleware) {
        middlewares.push(middleware);
        return this;
      },
      post: (fn: (req: unknown, res: unknown) => Promise<unknown>) => async (req: unknown, res: unknown) => {
        for (const middleware of middlewares) {
          await new Promise<void>((resolve, reject) =>
            middleware(req, res, error => (error ? reject(error) : resolve()))
          );
        }
        return fn(req, res);
      },
    };
  },
}));

// Stub the factory so importing the handler module doesn't touch real webhook config.
vi.mock('@server/middlewares/requireStripeWebhook', () => ({
  requireStripeWebhook: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const mockUserUpdate = vi.fn();
const mockGetSettingsValue = vi.fn();
vi.mock('@bike4mind/database', () => ({
  userRepository: {
    update: (...args: unknown[]) => mockUserUpdate(...args),
  },
  adminSettingsRepository: {
    getSettingsValue: (...args: unknown[]) => mockGetSettingsValue(...args),
  },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: { getSettingsValue: (...args: unknown[]) => mockGetSettingsValue(...args) },
}));

let storedSettings: Record<string, unknown> = {};
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: () => Promise.resolve(storedSettings),
}));

const mockCreateCustomer = vi.fn();
const mockPaymentIntentsCreate = vi.fn();
const mockCustomersDel = vi.fn();
const mockCustomersUpdate = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({
  createCustomer: (...args: unknown[]) => mockCreateCustomer(...args),
  CustomerType: { User: 'user' },
  stripe: {
    paymentIntents: {
      create: (...args: unknown[]) => mockPaymentIntentsCreate(...args),
    },
    customers: {
      del: (...args: unknown[]) => mockCustomersDel(...args),
      update: (...args: unknown[]) => mockCustomersUpdate(...args),
    },
  },
}));

const mockLogEventSafe = vi.fn();
const mockRecordPaymentStart = vi.fn();
vi.mock('@server/billing/paymentRisk', () => ({
  recordPaymentStart: (...args: unknown[]) => mockRecordPaymentStart(...args),
}));
const network = { ip: '203.0.113.7', isDatacenter: true, wafAnonIp: null };
vi.mock('@server/auth/networkMeta', () => ({ readNetworkMeta: () => network }));

vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEventSafe: (...args: unknown[]) => mockLogEventSafe(...args),
}));

const mockHandlePerCredit = vi.fn();
const mockHandlePackage = vi.fn();
vi.mock('@client/lib/credits/utils', () => ({
  handlePerCreditTransaction: (...args: unknown[]) => mockHandlePerCredit(...args),
  handlePackageTransaction: (...args: unknown[]) => mockHandlePackage(...args),
}));

vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { STAGE: 'test', STRIPE_PUBLISHABLE_KEY: 'pk_test_123' },
}));

const mockFirstPurchaseCardOptions = vi.fn();
vi.mock('@server/integrations/stripe/threeDSecure', () => ({
  firstPurchaseCardOptions: (...args: unknown[]) => mockFirstPurchaseCardOptions(...args),
}));
// The gate's own rules are covered in server/billing/checkoutGate.test.ts; here only that the route calls it.
const { mockAssertCheckoutAllowed } = vi.hoisted(() => ({ mockAssertCheckoutAllowed: vi.fn() }));
vi.mock('@server/billing/checkoutGate', () => ({ assertCheckoutAllowed: mockAssertCheckoutAllowed }));

import handler from '../start-payment';

type HandlerFn = (req: unknown, res: unknown) => Promise<unknown>;

// A minimal non-subscribed user. The route no longer looks up subscriptions at all,
// so the absence of any subscription state IS the "non-subscriber" case.
function makeReq(body: unknown, userOverrides: Record<string, unknown> = {}) {
  const { req, res } = createMocks({ method: 'POST' });
  (req as Record<string, unknown>).body = body;
  (req as Record<string, unknown>).user = {
    id: 'user_1',
    email: 'buyer@example.com',
    name: 'Buyer',
    stripeCustomerId: 'cus_existing',
    disputePending: false,
    ...userOverrides,
  };
  (req as Record<string, unknown>).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

describe('POST /api/stripe/start-payment (pay-as-you-go, no subscription required)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHandlePackage.mockResolvedValue({
      amount: 2000,
      description: 'credits package',
      metadata: { credits: 33333, packageId: CreditPackageId.Usd20 },
    });
    mockHandlePerCredit.mockResolvedValue({
      amount: 500,
      description: 'credits',
      metadata: { credits: 500, pricePerCredit: '0.01' },
    });
    mockPaymentIntentsCreate.mockResolvedValue({ client_secret: 'cs_test_abc', id: 'pi_1' });
    mockCustomersDel.mockResolvedValue({ id: 'cus_new', deleted: true });
    mockCustomersUpdate.mockResolvedValue({ id: 'cus_existing' });
    mockFirstPurchaseCardOptions.mockResolvedValue({});
  });

  it('creates a payment intent for a non-subscribed user buying a package', async () => {
    const { req, res } = makeReq({ transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 });

    await (handler as HandlerFn)(req, res);

    expect(mockPaymentIntentsCreate).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res._getData()).toEqual({
      clientSecret: 'cs_test_abc',
      publishableKey: 'pk_test_123',
      paymentIntentId: 'pi_1',
    });
  });

  it.each([undefined, true, false])(
    'honors the requested redirect policy without changing web defaults: %s',
    async allowRedirects => {
      const { req, res } = makeReq({
        transactionType: TransactionType.Package,
        packageId: CreditPackageId.Usd20,
        ...(allowRedirects !== undefined && { allowRedirects }),
      });
      await (handler as HandlerFn)(req, res);
      expect(mockPaymentIntentsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          automatic_payment_methods:
            allowRedirects === false ? { enabled: true, allow_redirects: 'never' } : { enabled: true },
        })
      );
    }
  );

  it('rejects a malformed redirect policy before creating an intent', async () => {
    const { req, res } = makeReq({
      transactionType: TransactionType.Package,
      packageId: CreditPackageId.Usd20,
      allowRedirects: 'false',
    });
    await expect((handler as HandlerFn)(req, res)).rejects.toThrow();
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();
  });

  it('records where the payment started, for the payment risk alert', async () => {
    const { req, res } = makeReq({ transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 });

    await (handler as HandlerFn)(req, res);

    expect(mockRecordPaymentStart).toHaveBeenCalledWith(
      { paymentIntentId: 'pi_1', userId: 'user_1', amount: 2000, currency: 'usd', network },
      expect.anything()
    );
  });

  it('records the visit the payment started in on the attempt, and never sends it to Stripe', async () => {
    const visitId = 'a'.repeat(32);
    const { req, res } = makeReq({ transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 });
    req.headers.cookie = `b4m_vid=${visitId}`;

    await (handler as HandlerFn)(req, res);

    expect(mockRecordPaymentStart).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: 'pi_1', visitId }),
      expect.anything()
    );
    expect(JSON.stringify(mockPaymentIntentsCreate.mock.calls)).not.toContain(visitId);
  });

  it('records no visit for a visit cookie this server did not mint', async () => {
    const { req, res } = makeReq({ transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 });
    req.headers.cookie = 'b4m_vid=forged-visit';

    await (handler as HandlerFn)(req, res);

    expect(mockRecordPaymentStart.mock.calls[0][0].visitId).toBeUndefined();
  });

  it('creates a payment intent for a non-subscribed user buying per-credit', async () => {
    const { req, res } = makeReq({ transactionType: TransactionType.PerCredit, credits: 500 });

    await (handler as HandlerFn)(req, res);

    expect(mockHandlePerCredit).toHaveBeenCalledTimes(1);
    expect(mockPaymentIntentsCreate).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });

  it('creates a Stripe customer on the fly when the user has none', async () => {
    mockCreateCustomer.mockResolvedValue({ id: 'cus_new' });
    const { req, res } = makeReq(
      { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
      { stripeCustomerId: null }
    );

    await (handler as HandlerFn)(req, res);

    expect(mockCreateCustomer).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledWith({ id: 'user_1', stripeCustomerId: 'cus_new' });
    expect(mockPaymentIntentsCreate).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_new' }));
    expect(mockCustomersDel).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  it('deletes and never persists a new customer when the payment intent cannot be created', async () => {
    mockCreateCustomer.mockResolvedValue({ id: 'cus_new' });
    mockPaymentIntentsCreate.mockRejectedValue(new Error('stripe down'));
    const { req, res } = makeReq(
      { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
      { stripeCustomerId: null }
    );

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('stripe down');
    expect(mockUserUpdate).not.toHaveBeenCalled();
    expect(mockCustomersDel).toHaveBeenCalledWith('cus_new');
    expect(mockLogEventSafe).not.toHaveBeenCalled();
  });

  it('never deletes an existing customer when the payment intent cannot be created', async () => {
    mockPaymentIntentsCreate.mockRejectedValue(new Error('stripe down'));
    const { req, res } = makeReq({ transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 });

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('stripe down');
    expect(mockCustomersDel).not.toHaveBeenCalled();
  });

  it('creates no customer when the purchase cannot be priced', async () => {
    mockHandlePerCredit.mockRejectedValue(new Error('pricePerCredit setting missing'));
    const { req, res } = makeReq(
      { transactionType: TransactionType.PerCredit, credits: 500 },
      { stripeCustomerId: null }
    );

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow('pricePerCredit setting missing');
    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();
  });

  it('refuses a per-credit purchase when the configured price is below the floor', async () => {
    // Real pricing, not the mock: a stored price that predates the save-time floor must still be
    // caught before any Stripe object exists.
    const actual = await vi.importActual<typeof import('@client/lib/credits/utils')>('@client/lib/credits/utils');
    mockHandlePerCredit.mockImplementation(actual.handlePerCreditTransaction);
    storedSettings = { pricePerCredit: String(MIN_PRICE_PER_CREDIT_USD / 2) };
    const { req, res } = makeReq(
      { transactionType: TransactionType.PerCredit, credits: 100_000 },
      { stripeCustomerId: null }
    );

    await expect((handler as HandlerFn)(req, res)).rejects.toMatchObject({ statusCode: 500 });
    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();
    const { logger } = req as unknown as { logger: { error: ReturnType<typeof vi.fn> } };
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), { userId: 'user_1' });
  });

  it('refuses a per-credit total above the card maximum before creating any Stripe object', async () => {
    const actual = await vi.importActual<typeof import('@client/lib/credits/utils')>('@client/lib/credits/utils');
    mockHandlePerCredit.mockImplementation(actual.handlePerCreditTransaction);
    storedSettings = { pricePerCredit: '1000' };
    const { req, res } = makeReq(
      { transactionType: TransactionType.PerCredit, credits: 1_000_000 },
      { stripeCustomerId: null }
    );

    await expect((handler as HandlerFn)(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();
  });

  it('records a PII-free checkout-started marker keyed by the payment intent id', async () => {
    const { req, res } = makeReq({ transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 });

    await (handler as HandlerFn)(req, res);

    expect(mockLogEventSafe).toHaveBeenCalledTimes(1);
    const [event] = mockLogEventSafe.mock.calls[0];
    expect(event).toEqual({
      type: CreditPurchaseEvents.CHECKOUT_STARTED,
      userId: 'user_1',
      metadata: {
        paymentIntentId: 'pi_1',
        transactionType: TransactionType.Package,
        amount: 2000,
        credits: 33333,
        packageId: CreditPackageId.Usd20,
      },
    });
    expect(JSON.stringify(event)).not.toContain('buyer@example.com');
    expect(JSON.stringify(event)).not.toContain('cs_test_abc');
  });

  it('blocks a user with an open payment dispute before creating any payment intent', async () => {
    const { req, res } = makeReq(
      { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
      { disputePending: true }
    );

    await expect((handler as HandlerFn)(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();
  });

  it('rejects a per-credit request with a non-positive credit amount', async () => {
    const { req, res } = makeReq({ transactionType: TransactionType.PerCredit, credits: 0 });

    await expect((handler as HandlerFn)(req, res)).rejects.toBeTruthy();
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();
  });

  it.each(['package_10k', 'package_50k', 'package_unknown'])(
    'rejects the retired or unknown pack id %s',
    async packageId => {
      const { req, res } = makeReq({ transactionType: TransactionType.Package, packageId });

      await expect((handler as HandlerFn)(req, res)).rejects.toBeTruthy();
      expect(mockHandlePackage).not.toHaveBeenCalled();
      expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();
    }
  );

  describe('risk metadata for Radar rules', () => {
    const HOUR_MS = 60 * 60 * 1000;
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

    it('stamps the account age and signup network on the payment intent, never the IP', async () => {
      const { req, res } = makeReq(
        { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
        { createdAt: new Date(Date.now() - 3 * HOUR_MS - 60 * 1000), signupMeta }
      );

      await (handler as HandlerFn)(req, res);

      const args = mockPaymentIntentsCreate.mock.calls[0][0] as { metadata: Record<string, string> };
      expect(args.metadata).toMatchObject({ account_age_hours: '3', ...signupFields, userId: 'user_1' });
      expect(JSON.stringify(args.metadata)).not.toContain('203.0.113.7');
    });

    it('sends the age alone for an account with no signup capture', async () => {
      const { req, res } = makeReq(
        { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
        { createdAt: new Date(Date.now() - 50 * HOUR_MS) }
      );

      await (handler as HandlerFn)(req, res);

      const args = mockPaymentIntentsCreate.mock.calls[0][0] as { metadata: Record<string, string> };
      expect(args.metadata.account_age_hours).toBe('50');
      expect(args.metadata).not.toHaveProperty('signup_is_datacenter');
      expect(mockCustomersUpdate).not.toHaveBeenCalled();
    });

    it('creates a new customer with the signup fields and skips the backfill', async () => {
      mockCreateCustomer.mockResolvedValue({ id: 'cus_new' });
      const { req, res } = makeReq(
        { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
        { stripeCustomerId: null, signupMeta }
      );

      await (handler as HandlerFn)(req, res);

      expect(mockCreateCustomer).toHaveBeenCalledWith(expect.objectContaining({ metadata: signupFields }));
      expect(mockCustomersUpdate).not.toHaveBeenCalled();
    });

    it('backfills the signup fields onto an existing customer before charging it', async () => {
      const { req, res } = makeReq(
        { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
        { signupMeta }
      );

      await (handler as HandlerFn)(req, res);

      expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_existing', { metadata: signupFields });
      expect(mockPaymentIntentsCreate).toHaveBeenCalledTimes(1);
    });

    it('still charges when the customer backfill fails', async () => {
      mockCustomersUpdate.mockRejectedValue(new Error('stripe down'));
      const { req, res } = makeReq(
        { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
        { signupMeta }
      );

      await (handler as HandlerFn)(req, res);

      expect(mockPaymentIntentsCreate).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
    });
  });

  describe('3-D Secure on first purchase', () => {
    const accountCreatedAt = new Date('2026-10-01T00:00:00Z');
    const challengeOptions = { payment_method_options: { card: { request_three_d_secure: 'challenge' } } };

    it('adds the challenge options to the payment intent and asks the helper about this account', async () => {
      mockFirstPurchaseCardOptions.mockResolvedValue(challengeOptions);
      const { req, res } = makeReq(
        { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
        { createdAt: accountCreatedAt }
      );

      await (handler as HandlerFn)(req, res);

      expect(mockFirstPurchaseCardOptions).toHaveBeenCalledWith(
        { stripeCustomerId: 'cus_existing', accountCreatedAt },
        expect.anything()
      );
      expect(mockPaymentIntentsCreate).toHaveBeenCalledWith(expect.objectContaining(challengeOptions));
    });

    it('leaves payment_method_options off when the helper returns nothing', async () => {
      const { req, res } = makeReq(
        { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 },
        { createdAt: accountCreatedAt }
      );

      await (handler as HandlerFn)(req, res);

      expect(mockPaymentIntentsCreate.mock.calls[0][0]).not.toHaveProperty('payment_method_options');
    });
  });

  describe('terms consent for credit purchases', () => {
    const packageBody = { transactionType: TransactionType.Package, packageId: CreditPackageId.Usd20 };
    const termsSetting = (on: boolean) =>
      mockGetSettingsValue.mockImplementation(async (key: string) =>
        key === 'requireCheckoutTermsConsent' ? on : undefined
      );

    it('refuses with 400 before touching Stripe when the setting is on and terms were not accepted', async () => {
      termsSetting(true);
      const { req, res } = makeReq(packageBody, { stripeCustomerId: undefined });

      await expect((handler as HandlerFn)(req, res)).rejects.toMatchObject({ statusCode: 400 });
      expect(mockCreateCustomer).not.toHaveBeenCalled();
      expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();
    });

    it('stamps the current terms version on the intent when the setting is on and terms were accepted', async () => {
      termsSetting(true);
      const { req, res } = makeReq({ ...packageBody, acceptedTerms: true });

      await (handler as HandlerFn)(req, res);

      expect(mockPaymentIntentsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ termsAcceptedVersion: CURRENT_POLICY_VERSION }),
        })
      );
    });

    it('never takes the terms version from the request body', async () => {
      const forged = {
        ...packageBody,
        acceptedTerms: true,
        termsAcceptedVersion: 'forged',
        metadata: { termsAcceptedVersion: 'forged' },
      };
      const send = async () => {
        const { req, res } = makeReq(forged);
        await (handler as HandlerFn)(req, res);
      };
      termsSetting(false);
      await send();
      termsSetting(true);
      await send();

      expect(mockPaymentIntentsCreate.mock.calls[0][0].metadata).not.toHaveProperty('termsAcceptedVersion');
      expect(mockPaymentIntentsCreate.mock.calls[1][0].metadata.termsAcceptedVersion).toBe(CURRENT_POLICY_VERSION);
    });

    it('adds no terms version while the setting is off', async () => {
      termsSetting(false);
      const { req, res } = makeReq({ ...packageBody, acceptedTerms: true });

      await (handler as HandlerFn)(req, res);

      expect(mockPaymentIntentsCreate.mock.calls[0][0].metadata).not.toHaveProperty('termsAcceptedVersion');
    });
  });
});
