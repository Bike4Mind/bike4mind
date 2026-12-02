// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

// vitest.setup.ts passes this middleware through for every other suite.
vi.unmock('@server/middlewares/defaultWriteRateLimit');

const mocks = vi.hoisted(() => ({
  tryIncrement: vi.fn(),
  getSettingsMap: vi.fn(),
  isDevelopment: vi.fn(() => false),
}));

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: {},
}));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({
  cacheRepository: { tryIncrementWithinLimitFixedWindow: mocks.tryIncrement },
}));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: mocks.getSettingsMap,
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ isDevelopment: mocks.isDevelopment }));

import { __resetDefaultWriteLimitCache, defaultWriteRateLimit } from './defaultWriteRateLimit';

const WINDOW_END = new Date(Date.now() + 30_000);

const run = async (overrides: Partial<Request> = {}) => {
  const warn = vi.fn();
  const req = {
    method: 'POST',
    url: '/api/feedback?x=1',
    user: { id: 'u1', isAdmin: false, tags: [] },
    logger: { warn },
    ...overrides,
  } as unknown as Request;
  const setHeader = vi.fn();
  const res = { setHeader } as unknown as Response;
  const next = vi.fn() as unknown as NextFunction & ReturnType<typeof vi.fn>;
  await defaultWriteRateLimit(req, res, next);
  return { next, setHeader, warn };
};

const settings = (mode: string, perMin = 120) =>
  mocks.getSettingsMap.mockResolvedValue({
    apiRateLimitDefaultWriteMode: mode,
    apiRateLimitDefaultWritePerMin: String(perMin),
  });

beforeEach(() => {
  vi.clearAllMocks();
  __resetDefaultWriteLimitCache();
  mocks.isDevelopment.mockReturnValue(false);
  mocks.tryIncrement.mockResolvedValue({ success: true, expiresAt: WINDOW_END });
  settings('enforce');
});

describe('defaultWriteRateLimit', () => {
  it('counts a signed-in write in one shared bucket per user, at the configured limit', async () => {
    settings('enforce', 75);
    const { next } = await run();
    expect(mocks.tryIncrement).toHaveBeenCalledWith('rate-limit:u1:default-write', 75, 60_000);
    expect(next).toHaveBeenCalledWith();
  });

  it.each([
    ['a read', { method: 'GET' }],
    ['a HEAD', { method: 'HEAD' }],
    ['a preflight', { method: 'OPTIONS' }],
    ['an anonymous request', { user: undefined }],
    ['an API-key request', { apiKeyInfo: { keyId: 'k1' } }],
    ['an admin', { user: { id: 'a1', isAdmin: true, tags: [] } }],
    ['a delegated admin', { user: { id: 'a2', isAdmin: false, adminPermissions: ['support:read'], tags: [] } }],
    ['a developer-tagged user', { user: { id: 'd1', isAdmin: false, tags: ['developer'] } }],
  ])('does not count %s', async (_, overrides) => {
    const { next } = await run(overrides as Partial<Request>);
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it('does not count anything on a dev server', async () => {
    mocks.isDevelopment.mockReturnValue(true);
    await run();
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
  });

  it('does not count anything when the mode is off', async () => {
    settings('off');
    const { next } = await run();
    expect(mocks.tryIncrement).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it('refuses an over-limit write with 429 and Retry-After when enforcing', async () => {
    mocks.tryIncrement.mockResolvedValue({ success: false, expiresAt: WINDOW_END });
    const { next, setHeader, warn } = await run();
    expect(setHeader).toHaveBeenCalledWith('Retry-After', expect.any(Number));
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 429 }));
    expect(warn).toHaveBeenCalledWith(
      '[defaultWriteRateLimit] over the default write limit',
      expect.objectContaining({ userId: 'u1', path: '/api/feedback', mode: 'enforce' })
    );
  });

  it('lets an over-limit write through in log mode, logging it once per window', async () => {
    settings('log');
    mocks.tryIncrement.mockResolvedValue({ success: false, expiresAt: WINDOW_END });
    const first = await run();
    const second = await run();
    expect(first.next).toHaveBeenCalledWith();
    expect(second.next).toHaveBeenCalledWith();
    expect(first.warn).toHaveBeenCalledTimes(1);
    expect(second.warn).not.toHaveBeenCalled();
    expect(first.setHeader).not.toHaveBeenCalled();
  });

  it('falls back to logging at 120/min when the settings cannot be read', async () => {
    mocks.getSettingsMap.mockRejectedValue(new Error('db down'));
    mocks.tryIncrement.mockResolvedValue({ success: false, expiresAt: WINDOW_END });
    const { next, warn } = await run();
    expect(mocks.tryIncrement).toHaveBeenCalledWith('rate-limit:u1:default-write', 120, 60_000);
    expect(next).toHaveBeenCalledWith();
    expect(warn).toHaveBeenCalledWith(
      '[defaultWriteRateLimit] settings unavailable; falling back to log mode',
      expect.objectContaining({ error: expect.any(Error) })
    );
  });

  it('falls back to log mode for an unknown stored mode', async () => {
    settings('bogus');
    mocks.tryIncrement.mockResolvedValue({ success: false, expiresAt: WINDOW_END });
    const { next } = await run();
    expect(next).toHaveBeenCalledWith();
  });

  it('allows the write when the counter fails, in enforce mode too', async () => {
    mocks.tryIncrement.mockRejectedValue(new Error('cache collection unavailable'));
    const { next, setHeader, warn } = await run();
    expect(next).toHaveBeenCalledWith();
    expect(setHeader).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[defaultWriteRateLimit] counter unavailable; allowing the write', {
      error: expect.any(Error),
    });
  });

  it('skips the counter in log mode once the user is over and logged this window', async () => {
    settings('log');
    mocks.tryIncrement.mockResolvedValue({ success: false, expiresAt: WINDOW_END });
    await run();
    await run();
    expect(mocks.tryIncrement).toHaveBeenCalledTimes(1);
  });

  it('still counts every write in enforce mode once over the limit', async () => {
    mocks.tryIncrement.mockResolvedValue({ success: false, expiresAt: WINDOW_END });
    await run();
    const second = await run();
    expect(mocks.tryIncrement).toHaveBeenCalledTimes(2);
    expect(second.next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 429 }));
  });

  it('redacts a share-link token from the logged path', async () => {
    mocks.tryIncrement.mockResolvedValue({ success: false, expiresAt: WINDOW_END });
    const token = 'tok-synthetic-ratelimit-123';
    const { warn } = await run({ url: `/api/publish/serve/a/${token}/assets/x.js?download=1` } as never);
    expect(warn).toHaveBeenCalledWith(
      '[defaultWriteRateLimit] over the default write limit',
      expect.objectContaining({ path: '/api/publish/serve/a/[redacted]/assets/x.js' })
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
  });

  it('names the admin when the over-limit writes come from a support session', async () => {
    mocks.tryIncrement.mockResolvedValue({ success: false, expiresAt: WINDOW_END });
    const { warn } = await run({ user: { id: 'u1', isAdmin: false, tags: [], impersonatedBy: 'admin-7' } } as never);
    expect(warn).toHaveBeenCalledWith(
      '[defaultWriteRateLimit] over the default write limit',
      expect.objectContaining({ userId: 'u1', impersonatedBy: 'admin-7' })
    );
  });

  it('reads the settings once per cache window, not per request', async () => {
    await run();
    await run();
    expect(mocks.getSettingsMap).toHaveBeenCalledTimes(1);
  });
});
