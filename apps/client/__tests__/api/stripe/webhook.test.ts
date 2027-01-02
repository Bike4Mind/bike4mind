import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

// All mocks must be declared before any imports

// Capture the POST handler function from baseApi().post(handler)
// so we can call it directly without going through the HTTP stack.
let capturedHandler: ((req: Request, res: Response) => Promise<void>) | null = null;
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: vi.fn().mockReturnValue({
    post: vi.fn().mockImplementation((handler: (req: Request, res: Response) => Promise<void>) => {
      capturedHandler = handler;
      // Return something that looks like a next-connect handler (with default export shape)
      return handler;
    }),
  }),
}));

const mockFindByPaymentIntentId = vi.fn();
const mockFindByStripeCustomerId = vi.fn();
const mockFindByOrgStripeCustomerId = vi.fn();
const mockFindById = vi.fn();
const mockUserUpdate = vi.fn();
const mockSubtractCredits = vi.fn();
const mockAddCredits = vi.fn();
const mockStampCreditLot = vi.fn();
const mockClawbackCreditLotsByStripeRef = vi.fn();
const mockUpdateTransactionStatus = vi.fn();
const mockUpdateByStripeSubscriptionId = vi.fn();
const mockMarkPastDue = vi.fn();
const mockNotifyPaymentFailed = vi.fn();
const mockPostMessageToSlack = vi.fn();
const mockPostSubscriptionLifecycleToSlack = vi.fn();
const mockSendToClient = vi.fn();
const mockStripeChargesRetrieve = vi.fn();
const mockConstructEvent = vi.fn();
const mockDeactivateAll = vi.fn();
const mockFindVisitId = vi.fn();

vi.mock('@bike4mind/database', () => ({
  realtimeConnectionRepository: { endConnections: vi.fn().mockResolvedValue({ connectionIds: [] }) },
  creditLotRepository: {},
  creditTransactionRepository: {
    findByPaymentIntentId: (...args: unknown[]) => mockFindByPaymentIntentId(...args),
    updateTransactionStatus: (...args: unknown[]) => mockUpdateTransactionStatus(...args),
    createTransaction: vi.fn().mockResolvedValue({ id: 'tx_created' }),
  },
  organizationRepository: {
    findByStripeCustomerId: (...args: unknown[]) => mockFindByOrgStripeCustomerId(...args),
  },
  userRepository: {
    findByStripeCustomerId: (...args: unknown[]) => mockFindByStripeCustomerId(...args),
    findById: (...args: unknown[]) => mockFindById(...args),
    update: (...args: unknown[]) => mockUserUpdate(...args),
    incrementCredits: vi.fn(),
  },
  paymentAttemptRepository: { findVisitId: (...args: unknown[]) => mockFindVisitId(...args) },
  stripeDisputeRepository: {
    recordOpened: (...args: unknown[]) => mockRecordDisputeOpened(...args),
    recordClosed: (...args: unknown[]) => mockRecordDisputeClosed(...args),
    markUserGone: vi.fn(),
  },
}));

// The dispute lifecycle has its own suites (server/billing/stripeDisputes.e2e.test.ts); here only the wiring.
const mockRecordDisputeOpened = vi.fn();
const mockRecordDisputeClosed = vi.fn();
const mockResolveLostUserDispute = vi.fn();
const mockResolveWonDispute = vi.fn();
vi.mock('@server/billing/stripeDisputes', () => ({
  disputeFacts: (dispute: { id: string; status: string }, subject: string, subjectId: string | null) => ({
    stripeDisputeId: dispute.id,
    stripeStatus: dispute.status,
    subject,
    subjectId,
  }),
  resolveLostUserDispute: (...args: unknown[]) => mockResolveLostUserDispute(...args),
  resolveWonDispute: (...args: unknown[]) => mockResolveWonDispute(...args),
}));

vi.mock('@bike4mind/database/auth', () => ({
  userApiKeyRepository: {
    deactivateAllByUserId: (...args: unknown[]) => mockDeactivateAll(...args),
  },
}));

vi.mock('@bike4mind/services', async importOriginal => ({
  // The real barrel loads here: its transitive stripe/db imports are mocked above. Spreading it
  // keeps `userService.flagDisputePending` the shipped implementation, so the deactivation-order
  // assertions below run against real logic rather than a mirror of it.
  ...(await importOriginal<typeof import('@bike4mind/services')>()),
  creditService: {
    addCredits: (...args: unknown[]) => mockAddCredits(...args),
    subtractCredits: (...args: unknown[]) => mockSubtractCredits(...args),
    stampCreditLot: (...args: unknown[]) => mockStampCreditLot(...args),
    clawbackCreditLotsByStripeRef: (...args: unknown[]) => mockClawbackCreditLotsByStripeRef(...args),
  },
}));

vi.mock('@bike4mind/server-utils/models/Subscription', () => ({
  subscriptionRepository: {
    updateByStripeSubscriptionIdReturningBefore: (...args: unknown[]) => mockUpdateByStripeSubscriptionId(...args),
    markPastDue: (...args: unknown[]) => mockMarkPastDue(...args),
  },
}));

// The notices have their own suite (server/billing/paymentFailureNotice.test.ts).
vi.mock('@server/billing/paymentFailureNotice', () => ({
  notifyPaymentFailed: (...args: unknown[]) => mockNotifyPaymentFailed(...args),
  notifyCanceledForNonPayment: vi.fn(),
}));
// The BillingEvent store has its own suite (server/billing/billingEventStore.test.ts).
vi.mock('@server/billing/billingEventStore', () => ({ recordBillingEvent: vi.fn() }));

vi.mock('@bike4mind/server-utils/integrations/slack/slack', () => ({
  postMessageToSlack: (...args: unknown[]) => mockPostMessageToSlack(...args),
}));

// The real event builders and admin links run; only the subscriptions-channel post is captured.
vi.mock('@bike4mind/server-utils/integrations/slack/subscriptionLifecycle', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/integrations/slack/subscriptionLifecycle')>()),
  postSubscriptionLifecycleToSlack: (...args: unknown[]) => mockPostSubscriptionLifecycleToSlack(...args),
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  sendToClient: (...args: unknown[]) => mockSendToClient(...args),
}));

vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({
  isStripeConfigured: vi.fn().mockReturnValue(true),
  stripe: {
    webhooks: { constructEvent: (...args: unknown[]) => mockConstructEvent(...args) },
    charges: { retrieve: (...args: unknown[]) => mockStripeChargesRetrieve(...args) },
  },
  shouldKeepCustomer: vi.fn(),
  CustomerType: { User: 'user', Organization: 'organization' },
}));

const mockVoidOpenSubscriptionInvoices = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/stripe/dunning', () => ({
  voidOpenSubscriptionInvoices: (...args: unknown[]) => mockVoidOpenSubscriptionInvoices(...args),
}));

const mockLogEventSafe = vi.fn();
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEventSafe: (...args: unknown[]) => mockLogEventSafe(...args),
}));

const mockGrantCreditPurchase = vi.fn();
vi.mock('@server/billing/grantCreditPurchase', () => ({
  grantCreditPurchase: (...args: unknown[]) => mockGrantCreditPurchase(...args),
}));

// The release itself is covered in server/credits/paymentUnlockHold.e2e.test.ts; here only the wiring.
const mockUnlockFromCreditPurchase = vi.fn();
vi.mock('@server/credits/creditPurchaseUnlock', () => ({
  unlockSignupGrantFromCreditPurchase: (...args: unknown[]) => mockUnlockFromCreditPurchase(...args),
}));

// The screening itself has its own suite (server/billing/paymentRisk.test.ts); here only the wiring.
const mockAlertStripeRiskEvent = vi.fn();
const mockScreenPaymentOutcome = vi.fn();
const mockRadarRiskLine = vi.fn();
vi.mock('@server/billing/paymentRisk', () => ({
  alertStripeRiskEvent: (...args: unknown[]) => mockAlertStripeRiskEvent(...args),
  screenPaymentOutcome: (...args: unknown[]) => mockScreenPaymentOutcome(...args),
  radarRiskLine: (...args: unknown[]) => mockRadarRiskLine(...args),
}));

// Storing the review has its own suite (packages/server-utils/src/billing/paymentReviews.test.ts).
const mockRecordPaymentReviewEvent = vi.fn();
vi.mock('@bike4mind/server-utils/billing/paymentReviews', () => ({
  recordPaymentReviewEvent: (...args: unknown[]) => mockRecordPaymentReviewEvent(...args),
}));

const mockAutoApproveAfterPayment = vi.fn();
vi.mock('@bike4mind/server-utils/security/riskReviewAutoApproval', () => ({
  autoApproveRiskReviewAfterPayment: (...args: unknown[]) => mockAutoApproveAfterPayment(...args),
}));

// The forfeit helpers have their own suite (server/credits/paymentUnlockForfeit.test.ts); here only the wiring.
const mockForfeitHeldUnlockForFraudWarning = vi.fn();
vi.mock('@server/credits/paymentUnlockForfeit', () => ({
  forfeitSignupUnlock: vi.fn(),
  forfeitHeldUnlockForRefund: vi.fn(),
  forfeitHeldUnlockForFraudWarning: (...args: unknown[]) => mockForfeitHeldUnlockForFraudWarning(...args),
}));
// The fraud-warning response and linked-account propagation have their own suites
// (server/billing/earlyFraudWarning.test.ts, linkedAccounts.test.ts); here only the wiring.
const mockRespondToEarlyFraudWarning = vi.fn();
const mockPropagateAccountRisk = vi.fn();
vi.mock('@bike4mind/server-utils/referrals/subscriptionReward', () => ({
  reverseSubscriptionRewardForRefund: vi.fn(),
}));
const mockReversePurchaseStanding = vi.fn();
vi.mock('@server/billing/purchaseReversal', () => ({
  reversePurchaseStanding: (...args: unknown[]) => mockReversePurchaseStanding(...args),
}));
vi.mock('@server/billing/earlyFraudWarning', () => ({
  respondToEarlyFraudWarning: (...args: unknown[]) => mockRespondToEarlyFraudWarning(...args),
}));
vi.mock('@bike4mind/server-utils/billing/linkedAccounts', () => ({
  propagateAccountRisk: (...args: unknown[]) => mockPropagateAccountRisk(...args),
}));

// The real source-product emitter runs (signupEvents.ts); only the network edge is mocked, with an
// ingest key for one made-up product, and for the host where a test gives it one.
const mockEmitProductEvent = vi.fn();
const ingestKeys = new Set(['widgets']);
vi.mock('@bike4mind/server-utils/analytics/emitActiveEvent', () => ({
  HOST_PRODUCT_ID: 'bike4mind',
  emitProductEvent: (...args: unknown[]) => mockEmitProductEvent(...args),
  ingestKeyFor: (p: string) => (ingestKeys.has(p) ? 'key' : undefined),
}));

const mockEmitMetric = vi.fn();
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  emitMetric: (...args: unknown[]) => mockEmitMetric(...args),
}));

vi.mock('@bike4mind/server-utils/subscriptions/releasePlanStorageLimit', () => ({
  releasePlanStorageLimit: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: {
    MONGODB_URI: 'mongodb://localhost/test',
    STAGE: 'test',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
  },
  isDevelopment: vi.fn().mockReturnValue(true),
}));

vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  StripeEvents: { InvoicePaymentSucceeded: { publish: vi.fn() } },
}));

vi.mock('@bike4mind/server-utils/utils/errors', () => ({
  BadRequestError: class BadRequestError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'BadRequestError';
    }
  },
}));

vi.mock('sst', () => ({
  Resource: {
    App: { stage: 'test' },
    websocket: { managementEndpoint: 'wss://test' },
  },
}));

vi.mock('@bike4mind/common', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/common')>();
  return {
    ...actual,
    isPlaceholderValue: vi.fn().mockReturnValue(false),
  };
});

// Imports after mocks
import { CreditPurchaseEvents, CreditPurchaseStatus } from '@bike4mind/common';
import { stableEventId } from '@bike4mind/server-utils/analytics/signupEvents';

// Load the module to trigger mock capture
// This import triggers `baseApi().post(handler)` which populates capturedHandler
await import('../../../pages/api/stripe/webhook');

// Test helpers

function makeReqRes(eventObj: unknown): { req: Partial<Request>; res: ReturnType<typeof makeMockRes> } {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    log: vi.fn(),
    updateMetadata: vi.fn(),
  };

  // Simulate the parsed event (in dev mode, isDevelopment() is true so constructEvent is NOT called)
  // but we set up constructEvent just in case
  mockConstructEvent.mockReturnValue(eventObj);

  const req = {
    ip: '127.0.0.1',
    method: 'POST',
    url: '/api/stripe/webhook',
    headers: { 'stripe-signature': 'sig_test' },
    logger,
    // Provide a resolved JSON body directly (bypass body-reading loop)
    // We simulate the parsed event by having isDevelopment = true so the
    // handler uses JSON.parse(rawBody) - we fake the raw body via chunks
    [Symbol.asyncIterator]: () => {
      const chunks = [Buffer.from(JSON.stringify(eventObj))];
      let idx = 0;
      return {
        next: async () => {
          if (idx < chunks.length) {
            return { value: chunks[idx++], done: false as const };
          }
          return { value: undefined as unknown as Buffer, done: true as const };
        },
      };
    },
  } as unknown as Request;

  const res = makeMockRes();
  return { req, res };
}

function makeMockRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
    once: vi.fn(),
    statusCode: 200,
  };
  return res as unknown as Response & typeof res;
}

async function invokeWebhookWithEvent(eventObj: unknown) {
  if (!capturedHandler) throw new Error('capturedHandler not set — webhook module not loaded');
  const { req, res } = makeReqRes(eventObj);
  await capturedHandler(req, res);
  return { req, res };
}

// Tests

describe('Stripe webhook — new fraud prevention handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Re-establish implementations that must survive clearAllMocks
    mockPostMessageToSlack.mockResolvedValue(undefined);
    mockUserUpdate.mockResolvedValue(undefined);
    mockUpdateByStripeSubscriptionId.mockResolvedValue(undefined);
    mockUpdateTransactionStatus.mockResolvedValue(undefined);
    mockStampCreditLot.mockResolvedValue(undefined);
    mockAddCredits.mockResolvedValue(undefined);
    mockGrantCreditPurchase.mockResolvedValue('granted');
    mockUnlockFromCreditPurchase.mockResolvedValue({ creditsGranted: 0, currentCredits: null });
    mockClawbackCreditLotsByStripeRef.mockResolvedValue(undefined);
    mockVoidOpenSubscriptionInvoices.mockResolvedValue({ voided: [], failed: [] });
    mockEmitProductEvent.mockResolvedValue(undefined);
    mockRadarRiskLine.mockResolvedValue(null);
    mockFindVisitId.mockResolvedValue(null);
    mockRecordDisputeOpened.mockResolvedValue(undefined);
    mockRecordDisputeClosed.mockImplementation(async (facts: object) => ({ ...facts, state: 'open' }));
  });

  describe('payment risk wiring', () => {
    it('forwards an opened review to the risk alert', async () => {
      const event = { type: 'review.opened', data: { object: { id: 'prv_1', charge: 'ch_1' } } };

      const { res } = await invokeWebhookWithEvent(event);

      expect(mockAlertStripeRiskEvent).toHaveBeenCalledWith(event, expect.anything());
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('stores an opened review after its alert, with the charge the alert already read', async () => {
      const event = { type: 'review.opened', data: { object: { id: 'prv_1', charge: 'ch_1' } } };
      const charge = { id: 'ch_1' };
      mockAlertStripeRiskEvent.mockResolvedValueOnce(charge);

      await invokeWebhookWithEvent(event);

      expect(mockRecordPaymentReviewEvent).toHaveBeenCalledWith(event, charge, expect.anything());
      expect(mockAlertStripeRiskEvent.mock.invocationCallOrder[0]).toBeLessThan(
        mockRecordPaymentReviewEvent.mock.invocationCallOrder[0]
      );
    });

    it('stores a closed review without alerting', async () => {
      const event = { type: 'review.closed', data: { object: { id: 'prv_1', charge: 'ch_1' } } };

      const { res } = await invokeWebhookWithEvent(event);

      expect(mockRecordPaymentReviewEvent).toHaveBeenCalledWith(event, null, expect.anything());
      expect(mockAlertStripeRiskEvent).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('also cancels a held signup unlock on an early fraud warning, and only then', async () => {
      const warning = { id: 'issfr_1', charge: 'ch_1' };
      await invokeWebhookWithEvent({ type: 'radar.early_fraud_warning.created', data: { object: warning } });
      await invokeWebhookWithEvent({ type: 'review.opened', data: { object: { id: 'prv_1', charge: 'ch_1' } } });

      expect(mockForfeitHeldUnlockForFraudWarning).toHaveBeenCalledTimes(1);
      expect(mockForfeitHeldUnlockForFraudWarning).toHaveBeenCalledWith(warning, expect.anything());
    });

    it('hands an early fraud warning to the automatic response, which owns its alert', async () => {
      const event = { type: 'radar.early_fraud_warning.created', data: { object: { id: 'issfr_1', charge: 'ch_1' } } };

      const { res } = await invokeWebhookWithEvent(event);

      expect(mockRespondToEarlyFraudWarning).toHaveBeenCalledWith(event, expect.anything());
      expect(mockAlertStripeRiskEvent).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('screens a first credit grant, but not a redelivery', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ id: 'user123' });
      const event = {
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_pack',
            object: 'payment_intent',
            customer: 'cus_123',
            amount: 999,
            currency: 'usd',
            latest_charge: 'ch_pack',
            metadata: { environment: 'test', credits: '500' },
          },
        },
      };

      await invokeWebhookWithEvent(event);
      expect(mockScreenPaymentOutcome).toHaveBeenCalledWith(
        {
          paymentIntentId: 'pi_pack',
          userId: 'user123',
          kind: 'credits',
          amount: 999,
          currency: 'usd',
          outcome: 'succeeded',
          chargeRef: 'ch_pack',
        },
        expect.anything()
      );
      expect(mockAutoApproveAfterPayment).toHaveBeenCalledWith('user123', expect.anything());
      // Auto-approval reads the Radar outcome and card fingerprint that screening records.
      expect(mockAutoApproveAfterPayment.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockScreenPaymentOutcome.mock.invocationCallOrder[0]
      );

      mockScreenPaymentOutcome.mockClear();
      mockAutoApproveAfterPayment.mockClear();
      mockGrantCreditPurchase.mockResolvedValue('already_granted');
      await invokeWebhookWithEvent(event);
      expect(mockScreenPaymentOutcome).not.toHaveBeenCalled();
      expect(mockAutoApproveAfterPayment).not.toHaveBeenCalled();
    });

    it("screens a subscription's payment intent as a subscription payment", async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ id: 'user123' });

      await invokeWebhookWithEvent({
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_sub',
            object: 'payment_intent',
            customer: 'cus_123',
            amount: 3000,
            currency: 'usd',
            latest_charge: 'ch_sub',
            metadata: {},
          },
        },
      });

      expect(mockGrantCreditPurchase).not.toHaveBeenCalled();
      expect(mockScreenPaymentOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ paymentIntentId: 'pi_sub', kind: 'subscription', outcome: 'succeeded' }),
        expect.anything()
      );
      expect(mockAutoApproveAfterPayment).toHaveBeenCalledWith('user123', expect.anything());
    });

    it('alerts on and records a failed card attempt', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(null);
      mockFindByStripeCustomerId.mockResolvedValue({ id: 'user123' });
      const event = {
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: 'pi_blocked',
            customer: 'cus_123',
            amount: 10000,
            currency: 'usd',
            metadata: { credits: '1000' },
            last_payment_error: { charge: 'ch_blocked', payment_method: { card: { fingerprint: 'fp_2' } } },
          },
        },
      };

      await invokeWebhookWithEvent(event);

      expect(mockAlertStripeRiskEvent).toHaveBeenCalledWith(event, expect.anything());
      expect(mockScreenPaymentOutcome).toHaveBeenCalledWith(
        {
          paymentIntentId: 'pi_blocked',
          userId: 'user123',
          kind: 'credits',
          amount: 10000,
          currency: 'usd',
          outcome: 'failed',
          chargeRef: 'ch_blocked',
          fallbackCardFingerprint: 'fp_2',
        },
        expect.anything()
      );
    });
  });

  describe('payment_intent.succeeded', () => {
    const mockUser = { id: 'user123', currentCredits: 100 };

    const packEvent = {
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_pack',
          object: 'payment_intent',
          customer: 'cus_123',
          amount: 999,
          payment_method_types: ['card'],
          metadata: { environment: 'test', credits: '500', packageId: 'pkg_1' },
        },
      },
    };

    it('grants credits through the transactional purchase grant keyed on the payment intent', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });

      const { res } = await invokeWebhookWithEvent(packEvent);

      expect(mockGrantCreditPurchase).toHaveBeenCalledWith(
        {
          userId: 'user123',
          paymentIntentId: 'pi_pack',
          credits: 500,
          amount: 999,
          packageId: 'pkg_1',
          environment: 'test',
          paymentMethod: 'card',
        },
        expect.anything()
      );
      expect(mockAddCredits).not.toHaveBeenCalled();
      expect(mockUserUpdate).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('acknowledges a redelivery whose grant already committed', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
      mockGrantCreditPurchase.mockResolvedValue('already_granted');

      const { res } = await invokeWebhookWithEvent(packEvent);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockLogEventSafe).toHaveBeenCalledOnce();
      expect(mockLogEventSafe).toHaveBeenCalledWith(
        {
          type: CreditPurchaseEvents.CREDITS_ALREADY_GRANTED,
          userId: 'user123',
          metadata: { paymentIntentId: 'pi_pack', amount: 999, credits: 500 },
        },
        undefined,
        expect.anything()
      );
      expect(mockLogEventSafe).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: CreditPurchaseEvents.CREDITS_GRANTED }),
        undefined,
        expect.anything()
      );
    });

    it.each(['granted', 'already_granted'])(
      'releases the signup schedule for the buyer on a %s delivery',
      async outcome => {
        mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
        mockGrantCreditPurchase.mockResolvedValue(outcome);
        mockUnlockFromCreditPurchase.mockResolvedValue({ creditsGranted: 6500, currentCredits: 7000 });

        const { req, res } = await invokeWebhookWithEvent(packEvent);

        expect(mockUnlockFromCreditPurchase).toHaveBeenCalledWith('user123', expect.anything());
        expect(req.logger!.info).toHaveBeenCalledWith(
          expect.stringContaining('Signup grant released'),
          expect.objectContaining({ step: 'signup_unlock', creditsGranted: 6500, paymentIntentId: 'pi_pack' })
        );
        expect(res.status).toHaveBeenCalledWith(200);
      }
    );

    it('fails the delivery so Stripe retries when the signup release throws', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
      mockUnlockFromCreditPurchase.mockRejectedValue(new Error('release write failed'));

      await expect(invokeWebhookWithEvent(packEvent)).rejects.toThrow('release write failed');
      // The first-grant-only work already ran; the retry lands on already_granted and skips it.
      expect(mockScreenPaymentOutcome).toHaveBeenCalledOnce();
      expect(mockLogEventSafe).toHaveBeenCalledWith(
        expect.objectContaining({ type: CreditPurchaseEvents.CREDITS_GRANTED }),
        undefined,
        expect.anything()
      );
    });

    it('does not release the signup schedule when the grant rolls back', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
      mockGrantCreditPurchase.mockRejectedValue(new Error('balance write failed'));

      await expect(invokeWebhookWithEvent(packEvent)).rejects.toThrow('balance write failed');
      expect(mockUnlockFromCreditPurchase).not.toHaveBeenCalled();
    });

    it('fails the delivery so Stripe retries when the grant rolls back', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
      mockGrantCreditPurchase.mockRejectedValue(new Error('balance write failed'));

      await expect(invokeWebhookWithEvent(packEvent)).rejects.toThrow('balance write failed');
      expect(mockLogEventSafe).not.toHaveBeenCalled();
      expect(mockEmitProductEvent).not.toHaveBeenCalled();
    });

    it('records the grant against the payment intent once credits are added', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });

      await invokeWebhookWithEvent(packEvent);

      expect(mockLogEventSafe).toHaveBeenCalledWith(
        {
          type: CreditPurchaseEvents.CREDITS_GRANTED,
          userId: 'user123',
          metadata: { paymentIntentId: 'pi_pack', amount: 999, credits: 500, packageId: 'pkg_1' },
        },
        undefined,
        expect.anything()
      );
    });

    it("refreshes the buyer's model catalog and entitlements once the grant commits", async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });

      await invokeWebhookWithEvent(packEvent);

      expect(mockSendToClient).toHaveBeenCalledWith('user123', expect.anything(), {
        action: 'invalidate_query',
        queryKey: ['llm', 'models'],
      });
      expect(mockSendToClient).toHaveBeenCalledWith('user123', expect.anything(), {
        action: 'invalidate_query',
        queryKey: ['entitlements'],
      });
    });

    it('acknowledges the delivery when the catalog refresh fails', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
      mockSendToClient.mockRejectedValueOnce(new Error('socket gone')).mockRejectedValueOnce(new Error('socket gone'));

      const { res } = await invokeWebhookWithEvent(packEvent);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('falls back to the metadata userId when no user holds the intent customer', async () => {
      mockFindByStripeCustomerId.mockResolvedValue(null);
      mockFindById.mockResolvedValue({ ...mockUser });
      const event = {
        ...packEvent,
        data: {
          object: { ...packEvent.data.object, metadata: { ...packEvent.data.object.metadata, userId: 'user123' } },
        },
      };

      await invokeWebhookWithEvent(event);

      expect(mockFindById).toHaveBeenCalledWith('user123');
      expect(mockGrantCreditPurchase).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user123', paymentIntentId: 'pi_pack' }),
        expect.anything()
      );
    });

    it('flags a buyer mismatch but still grants to the customer user', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
      const event = {
        ...packEvent,
        data: {
          object: { ...packEvent.data.object, metadata: { ...packEvent.data.object.metadata, userId: 'other456' } },
        },
      };

      const { req } = await invokeWebhookWithEvent(event);

      expect(req.logger!.error).toHaveBeenCalledWith(
        expect.stringContaining('mismatch'),
        expect.objectContaining({
          step: 'user_mismatch',
          paymentIntentId: 'pi_pack',
          metadataUserId: 'other456',
          customerUserId: 'user123',
        })
      );
      expect(mockGrantCreditPurchase).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user123' }),
        expect.anything()
      );
    });

    it('does not flag a mismatch when the customer and metadata agree', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
      const event = {
        ...packEvent,
        data: {
          object: { ...packEvent.data.object, metadata: { ...packEvent.data.object.metadata, userId: 'user123' } },
        },
      };

      const { req } = await invokeWebhookWithEvent(event);

      expect(req.logger!.error).not.toHaveBeenCalled();
    });

    it('logs an error and grants nothing when no user can be found for a paid intent', async () => {
      mockFindByStripeCustomerId.mockResolvedValue(null);
      mockFindById.mockResolvedValue(null);

      const { req, res } = await invokeWebhookWithEvent(packEvent);

      expect(mockGrantCreditPurchase).not.toHaveBeenCalled();
      expect(mockUnlockFromCreditPurchase).not.toHaveBeenCalled();
      expect(req.logger!.error).toHaveBeenCalledWith(
        expect.stringContaining('[CreditPurchase]'),
        expect.objectContaining({ step: 'grant_failed', paymentIntentId: 'pi_pack' })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    // Only a duplicate of the payment intent is an already-granted purchase; grantCreditPurchase
    // reports that as 'already_granted' and rethrows everything else, including other duplicates.
    it('still fails a duplicate key on anything other than the payment intent so Stripe retries', async () => {
      mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
      mockGrantCreditPurchase.mockRejectedValue(
        Object.assign(new Error('E11000 duplicate key'), { code: 11000, keyPattern: { transactionId: 1 } })
      );

      await expect(invokeWebhookWithEvent(packEvent)).rejects.toThrow('E11000');
      expect(mockLogEventSafe).not.toHaveBeenCalled();
    });

    it('ignores an intent for another environment without resolving a user', async () => {
      const event = {
        ...packEvent,
        data: {
          object: { ...packEvent.data.object, metadata: { ...packEvent.data.object.metadata, environment: 'other' } },
        },
      };

      await invokeWebhookWithEvent(event);

      expect(mockFindByStripeCustomerId).not.toHaveBeenCalled();
      expect(mockGrantCreditPurchase).not.toHaveBeenCalled();
      expect(mockUnlockFromCreditPurchase).not.toHaveBeenCalled();
    });

    describe('credit to the source product', () => {
      const buyer = { ...mockUser, acquisition: { firstTouch: { source: 'widgets', campaign: 'launch' } } };
      const paidPack = {
        ...packEvent,
        data: { object: { ...packEvent.data.object, amount_received: 999, currency: 'usd' } },
      };

      it('credits the pack to the product named by the stored touches, keyed on the payment intent', async () => {
        mockFindByStripeCustomerId.mockResolvedValue({ ...buyer });

        const { res } = await invokeWebhookWithEvent(paidPack);

        expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
        expect(mockEmitProductEvent).toHaveBeenCalledWith({
          productId: 'widgets',
          event: 'purchase',
          eventId: stableEventId('purchase', 'widgets', 'pi_pack'),
          reportFailure: true,
          userId: 'user123',
          utm: { source: 'widgets', campaign: 'launch' },
          metadata: {
            touch: 'first',
            attribution: 'self-reported',
            kind: 'credits',
            value: 9.99,
            currency: 'USD',
            userAction: false,
          },
        });
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('sends the same eventId on a redelivery, so the receiver keeps one event', async () => {
        mockFindByStripeCustomerId.mockResolvedValue({ ...buyer });
        await invokeWebhookWithEvent(paidPack);
        mockGrantCreditPurchase.mockResolvedValue('already_granted');
        await invokeWebhookWithEvent(paidPack);

        const ids = mockEmitProductEvent.mock.calls.map(([c]) => c.eventId);
        expect(ids).toHaveLength(2);
        expect(ids[1]).toBe(ids[0]);
      });

      it('sends nothing for a buyer with no stored touches or a synthetic buyer', async () => {
        mockFindByStripeCustomerId.mockResolvedValue({ ...mockUser });
        await invokeWebhookWithEvent(paidPack);
        mockFindByStripeCustomerId.mockResolvedValue({ ...buyer, isSynthetic: true });
        await invokeWebhookWithEvent(paidPack);

        expect(mockEmitProductEvent).not.toHaveBeenCalled();
      });

      it('sends nothing for an intent from another environment or without credits', async () => {
        mockFindByStripeCustomerId.mockResolvedValue({ ...buyer });
        const object = paidPack.data.object;
        await invokeWebhookWithEvent({
          ...paidPack,
          data: { object: { ...object, metadata: { environment: 'prod' } } },
        });
        await invokeWebhookWithEvent({
          ...paidPack,
          data: { object: { ...object, metadata: { ...object.metadata, credits: '0' } } },
        });

        expect(mockEmitProductEvent).not.toHaveBeenCalled();
      });

      it('names the visit start-payment recorded for the intent, on the host copy only', async () => {
        const visitId = 'a'.repeat(32);
        mockFindByStripeCustomerId.mockResolvedValue({ ...buyer });
        mockFindVisitId.mockResolvedValue(visitId);
        ingestKeys.add('bike4mind');
        try {
          const { res } = await invokeWebhookWithEvent(paidPack);
          expect(res.status).toHaveBeenCalledWith(200);
        } finally {
          ingestKeys.delete('bike4mind');
        }

        expect(mockFindVisitId).toHaveBeenCalledWith('pi_pack');
        expect(Object.fromEntries(mockEmitProductEvent.mock.calls.map(([c]) => [c.productId, c.sessionId]))).toEqual({
          bike4mind: visitId,
          widgets: undefined,
        });
      });

      it('still credits the pack when the visit lookup fails', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockFindByStripeCustomerId.mockResolvedValue({ ...buyer });
        mockFindVisitId.mockRejectedValue(new Error('db down'));

        const { res } = await invokeWebhookWithEvent(paidPack);

        expect(mockEmitProductEvent).toHaveBeenCalledOnce();
        expect(mockEmitProductEvent.mock.calls[0][0]).not.toHaveProperty('sessionId');
        expect(res.status).toHaveBeenCalledWith(200);
        warn.mockRestore();
      });

      it('still acknowledges the delivery when the emit rejects', async () => {
        mockFindByStripeCustomerId.mockResolvedValue({ ...buyer });
        mockEmitProductEvent.mockRejectedValue(new Error('ingest down'));

        const { res } = await invokeWebhookWithEvent(paidPack);

        expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });
  });

  describe('charge.dispute.created', () => {
    const mockUser = {
      id: 'user123',
      name: 'Test User',
      email: 'test@example.com',
      currentCredits: 500,
      disputePending: false,
    };
    const mockTx = { id: 'tx1', ownerId: 'user123', credits: 200, stripePaymentIntentId: 'pi_123' };
    const disputeEvent = {
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_abc',
          payment_intent: 'pi_123',
          charge: 'ch_456',
          amount: 2000,
          currency: 'usd',
          reason: 'fraudulent',
        },
      },
    };

    it('clawbacks the correct credits and sets disputePending', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      mockSubtractCredits.mockResolvedValue({ currentCredits: 300 });

      await invokeWebhookWithEvent(disputeEvent);

      expect(mockSubtractCredits).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'generic_deduct',
          ownerId: 'user123',
          credits: 200,
          reason: 'dispute_clawback',
          stripeDisputeId: 'dp_abc',
        }),
        expect.anything()
      );

      const updatedUser = mockUserUpdate.mock.calls[0][0];
      expect(updatedUser.disputePending).toBe(true);

      expect(mockClawbackCreditLotsByStripeRef).toHaveBeenCalledWith('pi_123', 'full', 200, expect.anything());
    });

    it('carries the lock to linked accounts, keyed by the dispute', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      mockSubtractCredits.mockResolvedValue({ currentCredits: 300 });

      await invokeWebhookWithEvent(disputeEvent);

      expect(mockPropagateAccountRisk).toHaveBeenCalledWith(
        { sourceUserId: 'user123', trigger: 'dispute', key: 'dispute:dp_abc:linked' },
        expect.anything()
      );
    });

    it('sends a Slack alert with dispute details', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      mockSubtractCredits.mockResolvedValue({ currentCredits: 300 });

      await invokeWebhookWithEvent(disputeEvent);

      expect(mockPostMessageToSlack).toHaveBeenCalledWith(expect.stringContaining('dp_abc'));
      const [message] = mockPostMessageToSlack.mock.calls[0];
      expect(message).toContain('*User:* `user123`');
      expect(message).not.toContain('test@example.com');
      expect(message).not.toContain('Test User');
    });

    it("adds the charge's Radar risk to the dispute alert", async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      mockSubtractCredits.mockResolvedValue({ currentCredits: 300 });
      mockRadarRiskLine.mockResolvedValue('*Radar risk:* highest (score 91)');

      await invokeWebhookWithEvent(disputeEvent);

      expect(mockRadarRiskLine).toHaveBeenCalledWith('ch_456');
      expect(mockPostMessageToSlack).toHaveBeenCalledWith(
        expect.stringMatching(/Account flagged.*\n\*Radar risk:\* highest \(score 91\)$/)
      );
    });

    it('is idempotent — duplicate dispute event is swallowed (code 11000)', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      // Simulate MongoDB duplicate key error
      mockSubtractCredits.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

      // Should not throw - duplicate key is a no-op
      await expect(invokeWebhookWithEvent(disputeEvent)).resolves.not.toThrow();
    });

    it('deactivates the user API keys before setting disputePending', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      mockSubtractCredits.mockResolvedValue({ currentCredits: 300 });

      await invokeWebhookWithEvent(disputeEvent);

      expect(mockDeactivateAll).toHaveBeenCalledTimes(1);
      expect(mockDeactivateAll).toHaveBeenCalledWith('user123');
      expect(mockPostMessageToSlack).toHaveBeenCalledWith(expect.stringContaining('API keys deactivated'));
      expect(mockDeactivateAll.mock.invocationCallOrder[0]).toBeLessThan(mockUserUpdate.mock.invocationCallOrder[0]);
    });

    it('does not deactivate keys when the user is already flagged', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser, disputePending: true });
      mockSubtractCredits.mockResolvedValue({ currentCredits: 300 });

      await invokeWebhookWithEvent(disputeEvent);

      expect(mockDeactivateAll).not.toHaveBeenCalled();
      expect(mockPostMessageToSlack).not.toHaveBeenCalledWith(expect.stringContaining('API keys deactivated'));
    });

    it('still deactivates keys on a retry whose clawback is a duplicate (code 11000)', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      mockSubtractCredits.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

      await invokeWebhookWithEvent(disputeEvent);

      expect(mockDeactivateAll).toHaveBeenCalledWith('user123');
    });

    it('links the disputing user in the admin console when APP_URL is set', async () => {
      vi.stubEnv('APP_URL', 'https://app.example.com');
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      mockSubtractCredits.mockResolvedValue({ currentCredits: 300 });

      try {
        await invokeWebhookWithEvent(disputeEvent);
      } finally {
        vi.unstubAllEnvs();
      }

      expect(mockPostMessageToSlack.mock.calls[0][0]).toContain(
        '*User:* `user123` - <https://app.example.com/admin/users/user123|Open in admin>'
      );
    });

    it('names an organization dispute by organization ID only', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(null);
      mockStripeChargesRetrieve.mockResolvedValue({ customer: 'cus_org' });
      mockFindByStripeCustomerId.mockResolvedValue(null);
      mockFindByOrgStripeCustomerId.mockResolvedValue({ id: 'org_1', name: 'Acme Corp' });

      await invokeWebhookWithEvent(disputeEvent);

      const [message] = mockPostMessageToSlack.mock.calls[0];
      expect(message).toContain('*Organization:* `org_1`');
      expect(message).not.toContain('Acme Corp');
    });

    it('sends Slack alert and skips clawback when user not found', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(null);
      mockStripeChargesRetrieve.mockResolvedValue({ customer: 'cus_unknown' });
      mockFindByStripeCustomerId.mockResolvedValue(null);
      mockFindByOrgStripeCustomerId.mockResolvedValue(null);

      await invokeWebhookWithEvent(disputeEvent);

      expect(mockSubtractCredits).not.toHaveBeenCalled();
      expect(mockPostMessageToSlack).toHaveBeenCalledWith(expect.stringContaining('No User Found'));
      expect(mockClawbackCreditLotsByStripeRef).not.toHaveBeenCalled();
    });
  });

  describe('charge.dispute.closed', () => {
    const mockUser = {
      id: 'user123',
      name: 'Test User',
      email: 'test@example.com',
      currentCredits: 300,
      disputePending: true,
    };
    const mockTx = { id: 'tx1', ownerId: 'user123', stripePaymentIntentId: 'pi_123' };

    function makeDisputeClosedEvent(status: string) {
      return {
        type: 'charge.dispute.closed',
        data: {
          object: {
            id: 'dp_close_abc',
            status,
            payment_intent: 'pi_123',
            charge: 'ch_456',
            amount: 2000,
            currency: 'usd',
          },
        },
      };
    }

    it('clears disputePending and alerts Slack when merchant wins', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });

      await invokeWebhookWithEvent(makeDisputeClosedEvent('won'));

      const updatedUser = mockUserUpdate.mock.calls[0][0];
      expect(updatedUser.disputePending).toBe(false);
      expect(mockPostMessageToSlack).toHaveBeenCalledWith(expect.stringContaining('dp_close_abc'));
      expect(mockPostMessageToSlack.mock.calls[0][0]).toContain('*User:* `user123`');
      expect(mockPostMessageToSlack.mock.calls[0][0]).not.toMatch(/test@example\.com|Test User/);
      expect(mockDeactivateAll).not.toHaveBeenCalled();
    });

    it('resolves a lost dispute without clearing the dispute flag', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });
      mockResolveLostUserDispute.mockResolvedValue({ status: 'already_resolved' });

      await invokeWebhookWithEvent(makeDisputeClosedEvent('lost'));

      expect(mockResolveLostUserDispute).toHaveBeenCalledOnce();
      expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('records a warning_closed dispute and takes no account action', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });

      await invokeWebhookWithEvent(makeDisputeClosedEvent('warning_closed'));

      expect(mockRecordDisputeClosed).toHaveBeenCalledOnce();
      expect(mockResolveLostUserDispute).not.toHaveBeenCalled();
      expect(mockUserUpdate).not.toHaveBeenCalled();
      expect(mockPostMessageToSlack).not.toHaveBeenCalled();
    });

    it('reverses the purchase standing when the dispute is lost', async () => {
      await invokeWebhookWithEvent(makeDisputeClosedEvent('lost'));

      expect(mockReversePurchaseStanding).toHaveBeenCalledWith(
        { paymentIntentId: 'pi_123', reason: 'dispute_lost' },
        expect.anything()
      );
    });

    it.each(['won', 'warning_closed'])('does not reverse the purchase when the dispute closes %s', async status => {
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue({ ...mockUser });

      await invokeWebhookWithEvent(makeDisputeClosedEvent(status));

      expect(mockReversePurchaseStanding).not.toHaveBeenCalled();
    });

    it('logs a warning when user cannot be found for a won dispute', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(null);
      mockStripeChargesRetrieve.mockResolvedValue({ customer: 'cus_unknown' });
      mockFindByStripeCustomerId.mockResolvedValue(null);

      const { req } = await invokeWebhookWithEvent(makeDisputeClosedEvent('won'));

      expect(mockUserUpdate).not.toHaveBeenCalled();
      expect((req as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('dp_close_abc')
      );
    });
  });

  describe('charge.refunded', () => {
    const refundedEvent = (refunded: boolean, refunds?: { data: Array<{ id: string; amount: number }> }) => ({
      type: 'charge.refunded',
      data: {
        object: { id: 'ch_full', payment_intent: 'pi_full', amount: 2000, amount_captured: 2000, refunded, refunds },
      },
    });

    it('reverses the purchase standing on a full refund', async () => {
      await invokeWebhookWithEvent(refundedEvent(true, { data: [{ id: 're_full', amount: 2000 }] }));

      expect(mockReversePurchaseStanding).toHaveBeenCalledWith(
        { paymentIntentId: 'pi_full', reason: 'refunded' },
        expect.anything()
      );
    });

    it('reverses the purchase standing on a full refund whose event omits the refund list', async () => {
      await invokeWebhookWithEvent(refundedEvent(true));

      expect(mockReversePurchaseStanding).toHaveBeenCalledWith(
        { paymentIntentId: 'pi_full', reason: 'refunded' },
        expect.anything()
      );
    });

    it('leaves the purchase standing alone on a partial refund', async () => {
      await invokeWebhookWithEvent(refundedEvent(false, { data: [{ id: 're_part', amount: 500 }] }));

      expect(mockReversePurchaseStanding).not.toHaveBeenCalled();
    });

    it('rethrows a failed standing reversal so Stripe redelivers', async () => {
      mockReversePurchaseStanding.mockRejectedValueOnce(new Error('db down'));

      await expect(invokeWebhookWithEvent(refundedEvent(true))).rejects.toThrow('db down');
    });

    it('clawbacks 50% of credits on a 50% refund', async () => {
      const mockUser = { id: 'user123', name: 'Test', email: 'test@example.com' };
      const mockTx = { id: 'tx1', ownerId: 'user123', credits: 1000, stripePaymentIntentId: 'pi_ref' };

      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue(mockUser);
      mockSubtractCredits.mockResolvedValue({ currentCredits: 500 });

      const refundEvent = {
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_refund',
            payment_intent: 'pi_ref',
            amount: 2000,
            amount_captured: 2000,
            refunds: { data: [{ id: 're_test', amount: 1000 }] }, // 50%
          },
        },
      };

      await invokeWebhookWithEvent(refundEvent);

      expect(mockSubtractCredits).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'generic_deduct',
          ownerId: 'user123',
          credits: 500, // 50% of 1000 purchased credits
          reason: 'refund_clawback',
          stripeRefundId: 're_test',
        }),
        expect.anything()
      );

      expect(mockClawbackCreditLotsByStripeRef).toHaveBeenCalledWith('pi_ref', 'proportional', 500, expect.anything());
      expect(mockPostMessageToSlack.mock.calls[0][0]).toContain('*User:* `user123`');
      expect(mockPostMessageToSlack.mock.calls[0][0]).not.toMatch(/test@example\.com|\*User:\* Test/);
    });

    it('is idempotent — duplicate refund event is swallowed (code 11000)', async () => {
      const mockUser = { id: 'user123', name: 'Test', email: 'test@example.com' };
      const mockTx = { id: 'tx1', ownerId: 'user123', credits: 1000, stripePaymentIntentId: 'pi_dup' };

      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue(mockUser);
      mockSubtractCredits.mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000 }));

      const refundEvent = {
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_dup',
            payment_intent: 'pi_dup',
            amount: 2000,
            amount_captured: 2000,
            refunds: { data: [{ id: 're_dup', amount: 2000 }] },
          },
        },
      };

      await expect(invokeWebhookWithEvent(refundEvent)).resolves.not.toThrow();
    });

    it('clawbacks each refund independently on multi-partial-refund charges', async () => {
      const mockUser = { id: 'user123', name: 'Test', email: 'test@example.com' };
      const mockTx = { id: 'tx1', ownerId: 'user123', credits: 1000, stripePaymentIntentId: 'pi_multi' };

      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue(mockUser);
      mockSubtractCredits.mockResolvedValue({ currentCredits: 300 });

      const multiRefundEvent = {
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_multi',
            payment_intent: 'pi_multi',
            amount: 2000,
            amount_captured: 2000,
            // Two partial refunds: 25% + 25% = 50% total
            refunds: {
              data: [
                { id: 're_first', amount: 500 },
                { id: 're_second', amount: 500 },
              ],
            },
          },
        },
      };

      await invokeWebhookWithEvent(multiRefundEvent);

      expect(mockSubtractCredits).toHaveBeenCalledTimes(2);
      expect(mockSubtractCredits).toHaveBeenCalledWith(
        expect.objectContaining({ credits: 250, stripeRefundId: 're_first', reason: 'refund_clawback' }),
        expect.anything()
      );
      expect(mockSubtractCredits).toHaveBeenCalledWith(
        expect.objectContaining({ credits: 250, stripeRefundId: 're_second', reason: 'refund_clawback' }),
        expect.anything()
      );

      expect(mockClawbackCreditLotsByStripeRef).toHaveBeenCalledTimes(2);
      expect(mockClawbackCreditLotsByStripeRef).toHaveBeenCalledWith(
        'pi_multi',
        'proportional',
        250,
        expect.anything()
      );
    });

    it('skips already-processed refunds and continues to new ones (mixed idempotency)', async () => {
      const mockUser = { id: 'user123', name: 'Test', email: 'test@example.com' };
      const mockTx = { id: 'tx1', ownerId: 'user123', credits: 1000, stripePaymentIntentId: 'pi_idem' };

      mockFindByPaymentIntentId.mockResolvedValue(mockTx);
      mockFindById.mockResolvedValue(mockUser);
      // First refund already processed (11000), second is new
      mockSubtractCredits
        .mockRejectedValueOnce(Object.assign(new Error('E11000'), { code: 11000 }))
        .mockResolvedValueOnce({ currentCredits: 750 });

      const mixedEvent = {
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_mixed',
            payment_intent: 'pi_idem',
            amount: 2000,
            amount_captured: 2000,
            refunds: {
              data: [
                { id: 're_old', amount: 500 },
                { id: 're_new', amount: 500 },
              ],
            },
          },
        },
      };

      await expect(invokeWebhookWithEvent(mixedEvent)).resolves.not.toThrow();
      expect(mockSubtractCredits).toHaveBeenCalledTimes(2);
      expect(mockSubtractCredits).toHaveBeenCalledWith(
        expect.objectContaining({ stripeRefundId: 're_new' }),
        expect.anything()
      );
    });

    it('skips clawback when no original purchase found', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(null);

      const refundEvent = {
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_no_tx',
            payment_intent: 'pi_none',
            amount: 1000,
            amount_captured: 1000,
            refunds: { data: [{ id: 're_noop', amount: 500 }] },
          },
        },
      };

      await invokeWebhookWithEvent(refundEvent);
      expect(mockSubtractCredits).not.toHaveBeenCalled();
      expect(mockClawbackCreditLotsByStripeRef).not.toHaveBeenCalled();
    });
  });

  describe('invoice.payment_failed', () => {
    it('sets subscription to past_due and invalidates the owner client query cache', async () => {
      const row = { ownerType: 'User', ownerId: 'user_xyz', subscriptionId: 'sub_123', status: 'past_due' };
      mockMarkPastDue.mockResolvedValue(row);
      // No metadata.userId: Stripe never copies it onto the invoice, so the owner comes from the row.
      const invoiceFailedEvent = {
        type: 'invoice.payment_failed',
        data: {
          object: {
            id: 'in_fail',
            subscription: 'sub_123',
            parent: null,
            metadata: {},
          },
        },
      };

      await invokeWebhookWithEvent(invoiceFailedEvent);

      expect(mockMarkPastDue).toHaveBeenCalledWith('sub_123');
      expect(mockNotifyPaymentFailed).toHaveBeenCalledWith(
        row,
        expect.objectContaining({ id: 'in_fail' }),
        expect.anything()
      );
      expect(mockSendToClient).toHaveBeenCalledWith(
        'user_xyz',
        expect.anything(),
        expect.objectContaining({ action: 'invalidate_query', queryKey: ['subscriptions'] })
      );
      expect(mockPostMessageToSlack).not.toHaveBeenCalled();
    });

    it('skips when invoice has no subscription', async () => {
      const invoiceNoSubEvent = {
        type: 'invoice.payment_failed',
        data: {
          object: {
            id: 'in_nosub',
            subscription: null,
            parent: null,
            metadata: {},
          },
        },
      };

      await invokeWebhookWithEvent(invoiceNoSubEvent);
      expect(mockMarkPastDue).not.toHaveBeenCalled();
    });
  });

  describe('payment_intent.payment_failed', () => {
    it('marks transaction as failed when pre-allocated credits exist', async () => {
      const mockTx = { id: 'tx_fail', stripePaymentIntentId: 'pi_failed' };
      mockFindByPaymentIntentId.mockResolvedValue(mockTx);

      const intentFailedEvent = {
        type: 'payment_intent.payment_failed',
        data: { object: { id: 'pi_failed' } },
      };

      await invokeWebhookWithEvent(intentFailedEvent);

      expect(mockUpdateTransactionStatus).toHaveBeenCalledWith('pi_failed', CreditPurchaseStatus.Failed);
    });

    it('is a no-op when no pre-allocated credits exist', async () => {
      mockFindByPaymentIntentId.mockResolvedValue(null);

      const intentFailedEvent = {
        type: 'payment_intent.payment_failed',
        data: { object: { id: 'pi_noop' } },
      };

      await invokeWebhookWithEvent(intentFailedEvent);
      expect(mockUpdateTransactionStatus).not.toHaveBeenCalled();
    });
  });

  describe('customer.subscription.deleted', () => {
    const deletedEvent = {
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_deleted',
          canceled_at: 1700000000,
          metadata: { userId: 'user_xyz' },
          // The fields stripeMirrorFields projects; a real deleted payload always carries them.
          customer: 'cus_deleted',
          currency: 'usd',
          cancel_at_period_end: false,
          cancel_at: null,
          trial_end: null,
          items: {
            data: [
              { price: { unit_amount: 2000, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } },
            ],
          },
        },
      },
    };

    beforeEach(() => {
      // The branch runs the irreversible invoice cleanup only for a subscription this
      // stage owns, and the row is the evidence of ownership.
      mockUpdateByStripeSubscriptionId.mockResolvedValue({ subscriptionId: 'sub_deleted' });
    });

    it('voids the open invoices for the deleted subscription', async () => {
      // A Billing Portal "cancel immediately" arrives only as this event, so it is
      // the last chance to close the invoice that is still dunning the customer.
      await invokeWebhookWithEvent(deletedEvent);

      expect(mockUpdateByStripeSubscriptionId).toHaveBeenCalledWith(
        'sub_deleted',
        expect.objectContaining({ status: 'canceled', canceledAt: new Date(1700000000 * 1000) })
      );
      expect(mockSendToClient).toHaveBeenCalledWith(
        'user_xyz',
        expect.anything(),
        expect.objectContaining({ action: 'invalidate_query', queryKey: ['subscriptions'] })
      );
      expect(mockVoidOpenSubscriptionInvoices).toHaveBeenCalledWith('sub_deleted');
    });

    it('does not touch Stripe when this stage has no row for the subscription', async () => {
      // A cross-stage misroute. The status write is a harmless no-op, but voiding
      // invoices on a subscription this stage does not own cannot be undone.
      mockUpdateByStripeSubscriptionId.mockResolvedValue(null);

      await invokeWebhookWithEvent(deletedEvent);

      expect(mockVoidOpenSubscriptionInvoices).not.toHaveBeenCalled();
    });

    it('still records the deletion when the invoice cleanup fails', async () => {
      mockVoidOpenSubscriptionInvoices.mockRejectedValue(new Error('stripe unavailable'));

      await invokeWebhookWithEvent(deletedEvent);

      expect(mockUpdateByStripeSubscriptionId).toHaveBeenCalledWith(
        'sub_deleted',
        expect.objectContaining({ status: 'canceled', canceledAt: new Date(1700000000 * 1000) })
      );
      // Still-dunning invoices need the on-call metric, not just a log line.
      expect(mockEmitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'DunningCleanupFailed', 1, {
        reason: 'void_failed',
      });
    });

    it('emits the cleanup-failed metric when only some invoices could not be voided', async () => {
      mockVoidOpenSubscriptionInvoices.mockResolvedValue({ voided: ['in_a'], failed: ['in_b'] });

      await invokeWebhookWithEvent(deletedEvent);

      expect(mockEmitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'DunningCleanupFailed', 1, {
        reason: 'void_failed',
      });
    });

    it('stays quiet when every open invoice was voided', async () => {
      mockVoidOpenSubscriptionInvoices.mockResolvedValue({ voided: ['in_a'], failed: [] });

      await invokeWebhookWithEvent(deletedEvent);

      expect(mockEmitMetric).not.toHaveBeenCalled();
    });
  });
});
