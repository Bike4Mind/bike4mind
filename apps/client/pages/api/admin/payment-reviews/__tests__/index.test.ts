import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope, PAYMENT_REVIEW_LIST_LIMIT, type PaymentReviewItem } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  get: undefined as unknown as (req: unknown, res: unknown) => Promise<void>,
  options: undefined as unknown,
  list: vi.fn(),
  countOpen: vi.fn(),
  users: vi.fn(),
  organizations: vi.fn(),
  config: { STRIPE_SECRET_KEY: 'sk_test_x' },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: h.config }));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: vi.fn() }));
vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.options = options;
    const chain = { use: () => chain, get: (fn: typeof h.get) => ((h.get = fn), chain) };
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  paymentReviewRepository: { list: h.list, countOpen: h.countOpen },
  userRepository: { findByIds: h.users },
  organizationRepository: { find: h.organizations },
}));

import '@pages/api/admin/payment-reviews/index';

const USER_ID = 'a'.repeat(24);
const ORGANIZATION_ID = 'b'.repeat(24);
const item = (overrides: Partial<PaymentReviewItem>): PaymentReviewItem => ({
  id: 'r1',
  stripeReviewId: 'prv_test_1',
  chargeId: 'ch_test_1',
  paymentIntentId: 'pi_test_1',
  amount: 10000,
  currency: 'usd',
  riskLevel: 'elevated',
  riskScore: 68,
  openedReason: 'rule',
  subject: 'user',
  subjectId: USER_ID,
  openedAt: new Date('2026-10-01T00:00:00Z'),
  closedAt: null,
  closedReason: null,
  livemode: false,
  remindedAt: null,
  ...overrides,
});
const call = async (query: Record<string, string> = {}) => {
  const { req, res } = createMocks({ method: 'GET', query });
  await h.get(req, res);
  return res;
};

beforeEach(() => {
  h.list.mockReset().mockResolvedValue({ data: [], truncated: false });
  h.countOpen.mockReset().mockResolvedValue(0);
  h.users.mockReset().mockResolvedValue([]);
  h.organizations.mockReset().mockResolvedValue([]);
  h.config.STRIPE_SECRET_KEY = 'sk_test_x';
});

describe('GET /api/admin/payment-reviews', () => {
  it('is session-only and gated on the support read permission', () => {
    expect(h.options).toEqual({
      auth: 'jwtOnly',
      requiredScopes: [ApiKeyScope.ADMIN],
      adminPermissions: { GET: 'support:read' },
    });
  });

  it('names each customer and reports the whole open count', async () => {
    h.list.mockResolvedValue({
      data: [
        item({}),
        item({ id: 'r2', subject: 'organization', subjectId: ORGANIZATION_ID }),
        item({ id: 'r3', subject: 'unmatched', subjectId: null }),
      ],
      truncated: true,
    });
    h.countOpen.mockResolvedValue(612);
    h.users.mockResolvedValue([{ id: USER_ID, name: 'Jordan Ellis', email: 'jordan@example.com' }]);
    h.organizations.mockResolvedValue([{ id: ORGANIZATION_ID, name: 'Acme' }]);

    const res = await call({ state: 'open' });

    expect(h.list).toHaveBeenCalledWith({ state: 'open', limit: PAYMENT_REVIEW_LIST_LIMIT });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(res._getJSONData()).toMatchObject({
      truncated: true,
      openCount: 612,
      livemode: false,
      data: [
        { customerName: 'Jordan Ellis', customerEmail: 'jordan@example.com' },
        { customerName: 'Acme', customerEmail: null },
        { customerName: null, customerEmail: null },
      ],
    });
  });

  it('follows the Stripe key for the dashboard mode', async () => {
    h.config.STRIPE_SECRET_KEY = 'rk_live_x';
    expect((await call())._getJSONData()).toMatchObject({ livemode: true });
  });

  it('rejects an unknown state', async () => {
    await expect(call({ state: 'handled' })).rejects.toThrow('Unknown state filter');
  });
});
