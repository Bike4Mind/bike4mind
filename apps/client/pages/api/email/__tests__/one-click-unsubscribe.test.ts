// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { EmailCategory } from '@bike4mind/common';

type RouteFn = (req: unknown, res: unknown) => unknown;

const mocks = vi.hoisted(() => ({
  findByTrackingToken: vi.fn(),
  findJobById: vi.fn(),
  unsubscribeFromCategory: vi.fn(),
  globalUnsubscribe: vi.fn(),
  rateLimitOptions: [] as unknown[],
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        get: (fn: RouteFn) => ((routes.GET = fn), chain),
        post: (fn: RouteFn) => ((routes.POST = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => (mocks.rateLimitOptions.push(options), vi.fn()),
}));
vi.mock('@bike4mind/database/models/infra/email/EmailSendAttemptModel', () => ({
  emailSendAttemptRepository: { findByTrackingToken: mocks.findByTrackingToken },
}));
vi.mock('@bike4mind/database/models/infra/email/EmailJobModel', () => ({
  emailJobRepository: { findById: mocks.findJobById },
}));
vi.mock('@bike4mind/database/models/infra/email/EmailPreferencesModel', () => ({
  emailPreferencesRepository: {
    unsubscribeFromCategory: mocks.unsubscribeFromCategory,
    globalUnsubscribe: mocks.globalUnsubscribe,
  },
}));
vi.mock('@bike4mind/observability', () => ({ Logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import handler from '../one-click-unsubscribe';

const run = async (method: 'GET' | 'POST', query: Record<string, string>) => {
  const { req, res } = createMocks({
    method,
    query,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'List-Unsubscribe=One-Click',
  });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findByTrackingToken.mockImplementation(async (token: string) =>
    token === 'tok-1' ? { id: 'attempt-1', jobId: 'job-1', recipientEmail: 'person@example.com' } : null
  );
  mocks.findJobById.mockResolvedValue({ id: 'job-1', category: EmailCategory.NEWSLETTER });
});

describe('/api/email/one-click-unsubscribe', () => {
  it("POST unsubscribes the recipient from the campaign's category with no login or page", async () => {
    const res = await run('POST', { token: 'tok-1' });

    expect(res._getStatusCode()).toBe(200);
    expect(mocks.unsubscribeFromCategory).toHaveBeenCalledExactlyOnceWith(
      'person@example.com',
      'newsletter',
      'attempt-1'
    );
    expect(mocks.globalUnsubscribe).not.toHaveBeenCalled();
  });

  it('answers a replayed POST with 200 again, as the unsubscribe is idempotent', async () => {
    await run('POST', { token: 'tok-1' });
    const res = await run('POST', { token: 'tok-1' });

    expect(res._getStatusCode()).toBe(200);
    expect(mocks.unsubscribeFromCategory).toHaveBeenCalledTimes(2);
    expect(mocks.unsubscribeFromCategory).toHaveBeenLastCalledWith('person@example.com', 'newsletter', 'attempt-1');
  });

  it.each([
    ['an unknown token', { token: 'nope' }],
    ['no token', {}],
    ['an oversized token', { token: 'x'.repeat(300) }],
  ])('rejects %s without unsubscribing anyone', async (_label, query) => {
    await expect(run('POST', query)).rejects.toThrow('This unsubscribe link is not valid.');
    expect(mocks.unsubscribeFromCategory).not.toHaveBeenCalled();
    expect(mocks.globalUnsubscribe).not.toHaveBeenCalled();
  });

  it('unsubscribes from every campaign when the campaign was deleted, rather than dropping the request', async () => {
    mocks.findJobById.mockResolvedValue(null);

    const res = await run('POST', { token: 'tok-1' });

    expect(res._getStatusCode()).toBe(200);
    expect(mocks.globalUnsubscribe).toHaveBeenCalledExactlyOnceWith('person@example.com', 'attempt-1');
  });

  it('GET changes nothing and redirects to the unsubscribe page with the token in the fragment', async () => {
    const res = await run('GET', { token: 'tok-1' });

    expect(res._getStatusCode()).toBe(303);
    expect(res._getRedirectUrl()).toBe('/email/unsubscribe#token=tok-1');
    expect(mocks.findByTrackingToken).not.toHaveBeenCalled();
    expect(mocks.unsubscribeFromCategory).not.toHaveBeenCalled();
  });

  it('rate limits per client and token, so a provider IP shared by many recipients is not throttled as one', () => {
    expect(mocks.rateLimitOptions).toEqual([
      expect.objectContaining({ bucket: 'email-one-click-unsubscribe', subject: expect.any(Function) }),
    ]);
  });
});
