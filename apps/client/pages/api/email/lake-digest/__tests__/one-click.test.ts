import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mocks } = vi.hoisted(() => ({ mocks: { unsubscribe: vi.fn(), deleteAllForUser: vi.fn() } }));

vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { JWT_SECRET: 'unit-test-secret-unit-test-secret' },
}));
vi.mock('@bike4mind/server-utils/dataLakes/lakeDigestLinkRateLimit', () => ({
  lakeDigestLinkRateLimit: () => (_q: unknown, _s: unknown, n: () => void) => n(),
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
        get: (fn: (req: unknown, res: unknown) => unknown) => ((h.GET = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database/models/ai/LakeDigestSubscriptionModel', () => ({
  lakeDigestSubscriptionRepository: { unsubscribe: mocks.unsubscribe, deleteAllForUser: mocks.deleteAllForUser },
}));

import { signLakeDigestUnsubscribeToken } from '@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken';
import handler from '../one-click';

const run = async (method: 'GET' | 'POST', token?: string) => {
  const { req, res } = createMocks({
    method,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    query: token === undefined ? {} : { token },
    body: { 'List-Unsubscribe': 'One-Click' },
  });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  mocks.unsubscribe.mockReset().mockResolvedValue(undefined);
  mocks.deleteAllForUser.mockReset().mockResolvedValue(0);
});

describe('/api/email/lake-digest/one-click', () => {
  it('a one-click POST with the all token stops every digest of its user', async () => {
    const res = await run('POST', signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'all' }));
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.deleteAllForUser).toHaveBeenCalledWith('u1');
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
  });

  it('refuses a tampered or missing token and removes nothing', async () => {
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'all' });
    for (const bad of [`${token}x`, 'not-a-token', undefined]) {
      const res = await run('POST', bad);
      expect(res._getStatusCode()).toBe(400);
    }
    expect(mocks.deleteAllForUser).not.toHaveBeenCalled();
  });

  it('a GET changes nothing and redirects to the confirm page with the token in the fragment', async () => {
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'all' });
    const res = await run('GET', token);
    expect(res._getStatusCode()).toBe(303);
    expect(res._getRedirectUrl()).toBe(`/email/lake-digest/unsubscribe#token=${encodeURIComponent(token)}`);
    expect(mocks.deleteAllForUser).not.toHaveBeenCalled();
  });

  it('a GET with no token redirects to the confirm page without one', async () => {
    const res = await run('GET');
    expect(res._getStatusCode()).toBe(303);
    expect(res._getRedirectUrl()).toBe('/email/lake-digest/unsubscribe');
  });
});
