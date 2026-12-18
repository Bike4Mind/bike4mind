import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    findByTrackingToken: vi.fn(),
    findOrCreate: vi.fn(),
    globalUnsubscribe: vi.fn(),
    unsubscribeFromCategory: vi.fn(),
    findJobById: vi.fn(),
  },
}));

// Passthrough baseApi exposing .get() and .post(), as in publish/artifact/__tests__/draft-upload.test.ts.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: (req: unknown, res: unknown) => unknown) => ((h.GET = fn), chain),
        post: (fn: (req: unknown, res: unknown) => unknown) => ((h.POST = fn), chain),
      }
    );
    return chain;
  },
}));

vi.mock('@bike4mind/database', () => ({
  emailSendAttemptRepository: { findByTrackingToken: mocks.findByTrackingToken },
  emailPreferencesRepository: {
    findOrCreate: mocks.findOrCreate,
    globalUnsubscribe: mocks.globalUnsubscribe,
    unsubscribeFromCategory: mocks.unsubscribeFromCategory,
  },
  emailJobRepository: { findById: mocks.findJobById },
}));

import handler from '../unsubscribe';

const run = async (
  method: 'GET' | 'POST',
  opts: { headers?: Record<string, string>; query?: Record<string, string>; body?: Record<string, unknown> }
) => {
  const { req, res } = createMocks({
    method,
    headers: opts.headers,
    query: opts.query,
    body: opts.body ?? { globalUnsubscribe: true },
  });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  mocks.findByTrackingToken.mockReset().mockResolvedValue({ recipientEmail: 'person@example.com' });
  mocks.findOrCreate.mockReset().mockResolvedValue({ unsubscribedCategories: [], globalUnsubscribe: false });
  mocks.globalUnsubscribe.mockReset().mockResolvedValue(undefined);
  mocks.unsubscribeFromCategory.mockReset().mockResolvedValue(undefined);
  mocks.findJobById.mockReset().mockResolvedValue({ category: 'newsletter' });
});

describe('/api/email/unsubscribe', () => {
  it('GET reads the tracking token from the x-unsubscribe-token header', async () => {
    const res = await run('GET', { headers: { 'x-unsubscribe-token': 'tok' } });
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.findByTrackingToken).toHaveBeenCalledWith('tok');
    expect(res._getJSONData().email).toBe('person@example.com');
  });

  it('POST reads the tracking token from the x-unsubscribe-token header', async () => {
    const res = await run('POST', { headers: { 'x-unsubscribe-token': 'tok' } });
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.globalUnsubscribe).toHaveBeenCalledWith('person@example.com');
  });

  it.each(['GET', 'POST'] as const)('%s ignores a ?token= query parameter', async method => {
    await expect(run(method, { query: { token: 'tok' } })).rejects.toMatchObject({ message: 'Token is required' });
    expect(mocks.findByTrackingToken).not.toHaveBeenCalled();
  });

  it("GET names the category this email was sent under, from the attempt's campaign", async () => {
    mocks.findByTrackingToken.mockResolvedValue({ recipientEmail: 'person@example.com', jobId: 'job-1' });
    const res = await run('GET', { headers: { 'x-unsubscribe-token': 'tok' } });
    expect(mocks.findJobById).toHaveBeenCalledWith('job-1');
    expect(res._getJSONData().category).toBe('newsletter');
  });

  it('GET leaves the category out once the campaign is deleted', async () => {
    mocks.findJobById.mockResolvedValue(null);
    const res = await run('GET', { headers: { 'x-unsubscribe-token': 'tok' } });
    expect(res._getJSONData()).not.toHaveProperty('category');
  });

  it('POST names the category by its label in the confirmation', async () => {
    const res = await run('POST', { headers: { 'x-unsubscribe-token': 'tok' }, body: { category: 'product_update' } });
    expect(mocks.unsubscribeFromCategory).toHaveBeenCalledWith('person@example.com', 'product_update');
    expect(res._getJSONData().message).toBe('You have been unsubscribed from Product updates.');
  });
});
