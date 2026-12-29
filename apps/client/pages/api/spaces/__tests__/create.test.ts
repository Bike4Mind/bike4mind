import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

const h = vi.hoisted(() => ({
  post: undefined as Handler | undefined,
  create: vi.fn(),
  recordUse: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: h.recordUse }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = {
      use: () => chain,
      get: () => chain,
      post: (fn: Handler) => ((h.post = fn), chain),
    };
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => undefined }));
vi.mock('@server/spaces/creationGate', () => ({ canCreateSpace: async () => true }));
vi.mock('@server/spaces/spaceAccess', () => ({ loadSpaceView: async () => ({ id: 's1' }) }));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: {},
  spaceRepository: {},
  withTransaction: (fn: () => unknown) => fn(),
}));
vi.mock('@bike4mind/services', () => ({ spaceService: { create: h.create } }));

await import('@pages/api/spaces/index');

const post = async () => {
  const { req, res } = createMocks({ method: 'POST', body: { name: 'Team' } });
  Object.assign(req, { user: { id: 'u1' } });
  await h.post!(req, res);
  return res;
};

describe('POST /api/spaces - feature use', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records space_created once the Space exists', async () => {
    h.create.mockResolvedValue({ id: 's1' });
    expect((await post())._getStatusCode()).toBe(201);
    expect(h.recordUse).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'space_created');
  });

  it('records nothing when the create fails', async () => {
    h.create.mockRejectedValue(new Error('boom'));
    await expect(post()).rejects.toThrow('boom');
    expect(h.recordUse).not.toHaveBeenCalled();
  });
});
