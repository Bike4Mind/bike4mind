// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({ resolve: vi.fn(), filterUnsubscribed: vi.fn() }));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      { post: (fn: RouteFn) => ((routes.POST = fn), chain) }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/email/emailRecipients', () => ({
  configuredInternalStaffDomains: () => ['staff.example'],
  resolveRecipientsFromFilter: h.resolve,
  filterUnsubscribed: h.filterUnsubscribed,
}));

import handler from '../preview-recipients';

const people = [
  { id: 'u1', type: 'user', email: 'jane@other.example', name: 'Jane Doe' },
  { id: 'u2', type: 'user', email: 'sam@staff.example', name: 'Sam' },
];

const preview = async (recipientFilter: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method: 'POST', body: { recipientFilter, category: 'newsletter' } });
  Object.assign(req, { user: { id: 'admin-1', isAdmin: true } }, extra);
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res._getJSONData();
};

beforeEach(() => {
  vi.clearAllMocks();
  h.filterUnsubscribed.mockImplementation(async (list: unknown[]) => list);
});

describe('POST /api/admin/email/jobs/preview-recipients', () => {
  it('shows a browser session every address and name', async () => {
    h.resolve.mockResolvedValue(people);
    const body = await preview({ allUsers: true });
    expect(body.masked).toBe(false);
    expect(body.recipients[0]).toEqual(people[0]);
  });

  it.each([
    ['key', { apiKeyInfo: { scopes: ['email-campaigns:write'] } }],
    ['Desktop', { headers: { 'user-agent': 'b4m-desktop/1.0.0' } }],
  ])('gives a %s the count and masked samples outside the staff domains', async (_caller, extra) => {
    h.resolve.mockResolvedValue(people);
    const body = await preview({ allUsers: true }, extra);
    expect(body).toMatchObject({ eligibleCount: 2, masked: true, internalOnly: false });
    expect(body.recipients).toEqual([
      { id: 'u1', type: 'user', email: 'j***@other.example' },
      { id: 'u2', type: 'user', email: 's***@staff.example' },
    ]);
  });

  it('shows an API key an internal-only audience unmasked', async () => {
    h.resolve.mockResolvedValue([people[1]]);
    const body = await preview({ segment: 'internal_staff' }, { apiKeyInfo: { scopes: ['email-campaigns:write'] } });
    expect(body).toMatchObject({ masked: false, internalOnly: true });
    expect(body.recipients[0].email).toBe('sam@staff.example');
  });
});
