// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  findJob: vi.fn(),
  findTemplate: vi.fn(),
  findUser: vi.fn(),
  findSubscriber: vi.fn(),
  bonusVariables: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      { get: (fn: RouteFn) => ((routes.GET = fn), chain) }
    );
    return chain;
  },
}));
// Bonus links and deadlines come from the campaign's gear promotions; none unless a test sets them.
vi.mock('@bike4mind/server-utils/gearPromotions/campaignPools', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/gearPromotions/campaignPools')>()),
  campaignBonusVariables: h.bonusVariables,
}));

vi.mock('@bike4mind/database', () => ({
  emailJobRepository: { findById: h.findJob },
  emailTemplateRepository: { findById: h.findTemplate },
  userRepository: { findById: h.findUser },
  subscriberRepository: { findById: h.findSubscriber },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: h.findUser } }));
vi.mock('@bike4mind/database/models/auth/SubscriberModel', () => ({
  subscriberRepository: { findById: h.findSubscriber },
}));

import handler from '../preview-for-user';

const USER_ID = '507f1f77bcf86cd799439011';

async function call(query: Record<string, string>) {
  const { req, res } = createMocks({ method: 'GET', query: { id: 'job-1', ...query } });
  await (handler as unknown as RouteFn)(req, res);
  return res._getJSONData();
}

describe('GET /api/admin/email/jobs/:id/preview-for-user', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('APP_URL', 'https://app.example.com');
    h.bonusVariables.mockResolvedValue({ gearLinks: {}, deadlines: {} });
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'template-1', variables: new Map([['promo', '$&10']]) });
    h.findTemplate.mockResolvedValue({
      subject: 'Hi {{userFirstName}}',
      htmlContent: '<body><p>{{userName}} {{promo}}</p><a href="{{unsubscribeUrl}}">U</a></body>',
    });
    h.findUser.mockResolvedValue({ id: USER_ID, email: 'ada@example.com', name: 'Ada Lovelace' });
  });

  it.each([[{ userId: 'not-an-id' }], [{ userId: '{"$ne":null}' }], [{ userId: USER_ID, type: 'admin' }]])(
    'rejects %o with 400 before any lookup',
    async query => {
      await expect(call(query)).rejects.toBeInstanceOf(BadRequestError);
      expect(h.findJob).not.toHaveBeenCalled();
    }
  );

  it('404s on a missing job, template or recipient', async () => {
    h.findJob.mockResolvedValueOnce(null);
    await expect(call({ userId: USER_ID })).rejects.toBeInstanceOf(NotFoundError);
    h.findTemplate.mockResolvedValueOnce(null);
    await expect(call({ userId: USER_ID })).rejects.toBeInstanceOf(NotFoundError);
    h.findUser.mockResolvedValue(null);
    await expect(call({ userId: USER_ID })).rejects.toBeInstanceOf(NotFoundError);
  });

  it('renders through the shared campaign render with a placeholder token', async () => {
    const body = await call({ userId: USER_ID });
    expect(body.subject).toBe('Hi Ada');
    expect(body.html).toContain('<p>Ada Lovelace $&amp;10</p>');
    expect(body.html).toContain('href="https://app.example.com/email/unsubscribe#token=preview-token"');
    expect(body.html).not.toContain('/api/email/track/');
    expect(body.text).toContain('Ada Lovelace $&10');
    expect(body.recipient).toEqual({ id: USER_ID, email: 'ada@example.com', name: 'Ada Lovelace', type: 'user' });
  });

  it('fills bonus deadlines and lists the bonus tokens no bonus fills', async () => {
    h.findTemplate.mockResolvedValue({
      subject: 'Ends {{bonusEndsAt}}',
      htmlContent: '<p>Claim by {{bonusClaimBy:voice}}, {{bonusEndsAt:gone}}</p>',
    });
    h.bonusVariables.mockResolvedValue({
      gearLinks: {},
      deadlines: { bonusEndsAt: 'Monday, December 21, 2026, 12:00 PM CT', 'bonusClaimBy:voice': 'Later CT' },
    });
    const body = await call({ userId: USER_ID });
    expect(body.subject).toBe('Ends Monday, December 21, 2026, 12:00 PM CT');
    expect(body.html).toContain('Claim by Later CT, {{bonusEndsAt:gone}}');
    expect(body.unresolvedTokens).toEqual(['{{bonusEndsAt:gone}}']);
    expect(h.bonusVariables).toHaveBeenCalledWith({ channel: 'email', id: 'job-1' }, 'https://app.example.com');

    h.bonusVariables.mockResolvedValue({ gearLinks: {}, deadlines: {} });
    expect((await call({ userId: USER_ID })).unresolvedTokens).toEqual([
      '{{bonusEndsAt}}',
      '{{bonusClaimBy:voice}}',
      '{{bonusEndsAt:gone}}',
    ]);
  });

  it('returns the substituted preheader beside the subject', async () => {
    h.findTemplate.mockResolvedValue({
      subject: 'S',
      htmlContent: '<body></body>',
      preheader: 'For {{userFirstName}}',
    });
    const body = await call({ userId: USER_ID });
    expect(body.preheader).toBe('For Ada');

    h.findTemplate.mockResolvedValue({ subject: 'S', htmlContent: '<p></p>' });
    expect((await call({ userId: USER_ID })).preheader).toBe('');
  });

  it("links {{webVersionUrl}} to the job's web version", async () => {
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'template-1', webVersionToken: 'AbCdEfGhIjKlMnOpQrStUv' });
    h.findTemplate.mockResolvedValue({ subject: 'S', htmlContent: '<body><a href="{{webVersionUrl}}">W</a></body>' });

    const body = await call({ userId: USER_ID });

    expect(body.html).toContain('href="https://app.example.com/email/view/AbCdEfGhIjKlMnOpQrStUv"');
    expect(body.html).not.toContain('/api/email/track/click/');
  });

  it('uses the job subject override, as the send does', async () => {
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'template-1', subject: 'Issue 1 for {{userFirstName}}' });
    const body = await call({ userId: USER_ID });
    expect(body.subject).toBe('Issue 1 for Ada');
  });

  it('names a subscriber from firstName and lastName, as the worker does', async () => {
    h.findSubscriber.mockResolvedValue({ id: USER_ID, email: 'g@example.com', firstName: 'Grace', lastName: 'Hopper' });
    const body = await call({ userId: USER_ID, type: 'subscriber' });
    expect(body.subject).toBe('Hi Grace');
    expect(body.html).toContain('<p>Grace Hopper');
    expect(body.recipient.name).toBe('Grace Hopper');
  });
});
