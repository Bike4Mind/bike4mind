import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => unknown;

const { mocks } = vi.hoisted(() => ({
  mocks: {
    findOrCreate: vi.fn(),
    unsubscribeFromCategory: vi.fn(),
    resubscribeToCategory: vi.fn(),
    clearGlobalUnsubscribe: vi.fn(),
  },
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, Handler> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: Handler) => ((h.GET = fn), chain),
        patch: (fn: Handler) => ((h.PATCH = fn), chain),
      }
    );
    return chain;
  },
}));

vi.mock('@bike4mind/database/models/infra/email/EmailPreferencesModel', () => ({ emailPreferencesRepository: mocks }));

import handler from '../preferences';

const run = async (
  method: 'GET' | 'PATCH',
  body?: Record<string, unknown>,
  email: string | null = 'me@example.com',
  emailVerified = true
) => {
  const { req, res } = createMocks({ method, body });
  Object.assign(req, { user: { id: 'user-1', email, emailVerified } });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  mocks.findOrCreate.mockReset().mockResolvedValue({
    email: 'me@example.com',
    unsubscribedCategories: [],
    globalUnsubscribe: false,
  });
  mocks.unsubscribeFromCategory.mockReset().mockResolvedValue(undefined);
  mocks.resubscribeToCategory.mockReset().mockResolvedValue(undefined);
  mocks.clearGlobalUnsubscribe.mockReset().mockResolvedValue({ ok: true });
});

describe('/api/email/preferences', () => {
  it("GET returns the signed-in user's preferences, keyed by their email", async () => {
    const res = await run('GET');
    expect(mocks.findOrCreate).toHaveBeenCalledWith('me@example.com', 'user-1');
    expect(res._getJSONData()).toEqual({
      data: { email: 'me@example.com', unsubscribedCategories: [], globalUnsubscribe: false },
    });
  });

  it('PATCH {category, subscribed} toggles one category in either direction', async () => {
    await run('PATCH', { category: 'newsletter', subscribed: false });
    expect(mocks.unsubscribeFromCategory).toHaveBeenCalledWith('me@example.com', 'newsletter');

    await run('PATCH', { category: 'newsletter', subscribed: true });
    expect(mocks.resubscribeToCategory).toHaveBeenCalledWith('me@example.com', 'newsletter');
  });

  it('PATCH {globalUnsubscribe: false} clears the global unsubscribe', async () => {
    await run('PATCH', { globalUnsubscribe: false });
    expect(mocks.clearGlobalUnsubscribe).toHaveBeenCalledWith('me@example.com');
  });

  it('PATCH refuses a suppressed address with a 409', async () => {
    mocks.clearGlobalUnsubscribe.mockResolvedValue({ ok: false, reason: 'suppressed' });
    await expect(run('PATCH', { globalUnsubscribe: false })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('PATCH rejects account emails and an unsubscribe-all, which belong to the email link', async () => {
    await expect(run('PATCH', { category: 'transactional', subscribed: false })).rejects.toThrow();
    await expect(run('PATCH', { globalUnsubscribe: true })).rejects.toThrow();
    expect(mocks.unsubscribeFromCategory).not.toHaveBeenCalled();
  });

  it('GET refuses an account with no email address', async () => {
    await expect(run('GET', undefined, null)).rejects.toMatchObject({ statusCode: 400 });
  });

  it.each([
    ['GET', undefined],
    ['PATCH', { globalUnsubscribe: false }],
    ['PATCH', { category: 'newsletter', subscribed: true }],
  ] as const)('%s %o refuses an account whose email is unverified', async (method, body) => {
    await expect(run(method, body, 'me@example.com', false)).rejects.toMatchObject({ statusCode: 403 });
    expect(mocks.findOrCreate).not.toHaveBeenCalled();
    expect(mocks.clearGlobalUnsubscribe).not.toHaveBeenCalled();
    expect(mocks.resubscribeToCategory).not.toHaveBeenCalled();
  });
});
