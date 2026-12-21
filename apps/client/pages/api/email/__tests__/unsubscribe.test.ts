import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    findByTrackingToken: vi.fn(),
    findOrCreate: vi.fn(),
    globalUnsubscribe: vi.fn(),
    unsubscribeFromCategory: vi.fn(),
    resubscribeToCategory: vi.fn(),
    clearGlobalUnsubscribe: vi.fn(),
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
    resubscribeToCategory: mocks.resubscribeToCategory,
    clearGlobalUnsubscribe: mocks.clearGlobalUnsubscribe,
  },
  emailJobRepository: { findById: mocks.findJobById },
}));

import handler from '../unsubscribe';

const SENT_AT = new Date('2026-03-01T00:00:00Z');
const ATTEMPT = { id: 'attempt-1', recipientEmail: 'person@example.com', createdAt: SENT_AT };
const TOKEN = { 'x-unsubscribe-token': 'tok' };
const LINK = { attemptId: 'attempt-1', sentAt: SENT_AT };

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
  mocks.findByTrackingToken.mockReset().mockResolvedValue(ATTEMPT);
  mocks.findOrCreate.mockReset().mockResolvedValue({ unsubscribedCategories: [], globalUnsubscribe: false });
  mocks.globalUnsubscribe.mockReset().mockResolvedValue(undefined);
  mocks.unsubscribeFromCategory.mockReset().mockResolvedValue(undefined);
  mocks.findJobById.mockReset().mockResolvedValue({ category: 'newsletter' });
  mocks.resubscribeToCategory.mockReset().mockResolvedValue({ ok: true });
  mocks.clearGlobalUnsubscribe.mockReset().mockResolvedValue({ ok: true });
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
    expect(mocks.globalUnsubscribe).toHaveBeenCalledWith('person@example.com', 'attempt-1');
  });

  it.each(['GET', 'POST'] as const)('%s ignores a ?token= query parameter', async method => {
    await expect(run(method, { query: { token: 'tok' } })).rejects.toMatchObject({ message: 'Token is required' });
    expect(mocks.findByTrackingToken).not.toHaveBeenCalled();
  });

  it("GET names the category this email was sent under, from the attempt's campaign", async () => {
    mocks.findByTrackingToken.mockResolvedValue({ ...ATTEMPT, jobId: 'job-1' });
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
    expect(mocks.unsubscribeFromCategory).toHaveBeenCalledWith('person@example.com', 'product_update', 'attempt-1');
    expect(res._getJSONData().message).toBe('You have been unsubscribed from Product updates.');
  });

  it('POST {category, action: resubscribe} re-subscribes that category only', async () => {
    const res = await run('POST', {
      headers: { 'x-unsubscribe-token': 'tok' },
      body: { category: 'newsletter', action: 'resubscribe' },
    });
    expect(mocks.resubscribeToCategory).toHaveBeenCalledWith('person@example.com', 'newsletter', LINK);
    expect(mocks.unsubscribeFromCategory).not.toHaveBeenCalled();
    expect(res._getJSONData().message).toBe("You're re-subscribed to Newsletter.");
  });

  it('POST {globalUnsubscribe: false} clears the global unsubscribe', async () => {
    const res = await run('POST', { headers: { 'x-unsubscribe-token': 'tok' }, body: { globalUnsubscribe: false } });
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.clearGlobalUnsubscribe).toHaveBeenCalledWith('person@example.com', LINK);
    expect(mocks.globalUnsubscribe).not.toHaveBeenCalled();
  });

  it('POST {globalUnsubscribe: false} refuses a suppressed address with a 409', async () => {
    mocks.clearGlobalUnsubscribe.mockResolvedValue({ ok: false, reason: 'suppressed' });
    await expect(
      run('POST', { headers: { 'x-unsubscribe-token': 'tok' }, body: { globalUnsubscribe: false } })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  describe('GET canResubscribe', () => {
    it('is true for a fresh link with no unsubscribedAt', async () => {
      const res = await run('GET', { headers: TOKEN });
      expect(res._getJSONData().canResubscribe).toBe(true);
    });

    it('is false for a stale link, an unsubscribe later than the email with no attempt on it', async () => {
      mocks.findOrCreate.mockResolvedValue({
        unsubscribedCategories: [],
        globalUnsubscribe: false,
        unsubscribedAt: new Date('2026-04-01T00:00:00Z'),
      });
      const res = await run('GET', { headers: TOKEN });
      expect(res._getJSONData().canResubscribe).toBe(false);
    });

    it('is true when this same link made the latest unsubscribe, though its email is older', async () => {
      mocks.findOrCreate.mockResolvedValue({
        unsubscribedCategories: [],
        globalUnsubscribe: false,
        unsubscribedAt: new Date('2026-04-01T00:00:00Z'),
        unsubscribedViaAttemptId: 'attempt-1',
      });
      const res = await run('GET', { headers: TOKEN });
      expect(res._getJSONData().canResubscribe).toBe(true);
    });

    it('is true for a freshly created preferences row with no unsubscribedAt', async () => {
      mocks.findOrCreate.mockResolvedValue({ unsubscribedCategories: [], globalUnsubscribe: false });
      const res = await run('GET', { headers: TOKEN });
      expect(res._getJSONData().canResubscribe).toBe(true);
    });
  });

  it('GET reports a suppression so the page can show the stopped-address card', async () => {
    const at = new Date('2026-01-02T00:00:00Z');
    mocks.findOrCreate.mockResolvedValue({
      email: 'person@example.com',
      unsubscribedCategories: [],
      globalUnsubscribe: true,
      suppressedAt: at,
      suppressionReason: 'complaint',
    });
    const res = await run('GET', { headers: { 'x-unsubscribe-token': 'tok' } });
    expect(res._getJSONData().preferences).toMatchObject({
      globalUnsubscribe: true,
      suppression: { reason: 'complaint', at: at.toISOString() },
    });
  });

  describe('re-subscribing through a stale email link', () => {
    it('refuses a category re-subscribe the conditional write skipped, with a 403', async () => {
      mocks.resubscribeToCategory.mockResolvedValue({ ok: false, reason: 'stale_link' });
      await expect(
        run('POST', { headers: TOKEN, body: { category: 'newsletter', action: 'resubscribe' } })
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('refuses clearing the global unsubscribe the conditional write skipped, with a 403', async () => {
      mocks.clearGlobalUnsubscribe.mockResolvedValue({ ok: false, reason: 'stale_link' });
      await expect(run('POST', { headers: TOKEN, body: { globalUnsubscribe: false } })).rejects.toMatchObject({
        statusCode: 403,
      });
    });
  });

  it.each([
    { globalUnsubscribe: true, category: 'newsletter', action: 'resubscribe' },
    { globalUnsubscribe: false, category: 'newsletter' },
  ])('POST rejects the contradictory body %o', async body => {
    await expect(run('POST', { headers: TOKEN, body })).rejects.toThrow();
    expect(mocks.globalUnsubscribe).not.toHaveBeenCalled();
    expect(mocks.unsubscribeFromCategory).not.toHaveBeenCalled();
  });
});
