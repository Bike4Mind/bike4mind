import { describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  baseApiOptions: undefined as unknown,
  middlewares: [] as unknown[],
  show: vi.fn(async () => 3),
}));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions = options;
    const chain = { use: (fn: unknown) => (h.middlewares.push(fn), chain), post: (fn: unknown) => fn };
    return chain;
  },
}));
vi.mock('@server/services/publish/exploreAccess', () => ({ requireExplorePublicAccess: () => 'both settings' }));
vi.mock('@server/services/publish/exploreAudience', () => ({ showOwnPagesToEveryone: h.show }));

import handler from '../audience';

const call = async (user?: { id: string }) => {
  const { req, res } = createMocks({ method: 'POST' });
  Object.assign(req, { user });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return { req, res };
};

describe('POST /api/explore/audience', () => {
  it('is for signed-in app sessions only, while both settings are on', () => {
    expect(h.baseApiOptions).toEqual({ auth: 'jwtOnly', allowedMethods: ['POST'] });
    expect(h.middlewares).toEqual(['both settings']);
  });

  it("widens the caller's own pages and answers with the count", async () => {
    const { req, res } = await call({ id: 'owner-1' });
    expect(res._getJSONData()).toEqual({ count: 3 });
    expect(h.show).toHaveBeenCalledWith({ id: 'owner-1' }, req);
  });

  it('answers 401 without a user', async () => {
    h.show.mockClear();
    expect((await call()).res._getStatusCode()).toBe(401);
    expect(h.show).not.toHaveBeenCalled();
  });
});
