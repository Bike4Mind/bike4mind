import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError, ConflictError, EmailCategory, UnauthorizedError } from '@bike4mind/common';

type Handler = (req: unknown, res: unknown) => unknown;

const mockRefs = vi.hoisted(() => ({
  handlers: {} as Record<string, Handler>,
  baseApiOptions: undefined as unknown,
  rateLimitOptions: undefined as unknown,
  findByEmail: vi.fn(),
  setCategorySubscribed: vi.fn(),
  setGlobalUnsubscribe: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: Record<string, (fn?: Handler) => unknown> = {};
  chain.use = () => chain;
  chain.get = (fn?: Handler) => ((mockRefs.handlers.get = fn!), chain);
  chain.patch = (fn?: Handler) => ((mockRefs.handlers.patch = fn!), chain);
  return {
    baseApi: (options: unknown) => {
      mockRefs.baseApiOptions = options;
      return chain;
    },
  };
});
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => {
    mockRefs.rateLimitOptions = options;
    return vi.fn();
  },
}));
vi.mock('@bike4mind/database/models/infra/email/EmailPreferencesModel', () => ({
  emailPreferencesRepository: {
    findByEmail: mockRefs.findByEmail,
    setCategorySubscribed: mockRefs.setCategorySubscribed,
    setGlobalUnsubscribe: mockRefs.setGlobalUnsubscribe,
  },
}));

import '@pages/api/users/me/email-preferences';

const EDITABLE = [
  EmailCategory.MARKETING,
  EmailCategory.PRODUCT_UPDATE,
  EmailCategory.NEWSLETTER,
  EmailCategory.ANNOUNCEMENT,
];
const user = { id: 'user-1', email: 'Me@Example.com' };

const call = async (method: 'GET' | 'PATCH', body?: unknown, reqUser: unknown = user) => {
  const { req, res } = createMocks({ method, body: body as never });
  Object.assign(req, { user: reqUser });
  await mockRefs.handlers[method.toLowerCase()]!(req, res);
  return res;
};

describe('/api/users/me/email-preferences', () => {
  beforeEach(() => {
    mockRefs.findByEmail.mockReset();
    mockRefs.setCategorySubscribed.mockReset();
    mockRefs.setGlobalUnsubscribe.mockReset();
  });

  it('is first-party only and rate limited', () => {
    expect(mockRefs.baseApiOptions).toEqual({ auth: 'jwtOnly' });
    expect(mockRefs.rateLimitOptions).toMatchObject({ bucket: 'email-preferences' });
  });

  it('GET returns subscribed defaults when the caller has no preferences row', async () => {
    mockRefs.findByEmail.mockResolvedValue(null);

    const res = await call('GET');

    expect(mockRefs.findByEmail).toHaveBeenCalledWith('Me@Example.com');
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      globalUnsubscribe: false,
      unsubscribedCategories: [],
      suppressed: false,
      categories: EDITABLE,
    });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('GET hides a transactional opt-out and reports a suppression', async () => {
    mockRefs.findByEmail.mockResolvedValue({
      globalUnsubscribe: true,
      unsubscribedCategories: [EmailCategory.TRANSACTIONAL, EmailCategory.NEWSLETTER],
      suppressedAt: new Date(),
    });

    const res = await call('GET');

    expect(res._getJSONData()).toMatchObject({
      globalUnsubscribe: true,
      unsubscribedCategories: [EmailCategory.NEWSLETTER],
      suppressed: true,
    });
  });

  it('PATCH a category toggles it for the session address only and rejects a body email', async () => {
    mockRefs.setCategorySubscribed.mockResolvedValue({
      globalUnsubscribe: false,
      unsubscribedCategories: [EmailCategory.NEWSLETTER],
    });

    await expect(
      call('PATCH', { category: 'newsletter', subscribed: false, email: 'victim@example.com' })
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(mockRefs.setCategorySubscribed).not.toHaveBeenCalled();

    const res = await call('PATCH', { category: 'newsletter', subscribed: false });

    expect(mockRefs.setCategorySubscribed).toHaveBeenCalledWith('Me@Example.com', 'user-1', 'newsletter', false);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ unsubscribedCategories: ['newsletter'] });
  });

  it('PATCH globalUnsubscribe sets the global flag', async () => {
    mockRefs.setGlobalUnsubscribe.mockResolvedValue({ globalUnsubscribe: true, unsubscribedCategories: [] });

    const res = await call('PATCH', { globalUnsubscribe: true });

    expect(mockRefs.setGlobalUnsubscribe).toHaveBeenCalledWith('Me@Example.com', 'user-1', true);
    expect(res._getJSONData()).toMatchObject({ globalUnsubscribe: true });
  });

  it.each([
    ['the transactional category', { category: 'transactional', subscribed: false }],
    ['an unknown category', { category: 'spam', subscribed: false }],
    ['an empty body', {}],
    ['both shapes at once', { category: 'newsletter', subscribed: true, globalUnsubscribe: true }],
    ['a non-boolean subscribed', { category: 'newsletter', subscribed: 'false' }],
    ['a non-boolean globalUnsubscribe', { globalUnsubscribe: 1 }],
    ['an email-only body', { email: 'victim@example.com' }],
  ])('PATCH rejects %s with 400', async (_label, body) => {
    await expect(call('PATCH', body)).rejects.toBeInstanceOf(BadRequestError);
    expect(mockRefs.setCategorySubscribed).not.toHaveBeenCalled();
    expect(mockRefs.setGlobalUnsubscribe).not.toHaveBeenCalled();
  });

  it.each([
    ['no user', null],
    ['a user without an email', { id: 'user-1' }],
  ])('rejects %s with 401', async (_label, reqUser) => {
    await expect(call('GET', undefined, reqUser)).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(call('PATCH', { globalUnsubscribe: true }, reqUser)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(mockRefs.findByEmail).not.toHaveBeenCalled();
    expect(mockRefs.setGlobalUnsubscribe).not.toHaveBeenCalled();
  });

  it('PATCH surfaces the 409 when re-subscribing a suppressed address', async () => {
    mockRefs.setGlobalUnsubscribe.mockRejectedValue(new ConflictError('suppressed'));

    await expect(call('PATCH', { globalUnsubscribe: false })).rejects.toBeInstanceOf(ConflictError);
  });
});
