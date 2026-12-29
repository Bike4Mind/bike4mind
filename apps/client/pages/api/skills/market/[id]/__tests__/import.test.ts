import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';

const h = vi.hoisted(() => ({ importListing: vi.fn() }));

vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: vi.fn() }));
vi.mock('@client/server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = { use: () => chain, post: (handler: unknown) => handler };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/skillMarket/market', () => ({ importRateLimit: () => null }));
vi.mock('@server/skillMarket/importListing', () => ({ importListing: h.importListing }));

import handler from '@pages/api/skills/market/[id]/import';

const call = async () => {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'listing-1' }, body: {} });
  Object.assign(req, { user: { id: 'u1' } });
  await (handler as unknown as (a: unknown, b: unknown) => Promise<unknown>)(req, res);
  return res;
};

beforeEach(() => vi.clearAllMocks());

describe('POST /api/skills/market/[id]/import feature use', () => {
  it('records a new install', async () => {
    h.importListing.mockResolvedValue({ skill: { id: 's1' }, created: true });
    expect((await call())._getStatusCode()).toBe(201);
    expect(recordRequestFeatureUsed).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'skill_installed');
  });

  it('records nothing for an already installed skill', async () => {
    h.importListing.mockResolvedValue({ skill: { id: 's1' }, created: false });
    expect((await call())._getStatusCode()).toBe(200);
    expect(recordRequestFeatureUsed).not.toHaveBeenCalled();
  });

  it('records nothing when the import fails', async () => {
    h.importListing.mockRejectedValue(new Error('nope'));
    await expect(call()).rejects.toThrow('nope');
    expect(recordRequestFeatureUsed).not.toHaveBeenCalled();
  });
});
