import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mocks } = vi.hoisted(() => ({ mocks: { unsubscribe: vi.fn(), deleteAllForUser: vi.fn() } }));

vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { JWT_SECRET: 'unit-test-secret-unit-test-secret' },
}));
vi.mock('@bike4mind/server-utils/dataLakes/lakeDigestLinkRateLimit', () => ({
  lakeDigestLinkRateLimit: () => (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock('@server/middlewares/csrfProtection', () => ({
  csrfProtection: () => (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      async (req: unknown, res: unknown) => {
        try {
          return await h[(req as { method?: string }).method ?? 'GET']?.(req, res);
        } catch (e) {
          (res as { status: (n: number) => { json: (b: unknown) => void } })
            .status((e as { statusCode?: number }).statusCode ?? 500)
            .json({ error: String(e) });
        }
      },
      {
        use: () => chain,
        post: (fn: (req: unknown, res: unknown) => unknown) => ((h.POST = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database/models/ai/LakeDigestSubscriptionModel', () => ({
  lakeDigestSubscriptionRepository: { unsubscribe: mocks.unsubscribe, deleteAllForUser: mocks.deleteAllForUser },
}));

import { signLakeDigestUnsubscribeToken } from '@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken';
import handler from '../unsubscribe';

const run = async (method: 'GET' | 'POST', body?: unknown) => {
  const { req, res } = createMocks({ method, body: body as Record<string, unknown> });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  mocks.unsubscribe.mockReset().mockResolvedValue(undefined);
  mocks.deleteAllForUser.mockReset().mockResolvedValue(0);
});

describe('/api/email/lake-digest/unsubscribe', () => {
  it('a lake token removes that lake only', async () => {
    const res = await run('POST', { token: signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' }) });
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.unsubscribe).toHaveBeenCalledWith('u1', 'A');
    expect(mocks.deleteAllForUser).not.toHaveBeenCalled();
  });

  it('an all token removes every subscription of the user', async () => {
    const res = await run('POST', { token: signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'all' }) });
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.deleteAllForUser).toHaveBeenCalledWith('u1');
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
  });

  it('a lakeId removes only that lake, whichever lake the token was for', async () => {
    const res = await run('POST', {
      token: signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' }),
      lakeId: 'B',
    });
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
    expect(mocks.unsubscribe).toHaveBeenCalledWith('u1', 'B');
    expect(mocks.deleteAllForUser).not.toHaveBeenCalled();
  });

  it('all: true removes every subscription, even from a lake token', async () => {
    const res = await run('POST', { token: signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' }), all: true });
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.deleteAllForUser).toHaveBeenCalledWith('u1');
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
  });

  it('refuses a lakeId with a tampered token', async () => {
    const res = await run('POST', { token: 'x.y', lakeId: 'B' });
    expect(res._getStatusCode()).toBe(400);
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
  });

  it('refuses a tampered token and changes nothing', async () => {
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' });
    const forged =
      signLakeDigestUnsubscribeToken({ userId: 'u2', lakeId: 'A' }).split('.')[0] + '.' + token.split('.')[1];
    const res = await run('POST', { token: forged });
    expect(res._getStatusCode()).toBe(400);
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
    expect(mocks.deleteAllForUser).not.toHaveBeenCalled();
  });

  it('a GET unsubscribes nobody', async () => {
    await run('GET');
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
    expect(mocks.deleteAllForUser).not.toHaveBeenCalled();
  });

  it('answers an already-removed row with the same 200 and no address or lake name', async () => {
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' });
    const first = await run('POST', { token });
    const second = await run('POST', { token });
    expect(second._getStatusCode()).toBe(200);
    expect(second._getJSONData()).toEqual(first._getJSONData());
    expect(second._getJSONData()).toEqual({ success: true });
  });

  it('keeps working for a token issued long ago, since tokens carry no expiry', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01') });
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' });
    vi.setSystemTime(new Date('2028-01-01'));
    const res = await run('POST', { token });
    vi.useRealTimers();
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.unsubscribe).toHaveBeenCalledWith('u1', 'A');
  });
});
