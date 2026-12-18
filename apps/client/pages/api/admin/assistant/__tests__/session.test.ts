import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mockFindLatest } = vi.hoisted(() => ({ mockFindLatest: vi.fn() }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (config?: unknown) => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      async (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.GET = fns[fns.length - 1]), chain),
        _config: config,
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  sessionRepository: { findLatestTemporaryByUserAndSurface: mockFindLatest },
}));

import handler from '../session';

const call = (user: unknown) => {
  const { req, res } = createMocks({ method: 'GET' });
  (req as Record<string, unknown>).user = user;
  return { res, promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res) };
};

beforeEach(() => {
  mockFindLatest.mockReset();
});

describe('GET /api/admin/assistant/session', () => {
  it('refuses API keys', () => {
    expect((handler as unknown as { _config?: { auth?: unknown } })._config?.auth).toBe('jwtOnly');
  });

  it('rejects a non-admin with 403 without looking anything up', async () => {
    await expect(call({ id: 'u1', isAdmin: false }).promise).rejects.toMatchObject({ statusCode: 403 });
    expect(mockFindLatest).not.toHaveBeenCalled();
  });

  it("returns the admin's latest admin-assistant session", async () => {
    mockFindLatest.mockResolvedValue({ id: 'session-1' });
    const { res, promise } = call({ id: 'admin-1', isAdmin: true });
    await promise;

    expect(mockFindLatest).toHaveBeenCalledWith('admin-1', 'admin-assistant', expect.any(Date));
    expect(res._getJSONData()).toEqual({ sessionId: 'session-1' });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('only reuses a conversation created within the reuse window', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-30T12:00:00Z') });
    try {
      mockFindLatest.mockResolvedValue(null);
      await call({ id: 'admin-1', isAdmin: true }).promise;
    } finally {
      vi.useRealTimers();
    }

    expect(mockFindLatest.mock.calls[0][2]).toEqual(new Date('2026-11-01T12:00:00Z'));
  });

  it('returns null when the admin has no conversation yet', async () => {
    mockFindLatest.mockResolvedValue(null);
    const { res, promise } = call({ id: 'admin-1', isAdmin: true });
    await promise;

    expect(res._getJSONData()).toEqual({ sessionId: null });
  });
});
