// @vitest-environment node
/**
 * PATCH/DELETE /api/publish/annotations/[publicId]/[id] share one fixed 30/min per-user limit. Runs the real
 * baseApi chain and the real rateLimit middleware over an in-memory counter in place of the cache store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const { counters, mockUpdate, mockDelete } = vi.hoisted(() => ({
  counters: new Map<string, number>(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
}));

// The request path imports these per file (baseApi, apiKeyAuth, rateLimit), so the barrel mocks below do not reach them.
vi.mock('@bike4mind/database/connect', () => ({ connectDB: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    cacheRepository: {
      ...(actual.cacheRepository as object),
      tryIncrementWithinLimitFixedWindow: async (key: string, limit: number, windowMs: number) => {
        const count = (counters.get(key) ?? 0) + 1;
        counters.set(key, count);
        return { success: count <= limit, expiresAt: new Date(Date.now() + windowMs) };
      },
    },
  };
});
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    cacheRepository: {
      ...(actual.cacheRepository as object),
      tryIncrementWithinLimitFixedWindow: async (key: string, limit: number, windowMs: number) => {
        const count = (counters.get(key) ?? 0) + 1;
        counters.set(key, count);
        return { success: count <= limit, expiresAt: new Date(Date.now() + windowMs) };
      },
    },
  };
});
vi.mock('@server/middlewares/optionalAuth', () => ({
  // any: node-mocks-http req/res aren't structurally the Express types this seam is typed for.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  optionalAuth: (req: any, _res: unknown, next: () => void) => {
    const id = req.headers['x-test-user'];
    if (id) req.user = { id, _id: id };
    const keyId = req.headers['x-test-key'];
    if (keyId) req.apiKeyInfo = { keyId, exposureCeiling: 'private', billingOwnerType: 'user' };
    next();
  },
}));
vi.mock('@server/services/publish/annotations', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  updateAnnotation: (...a: unknown[]) => mockUpdate(...a),
  deleteAnnotation: (...a: unknown[]) => mockDelete(...a),
}));

import { ConfirmationRequiredError } from '@server/services/publish/exposureCeiling';
import handler from '../[publicId]/[id]';

const LIMIT = 30;

async function fire(method: 'PATCH' | 'DELETE', user: string, id = 'a1', extraHeaders: Record<string, string> = {}) {
  const { req, res } = createMocks(
    {
      method,
      url: `/api/publish/annotations/pub1/${id}`,
      query: { publicId: 'pub1', id },
      body: method === 'PATCH' ? { resolved: true } : undefined,
      headers: { 'x-test-user': user, 'content-type': 'application/json', ...extraHeaders },
    } as never,
    { eventEmitter: EventEmitter }
  );
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
}

beforeEach(() => {
  counters.clear();
  vi.clearAllMocks();
  mockUpdate.mockResolvedValue({ id: 'a1', resolvedAt: '2026-10-02T09:30:00.000Z' });
  mockDelete.mockResolvedValue(undefined);
});

describe('legacy annotation edit/delete rate limit', () => {
  it.each(['PATCH', 'DELETE'] as const)('%s answers 429 past the limit and does not run the service', async method => {
    const service = method === 'PATCH' ? mockUpdate : mockDelete;
    for (let i = 0; i < LIMIT; i++) {
      expect((await fire(method, 'user-1'))._getStatusCode()).toBe(method === 'PATCH' ? 200 : 204);
    }
    const over = await fire(method, 'user-1');
    expect(over._getStatusCode()).toBe(429);
    expect(over._getHeaders()['retry-after']).toBeDefined();
    expect(over._getJSONData()).toEqual(expect.objectContaining({ error: expect.any(String) }));
    expect(service).toHaveBeenCalledTimes(LIMIT);
  });

  it('counts edits and deletes together, per user, across annotations', async () => {
    for (let i = 0; i < LIMIT / 2; i++) {
      await fire('PATCH', 'user-1', `a${i}`);
      await fire('DELETE', 'user-1', `b${i}`);
    }
    expect((await fire('PATCH', 'user-1', 'c1'))._getStatusCode()).toBe(429);
    expect((await fire('DELETE', 'user-1', 'c2'))._getStatusCode()).toBe(429);
    expect(counters.get('rate-limit:user-1:publish-annotations-mutate')).toBe(LIMIT + 2);
    expect((await fire('PATCH', 'user-2', 'c1'))._getStatusCode()).toBe(200);
  });

  it('leaves the response under the limit unchanged', async () => {
    const res = await fire('PATCH', 'user-1');
    expect(res._getJSONData()).toEqual({ id: 'a1', resolvedAt: '2026-10-02T09:30:00.000Z' });
  });
});

describe('legacy annotation edit with an API key', () => {
  it('passes the key to the service and answers a held edit with the confirmation body', async () => {
    vi.stubEnv('APP_URL', 'https://app.test');
    mockUpdate.mockRejectedValueOnce(
      new ConfirmationRequiredError({ _id: 'conf-1', expiresAt: new Date('2026-10-02T10:30:00.000Z') })
    );
    const res = await fire('PATCH', 'user-1', 'a1', { 'x-test-key': 'k1' });
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ credential: expect.objectContaining({ keyId: 'k1', exposureCeiling: 'private' }) })
    );
    expect(res._getStatusCode()).toBe(202);
    expect(res._getJSONData()).toMatchObject({ status: 'needs_confirmation', confirmation_id: 'conf-1' });
  });
});
