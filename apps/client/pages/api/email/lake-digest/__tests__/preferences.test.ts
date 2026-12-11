import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    findDigestRecipientsByIds: vi.fn(),
    findGloballyUnsubscribedEmails: vi.fn(),
    listLakeDigestSubscriptions: vi.fn(),
    buildContext: vi.fn(),
    unsubscribe: vi.fn(),
    deleteAllForUser: vi.fn(),
  },
}));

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
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  userRepository: { findDigestRecipientsByIds: mocks.findDigestRecipientsByIds },
}));
vi.mock('@bike4mind/database/models/infra/email/EmailPreferencesModel', () => ({
  emailPreferencesRepository: { findGloballyUnsubscribedEmails: mocks.findGloballyUnsubscribedEmails },
}));
vi.mock('@bike4mind/server-utils/dataLakes/lakeDigestAccessContext', () => ({
  buildLakeDigestRecipientContext: mocks.buildContext,
}));
vi.mock('@server/dataLakes/lakeDigest', () => ({ listLakeDigestSubscriptions: mocks.listLakeDigestSubscriptions }));
vi.mock('@bike4mind/database/models/ai/LakeDigestSubscriptionModel', () => ({
  lakeDigestSubscriptionRepository: { unsubscribe: mocks.unsubscribe, deleteAllForUser: mocks.deleteAllForUser },
}));

import { signLakeDigestUnsubscribeToken } from '@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken';
import handler from '../preferences';

const run = async (body?: unknown) => {
  const { req, res } = createMocks({ method: 'POST', body: body as Record<string, unknown> });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

const recipient = { id: 'u1', email: 'u1@example.test' };
const ctx = { userId: 'u1' };

beforeEach(() => {
  Object.values(mocks).forEach(m => m.mockReset());
  mocks.findDigestRecipientsByIds.mockResolvedValue([recipient]);
  mocks.findGloballyUnsubscribedEmails.mockResolvedValue([]);
  mocks.buildContext.mockResolvedValue(ctx);
  mocks.listLakeDigestSubscriptions.mockResolvedValue([
    { dataLakeId: 'A', name: 'Alpha', subscribedAt: '2026-01-01T00:00:00.000Z' },
    { dataLakeId: 'B', name: null, subscribedAt: '2026-01-02T00:00:00.000Z' },
  ]);
});

describe('/api/email/lake-digest/preferences', () => {
  it('a lake token lists every subscription and names the link lake', async () => {
    const res = await run({ token: signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' }) });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      linkScope: 'lake',
      linkLakeId: 'A',
      globallyUnsubscribed: false,
      subscriptions: [
        { dataLakeId: 'A', name: 'Alpha' },
        { dataLakeId: 'B', name: null },
      ],
    });
    expect(mocks.findDigestRecipientsByIds).toHaveBeenCalledWith(['u1']);
    expect(mocks.listLakeDigestSubscriptions).toHaveBeenCalledWith('u1', ctx);
  });

  it('an all token lists every subscription with no link lake', async () => {
    const res = await run({ token: signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'all' }) });
    expect(res._getJSONData()).toMatchObject({ linkScope: 'all', linkLakeId: null });
    expect(res._getJSONData().subscriptions).toHaveLength(2);
  });

  it('reports a globally unsubscribed address', async () => {
    mocks.findGloballyUnsubscribedEmails.mockResolvedValue(['u1@example.test']);
    const res = await run({ token: signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' }) });
    expect(res._getJSONData().globallyUnsubscribed).toBe(true);
    expect(mocks.findGloballyUnsubscribedEmails).toHaveBeenCalledWith(['u1@example.test']);
  });

  it('gives a missing or deleted user an empty list', async () => {
    mocks.findDigestRecipientsByIds.mockResolvedValue([]);
    const res = await run({ token: signLakeDigestUnsubscribeToken({ userId: 'gone', lakeId: 'A' }) });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ globallyUnsubscribed: false, subscriptions: [] });
    expect(mocks.listLakeDigestSubscriptions).not.toHaveBeenCalled();
  });

  it('refuses a tampered token', async () => {
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' });
    const forged =
      signLakeDigestUnsubscribeToken({ userId: 'u2', lakeId: 'A' }).split('.')[0] + '.' + token.split('.')[1];
    const res = await run({ token: forged });
    expect(res._getStatusCode()).toBe(400);
    expect(mocks.findDigestRecipientsByIds).not.toHaveBeenCalled();
  });

  it('writes nothing', async () => {
    await run({ token: signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' }) });
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
    expect(mocks.deleteAllForUser).not.toHaveBeenCalled();
  });
});
