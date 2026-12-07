import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ANALYTICS_PAGE_READ } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({ byCountry: vi.fn(), adminOptions: vi.fn(), used: vi.fn() }));
vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    mocks.adminOptions(options);
    const chain = {
      use: (middleware: unknown) => {
        mocks.used(middleware);
        return chain;
      },
      get: (handler: unknown) => handler,
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => ({ rateLimit: options }),
}));
vi.mock('@server/analytics/analyticsByCountry', () => ({ getAnalyticsByCountry: mocks.byCountry }));
import { AnalyticsOverviewQueryError } from '@server/analytics/analyticsOverview';
import handler from '../analytics/by-country';

describe('analytics by-country route', () => {
  const run = async (query: Record<string, string> = {}) => {
    const { req, res } = createMocks({ query });
    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
    return res;
  };
  const declaredOptions = mocks.adminOptions.mock.calls[0]?.[0];

  beforeEach(() => {
    mocks.byCountry.mockReset();
    mocks.byCountry.mockResolvedValue({ countries: [] });
  });

  it('gates GET like the overview and rate limits in its own bucket', () => {
    expect(declaredOptions).toMatchObject({ auth: 'jwtOnly', adminPermissions: { GET: ANALYTICS_PAGE_READ } });
    expect(mocks.used).toHaveBeenCalledWith({
      rateLimit: { limit: 30, windowMs: 60_000, bucket: 'admin-analytics-by-country' },
    });
  });

  it('rejects an invalid range without querying', async () => {
    expect((await run({ range: '1y' }))._getStatusCode()).toBe(400);
    expect((await run({ measure: 'revenue' }))._getStatusCode()).toBe(400);
    expect((await run({ range: 'custom', from: '2026-01-01' }))._getStatusCode()).toBe(400);
    expect(mocks.byCountry).not.toHaveBeenCalled();
  });

  it('applies the defaults and never caches', async () => {
    const res = await run();
    expect(mocks.byCountry).toHaveBeenCalledWith({
      range: '28d',
      compare: 'prev',
      signups: 'legit',
      measure: 'active',
    });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('answers a range the server module rejects with 400 and its message', async () => {
    mocks.byCountry.mockRejectedValue(new AnalyticsOverviewQueryError('The end date cannot be after today (UTC).'));
    const res = await run({ range: 'custom', from: '2026-01-01', to: '2099-01-01' });
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData().message).toBe('The end date cannot be after today (UTC).');
  });
});
