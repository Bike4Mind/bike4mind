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

// asyncHandler only awaits its argument (it is @deprecated and does not catch), so identity
// preserves the throw this file asserts on.
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: unknown) => fn,
}));

// Deliberately NOT mocking the error classes: the real BadRequestError carries statusCode
// 400, which lets the rejection test assert the status the client would actually receive
// rather than only the message.
import { BadRequestError, NotFoundError, HttpStatus } from '@bike4mind/common';

const mockOrgFindById = vi.fn();
const mockOrgFindOneAndUpdate = vi.fn();
const mockGetSettingsValue = vi.fn();
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  organizationRepository: (await import('@bike4mind/database')).organizationRepository,
}));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: { findById: (...args: unknown[]) => mockOrgFindById(...args) },
  Organization: { findOneAndUpdate: (...args: unknown[]) => mockOrgFindOneAndUpdate(...args) },
  adminSettingsRepository: { getSettingsValue: (...args: unknown[]) => mockGetSettingsValue(...args) },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: { getSettingsValue: (...args: unknown[]) => mockGetSettingsValue(...args) },
}));

const mockFindActiveByOwner = vi.fn();
vi.mock('@bike4mind/server-utils/models/Subscription', () => ({
  subscriptionRepository: {
    findActiveSubscriptionsByOwner: (...args: unknown[]) => mockFindActiveByOwner(...args),
  },
}));

const mockResolveSubscriptionSource = vi.fn();
vi.mock('@bike4mind/server-utils/services/organizationService', () => ({
  resolveSubscriptionSource: (...args: unknown[]) => mockResolveSubscriptionSource(...args),
}));

vi.mock('@bike4mind/server-utils/services/teamPlanSettings', () => ({
  getTeamPlanSettings: async () => ({ minSeats: 3, maxSeats: 100 }),
}));

vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>();
  return { ...actual, recordAdminActionFromRequest: vi.fn().mockResolvedValue(null) };
});

// Drive the origin verdict per test rather than hard-coding it: a stub pinned to `true` would
// make the rejection path untestable, which is exactly the gap this file closes.
const mockIsAllowedCallbackOrigin = vi.fn();
vi.mock('@server/integrations/stripe/callbackUrl', async importOriginal => {
  const actual = await importOriginal<typeof import('@server/integrations/stripe/callbackUrl')>();
  return { ...actual, isAllowedCallbackOrigin: (...args: unknown[]) => mockIsAllowedCallbackOrigin(...args) };
});
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'test' } }));

const mockSessionsCreate = vi.fn();
const mockCreateCustomer = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({
  createCustomer: (...args: unknown[]) => mockCreateCustomer(...args),
  CustomerType: { Organization: 'Organization' },
  stripe: {
    checkout: { sessions: { create: (...args: unknown[]) => mockSessionsCreate(...args) } },
  },
}));

const mockFirstPurchaseCardOptions = vi.fn();
vi.mock('@server/integrations/stripe/threeDSecure', () => ({
  firstPurchaseCardOptions: (...args: unknown[]) => mockFirstPurchaseCardOptions(...args),
}));

import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { ADMIN_ACTION_REASON_MISSING_MESSAGE } from '@bike4mind/server-utils/utils/adminAudit';
import handler from '../convert-to-paid';

type HandlerFn = (req: unknown, res: unknown) => Promise<unknown>;

const CALLBACK_URL = 'https://app.example.com/admin/organizations';

beforeEach(() => {
  mockFirstPurchaseCardOptions.mockResolvedValue({});
});

function makeReq(callbackUrl = CALLBACK_URL, extraBody: Record<string, unknown> = { reason: 'Billing correction' }) {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'org_1' } });
  (req as Record<string, unknown>).body = { callbackUrl, ...extraBody };
  // The guard sits BELOW the isAdmin check and the id check, so both must be satisfied for
  // the request to reach it at all.
  (req as Record<string, unknown>).user = { id: 'admin_1', username: 'admin', isAdmin: true };
  return { req, res };
}

describe('POST /api/admin/organizations/[id]/convert-to-paid - callbackUrl origin guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
  });

  it('rejects a callbackUrl on a disallowed origin with a 400', async () => {
    // Admin-initiated, but the callbackUrl still arrives in the request body - so an admin
    // with a tampered client, or a CSRF-shaped request, could aim Stripe's post-checkout
    // redirect off-origin.
    mockIsAllowedCallbackOrigin.mockReturnValue(false);
    const { req, res } = makeReq('https://attacker.example.net/phish');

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

  it('runs the guard before any lookup, Stripe side effect, or audit write', async () => {
    mockIsAllowedCallbackOrigin.mockReturnValue(false);
    const { req, res } = makeReq('https://attacker.example.net/phish');

    await expect((handler as HandlerFn)(req, res)).rejects.toThrow();

    expect(mockOrgFindById).not.toHaveBeenCalled();
    expect(mockFindActiveByOwner).not.toHaveBeenCalled();
    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockSessionsCreate).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('lets an allowed origin through to the organization lookup', async () => {
    // Pins the guard as the ONLY reason the rejection tests above stop early: with the same
    // fixtures and an allowed origin, execution reaches organizationRepository.findById.
    // Without this, `not.toHaveBeenCalled()` above could pass for the wrong reason.
    mockOrgFindById.mockResolvedValue(null);
    const { req, res } = makeReq();

    await expect((handler as HandlerFn)(req, res)).rejects.toMatchObject({
      constructor: NotFoundError,
      message: 'Organization not found',
    });

    expect(mockIsAllowedCallbackOrigin).toHaveBeenCalledWith(CALLBACK_URL);
    expect(mockOrgFindById).toHaveBeenCalledWith('org_1');
  });
});

describe('POST /api/admin/organizations/[id]/convert-to-paid - checkout currency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockOrgFindById.mockResolvedValue({
      id: '507f1f77bcf86cd799439011',
      userId: '507f1f77bcf86cd799439012',
      name: 'Org One',
      seats: 5,
      stripeCustomerId: 'cus_org',
    });
    mockFindActiveByOwner.mockResolvedValue([{ id: 'sub_grant' }]);
    mockResolveSubscriptionSource.mockReturnValue('admin_grant');
    mockSessionsCreate.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe/session' });
  });

  it('pins the session to USD with Adaptive Pricing off, whatever the visitor location', async () => {
    const { req, res } = makeReq();

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
    expect(mockSessionsCreate.mock.calls[0][0]).toMatchObject({
      currency: 'usd',
      adaptive_pricing: { enabled: false },
    });
    expect(res.statusCode).toBe(200);
  });

  it('records org.conversion.initiated against the organization', async () => {
    const { req, res } = makeReq();

    await (handler as HandlerFn)(req, res);

    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.conversion.initiated',
        target: expect.objectContaining({
          kind: 'organization',
          id: '507f1f77bcf86cd799439011',
          displayName: 'Org One',
        }),
        reason: 'Billing correction',
      })
    );
  });

  it('returns 400 and creates no checkout session when no reason is sent', async () => {
    const { req, res } = makeReq(CALLBACK_URL, {});

    await expect((handler as HandlerFn)(req, res)).rejects.toMatchObject({
      constructor: BadRequestError,
      message: ADMIN_ACTION_REASON_MISSING_MESSAGE,
    });

    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockSessionsCreate).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('returns 400 and creates no checkout session for a too-short reason', async () => {
    const { req, res } = makeReq(CALLBACK_URL, { reason: 'abc' });

    await expect((handler as HandlerFn)(req, res)).rejects.toMatchObject({ constructor: BadRequestError });

    expect(mockCreateCustomer).not.toHaveBeenCalled();
    expect(mockSessionsCreate).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/organizations/[id]/convert-to-paid - 3-D Secure on first purchase', () => {
  const organizationCreatedAt = new Date('2026-10-01T00:00:00Z');
  const challengeOptions = { payment_method_options: { card: { request_three_d_secure: 'challenge' } } };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFirstPurchaseCardOptions.mockResolvedValue({});
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockOrgFindById.mockResolvedValue({
      id: '507f1f77bcf86cd799439011',
      userId: '507f1f77bcf86cd799439012',
      name: 'Org One',
      seats: 5,
      stripeCustomerId: 'cus_org',
      createdAt: organizationCreatedAt,
    });
    mockFindActiveByOwner.mockResolvedValue([{ id: 'sub_grant' }]);
    mockResolveSubscriptionSource.mockReturnValue('admin_grant');
    mockSessionsCreate.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe/session' });
  });

  it("adds the challenge options and asks the helper about the organization's customer and age", async () => {
    mockFirstPurchaseCardOptions.mockResolvedValue(challengeOptions);
    const { req, res } = makeReq();

    await (handler as HandlerFn)(req, res);

    expect(mockFirstPurchaseCardOptions.mock.calls[0][0]).toEqual({
      stripeCustomerId: 'cus_org',
      accountCreatedAt: organizationCreatedAt,
    });
    expect(mockSessionsCreate).toHaveBeenCalledWith(expect.objectContaining(challengeOptions));
  });

  it('leaves payment_method_options off when the helper returns nothing', async () => {
    const { req, res } = makeReq();

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate.mock.calls[0][0]).not.toHaveProperty('payment_method_options');
  });
});

describe('POST /api/admin/organizations/[id]/convert-to-paid - checkout terms consent', () => {
  const settings = (termsConsent: boolean) =>
    mockGetSettingsValue.mockImplementation(async (key: string) =>
      key === 'requireCheckoutTermsConsent' ? termsConsent : undefined
    );

  beforeEach(() => {
    vi.clearAllMocks();
    mockFirstPurchaseCardOptions.mockResolvedValue({});
    mockIsAllowedCallbackOrigin.mockReturnValue(true);
    mockOrgFindById.mockResolvedValue({
      id: '507f1f77bcf86cd799439011',
      userId: '507f1f77bcf86cd799439012',
      name: 'Org One',
      seats: 5,
      stripeCustomerId: 'cus_org',
    });
    mockFindActiveByOwner.mockResolvedValue([{ id: 'sub_grant' }]);
    mockResolveSubscriptionSource.mockReturnValue('admin_grant');
    mockSessionsCreate.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe/session' });
  });

  it('requires terms on the session and names the org owner, not the admin, while the setting is on', async () => {
    settings(true);
    const { req, res } = makeReq();

    await (handler as HandlerFn)(req, res);

    expect(mockSessionsCreate.mock.calls[0][0]).toMatchObject({
      consent_collection: { terms_of_service: 'required' },
      client_reference_id: '507f1f77bcf86cd799439012',
    });
  });

  it('leaves consent collection off while the setting is off', async () => {
    settings(false);
    const { req, res } = makeReq();

    await (handler as HandlerFn)(req, res);

    const args = mockSessionsCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(args).not.toHaveProperty('consent_collection');
    expect(args).not.toHaveProperty('client_reference_id');
  });
});
