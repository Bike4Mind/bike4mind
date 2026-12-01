import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const mocks = vi.hoisted(() => ({ get: vi.fn(), options: vi.fn(), middleware: vi.fn() }));
vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    mocks.options(options);
    const chain = {
      use: (middleware: unknown) => {
        mocks.middleware(middleware);
        return chain;
      },
      get: (handler: unknown) => handler,
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: (options: unknown) => options }));
vi.mock('@server/analytics/featureAdoption', () => ({
  getAdoptionReceipts: mocks.get,
  FeatureAdoptionQueryError: class extends Error {},
  FeatureAdoptionNotFoundError: class extends Error {},
}));
import handler from '../analytics/feature-adoption/operations';
import { FeatureAdoptionNotFoundError, FeatureAdoptionQueryError } from '@server/analytics/featureAdoption';

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const options = mocks.options.mock.calls[0]?.[0];
async function run(query: Record<string, unknown>) {
  const { req, res } = createMocks({ query });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return res;
}
beforeEach(() => {
  mocks.get.mockReset();
  mocks.get.mockResolvedValue({ receipts: [], nextCursor: null });
});
describe('feature adoption receipts route', () => {
  it('requires the same JWT support permission as the aggregate', () => {
    expect(options).toMatchObject({ auth: 'jwtOnly', adminPermissions: { GET: 'support:read' } });
    expect(mocks.middleware).toHaveBeenCalledWith({
      limit: 60,
      windowMs: 60_000,
      bucket: 'admin-feature-adoption-receipts',
    });
  });
  it('passes the aggregate filters with the feature, user and cursor', async () => {
    const res = await run({ feature: 'chat', userId: USER_ID, accounts: 'internal', cursor: USER_ID });
    expect(mocks.get).toHaveBeenCalledWith({
      accounts: 'internal',
      client: 'all',
      days: 7,
      feature: 'chat',
      userId: USER_ID,
      cursor: USER_ID,
    });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });
  it('rejects malformed queries and maps out-of-audience users to 404', async () => {
    for (const query of [{ feature: 'chat' }, { feature: 'tool', userId: USER_ID }, { feature: 'chat', userId: 'x' }]) {
      expect((await run(query))._getStatusCode()).toBe(400);
    }
    expect(mocks.get).not.toHaveBeenCalled();
    mocks.get.mockRejectedValueOnce(new FeatureAdoptionNotFoundError('No such user'));
    expect((await run({ feature: 'chat', userId: USER_ID }))._getStatusCode()).toBe(404);
    mocks.get.mockRejectedValueOnce(new FeatureAdoptionQueryError('Incomplete day'));
    expect((await run({ feature: 'chat', userId: USER_ID }))._getStatusCode()).toBe(400);
  });
});
