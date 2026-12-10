// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import Stripe from 'stripe';

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({
    use: function () {
      return this;
    },
    post: (fn: unknown) => fn,
  }),
}));
vi.mock('@server/middlewares/requireStripeWebhook', () => ({ requireStripeWebhook: () => vi.fn() }));
vi.mock('@server/middlewares/refuseBlockedAccount', () => ({ refuseBlockedAccount: () => vi.fn() }));

const mockOrgFindById = vi.fn();
// The gate (verifyOrgPermission) runs for real against this stub of the organization model.
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: (...args: unknown[]) => mockOrgFindById(...args) },
}));

const mockFindActiveSubscriptions = vi.fn();
vi.mock('@bike4mind/server-utils/models/Subscription', () => ({
  subscriptionRepository: {
    findActiveSubscriptionsByOwner: (...args: unknown[]) => mockFindActiveSubscriptions(...args),
  },
}));

const mockResolveSource = vi.fn();
vi.mock('@bike4mind/server-utils/services/organizationService', () => ({
  countPendingOrganizationInvites: vi.fn().mockResolvedValue(0),
  validateSeatChange: vi.fn(),
  resolveSubscriptionSource: (...args: unknown[]) => mockResolveSource(...args),
}));
vi.mock('@bike4mind/server-utils/services/teamPlanSettings', () => ({
  assertSeatsWithinPlan: vi.fn(),
  getTeamPlanSettings: vi.fn().mockResolvedValue({ minSeats: 1 }),
}));

const mockSubscriptionsList = vi.fn();
const mockSubscriptionsRetrieve = vi.fn();
const mockSubscriptionsUpdate = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({
  stripe: {
    subscriptions: {
      list: (...args: unknown[]) => mockSubscriptionsList(...args),
      retrieve: (...args: unknown[]) => mockSubscriptionsRetrieve(...args),
      update: (...args: unknown[]) => mockSubscriptionsUpdate(...args),
    },
  },
}));
vi.mock('@bike4mind/server-utils/utils/organizationAudit', () => ({
  recordOrganizationAuditEventSafe: vi.fn().mockResolvedValue(undefined),
}));

import handler from '../update-seats';

type HandlerFn = (req: unknown, res: unknown) => Promise<unknown>;

const ORG_ID = '507f1f77bcf86cd7994390a2';
const MISSING_ORG_ID = '507f1f77bcf86cd7994390ff';
const OWNER = '650000000000000000000111';
const BILLING_MANAGER = '650000000000000000000222';
const MANAGER = '650000000000000000000333';
const MEMBER = '650000000000000000000444';
const OUTSIDER = '650000000000000000000555';

const run = async (user: Record<string, unknown>, organizationId = ORG_ID) => {
  const { req, res } = createMocks({ method: 'POST' });
  (req as unknown as Record<string, unknown>).body = { organizationId, seats: 5 };
  (req as unknown as Record<string, unknown>).user = user;
  return (handler as unknown as HandlerFn)(req, res).then(
    () => ({ res, error: undefined }),
    (error: unknown) => ({ res, error })
  );
};

const org = {
  id: ORG_ID,
  userId: OWNER,
  adminUserIds: [MANAGER],
  billingManagerUserIds: [BILLING_MANAGER],
  users: [{ userId: MANAGER }, { userId: BILLING_MANAGER }, { userId: MEMBER }],
  stripeCustomerId: 'cus_org',
};

const stripeRow = (subscriptionId: string, priceId = 'price_team') => ({
  id: `row_${subscriptionId}`,
  source: 'stripe',
  subscriptionId,
  priceId,
});
const stripeSub = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'active',
  customer: 'cus_org',
  items: { data: [{ id: 'si_1', quantity: 3, price: { id: 'price_team' } }] },
  ...overrides,
});

const resetMocks = () => {
  vi.clearAllMocks();
  mockOrgFindById.mockImplementation(async (id: string) => (id === ORG_ID ? org : null));
  mockFindActiveSubscriptions.mockResolvedValue([stripeRow('sub_1')]);
  mockResolveSource.mockImplementation((s: { source?: string }) => s.source ?? 'stripe');
  mockSubscriptionsRetrieve.mockImplementation(async (id: string) => stripeSub(id));
  mockSubscriptionsUpdate.mockResolvedValue({
    currency: 'usd',
    items: { data: [{ id: 'si_1', quantity: 5, current_period_end: 1_800_000_000, price: { unit_amount: 1000 } }] },
  });
};

describe('POST /api/organizations/subscriptions/update-seats - manageBilling gate', () => {
  beforeEach(resetMocks);

  it.each([
    ['the owner', { id: OWNER, isAdmin: false }],
    ['a billing manager', { id: BILLING_MANAGER, isAdmin: false }],
    ['a platform admin who is not a member', { id: OUTSIDER, isAdmin: true }],
  ])('admits %s and updates the Stripe seats', async (_who, user) => {
    const { res, error } = await run(user);

    expect(error).toBeUndefined();
    expect(res.statusCode).toBe(200);
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({ items: [{ id: 'si_1', quantity: 5 }] })
    );
  });

  it.each([
    ['a plain member', { id: MEMBER, isAdmin: false }, ORG_ID],
    ['a manager', { id: MANAGER, isAdmin: false }, ORG_ID],
    ['an outsider', { id: OUTSIDER, isAdmin: false }, ORG_ID],
    ['a nonexistent org', { id: OWNER, isAdmin: false }, MISSING_ORG_ID],
  ])('answers %s with the same 404 as a missing org and changes nothing', async (_who, user, orgId) => {
    const { error: missing } = await run({ id: OWNER, isAdmin: false }, MISSING_ORG_ID);
    const { error } = await run(user, orgId);

    expect(error).toMatchObject({ statusCode: 404, message: 'Organization not found' });
    expect(error).toEqual(missing);
    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('still refuses an admitted caller on an admin-granted org', async () => {
    mockResolveSource.mockReturnValue('admin_grant');

    const { error } = await run({ id: OWNER, isAdmin: false });

    expect(error).toMatchObject({ message: 'Contact support to enable billing for this organization.' });
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });
});

describe('POST /api/organizations/subscriptions/update-seats - target subscription', () => {
  const owner = { id: OWNER, isAdmin: false };
  beforeEach(resetMocks);

  it("changes the subscription the org's row points at, not the customer's first active one", async () => {
    mockFindActiveSubscriptions.mockResolvedValue([stripeRow('sub_2')]);
    mockSubscriptionsList.mockResolvedValue({ data: [stripeSub('sub_1'), stripeSub('sub_2')] });

    const { error } = await run(owner);

    expect(error).toBeUndefined();
    expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith('sub_2');
    expect(mockSubscriptionsUpdate).toHaveBeenCalledTimes(1);
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith('sub_2', expect.anything());
  });

  it('accepts an expanded customer object', async () => {
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSub('sub_1', { customer: { id: 'cus_org' } }));

    const { error } = await run(owner);

    expect(error).toBeUndefined();
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith('sub_1', expect.anything());
  });

  it.each([
    ['is not active in Stripe', { status: 'past_due' }, 'No active subscription found'],
    [
      'belongs to another Stripe customer',
      { customer: 'cus_other' },
      'Subscription does not belong to this organization',
    ],
  ])('refuses when the subscription %s', async (_why, overrides, message) => {
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSub('sub_1', overrides));

    const { error } = await run(owner);

    expect(error).toMatchObject({ statusCode: 400, message });
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('refuses when the org has no Stripe subscription row', async () => {
    mockFindActiveSubscriptions.mockResolvedValue([]);

    const { error } = await run(owner);

    expect(error).toMatchObject({ statusCode: 400, message: 'No active subscription found' });
    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('refuses when the Stripe subscription row has no subscription id', async () => {
    mockFindActiveSubscriptions.mockResolvedValue([{ ...stripeRow('sub_1'), subscriptionId: undefined }]);

    const { error } = await run(owner);

    expect(error).toMatchObject({ statusCode: 400, message: 'No active subscription found' });
    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('refuses to guess when the org has more than one Stripe subscription row', async () => {
    mockFindActiveSubscriptions.mockResolvedValue([stripeRow('sub_1'), stripeRow('sub_2')]);

    const { error } = await run(owner);

    expect(error).toMatchObject({ statusCode: 400, message: expect.stringContaining('more than one') });
    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it("updates the item whose price matches the row's price", async () => {
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSub('sub_1', {
        items: {
          data: [
            { id: 'si_addon', quantity: 1, price: { id: 'price_addon' } },
            { id: 'si_seats', quantity: 3, price: { id: 'price_team' } },
          ],
        },
      })
    );
    mockSubscriptionsUpdate.mockResolvedValue({
      currency: 'usd',
      items: {
        data: [
          { id: 'si_addon', quantity: 1, current_period_end: 1_700_000_000, price: { unit_amount: 9900 } },
          { id: 'si_seats', quantity: 5, current_period_end: 1_800_000_000, price: { unit_amount: 1000 } },
        ],
      },
    });

    const { res, error } = await run(owner);

    expect(error).toBeUndefined();
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({ items: [{ id: 'si_seats', quantity: 5 }] })
    );
    expect(res._getJSONData().proration.amount).toBe(50);
  });

  it('refuses when the row points at a subscription Stripe no longer has', async () => {
    mockSubscriptionsRetrieve.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such subscription',
      })
    );

    const { error } = await run(owner);

    expect(error).toMatchObject({ statusCode: 400, message: 'No active subscription found' });
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it("refuses when no item matches the row's price", async () => {
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSub('sub_1', { items: { data: [{ id: 'si_addon', quantity: 1, price: { id: 'price_addon' } }] } })
    );

    const { error } = await run(owner);

    expect(error).toMatchObject({ statusCode: 400, message: 'Subscription seat item not found' });
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('passes through a Stripe error other than a missing subscription', async () => {
    const outage = new Stripe.errors.StripeAPIError({ type: 'api_error', message: 'Stripe is down' });
    mockSubscriptionsRetrieve.mockRejectedValue(outage);

    const { error } = await run(owner);

    expect(error).toBe(outage);
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it("fails when Stripe's response does not include the updated seat item", async () => {
    mockSubscriptionsUpdate.mockResolvedValue({
      currency: 'usd',
      items: { data: [{ id: 'si_other', quantity: 1, current_period_end: 1_800_000_000, price: { unit_amount: 1 } }] },
    });

    const { res, error } = await run(owner);

    expect(error).toMatchObject({ message: 'Updated seat item missing from Stripe response' });
    expect(res._isEndCalled()).toBe(false);
  });
});
